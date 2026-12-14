import { diffArrays, structuredPatch, type StructuredPatch } from 'diff';

// Bound Myers' quadratic search by edit distance, independent of machine speed. Beyond
// this, count and display the same conservative replacement that merge sees.
const maxEditLength = 512;

/** Keep line terminators (including CRLF) so join('') round-trips. */
export function tokenizeLines(s: string): string[] {
  return s.match(/[^\n]*\n|[^\n]+$/g) || [];
}

function replacement(a: string[], b: string[]) {
  let start = 0;
  let endA = a.length;
  let endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  return { start, endA, endB };
}

interface LinePart {
  value: string[];
  added?: boolean;
  removed?: boolean;
}

export function lineParts(a: string[], b: string[]): LinePart[] {
  const parts = diffArrays(a, b, { maxEditLength });
  if (parts) return parts;
  const { start, endA, endB } = replacement(a, b);
  return [
    { value: a.slice(0, start) },
    { value: a.slice(start, endA), removed: true },
    { value: b.slice(start, endB), added: true },
    { value: a.slice(endA) },
  ].filter((part) => part.value.length);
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
  const a = tokenizeLines(before);
  const b = tokenizeLines(after);
  const { start, endA, endB } = replacement(a, b);
  const lines: string[] = [];
  function emit(tokens: string[], end: number, sign: string) {
    for (let i = start; i < end; i++) {
      const line = tokens[i];
      if (line.endsWith('\n')) lines.push(sign + line.slice(0, -1));
      else lines.push(sign + line, '\\ No newline at end of file');
    }
  }
  emit(a, endA, '-');
  emit(b, endB, '+');
  // A creation or deletion already consists of precisely this one hunk.
  const header = before && after ? 'simplified' : '';
  return {
    oldFileName: file, newFileName: file, oldHeader: header, newHeader: header,
    hunks: [{ oldStart: start + 1, newStart: start + 1, oldLines: endA - start, newLines: endB - start, lines }],
  };
}
