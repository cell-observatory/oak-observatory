/**
 * Selecting and copying text in a document tab, the same in both hosts: the herdr docs pane and the Observatory's Docs
 * view. A selection runs between two carets on the tab's rows (`DocsCaret`: a row, and a display cell of the row's own
 * text, so a line-number gutter painted beside the rows is not part of it). The copy takes the SOURCE behind it where
 * the document keeps the text it was rendered from (renderDoc's `text`): a markdown file's markdown, a text or code
 * file's text with its tabs, each wrapped row joined back into its line, and never a colour code or a row's padding.
 * Anywhere else (a diff, a transcript, a message) it takes the rows' text as they show it.
 *
 * Codex's reader selects the same three ways (codex-rs/tui/src/transcript_view/input.rs:498 drag, right-click copy and
 * copy on release; select_mode.rs Shift+arrows), and copies its markdown (markdown_copy_tests.rs).
 */
import { cleanLine, type RenderedDoc } from './docs-content';
import { graphemeEnd } from '@oak-observatory/core/dist/graphemes';
import { charCount, displayWidth, stripSgr } from './textwidth';

/** A caret: before the character that starts at cell `col` of row `row` (past a row's end: its end). */
export interface DocsCaret { row: number; col: number }

/**
 * A tab's selection, from `anchor` to `head` in either order. `doc` is the rendering it was made on: another one (a new
 * width, the file changed, a transcript grew) leaves it behind, unshown and uncopied. `drag` while the mouse button
 * that started it is down: the cell it was pressed on, and whether the pointer has left it.
 */
export interface DocsSelection { anchor: DocsCaret; head: DocsCaret; doc: RenderedDoc; drag?: { at: DocsCaret; moved: boolean } }

const before = (a: DocsCaret, b: DocsCaret): boolean => a.row < b.row || (a.row === b.row && a.col < b.col);

/** The selection's two ends in reading order. */
export function selectionEnds(s: DocsSelection): { start: DocsCaret; end: DocsCaret } {
  return before(s.head, s.anchor) ? { start: s.head, end: s.anchor } : { start: s.anchor, end: s.head };
}

/** Whether `s` is a selection of `doc` that holds something: not one made on another rendering, nor a press yet. */
export function liveSelection(s: DocsSelection | undefined, doc: RenderedDoc | null): s is DocsSelection {
  if (!s || !doc || s.doc !== doc || (s.drag && !s.drag.moved)) return false;
  const { start, end } = selectionEnds(s);
  return before(start, end);
}

/** The cells [from, to) the selection takes on row `row`, whose text is `width` cells wide, or null. */
export function selectedCells(s: DocsSelection, row: number, width: number): [number, number] | null {
  const { start, end } = selectionEnds(s);
  if (row < start.row || row > end.row) return null;
  const from = row === start.row ? start.col : 0;
  const to = Math.min(width, row === end.row ? end.col : width);
  return to > from ? [from, to] : null;
}

/** The width of the gutter a host paints left of the rows (line numbers): a pointer's column less it is the row's. */
export const docGutter = (doc: RenderedDoc | null): number => (doc as (RenderedDoc & { gutter?: number }) | null)?.gutter ?? 0;

const plainRow = (doc: RenderedDoc, row: number): string => stripSgr(doc.rows[row] ?? '');

/** The cells where each character of `plain` starts, and its width at the end: the places a caret stops. */
function stops(plain: string): number[] {
  const at = [0];
  let col = 0;
  for (let i = 0; i < plain.length;) {
    const end = graphemeEnd(plain, i);
    col += displayWidth(plain.slice(i, end));
    at.push(col);
    i = end;
  }
  return at;
}

/** The caret under the pointer at body row `row` (counted from the tab's scroll) and cell `col` of the row's text. Below
 *  the document's last row it is that row's end. */
export function caretAt(doc: RenderedDoc, row: number, col: number): DocsCaret {
  const last = Math.max(0, doc.rows.length - 1);
  if (row > last) return { row: last, col: displayWidth(plainRow(doc, last)) };
  return { row: Math.max(0, row), col: Math.max(0, col) };
}

/** A caret moved one character left or right (to the end of the row before, or the start of the next) or one row up or
 *  down, on a stop of its row. */
export function moveCaret(doc: RenderedDoc, c: DocsCaret, key: 'left' | 'right' | 'up' | 'down'): DocsCaret {
  const rows = doc.rows.length;
  const at = stops(plainRow(doc, c.row));
  const width = at[at.length - 1];
  const col = Math.min(c.col, width);
  if (key === 'left') {
    if (col > 0) return { row: c.row, col: [...at].reverse().find((x) => x < col) ?? 0 };
    return c.row > 0 ? { row: c.row - 1, col: displayWidth(plainRow(doc, c.row - 1)) } : { row: 0, col: 0 };
  }
  if (key === 'right') {
    if (col < width) return { row: c.row, col: at.find((x) => x > col) ?? width };
    return c.row + 1 < rows ? { row: c.row + 1, col: 0 } : { row: c.row, col: width };
  }
  const row = c.row + (key === 'up' ? -1 : 1);
  if (row < 0) return { row: 0, col: 0 };
  if (row >= rows) return { row: c.row, col: width };
  const next = stops(plainRow(doc, row));
  return { row, col: [...next].reverse().find((x) => x <= c.col) ?? 0 };
}

/** The index in `text` of the character at cell `cell`: for a selection's start, the first character any of whose cells
 *  is at or past it; for its end, the first that starts at or past it. */
function indexAt(text: string, cell: number, side: 'start' | 'end'): number {
  let col = 0;
  for (let i = 0; i < text.length;) {
    const end = graphemeEnd(text, i);
    const w = displayWidth(text.slice(i, end));
    if (side === 'start' ? col + w > cell : col >= cell) return i;
    col += w;
    i = end;
  }
  return text.length;
}

/** The cells [from, to) of a plain row, whole characters: any of whose cells is in the range. */
function sliceCells(plain: string, from: number, to: number): string {
  return plain.slice(indexAt(plain, from, 'start'), indexAt(plain, to, 'end'));
}

/** A kitty image placeholder (U+10EEEE and the marks that place it) is a picture's cell, not text. */
const PLACEHOLDER = /\u{10EEEE}\p{M}*/gu;

/** The rows' text as shown: each row from its first selected cell to its last, its padding left off. */
function rowsText(doc: RenderedDoc, start: DocsCaret, end: DocsCaret): string {
  const out: string[] = [];
  for (let r = start.row; r <= end.row; r++) {
    const plain = plainRow(doc, r);
    out.push(sliceCells(plain, r === start.row ? start.col : 0, r === end.row ? end.col : Infinity).replace(PLACEHOLDER, '').trimEnd());
  }
  return out.join('\n');
}

/** A source line as a copy takes it: its terminal sequences and controls removed, as the pane draws it, but its tabs
 *  kept, with a map from the drawn line's offsets (tabs expanded, docs-content.ts cleanLine) to its own. A line whose
 *  tabs did not come out as cleanLine expands them (a colour code before a tab) is copied as drawn. */
function copyLine(raw: string, shown: string): { text: string; at(offset: number): number } {
  const same = { text: shown, at: (offset: number) => offset };
  if (!raw.includes('\t')) return same;
  const text = raw.split('\t').map((part) => cleanLine(part)).join('\t');
  const cut: number[] = [];
  let drawn = '';
  for (const ch of text) {
    for (let k = 0; k < ch.length; k++) cut.push(drawn.length);
    drawn += ch === '\t' ? ' '.repeat(4 - (drawn.length % 4)) : ch;
  }
  if (drawn !== shown) return same;
  return { text, at: (offset) => { const i = cut.findIndex((c) => c >= offset); return i < 0 ? text.length : i; } };
}

/** Markup the renderer drew as style or left out: punctuation and symbols (`**`, a backtick, `#`, a list's `-`). */
const MARKUP = /[\p{P}\p{S}]/u;

/** One character of a row's text, at cell `cell` (`w` wide), and where it came from in its source line: `at` the same
 *  character, `end` after it, `from` where the markup before it starts. A character the source does not hold there (a
 *  bullet, a quote's bar) is drawn at `from` and takes nothing. */
interface Mark { cell: number; w: number; from: number; at: number; end: number }

/**
 * Where a row's text came from in its source line (`line`, as drawn: tabs expanded), reading on from `pos`. Each
 * character is the same character there, after any markup (punctuation, symbols, spaces: a wrap drops a space) or a
 * link's `](target)`; one that is not is a decoration. `ok` when most of the row's characters were found: a table's,
 * a diagram's or math's drawing is not its source.
 */
function align(content: string, line: string, pos: number): { marks: Mark[]; pos: number; ok: boolean } {
  const marks: Mark[] = [];
  let cell = 0, letters = 0, found = 0;
  for (let i = 0; i < content.length;) {
    const stop = graphemeEnd(content, i);
    const g = content.slice(i, stop);
    const w = displayWidth(g);
    let q = pos, at = -1;
    for (let skipped = 0; q <= line.length && skipped < 32; skipped++) {
      if (line.startsWith(g, q)) { at = q; break; }
      const close = line.startsWith('](', q) ? line.indexOf(')', q + 2) : -1;
      if (close >= 0) q = close + 1;
      else if (q < line.length && (MARKUP.test(line[q]) || /\s/.test(line[q]))) q++;
      else break;
    }
    const text = !!g.trim();
    if (text) letters++;
    if (at >= 0) {
      if (text) found++;
      marks.push({ cell, w, from: pos, at, end: at + g.length });
      pos = at + g.length;
    } else marks.push({ cell, w, from: pos, at: pos, end: pos });
    cell += w;
    i = stop;
  }
  return { marks, pos, ok: found * 2 >= letters };
}

/** Past `at`, the markup that closes what came before it (a `**`, a backtick, a link's `](target)`), up to a space. */
function closing(line: string, at: number, limit: number): number {
  while (at < limit) {
    const close = line.startsWith('](', at) ? line.indexOf(')', at + 2) : -1;
    if (close >= 0 && close < limit) at = close + 1;
    else if (MARKUP.test(line[at])) at++;
    else break;
  }
  return at;
}

/**
 * The source text from caret `start` to caret `end`. Each caret is placed in its source line by aligning its row's
 * text, and the rows of that line before it, with the line (`align`): a start takes the markup that opens the text after
 * it, an end the markup that closes the text before it, so a selected **word** copies with its stars. A start at or
 * before its line's text on the line's first row takes the line from its start (a heading's `#`, a list's `-`), and an
 * end at or past the text of its line's last row takes it to its end. A caret on a row that does not align (a table, a
 * diagram) takes its whole line.
 */
function sourceText(doc: RenderedDoc, start: DocsCaret, end: DocsCaret): string {
  const raws = doc.text!.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
  const { src, rows } = doc;
  const shown = new Map<number, string>();
  const drawn = (i: number): string => {
    let s = shown.get(i);
    if (s === undefined) shown.set(i, s = cleanLine(raws[i] ?? ''));
    return s;
  };
  /** The source line a row belongs to: the last whose first row is at or before it. */
  const lineOf = (row: number): number => {
    let lo = 0, hi = src.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (src[mid] <= row) lo = mid; else hi = mid - 1;
    }
    return lo;
  };
  const place = (c: DocsCaret, side: 'start' | 'end'): { line: number; offset: number } => {
    if (c.row >= rows.length) return { line: raws.length - 1, offset: drawn(raws.length - 1).length };
    const line = lineOf(c.row);
    const text = drawn(line);
    const first = src[line];
    let next = line + 1;
    while (next < src.length && src[next] <= first) next++;
    // The line's last row with text: blank rows after it (the space after a paragraph or a table) draw none of it.
    let last = (next < src.length ? src[next] : rows.length) - 1;
    while (last > first && !plainRow(doc, last).trim()) last--;
    let pos = 0, pre = 0;
    let row: ReturnType<typeof align> = { marks: [], pos: 0, ok: true };
    for (let r = first; r <= c.row; r++) {
      const plain = plainRow(doc, r);
      // A continuation row's prefix (a list's hanging indent, a quote's bar) is not part of its line's text.
      const indent = r === first ? 0 : Math.min(plain.length, doc.indents?.[r] ?? 0);
      pre = displayWidth(plain.slice(0, indent));
      row = align(plain.slice(indent), text, pos);
      pos = row.pos;
    }
    // A blank row (the space after a paragraph) is after its line's text.
    if (!plainRow(doc, c.row).trim()) return { line, offset: text.length };
    if (!row.ok) return { line, offset: side === 'start' ? 0 : text.length };
    const cell = c.col - pre;
    const { marks } = row;
    if (cell <= 0 && c.row === first) return { line, offset: 0 };
    if (side === 'start') {
      const k = marks.findIndex((m) => cell < m.cell + m.w);
      if (k < 0) return { line, offset: c.row === last ? text.length : row.pos };
      let at = marks[k].at;
      while (at > marks[k].from && MARKUP.test(text[at - 1])) at--;
      return { line, offset: at };
    }
    const k = marks.findIndex((m) => m.cell >= cell);
    if (k < 0) return { line, offset: c.row === last ? text.length : closing(text, row.pos, text.length) };
    return { line, offset: k ? closing(text, marks[k - 1].end, marks[k].at) : marks[0].from };
  };
  let a = place(start, 'start');
  const b = place(end, 'end');
  // A start after its line's text begins at the next line, without the line break.
  if (a.line < b.line && a.offset >= drawn(a.line).length) a = { line: a.line + 1, offset: 0 };
  if (a.line > b.line || (a.line === b.line && a.offset >= b.offset)) return '';
  const out: string[] = [];
  for (let i = a.line; i <= b.line; i++) {
    const line = copyLine(raws[i] ?? '', drawn(i));
    out.push(line.text.slice(i === a.line ? line.at(a.offset) : 0, i === b.line ? line.at(b.offset) : line.text.length));
  }
  return out.join('\n');
}

/** What a selection copies (see the top of this file); '' when it holds no text. */
export function selectionText(doc: RenderedDoc, s: DocsSelection): string {
  const { start, end } = selectionEnds(s);
  return doc.text !== undefined && doc.src.length ? sourceText(doc, start, end) : rowsText(doc, start, end);
}

/** What the status line says a copy took: `copied 12 lines` (`copied 1 line` with its line break), or within a line
 *  `copied 5 chars`. */
export function copiedWhat(text: string): string {
  const lines = text.replace(/\n$/, '').split('\n').length;
  if (lines > 1 || text.endsWith('\n')) return `copied ${lines} ${lines === 1 ? 'line' : 'lines'}`;
  return `copied ${charCount(text)}`;
}
