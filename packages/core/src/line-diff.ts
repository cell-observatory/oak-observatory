import { diffArrays, structuredPatch, type StructuredPatch } from 'diff';

// Bound Myers' quadratic search by edit distance, independent of machine speed. A pair further apart is split at
// the lines both sides hold once, and each piece between two of them is searched within the same bound (`split`).
const maxEditLength = 512;
// What those pieces may cost together, in line comparisons and lines scanned: about eight searches that find nothing.
// What is left when it is spent is replaced, so no pair takes longer than that, however its lines repeat.
const maxWork = 4 * maxEditLength ** 2;
// Thrown by a deeper search's comparator once the pair's work is spent, and caught as nothing found.
const workSpent = new Error('line-diff: work spent');

/** Keep line terminators (including CRLF) so join('') round-trips. */
export function tokenizeLines(s: string): string[] {
  return s.match(/[^\n]*\n|[^\n]+$/g) || [];
}

interface LinePart {
  value: string[];
  added?: boolean;
  removed?: boolean;
}

export function lineParts(a: string[], b: string[]): LinePart[] {
  return diffArrays(a, b, { maxEditLength }) ?? split(a, b).parts;
}

/** The lines `a` and `b` each hold exactly once, in the longest run that keeps their order: patience diff's anchors. */
function anchorsOf(a: string[], b: string[]): { a: number; b: number }[] {
  const inB = new Map<string, number>();
  b.forEach((line, i) => inB.set(line, inB.has(line) ? -1 : i));
  const inA = new Map<string, number>();
  a.forEach((line, i) => {
    if (inB.has(line)) inA.set(line, inA.has(line) ? -1 : i);
  });
  interface Anchor { a: number; b: number; prev?: Anchor }
  const ends: Anchor[] = []; // ends[n]: the run of n + 1 anchors that ends earliest in b
  for (const [line, i] of inA) {
    const j = inB.get(line)!;
    if (i < 0 || j < 0) continue;
    let lo = 0;
    let hi = ends.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ends[mid].b < j) lo = mid + 1;
      else hi = mid;
    }
    ends[lo] = { a: i, b: j, prev: ends[lo - 1] };
  }
  const run: Anchor[] = [];
  for (let at = ends.at(-1); at; at = at.prev) run.push(at);
  return run.reverse();
}

/** The parts of a pair past the bound, and whether any of them replaces a span the search gave up on. */
function split(before: string[], after: string[]): { parts: LinePart[]; simplified: boolean } {
  const parts: LinePart[] = [];
  let simplified = false;
  let work = maxWork;
  const comparator = (x: string, y: string) => {
    work--;
    return x === y;
  };
  function put(value: string[], kind?: 'added' | 'removed') {
    if (!value.length) return;
    const last = parts.at(-1);
    if (last && (kind ? last[kind] : !last.added && !last.removed)) for (const line of value) last.value.push(line);
    else parts.push(kind ? { value, [kind]: true } : { value });
  }
  /** One piece between two anchors: searched, or split again where that gives up. */
  function search(a: string[], b: string[]) {
    const found = work > 0 && a.length && b.length ? diffArrays(a, b, { maxEditLength, comparator }) : undefined;
    if (found) for (const part of found) put(part.value, part.added ? 'added' : part.removed ? 'removed' : undefined);
    else cut(a, b);
  }
  /** What a search gave up on: its common ends, and between them the pieces its anchors leave, or one replacement. */
  function cut(a: string[], b: string[]) {
    let start = 0;
    let endA = a.length;
    let endB = b.length;
    while (start < endA && start < endB && a[start] === b[start]) start++;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
      endA--;
      endB--;
    }
    put(a.slice(0, start));
    const restA = a.slice(start, endA);
    const restB = b.slice(start, endB);
    const anchors = work > 0 ? anchorsOf(restA, restB) : [];
    work -= restA.length + restB.length;
    if (anchors.length) {
      let i = 0;
      let j = 0;
      for (const at of anchors) {
        search(restA.slice(i, at.a), restB.slice(j, at.b));
        put([restA[at.a]]);
        i = at.a + 1;
        j = at.b + 1;
      }
      search(restA.slice(i), restB.slice(j));
    } else {
      // No line here occurs once on each side (a data file of repeated values): one deeper search, as deep as the work
      // left allows, and stopped when that work is spent. Lines one side holds more often than the other each need an
      // edit, so a span with more of them than that depth is not searched; nor is one whose sides share no line, which
      // replacing is then the exact answer for.
      const left = new Map<string, number>();
      for (const line of restA) left.set(line, (left.get(line) ?? 0) + 1);
      let shared = 0;
      for (const line of restB) {
        const n = left.get(line);
        if (n) {
          shared++;
          left.set(line, n - 1);
        }
      }
      work -= restA.length + restB.length;
      const depth = Math.floor(Math.sqrt(2 * Math.max(0, work)));
      let found: LinePart[] | undefined;
      if (shared && depth > maxEditLength && restA.length + restB.length - 2 * shared <= depth) {
        try {
          found = diffArrays(restA, restB, { maxEditLength: depth, comparator: (x, y) => {
            if (work <= 0) throw workSpent;
            return comparator(x, y);
          } });
        } catch (e) {
          if (e !== workSpent) throw e;
        }
      }
      if (found) for (const part of found) put(part.value, part.added ? 'added' : part.removed ? 'removed' : undefined);
      else {
        put(restA, 'removed');
        put(restB, 'added');
        if (shared) simplified = true;
      }
    }
    put(a.slice(endA));
  }
  cut(before, after);
  return { parts, simplified };
}

export function lineCounts(before: string, after: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const part of lineParts(tokenizeLines(before), tokenizeLines(after))) {
    if (part.added) added += part.value.length;
    else if (part.removed) removed += part.value.length;
  }
  return { added, removed };
}

export function boundedPatch(file: string, before: string, after: string, context = 4): StructuredPatch {
  const patch = structuredPatch(file, file, before, after, '', '', { context, maxEditLength });
  if (patch) return patch;
  const { parts, simplified } = split(tokenizeLines(before), tokenizeLines(after));
  // The hunks jsdiff makes of the same parts: runs of changes no more than twice the context apart are one.
  const hunks: StructuredPatch['hunks'] = [];
  let hunk: StructuredPatch['hunks'][number] | null = null;
  let oldLine = 1;
  let newLine = 1;
  function emit(tokens: string[], sign: ' ' | '-' | '+') {
    for (const line of tokens) {
      if (line.endsWith('\n')) hunk!.lines.push(sign + line.slice(0, -1));
      else hunk!.lines.push(sign + line, '\\ No newline at end of file');
    }
    if (sign !== '+') hunk!.oldLines += tokens.length;
    if (sign !== '-') hunk!.newLines += tokens.length;
  }
  parts.forEach(({ value, added, removed }, i) => {
    if (added || removed) {
      if (!hunk) {
        const lead = i ? parts[i - 1].value.slice(Math.max(0, parts[i - 1].value.length - context)) : [];
        hunk = { oldStart: oldLine - lead.length, newStart: newLine - lead.length, oldLines: 0, newLines: 0, lines: [] };
        hunks.push(hunk);
        emit(lead, ' ');
      }
      emit(value, added ? '+' : '-');
    } else if (hunk) {
      const joins = value.length <= context * 2 && i < parts.length - 1;
      emit(joins ? value : value.slice(0, context), ' ');
      if (!joins) hunk = null;
    }
    if (!added) oldLine += value.length;
    if (!removed) newLine += value.length;
  });
  const header = simplified ? 'simplified' : '';
  return { oldFileName: file, newFileName: file, oldHeader: header, newHeader: header, hunks };
}
