/**
 * Markdown in the docs pane. markdown-it parses CommonMark with GFM tables, strikethrough and autolinks, task
 * lists and footnotes. Its block tokens keep their source lines. The writer is a port of Codex's
 * (codex-rs/tui/src/markdown_render.rs, its markdown_render/ modules and table_detect.rs, Apache-2.0).
 * Each source line of a paragraph starts a row and wraps at word boundaries. Lists number and indent as Codex
 * does and leave a blank row after an item of several rows. Task items show ☐ and ☑ and tables fit the width.
 * The pane drops heading marks, draws dim quote bars, styles basic inline HTML and puts web and file destinations
 * on their labels. Mermaid flowcharts, math and images are handled inside the writer (doc-mermaid.ts,
 * doc-math.ts, doc-images.ts).
 *
 * Rows carry their source line (`src`), the unwrapped text of each line for find (`logicalRows`, `indents`) and the
 * links on them (`links`, drawn as OSC 8 hyperlinks by docs-view.ts): every row holds SGR colour only.
 */
import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import MarkdownIt = require('markdown-it');
import { displayWidth } from './textwidth';
import { blockStateAfter, highlightShell, highlightSource } from './syntax';
import { diffLineSgr } from './docs-diff';
import { hueParams, type ColorDepth, type InkKey } from './glyphs';
import { displayMath, displayOpener, inlineMath, type MathSpan } from './doc-math';
import { mermaidLayout, type MermaidFailure } from './doc-mermaid';
import { IMAGE_MAX_ROWS, imageBlock, type DocImage, type ImageCaps } from './doc-images';

// The plugin ships without types; it adds footnote_def, footnote_ref and footnote_tail.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const footnote = require('markdown-it-footnote') as (md: MarkdownIt.MarkdownIt) => void;

type Token = MarkdownIt.Token;

/** A link on a row: display columns `from`..`to` open `url`. */
export interface DocLink { from: number; to: number; url: string }

export interface MarkdownRender {
  rows: string[];
  src: number[];
  logicalRows: string[];
  indents: number[];
  links: Map<number, DocLink[]>;
  images: DocImage[];
}

// --- styles -----------------------------------------------------------------------------------------------------------

interface Style { fg?: string; bold?: boolean; dim?: boolean; italic?: boolean; underline?: boolean; strike?: boolean; script?: 'sub' | 'sup' }
interface Run { text: string; style: Style; link?: string; image?: number }

const patch = (a: Style, b: Style | undefined): Style => (b ? { ...a, ...b } : a);
const HEADING: Style[] = [{ bold: true, underline: true }, { bold: true }, { bold: true, italic: true }, { italic: true }, { italic: true }, { italic: true }];
const CODE: Style = { fg: 'code' };
const LINK: Style = { fg: 'link', underline: true };
const ORDERED: Style = { fg: 'ordered' };
/** The roles' hues, from OAK's palette in the theme in force (glyphs.ts): code amber, links and list numbers coral. A
 *  style's other `fg` is an SGR parameter as written (the syntax highlighter's). */
const ROLE: Record<string, InkKey> = { code: 'pending', link: 'accent', ordered: 'accent' };
const HEADER: Style = { bold: true };
const DIM: Style = { dim: true };
const PLAIN: Style = {};

function sgr(s: Style, depth: ColorDepth | string): string {
  const c: string[] = [];
  if (s.bold) c.push('1');
  if (s.dim) c.push('2');
  if (s.italic) c.push('3');
  if (s.underline) c.push('4');
  if (s.strike) c.push('9');
  if (s.fg) c.push(ROLE[s.fg] ? hueParams(ROLE[s.fg], depth) : s.fg);
  return c.length ? `\x1b[${c.join(';')}m` : '';
}

/** Coloured text (the syntax highlighter's, a diagram's, an image's placeholders) as runs. */
function sgrRuns(s: string, base: Style = PLAIN): Run[] {
  const out: Run[] = [];
  let style: Style = { ...base };
  let at = 0;
  for (const m of s.matchAll(/\x1b\[([0-9;]*)m/g)) {
    if (m.index > at) out.push({ text: s.slice(at, m.index), style });
    at = m.index + m[0].length;
    const p = m[1];
    if (p === '' || p === '0') style = { ...base };
    else if (p === '39') style = { ...style, fg: base.fg };
    else if (p === '22') style = { ...style, bold: false, dim: false };
    else if (p === '2') style = { ...style, dim: true };
    else if (p === '1') style = { ...style, bold: true };
    else style = { ...style, fg: p };
  }
  if (at < s.length) out.push({ text: s.slice(at), style });
  return out;
}

const plainOf = (runs: Run[]): string => runs.map((r) => r.text).join('');

/** Display columns: ASCII is its length, anything else is measured. */
function widthOf(s: string): number {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c >= 0x7f) return displayWidth(s);
  }
  return s.length;
}
const runsWidth = (runs: Run[]): number => runs.reduce((w, r) => w + widthOf(r.text), 0);
const space = (n: number): Run => ({ text: ' '.repeat(n), style: PLAIN });

// --- wrapping ---------------------------------------------------------------------------------------------------------

/**
 * How a line wraps: `prose` keeps a line's URLs whole (Codex's adaptive wrap), `cell` may break anywhere a word may
 * (a table cell, Codex's word_wrap_line), `code` breaks at spaces only.
 */
type WrapMode = 'prose' | 'cell' | 'code';
const URL_LIKE = /[a-z][a-z0-9+.-]*:\/\/\S|(?:^|[\s(<[])www\.\S/i;
const ALNUM = /[\p{L}\p{N}]/u;
const LETTER = /\p{L}/u;
/** Han, kana and Hangul: a row may end between two of them (Unicode line breaking's ID class), but not before a mark,
 *  small kana or closing punctuation that cannot start a row. */
const IDEOGRAPHIC = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const NONSTARTER = /[、。，．・：；！？）］｝」』】〉》〕〗〙〛ーｰﾞﾟ゛゜ぁぃぅぇぉっゃゅょゎァィゥェォッャュョヮヵヶ々｡､]/u;
const OPENER = /[（［｛「『【〈《〔〖〘〚｢]/u;

/**
 * Runs wrapped first-fit to `first` columns, then `rest`, as Codex's textwrap does: words end at spaces, a word may
 * also end after a hyphen between letters or digits and after a `/` before a letter, the spaces at a break are
 * dropped, and a word wider than the row is broken between characters.
 */
export function wrapRuns(runs: Run[], first: number, rest: number, mode: WrapMode): Run[][] {
  const text = plainOf(runs);
  if (!text) return [[]];
  first = Math.max(1, first);
  rest = Math.max(1, rest);
  // Text that fits as it is stays one row (most lines and cells).
  if (!text.endsWith(' ') && widthOf(text) <= first) return [runs.filter((r) => r.text)];
  const n = text.length;
  // Fragments: [start, end) of text, the spaces after them running to `ws`.
  const frags: { s: number; e: number; ws: number }[] = [];
  const split = mode !== 'code' && !(mode === 'prose' && URL_LIKE.test(text));
  const wide = split && /[^\x00-\u2e7f]/.test(text);
  for (let i = 0; i < n;) {
    let j = i;
    if (i === 0) while (j < n && text[j] === ' ') j++;
    while (j < n && text[j] !== ' ') j++;
    let k = j;
    while (k < n && text[k] === ' ') k++;
    let s = i;
    if (split) {
      for (let p = i + 1; p < j; p++) {
        const ch = text[p - 1];
        if ((ch === '-' && ALNUM.test(text[p - 2] ?? '') && ALNUM.test(text[p])) || (ch === '/' && p - 1 > i && LETTER.test(text[p]))
          || (wide && ideographicBreak(text, p))) {
          frags.push({ s, e: p, ws: p });
          s = p;
        }
      }
    }
    frags.push({ s, e: j, ws: k });
    i = k;
  }
  const rows: [number, number][] = [];
  let rs = -1, re = 0, w = 0, cap = first, gap = 0;
  for (const f of frags) {
    const fw = widthOf(text.slice(f.s, f.e));
    if (rs >= 0 && w + gap + fw <= cap) { w += gap + fw; re = f.e; }
    else {
      if (rs >= 0) { rows.push([rs, re]); cap = rest; }
      if (fw > cap) {
        // Break between characters: a combining mark stays with its base.
        let a = f.s, cw = 0;
        for (let p = f.s; p < f.e;) {
          const cp = text.codePointAt(p)!;
          const len = cp > 0xffff ? 2 : 1;
          const chw = widthOf(text.slice(p, p + len));
          if (chw > 0 && cw + chw > cap && p > a) { rows.push([a, p]); cap = rest; a = p; cw = 0; }
          cw += chw;
          p += len;
        }
        rs = a; re = f.e; w = cw;
      } else { rs = f.s; re = f.e; w = fw; }
    }
    gap = f.ws - f.e;
  }
  if (rs >= 0) rows.push([rs, re]);
  // The rows as runs, sliced from the source runs.
  const out: Run[][] = [];
  let ri = 0, base = 0;
  for (const [a, b] of rows) {
    while (ri < runs.length && base + runs[ri].text.length <= a) { base += runs[ri].text.length; ri++; }
    const row: Run[] = [];
    let at = base;
    for (let k = ri; k < runs.length && at < b; k++) {
      const r = runs[k];
      const from = Math.max(a, at) - at, to = Math.min(b, at + r.text.length) - at;
      if (to > from) row.push({ ...r, text: r.text.slice(from, to) });
      at += r.text.length;
    }
    out.push(row);
  }
  return out;
}

/** Whether a row may end before `text[p]`: beside a Han, kana or Hangul character, never inside a pair or before a nonstarter. */
function ideographicBreak(text: string, p: number): boolean {
  const c = text.charCodeAt(p);
  if (c >= 0xdc00 && c <= 0xdfff) return false;
  const prevAt = p >= 2 && text.charCodeAt(p - 1) >= 0xdc00 && text.charCodeAt(p - 1) <= 0xdfff ? p - 2 : p - 1;
  const prev = String.fromCodePoint(text.codePointAt(prevAt)!);
  const next = String.fromCodePoint(text.codePointAt(p)!);
  if (NONSTARTER.test(next) || OPENER.test(prev) || displayWidth(next) === 0) return false;
  return IDEOGRAPHIC.test(prev) || IDEOGRAPHIC.test(next) || NONSTARTER.test(prev);
}

// --- the parser -------------------------------------------------------------------------------------------------------

let parser: MarkdownIt.MarkdownIt | undefined;

/** markdown-it with GFM's extensions, footnotes kept where they are written, and math read before escapes. */
function markdown(): MarkdownIt.MarkdownIt {
  if (parser) return parser;
  const md = new MarkdownIt({ html: true, linkify: true });
  md.use(footnote);
  md.core.ruler.disable('footnote_tail');
  md.inline.ruler.disable('footnote_inline');
  md.linkify.set({ fuzzyLink: false, fuzzyEmail: false });
  // Links are shown, not followed; a file: link opens in the pane.
  md.validateLink = (url: string): boolean => !/^(vbscript|javascript|data):/i.test(url.trim());
  md.block.ruler.before('fence', 'math_display', mathBlock, { alt: ['paragraph', 'reference', 'blockquote', 'list'] });
  md.inline.ruler.before('escape', 'math_inline', mathInline);
  return (parser = md);
}

/**
 * Display math (`$$…$$`, `\[…\]`) as a block: a formula that renders, or one of several lines that does not (kept as
 * written, as Codex restores it). A one-line formula with text after its closer is prose.
 */
function mathBlock(state: MarkdownIt.StateBlock, startLine: number, endLine: number, silent: boolean): boolean {
  if (state.sCount[startLine] - state.blkIndent >= 4) return false;
  const line = (l: number): string => state.src.slice(state.bMarks[l] + state.tShift[l], state.eMarks[l]);
  if (!displayOpener(line(startLine))) return false;
  const lines: string[] = [];
  for (let l = startLine, size = 0; l < endLine && size <= 4200; l++) {
    if (l > startLine && state.sCount[l] < state.blkIndent && !state.isEmpty(l)) break;
    const s = line(l);
    lines.push(s);
    size += s.length + 1;
  }
  const m = displayMath(lines, 0, Infinity);
  if (m && !m.rows && m.used === 1) return false;
  // No closer: an opener alone at the start of its source line stays as written (Codex leaves an unclosed display raw);
  // what follows is markdown. After a list marker or `>` it is prose, as in Codex.
  const at = state.bMarks[startLine] + state.tShift[startLine];
  if (!m && state.src.slice(state.src.lastIndexOf('\n', at - 1) + 1, at).trim()) return false;
  const used = m?.used ?? 1;
  if (silent) return true;
  const before = state.tokens[state.tokens.length - 1];
  const token = state.push('math_block', '', 0);
  token.map = [startLine, startLine + used];
  token.content = lines.slice(0, used).join('\n');
  token.meta = { glued: before?.type === 'paragraph_close' && startLine > 0 && !state.isEmpty(startLine - 1), rendered: !!m?.rows };
  state.line = startLine + used;
  return true;
}

/** `$…$` and `\(…\)` in a paragraph's line, found once per inline block (doc-math's rule, Codex's). */
function mathInline(state: MarkdownIt.StateInline, silent: boolean): boolean {
  const c = state.src.charCodeAt(state.pos);
  if (c !== 0x24 && c !== 0x5c) return false;
  const env = state.env as { math?: Map<string, Map<number, MathSpan>> };
  const cache = (env.math ??= new Map());
  let spans = cache.get(state.src);
  if (!spans) {
    spans = new Map();
    let at = 0;
    for (const text of state.src.split('\n')) {
      const protect: [number, number][] = [...text.matchAll(/`+[^`]*`+|\]\([^)]*\)|<(?:[a-z][a-z0-9+.-]{1,31}:|\/?[a-z][a-z0-9-]*[\s/>])[^<>]*>/gi)].map((m) => [m.index, m.index + m[0].length]);
      for (const s of inlineMath(text, protect, true)) spans.set(at + s.start, { ...s, start: at + s.start, end: at + s.end });
      at += text.length + 1;
    }
    cache.set(state.src, spans);
  }
  const span = spans.get(state.pos);
  if (!span || span.end > state.posMax) return false;
  if (!silent) state.push('math_inline', '', 0).content = span.text;
  state.pos = span.end;
  return true;
}

// markdown-it has already recognised a complete inline tag. Pair only properly nested tags within the
// same Markdown span so a stray closing tag can never pop the surrounding emphasis or heading.
const HTML_STYLE: Record<string, Style> = {
  b: { bold: true }, strong: { bold: true }, i: { italic: true }, em: { italic: true }, u: { underline: true },
  s: { strike: true }, del: { strike: true }, code: CODE, kbd: CODE, sub: { script: 'sub' }, sup: { script: 'sup' },
};

function inlineTags(tokens: Token[]): Map<Token, Style | string | null> {
  const pairs = new Map<Token, Style | string | null>();
  const stack: { token: Token; name: string; value: Style | string }[] = [];
  let anchor = false;
  let inLink = false;
  for (const token of tokens) {
    if (token.type === 'link_open') inLink = true;
    if (token.type === 'link_close') inLink = false;
    if ((token.nesting < 0 && stack.length && stack[stack.length - 1].token.level > token.level) || (anchor && inLink)) {
      stack.length = 0;
      anchor = false;
    }
    if (token.type !== 'html_inline') continue;
    const tag = /^<(\/?)([a-z]+)(?=[\s/>])/i.exec(token.content);
    if (!tag) continue;
    const name = tag[2].toLowerCase();
    if (name !== 'a' && !Object.hasOwn(HTML_STYLE, name)) continue;
    if (tag[1]) {
      const open = stack.pop();
      if (!open || open.name !== name || open.token.level !== token.level) {
        stack.length = 0;
        anchor = false;
        continue;
      }
      pairs.set(open.token, open.value);
      pairs.set(token, null);
      if (name === 'a') anchor = false;
    } else if (!token.content.endsWith('/>')) {
      if (name !== 'a') stack.push({ token, name, value: HTML_STYLE[name] });
      else {
        // Skip quoted values whole so a title containing "href=" cannot supply the target.
        const attrs = token.content.matchAll(/\s([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g);
        const href = Array.from(attrs).find((m) => m[1].toLowerCase() === 'href');
        if (!href || inLink || anchor) continue;
        const md = markdown();
        const url = md.normalizeLink(md.utils.unescapeAll(href[2] ?? href[3] ?? href[4]));
        if (!url || !md.validateLink(url)) continue;
        stack.push({ token, name, value: url });
        anchor = true;
      }
    }
  }
  return pairs;
}

// Terminals have no portable baseline shift. Keep characters without a Unicode equivalent intact.
const SCRIPTS = {
  sub: ['0123456789+-=()aehijklmnoprstuvx', '₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ'],
  sup: ['0123456789+-=()abcdefghijklmnoprstuvwxyz', '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ᵃᵇᶜᵈᵉᶠᵍʰⁱʲᵏˡᵐⁿᵒᵖʳˢᵗᵘᵛʷˣʸᶻ'],
};

// --- links ------------------------------------------------------------------------------------------------------------

const WEB = /^https?:\/\/[^\s/?#]+/i;
const LOCATION = /(?::(\d+)(?:-(\d+)|:(\d+))?|#L(\d+)(?:-L(\d+))?)$/;

/**
 * A link to a local file as a `file://` URL the pane opens, with its line suffix (`:12`, `:12-14`, `:12:3`, `#L12`,
 * `#L12-L14`): relative paths read from the document's folder. Null for anything else, as Codex's sidebar_file_link:
 * a URL, a query, a `#` that is not a line, a home-relative or directory path.
 */
function fileLink(href: string, doc: string | undefined): { url: string; range: boolean } | null {
  if (href.length > 8192 || href.includes('?')) return null;
  let target = href;
  if (/^file:/i.test(href)) {
    const m = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(href);
    if (!m) return null;
    target = m[1];
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//') || href.startsWith('~')) return null;
  const loc = LOCATION.exec(target);
  const suffix = loc ? loc[0] : '';
  let file = target.slice(0, target.length - suffix.length);
  if (!suffix && file.includes('#')) return null;
  try { file = decodeURIComponent(file); } catch { /* as written */ }
  if (!file || file.endsWith('/') || /\p{Cc}/u.test(file)) return null;
  const abs = path.isAbsolute(file) ? file : path.resolve(doc ? path.dirname(doc) : process.cwd(), file);
  return { url: pathToFileURL(abs).href + suffix, range: !!(loc && (loc[2] || loc[5])) };
}

const LOCAL_PATH = /^(?:file:\/\/|\/|~\/|\.\/|\.\.\/)/;

/** The file and lines a `file://` link from fileLink names, for a click in the pane; null for any other link. */
export function linkLocation(url: string): { file: string; line?: number; endLine?: number; col?: number } | null {
  if (!/^file:\/\//i.test(url)) return null;
  const loc = LOCATION.exec(url);
  let file: string;
  try { file = fileURLToPath(loc ? url.slice(0, -loc[0].length) : url); } catch { return null; }
  if (!loc) return { file };
  const line = Number(loc[1] ?? loc[4]);
  const end = loc[2] ?? loc[5];
  return { file, line, ...(end ? { endLine: Math.max(line, Number(end)) } : {}), ...(loc[3] ? { col: Number(loc[3]) } : {}) };
}

/**
 * File citations with a line range in prose (`src/a.ts:10-20`, `guide.md#L3-L5`), as Codex's bare_file_ranges finds
 * them: a whole word, ending in a digit, with a path that has a dot or a slash.
 */
function citations(text: string, doc: string | undefined): { start: number; end: number; url: string }[] {
  if (!/\d/.test(text) || !/[:#]/.test(text)) return [];
  const out: { start: number; end: number; url: string }[] = [];
  for (const m of text.matchAll(/\S+/g)) {
    let token = m[0].replace(/[)\]>"'.,;:!?]+$/, '');
    if (!/\d$/.test(token) || !/[-–]/.test(token) || !/[:#]/.test(token)) continue;
    let start = m.index;
    const lead = /^[([<"']+/.exec(token)?.[0].length ?? 0;
    token = token.slice(lead);
    start += lead;
    if (token.includes('://') || !/[./\\]/.test(token.replace(LOCATION, ''))) continue;
    const link = fileLink(token, doc);
    if (link?.range) out.push({ start, end: start + token.length, url: link.url });
  }
  return out;
}

// --- the writer -------------------------------------------------------------------------------------------------------

type Align = 'left' | 'center' | 'right' | null;
interface Cell { lines: Run[][] }
interface BodyRow { cells: Cell[]; pipes: boolean; single: boolean; tag: number }
interface TableState { align: Align[]; header: Cell[] | null; rows: BodyRow[]; row: Cell[] | null; cell: Cell | null; head: boolean; headTag: number; rowTag: number; pipes: boolean; single: boolean }
interface Ctx { prefix: Run[]; marker: Run[] | null; isList: boolean; quote: boolean }
interface PendingImage { rows: Run[][] | null; text: string }
interface Line { runs: Run[]; initial: Run[]; subsequent: Run[]; style: Style; code: boolean; tag: number; images: PendingImage[] }
interface LinkState { kind: 'web' | 'bare' | 'file' | 'path' | 'other' | 'none'; display: string; url?: string; visible: boolean; at: number; line: Line | null }

export interface MarkdownOptions { depth: ColorDepth | string; file?: string; images?: ImageCaps | null }

const TABLE_GAP = 2;
const TABLE_PAD = 1;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'shell', 'console', 'shellsession', 'fish', 'ksh']);
const UNHIGHLIGHTED = new Set(['', 'text', 'txt', 'plain', 'plaintext', 'md', 'markdown', 'log', 'output', 'mermaid']);
/** Fences drawn as a patch, line by line in the diff tab's colours (docs-diff.ts). */
const DIFFS = new Set(['diff', 'patch']);
const MERMAID_NOTICE: Record<MermaidFailure, string> = {
  unsupported: 'This Mermaid diagram uses features the pane does not draw.',
  wide: 'This Mermaid diagram does not fit the pane’s width.',
  limit: 'This Mermaid diagram exceeds the pane’s size limits.',
};
const MERMAID_TOP_DOWN = 'This Mermaid diagram is drawn top to bottom because it does not fit the pane’s width from left to right.';

class Writer {
  private readonly rows: string[] = [];
  private readonly tags: number[] = [];
  private readonly indents: number[] = [];
  private readonly groups: { row: number; text: string }[] = [];
  private readonly links = new Map<number, DocLink[]>();
  readonly images: DocImage[] = [];
  private styles: Style[] = [];
  private indent: Ctx[] = [];
  private lists: (number | null)[] = [];
  private listBlank: boolean[] = [];
  private itemStart: number[] = [];
  private link: LinkState | null = null;
  private needsNewline = false;
  private pendingMarker = false;
  private inCode = false;
  private glue = false;
  private cur: Line | null = null;
  private table: TableState | null = null;
  private line = 0;
  private lineEnd = 1;
  private readonly none: boolean;

  constructor(private readonly width: number, private readonly lines: string[], private readonly o: MarkdownOptions,
    private readonly env: { footnotes?: { refs?: Record<string, number> } }) {
    this.none = o.depth === 'none';
  }

  // --- output

  private emit(runs: Run[], base: Style, tag: number, indent: number, group: string | null, depth = 0): void {
    if (depth === 0 && runsWidth(runs) > this.width) {
      // Nothing is drawn past the pane's edge: a row that does not fit (a deep prefix) breaks between characters.
      wrapRuns(runs, this.width, this.width, 'code').forEach((part, k) => this.emit(part, base, tag, k ? 0 : indent, k ? null : group, 1));
      return;
    }
    const row = this.rows.length;
    if (group !== null) this.groups.push({ row, text: group });
    let s = '';
    let open = '';
    let col = 0;
    const links: DocLink[] = [];
    for (const r of runs) {
      if (!r.text) continue;
      const w = widthOf(r.text);
      if (r.link && w) {
        const last = links[links.length - 1];
        if (last && last.url === r.link && last.to === col) last.to += w;
        else links.push({ from: col, to: col + w, url: r.link });
      }
      const code = this.none ? '' : sgr(patch(base, r.style), this.o.depth);
      if (code !== open) {
        if (open) s += '\x1b[0m';
        s += code;
        open = code;
      }
      s += r.text;
      col += w;
    }
    if (open) s += '\x1b[0m';
    this.rows.push(s);
    this.tags.push(tag);
    this.indents.push(indent);
    if (links.length) this.links.set(row, links);
  }

  private blankRow(): void { this.emit([], PLAIN, -1, 0, null); }

  /** Rows laid out already (a table, a diagram, an image), after the containers' prefix. */
  private pushPrewrapped(runs: Run[], style: Style, tag: number, pending: boolean): void {
    this.flush();
    const base = this.quoteActive() ? patch(DIM, style) : style;
    const prefix = this.fitPrefix(this.prefixRuns(pending));
    const all = [...prefix, ...runs];
    this.emit(all, base, tag, 0, plainOf(all));
  }

  /** Keep quote bars on narrow rows while leaving room for a wide character. */
  private fitPrefix(prefix: Run[]): Run[] {
    const room = this.width - (this.quoteActive() ? 2 : Math.min(8, this.width));
    if (runsWidth(prefix) <= room) return prefix;
    return wrapRuns(prefix, room || 1, room || 1, 'code')[0] ?? [];
  }

  private flush(): void {
    const line = this.cur;
    if (!line) return;
    this.cur = null;
    const initial = this.fitPrefix(line.initial);
    let subsequent = this.fitPrefix(line.subsequent);
    // A wrapped code line keeps its own indentation on the rows it wraps onto, while that leaves room for its text.
    const lead = line.code ? displayWidth(/^\s*/.exec(plainOf(line.runs))![0]) : 0;
    if (lead && this.width - runsWidth(subsequent) - lead >= 16) subsequent = [...subsequent, space(lead)];
    const blank = !line.code && line.runs.every((r) => !r.text);
    const tag = blank ? -1 : line.tag;
    const onlyImages = line.images.length > 0 && line.runs.every((r) => r.image !== undefined || !r.text.trim());
    if (!onlyImages) {
      const rows = wrapRuns(line.runs, this.width - runsWidth(initial), this.width - runsWidth(subsequent), line.code ? 'code' : 'prose');
      const indent = plainOf(subsequent).length;
      rows.forEach((row, k) => this.emit([...(k ? subsequent : initial), ...row], line.style, tag, k ? indent : 0, k ? null : plainOf(initial) + plainOf(line.runs)));
    }
    let firstRow = onlyImages;
    for (const image of line.images) {
      if (image.rows) {
        for (const row of image.rows) {
          const all = [...(firstRow ? initial : subsequent), ...row];
          this.emit(all, line.style, line.tag, 0, plainOf(all));
          firstRow = false;
        }
      } else if (onlyImages) {
        const prefix = firstRow ? initial : subsequent;
        const text = [{ text: image.text, style: PLAIN }];
        wrapRuns(text, this.width - runsWidth(prefix), this.width - runsWidth(subsequent), 'prose').forEach((row, k) =>
          this.emit([...(k ? subsequent : prefix), ...row], line.style, line.tag, k ? plainOf(subsequent).length : 0, k ? null : plainOf(prefix) + image.text));
        firstRow = false;
      }
    }
  }

  // --- Codex's line model

  private quoteActive(): boolean { return this.indent.some((c) => c.quote); }

  private prefixRuns(pending: boolean): Run[] {
    const out: Run[] = [];
    let lastMarker = -1;
    if (pending) for (let i = this.indent.length - 1; i >= 0; i--) if (this.indent[i].marker) { lastMarker = i; break; }
    let lastList = -1;
    for (let i = this.indent.length - 1; i >= 0; i--) if (this.indent[i].isList) { lastList = i; break; }
    this.indent.forEach((ctx, i) => {
      if (pending) {
        if (i === lastMarker && ctx.marker) { out.push(...ctx.marker); return; }
        if (ctx.isList && lastMarker > i) return;
      } else if (ctx.isList && i !== lastList) return;
      out.push(...ctx.prefix);
    });
    return out;
  }

  private pushLine(runs: Run[] = []): void {
    this.flush();
    const pending = this.pendingMarker;
    this.cur = { runs: [...runs], initial: this.prefixRuns(pending), subsequent: this.prefixRuns(false), style: this.quoteActive() ? DIM : PLAIN, code: this.inCode, tag: this.line, images: [] };
    this.pendingMarker = false;
  }

  private pushBlankLine(): void {
    this.flush();
    if (this.indent.every((c) => c.isList)) this.blankRow();
    else { this.pushLine(); this.flush(); }
  }

  private startInline(): void {
    if ((this.pendingMarker || this.needsNewline) && !this.table?.cell) {
      this.pushLine();
      this.needsNewline = false;
    }
  }

  private style(): Style { return this.styles[this.styles.length - 1] ?? PLAIN; }

  /** A piece of inline text in the current style, into the table cell or the line. */
  private span(text: string, style: Style = this.style(), link?: string): void {
    if (style.script) {
      const [plain, raised] = SCRIPTS[style.script];
      text = text.replace(/./gu, (c) => raised[plain.indexOf(c)] ?? c);
    }
    let run: Run = { text, style, ...(link ? { link } : {}) };
    const l = this.link;
    if (l && l.kind !== 'none') {
      if (text.trim()) l.visible = true;
      if (l.kind === 'web' || l.kind === 'bare' || l.kind === 'file') run = { text, style: patch(style, LINK), link: l.url };
    }
    const cell = this.table?.cell;
    if (cell) { cell.lines[cell.lines.length - 1].push(run); return; }
    if (!this.cur) this.pushLine();
    this.cur!.runs.push(run);
  }

  /** Prose: file citations with a line range become links. */
  private prose(text: string): void {
    const found = this.link ? [] : citations(text, this.o.file);
    let at = 0;
    for (const c of found) {
      if (c.start > at) this.span(text.slice(at, c.start));
      this.span(text.slice(c.start, c.end), patch(this.style(), LINK), c.url);
      at = c.end;
    }
    if (at < text.length) this.span(text.slice(at));
  }

  private text(text: string): void {
    if (this.table?.cell) { this.prose(text); return; }
    if (this.pendingMarker) this.pushLine();
    this.pendingMarker = false;
    if (this.needsNewline) { this.pushLine(); this.needsNewline = false; }
    this.prose(text);
    this.needsNewline = false;
  }

  private html(html: string, inline: boolean, tag?: number): void {
    const cell = this.table?.cell;
    const lines = html.replace(/\n$/, '').split('\n');
    if (cell) {
      lines.forEach((l, i) => { if (i) cell.lines.push([]); this.span(l); });
      if (!inline) cell.lines.push([]);
      return;
    }
    this.pendingMarker = false;
    lines.forEach((l, i) => {
      if (tag !== undefined) this.line = tag + i;
      if (this.needsNewline) { this.pushLine(); this.needsNewline = false; }
      if (i) { if (inline) this.line++; this.pushLine(); }
      this.span(l);
    });
    this.needsNewline = !inline;
  }

  // --- blocks

  render(tokens: Token[]): void {
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.map && t.type !== 'inline') { this.line = t.map[0]; this.lineEnd = t.map[1]; }
      if (t.type !== 'paragraph_open' && t.type !== 'math_block') this.glue = false;
      switch (t.type) {
        case 'paragraph_open':
          if (this.table?.cell || t.hidden) break;
          if (this.needsNewline && !this.glue) this.pushBlankLine();
          this.glue = false;
          this.pushLine();
          this.needsNewline = false;
          break;
        case 'paragraph_close':
          if (this.table?.cell || t.hidden) break;
          this.needsNewline = true;
          this.pendingMarker = false;
          break;
        case 'heading_open': {
          if (this.needsNewline) { this.pushLine(); this.needsNewline = false; }
          const level = Number(t.tag.slice(1));
          const style = HEADING[level - 1];
          this.pushLine();
          this.styles.push(patch(this.style(), style));
          this.needsNewline = false;
          break;
        }
        case 'heading_close':
          this.needsNewline = true;
          this.styles.pop();
          break;
        case 'blockquote_open':
          if (this.needsNewline) { this.pushBlankLine(); this.needsNewline = false; }
          this.indent.push({ prefix: [{ text: '│ ', style: DIM }], marker: null, isList: false, quote: true });
          break;
        case 'blockquote_close':
          this.flush();
          this.indent.pop();
          this.needsNewline = true;
          break;
        case 'bullet_list_open':
        case 'ordered_list_open': {
          const item = this.itemStartLine();
          if (this.pendingMarker && t.map && item !== null && t.map[0] > item) this.pushLine();
          if (!this.lists.length && this.needsNewline) this.pushLine();
          this.lists.push(t.type === 'ordered_list_open' ? Number(t.attrGet('start') ?? 1) : null);
          this.listBlank.push(false);
          break;
        }
        case 'bullet_list_close':
        case 'ordered_list_close':
          this.flush();
          this.lists.pop();
          this.listBlank.pop();
          this.needsNewline = true;
          break;
        case 'list_item_open':
          this.startItem(t);
          this.taskMarker(tokens, i);
          break;
        case 'list_item_close':
        case 'footnote_reference_close':
          this.endItem();
          if (t.type === 'footnote_reference_close') this.needsNewline = true;
          break;
        case 'footnote_reference_open':
          this.startFootnote(t);
          break;
        case 'fence':
        case 'code_block':
          this.codeBlock(t);
          break;
        case 'html_block':
          this.html(t.content, false, t.map?.[0]);
          break;
        case 'hr':
          this.flush();
          if (this.rows.length) this.pushBlankLine();
          this.pushLine([{ text: '———', style: PLAIN }]);
          this.needsNewline = true;
          break;
        case 'math_block':
          this.mathBlock(t);
          this.glue = tokens[i + 1]?.type === 'paragraph_open' && tokens[i + 1].map?.[0] === t.map![1];
          break;
        case 'inline':
          this.inline(t);
          break;
        case 'table_open':
          this.flush();
          if (this.needsNewline) { this.pushBlankLine(); this.needsNewline = false; }
          this.table = { align: [], header: null, rows: [], row: null, cell: null, head: false, headTag: t.map![0], rowTag: t.map![0], pipes: false, single: false };
          break;
        case 'thead_open': this.table!.head = true; break;
        case 'thead_close': this.table!.head = false; break;
        case 'tr_open': {
          const tb = this.table!;
          tb.row = [];
          tb.rowTag = t.map?.[0] ?? tb.rowTag;
          if (tb.head) tb.headTag = tb.rowTag;
          const source = (this.lines[tb.rowTag] ?? '').replace(/^[\s>]*/, '').trim();
          tb.pipes = source.startsWith('|') || source.endsWith('|');
          tb.single = !/(?:^|[^\\])\|/.test(source);
          break;
        }
        case 'th_open':
        case 'td_open': {
          const tb = this.table!;
          tb.cell = { lines: [[]] };
          if (tb.head) {
            const a = /text-align:(\w+)/.exec(String(t.attrGet('style') ?? ''))?.[1];
            tb.align.push(a === 'left' || a === 'center' || a === 'right' ? a : null);
          }
          break;
        }
        case 'th_close':
        case 'td_close': {
          const tb = this.table!;
          if (tb.cell) tb.row?.push(tb.cell);
          tb.cell = null;
          break;
        }
        case 'tr_close': {
          const tb = this.table!;
          if (tb.head) tb.header = tb.row;
          else if (tb.row) tb.rows.push({ cells: tb.row, pipes: tb.pipes, single: tb.single, tag: tb.rowTag });
          tb.row = null;
          break;
        }
        case 'table_close':
          this.endTable();
          break;
        default:
          break;
      }
    }
    this.flush();
  }

  /**
   * The rows, and for each source line its first row: the first whose line, or a later row's before it, reaches it
   * (a line that draws nothing leads to the next row that does). Find reads each line's unwrapped text.
   */
  finish(count: number): MarkdownRender {
    if (!this.rows.length) this.emit([], PLAIN, 0, 0, '');
    const n = this.rows.length;
    const src = new Array<number>(count);
    let line = 0;
    for (let r = 0, max = -1; r < n && line < count; r++) {
      max = Math.max(max, this.tags[r]);
      while (line < count && line <= max) src[line++] = r;
    }
    while (line < count) src[line++] = n;
    const logicalRows = new Array<string>(count).fill('');
    let i = 0;
    for (const g of this.groups) {
      while (i + 1 < count && src[i + 1] <= g.row) i++;
      if (g.row < src[i]) continue;
      logicalRows[i] = logicalRows[i] ? `${logicalRows[i]}\n${g.text}` : g.text;
    }
    return { rows: this.rows, src, logicalRows, indents: this.indents, links: this.links, images: this.images };
  }

  private itemStarts: number[] = [];
  private itemStartLine(): number | null { return this.itemStarts[this.itemStarts.length - 1] ?? null; }

  private startItem(t: Token): void {
    const afterMultiline = this.listBlank.length ? this.listBlank[this.listBlank.length - 1] : false;
    if (this.listBlank.length) this.listBlank[this.listBlank.length - 1] = false;
    this.flush();
    if (afterMultiline) this.pushBlankLine();
    this.itemStart.push(this.rows.length);
    this.itemStarts.push(t.map?.[0] ?? this.line);
    this.pendingMarker = true;
    const depth = this.lists.length;
    const ordered = depth > 0 && this.lists[depth - 1] !== null;
    const width = depth * 4 - 3;
    let marker: Run[] | null = null;
    if (depth) {
      const index = this.lists[depth - 1];
      if (index === null) marker = [{ text: `${' '.repeat(width - 1)}• `, style: PLAIN }];
      else {
        this.lists[depth - 1] = index + 1;
        marker = [{ text: `${String(index).padStart(width)}. `, style: ORDERED }];
      }
    }
    const prefix = depth ? [space(ordered ? width + 2 : width + 1)] : [];
    this.indent.push({ prefix, marker, isList: true, quote: false });
    this.needsNewline = false;
  }

  private endItem(): void {
    if (this.pendingMarker) this.pushLine();
    this.flush();
    const start = this.itemStart.pop() ?? this.rows.length;
    this.itemStarts.pop();
    if (this.rows.length - start > 1 && this.listBlank.length) this.listBlank[this.listBlank.length - 1] = true;
    this.indent.pop();
    this.pendingMarker = false;
  }

  /** A task item: `[ ]` or `[x]` at the start of its text becomes ☐ or ☑ in place of the bullet (Codex's task_lists). */
  private taskMarker(tokens: Token[], i: number): void {
    const p = tokens[i + 1], inline = tokens[i + 2];
    if (p?.type !== 'paragraph_open' || inline?.type !== 'inline') return;
    const m = /^\[([ xX])\](?=\s|$)/.exec(inline.content);
    // The marker needs a space or tab after it in the source: `- [ ]` alone is an item that says `[ ]`.
    if (!m || !/^[\s>]*(?:[-+*]|\d{1,9}[.)])[ \t]+\[[ xX]\][ \t]/.test(this.lines[p.map?.[0] ?? -1] ?? '')) return;
    // Remove the marker and the spaces after it from the item's text.
    let drop = m[0].length;
    const kids = inline.children ?? [];
    while (drop > 0 && kids.length && kids[0].type === 'text') {
      const take = Math.min(drop, kids[0].content.length);
      kids[0].content = kids[0].content.slice(take);
      drop -= take;
      if (!kids[0].content) kids.shift();
    }
    if (kids[0]?.type === 'text') { kids[0].content = kids[0].content.replace(/^\s+/, ''); if (!kids[0].content) kids.shift(); }
    else if (kids[0]?.type === 'softbreak') kids.shift();
    const checked = m[1] !== ' ';
    const ctx = [...this.indent].reverse().find((c) => c.isList);
    const last = ctx?.marker?.[ctx.marker.length - 1];
    if (!ctx || !ctx.marker || !last) return;
    last.text = `${last.text.endsWith('• ') ? last.text.slice(0, -2) : last.text}${checked ? '☑' : '☐'} `;
    ctx.prefix = [space(runsWidth(ctx.marker))];
    // A tight item's text has no paragraph to open its line: the marker opens it, as Codex's TaskListMarker does.
    if (p.hidden) this.pushLine();
  }

  /** A footnote's definition, where it is written: `[1]` (its number by first reference) hanging before its text. */
  private startFootnote(t: Token): void {
    this.flush();
    if (this.needsNewline) { this.pushBlankLine(); this.needsNewline = false; }
    const label = String(t.meta?.label ?? '');
    const id = this.env.footnotes?.refs?.[`:${label}`];
    const name = id !== undefined && id >= 0 ? String(id + 1) : label;
    const marker = `[${name}] `;
    this.itemStart.push(this.rows.length);
    this.itemStarts.push(this.line);
    this.pendingMarker = true;
    this.indent.push({ prefix: [space(widthOf(marker))], marker: [{ text: marker, style: ORDERED }], isList: true, quote: false });
  }

  private codeBlock(t: Token): void {
    const fenced = t.type === 'fence';
    const lang = fenced ? (t.info.trim().split(/[,\s`]/)[0] ?? '').toLowerCase() : '';
    const first = fenced ? t.map![0] + 1 : t.map![0];
    const body = t.content.replace(/\n$/, '');
    const code = body ? body.split('\n') : [];
    const closed = fenced && t.map![1] - 1 > t.map![0] && closingFence(this.lines[t.map![1] - 1] ?? '', t.markup);
    // A closed mermaid fence is drawn as a diagram, or kept as code under the reason it is not (Codex's mermaid.rs).
    let notice: string | null = null;
    if (lang === 'mermaid' && closed && body) {
      const room = this.width - runsWidth(this.prefixRuns(this.pendingMarker));
      // The diagram leaves the pane's last column empty.
      const r = mermaidLayout(body, Math.max(1, room - 1));
      if ('rows' in r) {
        this.flush();
        if (this.rows.length) this.pushBlankLine();
        const pending = this.pendingMarker;
        // A left-to-right diagram drawn top-down says so first. Every line of the block leads to the first row, as before.
        const note = r.topDown ? wrapRuns([{ text: MERMAID_TOP_DOWN, style: DIM }], Math.max(1, room), Math.max(1, room), 'prose') : [];
        const rows = r.rows.map((spans) => spans.map((s) => ({ text: s.text, style: s.role === 'edge' && s.text.trim() ? CODE : PLAIN })));
        [...note, ...rows].forEach((runs, k) => this.pushPrewrapped(runs, PLAIN, t.map![1] - 1, pending && k === 0));
        this.pendingMarker = false;
        this.needsNewline = true;
        return;
      }
      notice = MERMAID_NOTICE[r.failure];
    }
    this.flush();
    if (this.rows.length) this.pushBlankLine();
    this.inCode = true;
    this.indent.push({ prefix: fenced ? [] : [space(4)], marker: null, isList: false, quote: false });
    // Code without a language that opens a list item starts on the row after its marker (Codex's text path).
    if (this.pendingMarker && !lang) this.pushLine();
    this.needsNewline = true;
    if (notice) {
      this.inCode = false;
      this.pushLine([{ text: notice, style: DIM }]);
      this.inCode = true;
    }
    // Without colour the fences stay, so code reads as code.
    if (this.none && fenced) { this.line = t.map![0]; this.pushLine([{ text: t.markup + t.info, style: PLAIN }]); }
    let block = false;
    code.forEach((src, k) => {
      this.line = first + k;
      this.pushLine(this.highlight(src, lang, fenced, block));
      if (!SHELLS.has(lang)) block = blockStateAfter(src, block);
    });
    if (this.none && closed) { this.line = t.map![1] - 1; this.pushLine([{ text: t.markup, style: PLAIN }]); }
    this.flush();
    this.needsNewline = true;
    this.inCode = false;
    this.indent.pop();
  }

  private highlight(src: string, lang: string, fenced: boolean, block: boolean): Run[] {
    if (this.none || !src) return [{ text: src, style: PLAIN }];
    if (SHELLS.has(lang)) return sgrRuns(highlightShell(src, this.o.depth as ColorDepth));
    if (fenced && DIFFS.has(lang)) {
      const sgr = diffLineSgr(src);
      return [{ text: src, style: sgr === '1' ? { bold: true } : sgr ? { fg: sgr } : CODE }];
    }
    if (!fenced || UNHIGHLIGHTED.has(lang)) return [{ text: src, style: CODE }];
    return sgrRuns(highlightSource(src, this.o.depth as ColorDepth, block));
  }

  /**
   * A display formula: drawn when it fits beside the containers' prefix, otherwise its source as written. Its rows carry
   * its last source line, so every line of the formula leads to its first row. Next to a paragraph's line (no blank line
   * between) it stays in that paragraph, as Codex draws math inside the paragraph's text.
   */
  private mathBlock(t: Token): void {
    const source = t.content.split('\n');
    if (!t.meta?.glued && this.needsNewline) this.pushBlankLine();
    this.needsNewline = false;
    const pending = this.pendingMarker;
    const room = this.width - runsWidth(this.prefixRuns(pending));
    const m = t.meta?.rendered ? displayMath(source, 0, room) : null;
    const last = t.map![1] - 1;
    if (m?.rows && m.rows.length > 1) {
      m.rows.forEach((row, k) => this.pushPrewrapped([{ text: row, style: PLAIN }], PLAIN, last, pending && k === 0));
      this.pendingMarker = false;
    } else if (m?.rows) {
      this.line = last;
      this.pushLine([{ text: m.rows[0], style: PLAIN }]);
    } else {
      source.forEach((s, k) => { this.line = t.map![0] + k; this.pushLine([{ text: s, style: PLAIN }]); });
    }
    this.needsNewline = true;
  }

  // --- inline

  private inline(t: Token): void {
    const start = t.map?.[0] ?? this.line;
    this.line = start;
    const end = Math.max(start + 1, t.map?.[1] ?? this.lineEnd);
    const next = (): void => { if (this.line < end - 1) this.line++; };
    const children = t.children ?? [];
    const tags = children.some((k) => k.type === 'html_inline') ? inlineTags(children) : null;
    for (const k of children) {
      switch (k.type) {
        case 'text':
          this.text(k.content);
          break;
        case 'softbreak':
        case 'hardbreak':
          next();
          if (this.table?.cell) this.span(' ');
          else this.pushLine();
          break;
        case 'code_inline':
          this.startInline();
          this.span(this.none ? `${k.markup}${k.content}${k.markup}` : k.content, patch(this.style(), CODE));
          break;
        case 'math_inline':
          this.startInline();
          this.span(k.content);
          break;
        case 'html_inline': {
          const tag = tags?.get(k);
          if (/^<br\s*\/?>$/i.test(k.content)) {
            this.startInline();
            if (this.table?.cell) this.table.cell.lines.push([]);
            else this.pushLine();
          } else if (tag === undefined) this.html(k.content, true);
          else if (tag === null) {
            if (/^<\/a\s*>$/i.test(k.content)) this.closeLink();
            else this.styles.pop();
          } else if (typeof tag === 'string') {
            this.startInline();
            this.openLink(tag);
          } else this.styles.push(patch(this.style(), tag));
          break;
        }
        case 'em_open': case 'strong_open': case 's_open':
          this.styles.push(patch(this.style(), k.type === 'em_open' ? { italic: true } : k.type === 'strong_open' ? { bold: true } : { strike: true }));
          if (this.none) { this.startInline(); this.span(k.markup); }
          break;
        case 'em_close': case 'strong_close': case 's_close':
          if (this.none) this.span(k.markup);
          this.styles.pop();
          break;
        case 'link_open':
          this.startInline();
          this.openLink(String(k.attrGet('href') ?? ''), k.markup === 'linkify');
          break;
        case 'link_close':
          this.closeLink();
          break;
        case 'image':
          this.startInline();
          this.image(k);
          break;
        case 'footnote_ref': {
          this.startInline();
          const id = Number(k.meta?.id ?? 0);
          this.span(`[${id + 1}]`, patch(this.style(), ORDERED));
          break;
        }
        default:
          if (k.content) this.text(k.content);
      }
    }
  }

  private openLink(href: string, bare = false): void {
    const display = markdown().normalizeLinkText(href);
    const file = fileLink(href, this.o.file);
    const kind: LinkState['kind'] = bare ? (WEB.test(href) ? 'bare' : 'none')
      : WEB.test(href) ? 'web' : file ? 'file' : LOCAL_PATH.test(href) ? 'path' : 'other';
    const cell = this.table?.cell;
    this.link = { kind, display, url: kind === 'web' || kind === 'bare' ? href : file?.url, visible: false,
      at: cell ? cell.lines[cell.lines.length - 1].length : this.cur?.runs.length ?? 0, line: cell ? null : this.cur };
  }

  /** An empty label needs visible text to carry the OSC 8 link. */
  private closeLink(): void {
    const l = this.link;
    if (!l) return;
    this.link = null;
    const target = (style: Style): void => { this.span(' ('); this.span(l.display, patch(this.style(), style)); this.span(')'); };
    if (l.kind === 'web' && !l.visible) this.span(l.display, patch(this.style(), LINK), l.url);
    else if (l.kind === 'file' && !l.visible) this.span(l.display, patch(this.style(), CODE), l.url);
    else if (l.kind === 'path') {
      const cell = this.table?.cell;
      const runs = cell ? cell.lines[cell.lines.length - 1] : l.line === this.cur ? this.cur?.runs : undefined;
      const label = runs?.slice(l.at) ?? [];
      if (runs && label.length && plainOf(label) === l.display) for (const r of label) r.style = patch(r.style, CODE);
      else target(CODE);
    } else if (l.kind === 'other') target(LINK);
  }

  private image(k: Token): void {
    const src = String(k.attrGet('src') ?? '');
    const alt = k.content || path.basename(src);
    if (this.table?.cell) { this.span(`[image: ${alt}]`); return; }
    if (!this.cur) this.pushLine();
    const line = this.cur!;
    const local = localImagePath(src, this.o.file);
    let entry: PendingImage;
    if (!local) entry = { rows: null, text: `[image: ${alt}] ${src}` };
    else {
      const prefix = runsWidth(this.fitPrefix(line.subsequent));
      const b = imageBlock(local, { depth: this.o.depth, caps: this.o.images, cols: this.width - prefix, maxRows: IMAGE_MAX_ROWS, name: alt || path.basename(local), inline: true });
      if (b.image) this.images.push(b.image);
      entry = b.image ? { rows: b.rows.map((r) => sgrRuns(r)), text: `[image: ${alt || path.basename(local)}]` } : { rows: null, text: b.rows[0] };
    }
    line.images.push(entry);
    line.runs.push({ text: entry.text, style: this.link ? patch(this.style(), LINK) : this.style(), image: line.images.length - 1, ...(this.link?.url ? { link: this.link.url } : {}) });
    if (this.link) this.link.visible = true;
  }

  // --- tables (Codex's render_table_lines, table_key_value.rs)

  private endTable(): void {
    const t = this.table!;
    this.table = null;
    const n = t.align.length;
    if (!n) return;
    const spill: BodyRow[] = [];
    const rows: BodyRow[] = [];
    t.rows.forEach((row, k) => ((n > 1 && isSpillover(row, t.rows[k + 1])) ? spill.push(row) : rows.push(row)));
    const header = normalize(t.header ?? [], n);
    for (const r of rows) r.cells = normalize(r.cells, n);
    const body = rows.map((r) => r.cells);
    const metrics = columnMetrics(header, body, n);
    const prefixWidth = runsWidth(this.prefixRuns(this.pendingMarker));
    const available = Math.max(0, this.width - prefixWidth - (n - 1) * TABLE_GAP - n * TABLE_PAD * 2);
    const recordWidth = Math.max(0, this.width - prefixWidth);
    const widths = columnWidths(metrics, available);
    let out: { runs: Run[]; style: Style; tag: number }[] | null = null;
    if (!widths) {
      if (rows.length) out = records(header, rows, metrics, recordWidth);
      else {
        // A header-only table that does not fit stays as pipes, wrapped like text.
        this.line = t.headTag;
        this.pushLine([{ text: pipeLine(header), style: PLAIN }]);
        this.line = t.headTag + 1;
        this.pushLine([{ text: `|${t.align.map((a) => (a === 'left' ? ':---' : a === 'center' ? ':---:' : a === 'right' ? '---:' : '---')).join('|')}|`, style: PLAIN }]);
      }
    } else if (shouldRenderRecords(body, widths, metrics)) out = records(header, rows, metrics, recordWidth);
    else {
      out = [];
      for (const r of tableRow(header, widths, t.align)) out.push({ runs: r, style: HEADER, tag: t.headTag });
      out.push({ runs: [separator(widths, '━')], style: PLAIN, tag: t.headTag + 1 });
      rows.forEach((row, k) => {
        for (const r of tableRow(row.cells, widths, t.align)) out!.push({ runs: r, style: PLAIN, tag: row.tag });
        if (k + 1 < rows.length) out!.push({ runs: [separator(widths, '─')], style: PLAIN, tag: -1 });
      });
    }
    if (out) {
      let pending = this.pendingMarker;
      for (const line of out) { this.pushPrewrapped(line.runs, line.style, line.tag, pending); pending = false; }
    }
    this.pendingMarker = false;
    for (const row of spill) {
      this.line = row.tag;
      for (const runs of row.cells[0].lines) { this.pushLine(runs); this.flush(); }
    }
    this.needsNewline = true;
  }
}

function closingFence(line: string, markup: string): boolean {
  const m = /^[\s>]*([`~]{3,})\s*$/.exec(line);
  return !!m && m[1][0] === markup[0] && m[1].length >= markup.length && /^(.)\1*$/.test(m[1]);
}

/** An image destination as a local path: relative to the document; null for a remote URL. */
function localImagePath(dest: string, doc: string | undefined): string | null {
  if (/^file:/i.test(dest)) { try { return fileURLToPath(dest); } catch { return null; } }
  if (/^[a-z][a-z0-9+.-]*:/i.test(dest) || dest.startsWith('//')) return null;
  let file = dest;
  try { file = decodeURIComponent(dest); } catch { /* as written */ }
  return path.resolve(doc ? path.dirname(doc) : process.cwd(), file);
}

// --- table layout -------------------------------------------------------------------------------------------------------

type ColumnKind = 'narrative' | 'token' | 'compact';
interface ColumnMetrics { max: number; headerToken: number; bodyToken: number; kind: ColumnKind }

const cellPlain = (c: Cell): string => c.lines.map(plainOf).join(' ');
const cellWidth = (c: Cell): number => Math.max(0, ...c.lines.map(runsWidth));
const longestToken = (s: string): number => Math.max(0, ...s.split(/\s+/).filter(Boolean).map(widthOf));

function normalize(row: Cell[], n: number): Cell[] {
  const out = row.slice(0, n);
  while (out.length < n) out.push({ lines: [[]] });
  return out;
}

function firstOnlyText(row: Cell[]): string | null {
  const first = row[0] ? cellPlain(row[0]) : '';
  if (!first.trim()) return null;
  return row.slice(1).every((c) => !cellPlain(c).trim()) ? first : null;
}

function looksLikeHtml(text: string): boolean {
  for (let i = text.indexOf('<'); i >= 0; i = text.indexOf('<', i + 1)) {
    let k = i + 1;
    if (text[k] === '/' || text[k] === '!') k++;
    if (/[A-Za-z]/.test(text[k] ?? '') && text.slice(k + 1).includes('>')) return true;
  }
  return false;
}

/** A paragraph a pipe table swallowed as a one-cell row (Codex's is_spillover_row): shown after the table. */
function isSpillover(row: BodyRow, next: BodyRow | undefined): boolean {
  const first = firstOnlyText(row.cells);
  if (first === null) return false;
  if (row.single && !row.pipes) return true;
  if (looksLikeHtml(first)) return true;
  if (first.trimEnd().endsWith(':')) {
    const after = next ? firstOnlyText(next.cells) : null;
    if (after !== null && looksLikeHtml(after)) return true;
    if (!next && first.trim().replace(/:+$/, '').trim().split(/\s+/).some((w) => w.toLowerCase() === 'html')) return true;
  }
  return false;
}

function columnMetrics(header: Cell[], rows: Cell[][], n: number): ColumnMetrics[] {
  const out: ColumnMetrics[] = [];
  for (let c = 0; c < n; c++) {
    const headerPlain = cellPlain(header[c]);
    let max = cellWidth(header[c]);
    let bodyToken = 0, tokens = 0, long = 0, words = 0, cells = 0, total = 0;
    for (const row of rows) {
      max = Math.max(max, cellWidth(row[c]));
      const plain = cellPlain(row[c]);
      let count = 0;
      for (const token of plain.split(/\s+/)) {
        if (!token) continue;
        const w = widthOf(token);
        bodyToken = Math.max(bodyToken, w);
        if (w >= 20) long++;
        count++;
      }
      if (count) { tokens += count; words += count; cells++; total += widthOf(plain); }
    }
    const avgWords = cells ? words / cells : headerPlain.split(/\s+/).filter(Boolean).length;
    const avgWidth = cells ? total / cells : widthOf(headerPlain);
    const kind: ColumnKind = long > 0 && long >= Math.max(0, tokens - long) ? 'token' : avgWords >= 4 || avgWidth >= 28 ? 'narrative' : 'compact';
    out.push({ max, headerToken: longestToken(headerPlain), bodyToken, kind });
  }
  return out;
}

function columnFloor(m: ColumnMetrics, min: number): number {
  const target = m.kind === 'compact' ? Math.max(m.headerToken, Math.min(m.bodyToken, 16)) : 16;
  return Math.min(Math.max(target, min), m.max);
}

/** Take `amount` columns from the widest slack first, token-heavy columns before narrative, compact last. */
function shrinkColumns(widths: number[], floors: number[], metrics: ColumnMetrics[], amount: number): number {
  for (const kind of ['token', 'narrative', 'compact'] as ColumnKind[]) {
    const idx = metrics.map((m, i) => (m.kind === kind ? i : -1)).filter((i) => i >= 0);
    const slack = (i: number): number => Math.max(0, widths[i] - floors[i]);
    const toRemove = Math.min(amount, idx.reduce((s, i) => s + slack(i), 0));
    if (!toRemove) continue;
    let low = 0, high = Math.max(0, ...idx.map(slack));
    while (low < high) {
      const cap = low + Math.floor((high - low) / 2);
      const removed = idx.reduce((s, i) => s + Math.max(0, slack(i) - cap), 0);
      if (removed > toRemove) low = cap + 1; else high = cap;
    }
    let removed = 0;
    for (const i of idx) { const r = Math.max(0, slack(i) - low); widths[i] -= r; removed += r; }
    let remainder = toRemove - removed;
    for (const i of idx) {
      if (!remainder) break;
      if (slack(i) === low && low > 0) { widths[i]--; remainder--; }
    }
    amount -= toRemove;
    if (!amount) break;
  }
  return amount;
}

/** Columns at their natural widths, shrunk by priority to fit; null when three columns each cannot fit. */
function columnWidths(metrics: ColumnMetrics[], available: number): number[] | null {
  const min = 3;
  const widths = metrics.map((m) => Math.max(m.max, min));
  if (available < metrics.length * min) return null;
  const floors = metrics.map((m) => columnFloor(m, min));
  const floorTotal = floors.reduce((a, b) => a + b, 0);
  if (floorTotal > available) shrinkColumns(floors, metrics.map(() => min), metrics, floorTotal - available);
  const total = widths.reduce((a, b) => a + b, 0);
  if (total > available && shrinkColumns(widths, floors, metrics, total - available) > 0) return null;
  return widths;
}

function wrapCell(cell: Cell, width: number): Run[][] {
  const out: Run[][] = [];
  for (const line of cell.lines) for (const row of wrapRuns(line, width, width, 'cell')) out.push(row);
  return out.length ? out : [[]];
}

function tableRow(cells: Cell[], widths: number[], align: Align[]): Run[][] {
  const wrapped = cells.map((c, i) => wrapCell(c, widths[i]));
  const height = Math.max(1, ...wrapped.map((w) => w.length));
  const out: Run[][] = [];
  for (let r = 0; r < height; r++) {
    let last = -1;
    for (let i = wrapped.length - 1; i >= 0; i--) if (runsWidth(wrapped[i][r] ?? []) > 0) { last = i; break; }
    if (last < 0) { out.push([]); continue; }
    const runs: Run[] = [];
    for (let i = 0; i <= last; i++) {
      runs.push(space(TABLE_PAD));
      const line = wrapped[i][r] ?? [];
      const rem = Math.max(0, widths[i] - runsWidth(line));
      const [left, right] = align[i] === 'center' ? [rem >> 1, rem - (rem >> 1)] : align[i] === 'right' ? [rem, 0] : [0, rem];
      if (left) runs.push(space(left));
      runs.push(...line);
      if (i !== last) runs.push(space(right + TABLE_PAD + TABLE_GAP));
    }
    out.push(runs);
  }
  return out;
}

const separator = (widths: number[], ch: string): Run => ({ text: widths.map((w) => ch.repeat(w + TABLE_PAD * 2)).join(' '.repeat(TABLE_GAP)), style: DIM });

const pipeLine = (row: Cell[]): string => `|${row.map((c) => ` ${cellPlain(c).replace(/[\\|]/g, '\\$&')} |`).join('')}`;

/** Codex's should_render_records: enough rows would fragment their values or starve their prose. */
function shouldRenderRecords(rows: Cell[][], widths: number[], metrics: ColumnMetrics[]): boolean {
  if (!rows.length) return false;
  const affected = rows.filter((row) => {
    const fragmented = row.some((cell, i) => {
      const broken = cellPlain(cell).split(/\s+/).some((t) => t && widthOf(t) > widths[i]);
      return metrics[i].kind === 'compact' ? broken : metrics[i].kind === 'token' ? widths[i] < 12 && broken : false;
    });
    return fragmented || starved(row, widths, metrics);
  }).length;
  const threshold = rows.length === 1 ? 1 : Math.max(2, Math.ceil(rows.length / 3));
  return affected >= threshold;
}

function starved(row: Cell[], widths: number[], metrics: ColumnMetrics[]): boolean {
  const cells = row.map((cell, i) => ({ kind: metrics[i].kind, width: widths[i], height: wrapCell(cell, widths[i]).length })).filter((c) => c.kind !== 'compact');
  return cells.filter((c) => c.height >= 4).length >= 2 || cells.some((c) => c.kind === 'narrative' && c.width < 12 && c.height >= 7);
}

/** Each row as a record: `label  value` aligned when the labels leave room, otherwise each label above its value. */
function records(header: Cell[], rows: BodyRow[], metrics: ColumnMetrics[], width: number): { runs: Run[]; style: Style; tag: number }[] {
  const labelWidth = Math.max(0, ...header.map((h) => widthOf(cellPlain(h))));
  const minValue = metrics.some((m) => m.kind !== 'compact') ? 24 : 12;
  const aligned = 1 + labelWidth + 2 + minValue <= width;
  const out: { runs: Run[]; style: Style; tag: number }[] = [];
  rows.forEach((row, k) => {
    header.forEach((h, i) => {
      const label = cellPlain(h);
      const value = row.cells[i];
      if (aligned) {
        const indent = 1 + labelWidth + 2;
        wrapCell(value, Math.max(3, width - indent)).forEach((line, j) => {
          const head = j ? [space(indent)] : [space(1), { text: label, style: HEADER }, space(labelWidth - widthOf(label) + 2)];
          out.push({ runs: [...head, ...line], style: PLAIN, tag: row.tag });
        });
      } else {
        for (const line of wrapRuns([{ text: label, style: HEADER }], Math.max(1, width - 1), Math.max(1, width - 1), 'cell')) out.push({ runs: [space(1), ...line], style: PLAIN, tag: row.tag });
        for (const line of wrapCell(value, Math.max(1, width - 2))) out.push({ runs: [space(2), ...line], style: PLAIN, tag: row.tag });
      }
    });
    if (k + 1 < rows.length) out.push({ runs: [{ text: '─'.repeat(width), style: DIM }], style: PLAIN, tag: -1 });
  });
  return out;
}

// --- the document -------------------------------------------------------------------------------------------------------

/** `lines` (one source line each, already cleaned of control sequences) rendered `width` columns wide. */
export function renderMarkdown(lines: string[], width: number, o: MarkdownOptions): MarkdownRender {
  const md = markdown();
  const env: { footnotes?: { refs?: Record<string, number> } } = {};
  const tokens = md.parse(lines.join('\n'), env);
  const w = new Writer(width, lines, o, env);
  w.render(tokens);
  return w.finish(lines.length);
}
