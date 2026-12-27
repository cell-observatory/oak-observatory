import * as os from 'os';
import * as path from 'path';
import type { DocsLocation, SessionDoc, SessionTranscript } from '@oak-observatory/core';
import type { RenderedDoc } from './docs-content';
import { GIT_TITLES, gitKey, type GitDetail, type GitDoc, type GitRail, type GitRows, type GitTabKind } from './docs-git';
import { linkLocation } from './doc-markdown';
import type { DocsRail, SummaryRow, SummaryAction } from './docs-observatory';
import { caretAt, docGutter, liveSelection, moveCaret, selectedCells, type DocsSelection } from './docs-select';
import type { KeyEvent, MouseEvent } from './input';
import { hueParams, surfaceParams } from './glyphs';
import { displayWidth, fuzzyMatch, reverseVisibleSpan, sanitizeCell, stripSgr, underlineVisibleSpan, wrapVisible } from './textwidth';

export interface DocsEntry extends Pick<SessionDoc, 'file' | 'ts'> {
  access?: SessionDoc['access'];
  byHand?: boolean;
}

export type DocsTabView =
  | { kind: 'chooser'; title: string }
  | ({ kind: 'file'; title: string } & DocsLocation)
  | { kind: 'diff'; title: string; file?: string }
  | { kind: 'summary'; title: string; id: string; cursor: number }
  | { kind: 'pending'; title: string; file: string }
  /** A subagent's or side chat's transcript, by its id in `DocsView.transcripts`. */
  | { kind: 'transcript'; title: string; id: string }
  /**
   * A trace, rendered read-only as `oak open` renders it: the session's own, built live from its tracelet (no `file`),
   * or a trace file. `view` lists its files, edits, prompts and actions with a cursor on one line (`cursor`); `raw` is the
   * trace document's JSON; `diff` is edit `edit`'s diff.
   */
  | { kind: 'trace'; title: string; file?: string; mode: 'view' | 'raw' | 'diff'; cursor: number; edit?: number; viewScroll?: number }
  /** The session's tracelet (tracelet-view.ts): its five sections under their headings, read again while it is shown. */
  | { kind: 'tracelet'; title: string }
  /** A git row's tab (docs-git.ts): its list with a cursor on one item (`sel`, the item's key), or the item's `detail` (a
   *  commit's patch, a run's jobs, a pull request), which goes back to the list where it was (`listScroll`). */
  | { kind: 'git'; title: string; git: GitTabKind; sel?: string; detail?: GitDetail; listScroll?: number };

interface DocsSearch { query: string; match: number }

export interface DocsTab {
  id: string;
  view: DocsTabView;
  scroll: number;
  search?: DocsSearch;
  /** Text selected by a drag or Shift+arrows, which Ctrl+C copies (docs-select.ts). */
  select?: DocsSelection;
}

export interface DocsView {
  title: string;
  cwd: string | null;
  home: string;
  entries: DocsEntry[];
  /** The session's subagents (running first, each followed by its own) and then its side chats, listed under the files. */
  transcripts: SessionTranscript[];
  observatory: SummaryRow[];
  /** The Tracelet row, listed first: null when this machine holds neither the session's tracelet nor its transcript.
   *  `copy` names the machine whose session it is when the tracelet is a copy oak sync fetched. */
  store: { copy: string | null } | null;
  /** The Git and GitHub rows (docs-git.ts): null outside a git work tree, and until the first read. */
  git: GitRows | null;
  /** The export's preview and its destination, asked before anything is written (`x` on a session's trace); `lines`
   *  is null while the preview is built. */
  save: { file: string; lines: string[] | null; scroll: number; overwrites: boolean } | null;
  tabs: DocsTab[];
  active: number;
  lastTab: number;
  filter: string;
  cursor: number;
  top: number | null;
  picker: { choices: DocsLocation[]; filter: string; cursor: number; top: number | null } | null;
  hover: string;
  message: string;
  notice: string;
  /** Hidden: herdr holds the pane at its narrowest, and it shows the rail, ‹ and its tabs' names, which bring it back. */
  collapsed: boolean;
}

export function emptyDocsView(title = '', cwd: string | null = null, home = os.homedir()): DocsView {
  return { title, cwd, home, entries: [], transcripts: [], observatory: [], store: null, git: null, save: null, tabs: [{ id: 'files', view: { kind: 'chooser', title: 'Files' }, scroll: 0 }],
    active: 0, lastTab: 0, filter: '', cursor: 0, top: null, picker: null, hover: '', message: '', notice: '', collapsed: false };
}

export const activeDocsTab = (v: DocsView): DocsTab => v.tabs[v.active];
export const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n));

function selectTab(v: DocsView, active: number): DocsView {
  return { ...v, active, lastTab: active || v.lastTab, picker: null, hover: '', message: '' };
}

function closeTab(v: DocsView, at: number): DocsView {
  if (at === 0) return v;
  const tabs = v.tabs.filter((_, i) => i !== at);
  const active = v.active === at ? at - 1 : v.active - Number(v.active > at);
  const lastTab = v.lastTab === at ? tabs.length - 1 : v.lastTab - Number(v.lastTab > at);
  return selectTab({ ...v, tabs, lastTab }, active);
}

export function setDocsTab(v: DocsView, tab: DocsTab): DocsView {
  return { ...v, tabs: v.tabs.map((old, i) => i === v.active ? tab : old) };
}

export function showDocsTab(v: DocsView, view: Exclude<DocsTabView, { kind: 'chooser' }>,
  id = `${view.kind}:${'id' in view ? view.id : 'file' in view ? view.file ?? '' : ''}`): DocsView {
  const at = v.tabs.findIndex((tab) => tab.id === id);
  if (at < 0) return selectTab({ ...v, tabs: [...v.tabs, { id, view, scroll: 0 }] }, v.tabs.length);
  const next = selectTab(v, at);
  return view.kind === 'file' && view.line ? setDocsTab(next, { id, view, scroll: 0 }) : next;
}

export function scrollToDocsCitation(v: DocsView, doc: RenderedDoc, page: number): DocsView {
  const tab = activeDocsTab(v);
  if (tab.view.kind !== 'file' || !tab.view.line || !doc.src.length) return v;
  const row = doc.src[Math.min(tab.view.line, doc.src.length) - 1];
  return setDocsTab(v, { ...tab, scroll: clamp(row, 0, Math.max(0, doc.rows.length - page)) });
}

export function docsDisplayPath(file: string, cwd: string | null, home: string): string {
  if (cwd && (file === cwd || file.startsWith(cwd.endsWith(path.sep) ? cwd : cwd + path.sep))) return path.relative(cwd, file) || path.basename(file);
  if (home && file.startsWith(home + path.sep)) return '~' + file.slice(home.length);
  return file;
}

export function visibleEntries(v: DocsView): DocsEntry[] {
  return v.filter ? v.entries.filter((e) => fuzzyMatch(docsDisplayPath(e.file, v.cwd, v.home), v.filter) !== null) : v.entries;
}

/** What the Files chooser lists, in its order: the Tracelet row, the Observatory summary rows, the git rows, then the
 *  files, then the subagents, then the side chats. The filter matches a file's path, a transcript's title and the rows' labels. */
export type DocsItem = ({ kind: 'file'; entry: DocsEntry } | { kind: 'transcript'; transcript: SessionTranscript } | { kind: 'store'; label: string }
  | { kind: 'summary'; summary: SummaryRow }
  /** A Git or GitHub row. `rail` is its compact form for the collapsed pane's rail (absent: nothing to report). */
  | { kind: 'git'; git: GitTabKind; label: string; rail?: GitRail }) & { rail?: DocsRail };

/** The Tracelet row, as the list shows it. */
export const storeLabel = (store: { copy: string | null }): string => `Tracelet${store.copy ? ` · copy from ${store.copy}` : ''}`;

export function chooserItems(v: DocsView): DocsItem[] {
  const files = visibleEntries(v).map((entry): DocsItem => ({ kind: 'file', entry }));
  const transcripts = v.filter ? v.transcripts.filter((t) => fuzzyMatch(t.title, v.filter) !== null) : v.transcripts;
  const label = v.store ? storeLabel(v.store) : '';
  // First, so it is on screen however long the list: at the bottom, a session with more files than rows hid it.
  const store: DocsItem[] = v.store && (!v.filter || fuzzyMatch(label, v.filter) !== null) ? [{ kind: 'store', label }] : [];
  const summaries = v.observatory.filter(row => !v.filter || fuzzyMatch(row.label, v.filter) !== null)
    .map((summary): DocsItem => ({ kind: 'summary', summary, rail: summary.rail }));
  return [...store, ...summaries, ...gitItems(v), ...files, ...transcripts.map((transcript): DocsItem => ({ kind: 'transcript', transcript }))];
}

/** The Git and GitHub rows, in their block after the rows above the files; the filter matches their labels. */
function gitItems(v: DocsView): DocsItem[] {
  return (v.git?.rows ?? []).filter((r) => !v.filter || fuzzyMatch(r.label, v.filter) !== null)
    .map((r): DocsItem => ({ kind: 'git', git: r.git, label: r.label, ...(r.rail ? { rail: r.rail } : {}) }));
}

/** Where the chooser's cursor starts: on the first item after the rows above the files (the Tracelet, the summaries and
 *  the git rows), so enter still opens the newest file; on the first row when nothing else is listed. */
export function homeCursor(v: DocsView): number {
  return Math.max(0, chooserItems(v).findIndex((item) => item.kind !== 'store' && item.kind !== 'summary' && item.kind !== 'git'));
}

/** The git rows' marks in the list. */
const GIT_MARKS: Record<GitTabKind, string> = { changes: '±', edits: '✎', worktrees: '⑂', ci: '▶', prs: '⇅' };

/** Codex's sidebar marks: a turn at work, the last one done or stopped, or failed. */
const STATUS_MARK: Record<SessionTranscript['status'], string> = { running: '●', done: '○', stopped: '○', failed: '!' };

/**
 * A tab whose view reached the end of its rows stays at the end when rows are added (a running agent's transcript
 * follows its tail); one scrolled up stays where it is. A first read (`before` 0) starts at the end.
 */
export function followDocsTail(v: DocsView, id: string, before: number, after: number, page: number): DocsView {
  const at = v.tabs.findIndex((tab) => tab.id === id);
  if (at < 0 || v.tabs[at].scroll < Math.max(0, before - page)) return v;
  return { ...v, tabs: v.tabs.map((tab, i) => i === at ? { ...tab, scroll: Math.max(0, after - page) } : tab) };
}

const pickerChoices = (v: DocsView): DocsLocation[] =>
  !v.picker ? [] : v.picker.filter ? v.picker.choices.filter((c) => fuzzyMatch(docsDisplayPath(c.file, v.cwd, v.home), v.picker!.filter) !== null) : v.picker.choices;

/** `hide` narrows the pane to the rail; `expand` brings it back (docs-pane.ts). Where herdr cannot narrow it, `hide` closes
 *  it, and its tabs come back the next time it opens for the same session. */
export type DocsEffect = ({ t: 'show'; byHand?: boolean } & DocsLocation) | { t: 'edit' } | { t: 'hide' } | { t: 'expand' }
  | { t: 'summary'; id: string } | { t: 'summary-action'; action: SummaryAction } | { t: 'jump' }
  | { t: 'rail-item'; item: DocsItem }
  | { t: 'copy'; file: string } | { t: 'diff'; file?: string } | { t: 'transcript'; id: string }
  /** Copy the active tab's selection; `consume` ends it (Ctrl+C: a second one is the key's other meaning again). */
  | { t: 'copy-select'; consume?: boolean }
  /** Open the session's tracelet; open the session's trace (and build it again); build the shown trace again; export
   *  it; reveal its tracelet's folder; save the export to `file` once its preview was read. */
  | { t: 'tracelet' } | { t: 'trace' } | { t: 'trace-rebuild' } | { t: 'export' } | { t: 'reveal' } | { t: 'export-save'; file: string }
  /** Open a git row's tab; open a page in the browser; read the git tab shown again. */
  | { t: 'git'; git: GitTabKind } | { t: 'browse'; url: string } | { t: 'git-refresh' } | null;

interface DocsAction { v: DocsView; effect: DocsEffect }
interface MatchSpan { from: number; to: number; match: number }
interface SearchPiece { row: number; start: number; end: number; indent: number }

const openItem = (item: DocsItem | undefined): DocsEffect =>
  !item ? null : item.kind === 'summary' ? { t: 'summary', id: item.summary.id } : item.kind === 'file' ? { t: 'show', file: item.entry.file }
    : item.kind === 'store' ? { t: 'tracelet' } : item.kind === 'git' ? { t: 'git', git: item.git } : { t: 'transcript', id: item.transcript.id };

const printable = (k: KeyEvent): boolean => !k.ctrl && !k.alt && [...k.key].length === 1 && k.key >= ' ';
const removeLast = (text: string): string => [...text].slice(0, -1).join('');

let matchCache: { doc: RenderedDoc; query: string; matches: number[]; byRow: Map<number, MatchSpan[]> } | undefined;
function docMatches(doc: RenderedDoc | null, query: string): typeof matchCache {
  if (!doc || !query) return undefined;
  if (matchCache?.doc === doc && matchCache.query === query) return matchCache;
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  const matches: number[] = [];
  const byRow = new Map<number, MatchSpan[]>();
  const scan = (text: string, pieces: SearchPiece[]): void => {
    let piece = 0;
    for (const m of text.matchAll(pattern)) {
      const end = m.index + m[0].length;
      while (piece < pieces.length && pieces[piece].end <= m.index) piece++;
      const index = matches.length;
      for (let p = piece; p < pieces.length && pieces[p].start < end; p++) {
        const { row, start, end: stop, indent } = pieces[p];
        if (matches.length === index) matches.push(row);
        const span = { from: Math.max(0, m.index - start) + indent, to: Math.min(stop, end) - start + indent, match: index };
        const spans = byRow.get(row);
        if (spans) spans.push(span);
        else byRow.set(row, [span]);
      }
    }
  };
  const scanRow = (row: number): void => {
    const text = stripSgr(doc.rows[row]);
    scan(text, [{ row, start: 0, end: text.length, indent: 0 }]);
  };
  if (!doc.logicalRows?.length) doc.rows.forEach((_, i) => scanRow(i));
  else doc.logicalRows.forEach((line, i) => {
    const text = stripSgr(line);
    const first = doc.src[i];
    const end = doc.src[i + 1] ?? doc.rows.length;
    const pieces: SearchPiece[] = [];
    let at = 0;
    for (let row = first; row < end; row++) {
      const plain = stripSgr(doc.rows[row]);
      // A continuation row's prefix (a list's hanging indent, a quote's `> `) is not part of its line's text.
      const content = row === first ? plain : doc.indents ? plain.slice(doc.indents[row] ?? 0) : plain.trimStart();
      const start = text.indexOf(content, at);
      if (start < 0) {
        for (let j = first; j < end; j++) scanRow(j);
        return;
      }
      at = start + content.length;
      pieces.push({ row, start, end: at, indent: plain.length - content.length });
    }
    scan(text, pieces);
  });
  return (matchCache = { doc, query, matches, byRow });
}

/** Whether the view reads this key as text, so that inside OAK it is the view's and not one of OAK's pane commands: any
 *  printable key in the picker's filter, the export prompt or find; in the list, a letter, digit or space, which starts or
 *  extends its filter, and once the filter has text any printable key. */
export function docsKeyIsText(v: DocsView, k: Pick<KeyEvent, 'key' | 'ctrl' | 'alt'>): boolean {
  if (v.collapsed || k.ctrl || k.alt || [...k.key].length !== 1 || k.key < ' ') return false;
  const tab = activeDocsTab(v);
  if (v.picker || v.save || tab.search) return true;
  return tab.view.kind === 'chooser' && (!!v.filter || /[\p{L}\p{N} ]/u.test(k.key));
}

/** A paste belongs to a text field, never to the document's single-key commands. */
export function docsTakesPaste(v: DocsView): boolean {
  const tab = activeDocsTab(v);
  return !v.collapsed && (!!v.picker || !!v.save || !!tab.search || tab.view.kind === 'chooser');
}

export function docsPaste(v: DocsView, raw: string, page: number, doc: RenderedDoc | null): DocsView {
  if (!docsTakesPaste(v)) return v;
  const text = raw.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '');
  if (!text) return v;
  v = { ...v, message: '', hover: '' };
  if (v.picker) return { ...v, picker: { ...v.picker, filter: v.picker.filter + text, cursor: 0, top: null } };
  if (v.save) return { ...v, save: { ...v.save, file: v.save.file + text } };
  const tab = activeDocsTab(v);
  if (tab.view.kind === 'chooser') {
    v = { ...v, filter: v.filter + text, top: null };
    return { ...v, cursor: homeCursor(v) };
  }
  if (tab.search) {
    const query = tab.search.query + text;
    const matches = docMatches(doc, query)?.matches ?? [];
    const first = matches.findIndex(row => row >= tab.scroll);
    const match = matches.length ? Math.max(0, first) : -1;
    return setDocsTab(v, { ...tab, select: undefined, search: { query, match },
      scroll: match < 0 ? tab.scroll : clamp(matches[match], 0, Math.max(0, (doc?.rows.length ?? 0) - page)) });
  }
  return v;
}

export function docsKey(v0: DocsView, k: KeyEvent, page: number, doc: RenderedDoc | null, embedded = false): DocsAction {
  let v = { ...v0, message: '', hover: '' };
  const ret = (effect: DocsEffect = null): DocsAction => ({ v, effect });
  // The rail: <, enter, space, ‹ or ← bring the pane back; nothing else is read. Never ctrl+q: OAK takes it to quit.
  if (v.collapsed) return ret(!k.ctrl && !k.alt && ['enter', ' ', '<', '‹', 'left'].includes(k.key) ? { t: 'expand' } : null);
  const shownTab = activeDocsTab(v);
  if (doc && !v.picker && !v.save && shownTab.view.kind !== 'chooser') {
    // A selection's keys: Ctrl+C copies it and ends it (with none it hides the pane, as before; inside OAK it is OAK's
    // copy-or-quit, which asks for the selection itself); Shift+arrows start one at the page's top left or extend it,
    // as in Codex's reader; Esc ends it. Any other key ends it too and goes on, as a key does to OAK's own selection.
    const sel = shownTab.select;
    const live = liveSelection(sel, doc);
    if (k.ctrl && !k.alt && k.key === 'c' && live) return ret({ t: 'copy-select', consume: true });
    const arrow = ['left', 'right', 'up', 'down'].includes(k.key) ? k.key as 'left' | 'right' | 'up' | 'down' : null;
    if (arrow && k.shift && !k.ctrl && !k.alt) {
      const from = live ? sel : { anchor: { row: shownTab.scroll, col: 0 }, head: { row: shownTab.scroll, col: 0 }, doc };
      const head = moveCaret(doc, from.head, arrow);
      const max = Math.max(0, doc.rows.length - page);
      const scroll = clamp(head.row < shownTab.scroll ? head.row : head.row >= shownTab.scroll + page ? head.row - page + 1 : shownTab.scroll, 0, max);
      v = setDocsTab(v, { ...shownTab, scroll, select: { anchor: from.anchor, head, doc } });
      return ret();
    }
    if (sel) {
      v = setDocsTab(v, { ...shownTab, select: undefined });
      if (k.key === 'escape' && !k.ctrl && !k.alt && live) return ret();
    }
  }
  if (k.ctrl && k.key === 'c') return ret({ t: 'hide' });
  if (v.picker) {
    const p = v.picker = { ...v.picker };
    const list = pickerChoices(v);
    if (k.key === 'escape') v.picker = null;
    else if (k.key === 'enter' && list[p.cursor]) return ret({ t: 'show', ...list[p.cursor], byHand: true });
    else if (k.key === 'up' || (k.ctrl && k.key === 'p')) { p.cursor = clamp(p.cursor - 1, 0, list.length - 1); p.top = null; }
    else if (k.key === 'down' || (k.ctrl && k.key === 'n')) { p.cursor = clamp(p.cursor + 1, 0, list.length - 1); p.top = null; }
    else if (k.key === 'backspace') { p.filter = removeLast(p.filter); p.cursor = 0; p.top = null; }
    else if (printable(k)) { p.filter += k.key; p.cursor = 0; p.top = null; }
    return ret();
  }
  if (v.save) {
    // The palette's export prompt: the preview, then a destination to type; Enter saves, Esc cancels.
    const s = v.save = { ...v.save };
    const step = ({ up: -1, down: 1, pgup: -page, pgdn: page } as Record<string, number>)[k.key];
    if (k.key === 'escape') v.save = null;
    else if (k.key === 'enter') { if (s.lines && s.file.trim()) return ret({ t: 'export-save', file: s.file.trim() }); }
    else if (step) s.scroll = clamp(s.scroll + step, 0, Math.max(0, (s.lines?.length ?? 0) - 1));
    else if (k.ctrl && k.key === 'u') s.file = '';
    else if (k.key === 'backspace') s.file = removeLast(s.file);
    else if (printable(k)) s.file += k.key;
    return ret();
  }
  if (k.ctrl && (k.key === 'pgup' || k.key === 'pgdn')) {
    v = selectTab(v, (v.active + (k.key === 'pgup' ? -1 : 1) + v.tabs.length) % v.tabs.length);
    return ret();
  }
  if (k.key === 'right' && !k.ctrl && !k.alt && !activeDocsTab(v).search) {
    v = selectTab(v, (v.active + 1) % v.tabs.length);
    return ret();
  }
  if (k.ctrl && k.key === 'w') { v = closeTab(v, v.active); return ret(); }
  if (k.ctrl && k.key === 'd') return ret({ t: 'diff' });
  const tab = activeDocsTab(v);
  if (k.alt && !k.ctrl && k.key === 'o' && !tab.search) return ret({ t: 'jump' });
  const list = visibleEntries(v);
  if (tab.view.kind === 'chooser') {
    const items = chooserItems(v);
    if (k.key === 'enter') return ret(openItem(items[v.cursor]));
    if (k.key === 'escape' || k.key === 'tab') {
      if (k.key === 'escape' && v.filter) { v.filter = ''; v.cursor = homeCursor(v); v.top = null; }
      else if (v.lastTab) v = selectTab(v, v.lastTab);
      return ret();
    }
    // Codex's list keys too where the filter does not take them: Ctrl+K, Ctrl+F, Home and End (its Ctrl+B is herdr's prefix).
    let delta = 0;
    if (k.key === 'up' || (k.ctrl && (k.key === 'p' || k.key === 'k'))) delta = -1;
    else if (k.key === 'down' || (k.ctrl && k.key === 'n')) delta = 1;
    else if (k.key === 'pgup') delta = -page;
    else if (k.key === 'pgdn' || (k.ctrl && k.key === 'f')) delta = page;
    else if (k.key === 'home') delta = -items.length;
    else if (k.key === 'end') delta = items.length;
    else if (k.ctrl && k.key === 'e') return ret(items[v.cursor]?.kind === 'file' ? { t: 'edit' } : null);
    else if (k.key === 'backspace') { v.filter = removeLast(v.filter); v.cursor = homeCursor(v); v.top = null; }
    else if (printable(k)) { v.filter += k.key; v.cursor = homeCursor(v); v.top = null; }
    if (delta) { v.cursor = clamp(v.cursor + delta, 0, items.length - 1); v.top = null; }
    return ret();
  }

  const max = Math.max(0, (doc?.rows.length ?? 0) - page);
  const scroll = (n: number): void => { v = setDocsTab(v, { ...tab, scroll: clamp(n, 0, max) }); };
  if ((k.ctrl && k.key === 'f') || (k.key === 'f3' && !tab.search)) {
    v = setDocsTab(v, { ...tab, search: tab.search ?? { query: '', match: -1 } });
    return ret();
  }
  if (tab.search) {
    if (k.key === 'escape') { v = setDocsTab(v, { ...tab, search: undefined }); return ret(); }
    const { query, match } = tab.search;
    const editing = printable(k) || k.key === 'backspace';
    const next = editing ? k.key === 'backspace' ? removeLast(query) : query + k.key : query;
    const matches = docMatches(doc, next)?.matches ?? [];
    const step = k.key === 'up' || (k.shift && (k.key === 'enter' || k.key === 'f3')) ? -1
      : ['enter', 'down', 'f3'].includes(k.key) ? 1 : 0;
    if (!editing && !step) return ret();
    let at = -1;
    if (matches.length) {
      const first = matches.findIndex((row) => row >= tab.scroll);
      at = editing ? (first < 0 ? 0 : first)
        : (clamp(match, 0, matches.length - 1) + step + matches.length) % matches.length;
    }
    v = setDocsTab(v, { ...tab, search: { query: next, match: at }, scroll: at < 0 ? tab.scroll : clamp(matches[at], 0, max) });
    return ret();
  }
  // > hides the pane to its rail, as › does; the list's filter, find and the save prompt take it as text instead.
  if (k.key === '>' && !k.ctrl && !k.alt && !embedded) return ret({ t: 'hide' });
  if (tab.view.kind === 'summary' && !k.ctrl && !k.alt && doc?.actions?.size) {
    const indices = [...doc.actions.keys()];
    const at = clamp(tab.view.cursor, 0, indices.length - 1);
    const delta = ({ j: 1, down: 1, k: -1, up: -1, home: -indices.length, end: indices.length } as Record<string, number>)[k.key];
    if (delta) {
      const cursor = clamp(at + delta, 0, indices.length - 1), row = doc.src[indices[cursor]];
      v = setDocsTab(v, { ...tab, view: { ...tab.view, cursor }, scroll: clamp(row < tab.scroll ? row : row >= tab.scroll + page ? row - page + 1 : tab.scroll, 0, max) });
      return ret();
    }
    if (k.key === 'enter') return ret({ t: 'summary-action', action: doc.actions.get(indices[at])! });
  }
  // A git tab's keys: its list's cursor, enter, w (the item's GitHub page) and r; esc from a detail back to the list.
  if (tab.view.kind === 'git') {
    const g = tab.view;
    const r = gitKey(g, tab.scroll, k, page, doc as GitDoc | null);
    if (r) {
      if (r.message) v.message = r.message;
      if (r.sel !== undefined || r.scroll !== undefined || r.detail !== undefined) {
        const detail = r.detail === undefined ? g.detail : r.detail ?? undefined;
        const listScroll = r.detail ? tab.scroll : g.listScroll;
        v = setDocsTab(v, { ...tab, view: { ...g, sel: r.sel ?? g.sel, detail, listScroll }, scroll: r.scroll ?? tab.scroll, ...(r.detail !== undefined ? { search: undefined } : {}) });
      }
      return ret(r.effect ?? null);
    }
  }
  // The tracelet's keys: its session's trace, the trace's export, and its folder. The rest scroll it as a file's do.
  if (tab.view.kind === 'tracelet' && !k.ctrl && !k.alt) {
    if (k.key === 't') return ret({ t: 'trace' });
    if (k.key === 'x') return ret({ t: 'export' });
    if (k.key === 'o') return ret({ t: 'reveal' });
  }
  if (tab.view.kind === 'trace') {
    const t = tab.view;
    const plain = !k.ctrl && !k.alt;
    if (t.mode === 'diff') {
      if (plain && ['escape', 'q', 'backspace', 'h', 'left', 'enter'].includes(k.key)) {
        v = setDocsTab(v, { ...tab, view: { ...t, mode: 'view', edit: undefined }, scroll: t.viewScroll ?? 0, search: undefined });
        return ret();
      }
    } else if (plain && (k.key === 'v' || (embedded && k.key === 'V'))) {
      v = setDocsTab(v, t.mode === 'raw' ? { ...tab, view: { ...t, mode: 'view' }, scroll: t.viewScroll ?? 0, search: undefined }
        : { ...tab, view: { ...t, mode: 'raw', viewScroll: tab.scroll }, scroll: 0, search: undefined });
      return ret();
    } else if (plain && k.key === 'r') return ret({ t: 'trace-rebuild' });
    else if (plain && !t.file && k.key === 'x') return ret({ t: 'export' });
    else if (plain && !t.file && k.key === 'o') return ret({ t: 'reveal' });
    if (t.mode === 'view' && doc?.src.length) {
      // The view's keys move a cursor over its lines, as `oak tui --open` does; the page follows it.
      const lines = doc.src.length;
      const rowOf = (line: number): number => doc.src[line] ?? doc.rows.length;
      const pageStep = Math.max(1, page - 1);
      const step = k.ctrl && !k.alt && k.key === 'u' ? -Math.max(1, Math.floor(page / 2)) : !plain ? 0
        : ({ j: 1, down: 1, k: -1, up: -1, ' ': pageStep, pgdn: pageStep, b: -pageStep, pgup: -pageStep, g: -lines, home: -lines, G: lines, end: lines } as Record<string, number>)[k.key] ?? 0;
      if (step) {
        let cursor = clamp(t.cursor, 0, lines - 1);
        // A cursor out of sight (find, the wheel or a resize moved the page) moves on from the top of the page.
        if (rowOf(cursor) < tab.scroll || rowOf(cursor) >= tab.scroll + page) {
          cursor = 0;
          while (cursor + 1 < lines && rowOf(cursor + 1) <= tab.scroll) cursor++;
        }
        cursor = clamp(cursor + step, 0, lines - 1);
        const first = rowOf(cursor), last = rowOf(cursor + 1);
        const top = first < tab.scroll ? first : last > tab.scroll + page ? Math.min(first, last - page) : tab.scroll;
        v = setDocsTab(v, { ...tab, view: { ...t, cursor }, scroll: clamp(top, 0, max) });
        return ret();
      }
      if (plain && k.key === 'enter') {
        const edit = doc.edits?.get(t.cursor);
        if (edit !== undefined) v = setDocsTab(v, { ...tab, view: { ...t, mode: 'diff', edit, viewScroll: tab.scroll }, scroll: 0, search: undefined });
        return ret();
      }
    }
  }
  // Codex's pager key where the pane's own leave it free: Ctrl+U, half a page up.
  if (k.ctrl && !k.alt && k.key === 'u') { scroll(tab.scroll - Math.max(1, Math.floor(page / 2))); return ret(); }
  if (k.ctrl || k.alt) return ret();
  const file = tab.view.kind === 'file' ? tab.view.file : null;
  // A trace file steps through the list as a file does.
  const stepping = file ?? (tab.view.kind === 'trace' ? tab.view.file ?? null : null);
  switch (k.key) {
    case 'j': case 'down': scroll(tab.scroll + 1); break;
    case 'k': case 'up': scroll(tab.scroll - 1); break;
    case ' ': case 'pgdn': scroll(tab.scroll + Math.max(1, page - 1)); break;
    case 'b': case 'pgup': scroll(tab.scroll - Math.max(1, page - 1)); break;
    case 'g': case 'home': scroll(0); break;
    case 'G': case 'end': scroll(max); break;
    case 'n': case ']': case 'p': case '[': {
      if (tab.view.kind === 'transcript') {
        // The next or previous subagent or side chat in the list.
        const items = chooserItems(v);
        const shown = items.filter((item) => item.kind === 'transcript');
        if (!shown.length) break;
        const id = tab.view.id;
        const at = shown.findIndex((item) => item.kind === 'transcript' && item.transcript.id === id);
        const next = k.key === 'n' || k.key === ']';
        const to = ((at < 0 ? (next ? -1 : 0) : at) + (next ? 1 : -1) + shown.length) % shown.length;
        v.cursor = items.indexOf(shown[to]);
        v.top = null;
        return ret(openItem(shown[to]));
      }
      if (!stepping || !list.length) break;
      const next = k.key === 'n' || k.key === ']';
      const at = list.findIndex((e) => e.file === stepping);
      const to = ((at < 0 ? (next ? -1 : 0) : at) + (next ? 1 : -1) + list.length) % list.length;
      v.cursor = chooserItems(v).findIndex((item) => item.kind === 'file' && item.entry === list[to]);
      v.top = null;
      return ret({ t: 'show', file: list[to].file });
    }
    case 'e': if (file) return ret({ t: 'edit' }); break;
    case 'c': if (file) return ret({ t: 'copy', file }); break;
    case 'd': if (file) return ret({ t: 'diff', file }); break;
    case '/': v.filter = ''; v.cursor = homeCursor(v); v.top = null; v = selectTab(v, 0); break;
    case 'q': case 'escape': case 'backspace': case 'h': case 'left': v = selectTab(v, 0); break;
  }
  return ret();
}

const fit = (s: string, cols: number): string[] => s ? wrapVisible(s, cols) : [''];
/** A trace tab's keys: export and the tracelet's folder for the session's own trace only. */
const traceKeys = (t: Extract<DocsTabView, { kind: 'trace' }>): string => t.mode === 'diff' ? 'j/k scroll · ctrl+f find · esc back'
  : `${t.mode === 'view' ? 'j/k move · enter edit diff · v raw JSON' : 'j/k scroll · v rendered'} · ${t.file ? 'n/p next/prev · r reload' : 'x export · o tracelet folder · r rebuild'} · ctrl+f find · q list`;
const dim = (s: string, depth: string): string => depth === 'none' ? s : `\x1b[2m${s}\x1b[22m`;
const bold = (s: string, depth: string): string => depth === 'none' ? s : `\x1b[1m${s}\x1b[22m`;
const inverse = (s: string, depth: string): string => depth === 'none' ? s.replace(/^ /, '›') : `\x1b[7m${s}\x1b[27m`;
const hover = (s: string): string => `\x1b[4m${s}\x1b[24m`;
/** The theme's selection ground (OAK's, glyphs.ts), bright black with 16 colours: the active tab, a cited range. */
const ground = (depth: string): string => `\x1b[${depth === '16' ? '100' : surfaceParams('selection', depth)}m`;
const shade = (s: string, depth: string): string => depth === 'none' ? s.replace(/^ (.*) $/, '[$1]') : `${ground(depth)}${s}\x1b[49m`;
/** OAK's accent, as its own active tab: the panel's ink on the coral (black on yellow with 16 colours). The `+` while the
 *  list is shown, and the list's selected row. A reset inside `s` (a wrapped row closes its styles) turns the colours
 *  back on, so the bar runs to its end. */
const accent = (s: string, depth: string): string => {
  if (depth === 'none') return s;
  const on = depth === '16' ? '\x1b[30;43m' : `\x1b[${hueParams('accent', depth, true)};${surfaceParams('panel', depth, true)}m`;
  return on + s.replace(/\x1b\[0m/g, `\x1b[0m${on}`) + '\x1b[39;49m';
};

interface DocsHit { row: number; from: number; to: number; kind: 'tab' | 'close' | 'item' | 'link' | 'hide' | 'expand' | 'rail-item' | 'jump' | 'summary-action'; index: number; url?: string }
/** `body`: the line the document's rows start on, where a pointer's row is a row of the document (docsMouse). */
export interface DocsLayout { lines: string[]; hits: DocsHit[]; page: number; top: number; body: number }

const hitId = (hit: DocsHit): string => `${hit.kind}:${hit.index}`;
const paintHit = (s: string, v: DocsView, hit: DocsHit): string => v.hover === hitId(hit) ? hover(s) : s;

/**
 * The rail, the pane hidden: ‹ at the top, which brings it back, then its open tabs' names, wrapped, the active one shaded;
 * a name brings it back on that tab. The last column stays empty, as everywhere in the pane.
 */
function railLayout(v: DocsView, cols: number, rows: number, depth: string): DocsLayout {
  const width = Math.max(1, cols - 1);
  const hits: DocsHit[] = [{ row: 0, from: 0, to: Math.max(1, Math.min(cols, 3)), kind: 'expand', index: 0 }];
  const lines = [(width >= 2 ? ' ' : '') + paintHit('‹', v, hits[0]), ''];
  const footer = fit(dim(v.notice.startsWith('Summary:') ? '! stale · < show' : '< show', depth), width);
  // Every provider supplies the same optional rail form; no facts are computed here. Ignore the list filter.
  chooserItems({ ...v, filter: '' }).forEach((item, index) => {
    if (!item.rail) return;
    const tone = item.rail.tone;
    const ink = tone && hueParams(({ ok: 'kept', busy: 'live', warn: 'pending', bad: 'risk' } as const)[tone], depth);
    for (const part of item.rail.text.split('\n')) for (const line of fit(sanitizeCell(part), width)) {
      if (lines.length >= rows - footer.length) break;
      const hit: DocsHit = { row: lines.length, from: 0, to: cols, kind: 'rail-item', index };
      hits.push(hit);
      lines.push(paintHit(ink ? `\x1b[${ink}m${line}\x1b[0m` : line, v, hit));
    }
  });
  for (let i = 1; i < v.tabs.length; i++) {
    const hit: DocsHit = { row: 0, from: 0, to: cols, kind: 'tab', index: i };
    for (const line of fit(sanitizeCell(v.tabs[i].view.title), Math.max(1, width - 1))) {
      if (lines.length >= rows - footer.length) break;
      hits.push({ ...hit, row: lines.length });
      const cell = ' ' + line + ' '.repeat(Math.max(0, width - 1 - displayWidth(line)));
      lines.push(i === v.active ? (depth === 'none' ? cell.replace(/^ /, '›') : shade(paintHit(cell, v, hit), depth)) : paintHit(cell, v, hit));
    }
  }
  while (lines.length < rows - footer.length) lines.push('');
  return { lines: [...lines, ...footer].slice(0, rows).map(line => depth === 'none' ? stripSgr(line) : line), hits, page: 0, top: 0, body: 0 };
}

/** Layout and hit boxes are built together, using display cells for wrapped paths and wide tab titles. */
export function docsLayout(v: DocsView, cols: number, rows: number, doc: RenderedDoc | null, depth: string, embedded = false): DocsLayout {
  if (!embedded && v.collapsed) return railLayout(v, cols, rows, depth);
  const hits: DocsHit[] = [];
  const tab = activeDocsTab(v);
  // The tab bar, as Codex's sidebar draws it: the open tabs from the left, the active one on grey; at the right end `+`,
  // the list of what can be opened (on blue while it is shown), then `›`, which hides the pane, when there is room. The
  // last column stays empty: a row's erase-to-end after a character in the last column clears that character (the
  // cursor waits on it to wrap).
  const hide = !embedded && cols >= 12;
  const plusAt = Math.max(0, cols - (hide ? 6 : 4));
  const width = Math.max(0, plusAt - 1);
  let strip = '', col = 0;
  const addTab = (index: number): void => {
    const label = sanitizeCell(v.tabs[index].view.title);
    const hit: DocsHit = { row: 0, from: col, to: col + displayWidth(label) + 2, kind: 'tab', index };
    const close: DocsHit = { row: 0, from: hit.to, to: hit.to + 2, kind: 'close', index };
    hits.push(hit, close);
    const piece = ` ${paintHit(label, v, hit)} ${paintHit('×', v, close)} `;
    strip += index === v.active ? shade(piece, depth) : piece;
    col = close.to;
  };
  const widths = v.tabs.map((t) => (displayWidth(sanitizeCell(t.view.title)) || 1) + 4);
  // Keep the active tab in view when the bar is full.
  let start = 1;
  let need = widths.slice(1, v.active + 1).reduce((sum, w) => sum + w, 0);
  while (start < v.active && need > width) need -= widths[start++];
  // A name too wide for the strip wraps below its controls. Keep the usual window of whole tabs
  // when they fit; a long active name must not lose the part that distinguishes it from another file.
  const wrappedTab = v.active > 0 && widths[start] > width ? start : -1;
  for (let i = start; wrappedTab < 0 && i < v.tabs.length && width - col >= 5; i++) {
    if (col + widths[i] > width) break;
    addTab(i);
  }
  if (cols >= 4) {
    const plus: DocsHit = { row: 0, from: plusAt, to: plusAt + 3, kind: 'tab', index: 0 };
    hits.push(plus);
    const button = depth === 'none' && v.active === 0 ? '[+]' : ` ${paintHit('+', v, plus)} `;
    strip += ' '.repeat(Math.max(0, plusAt - col)) + (v.active === 0 ? accent(button, depth) : button);
    if (hide) {
      const away: DocsHit = { row: 0, from: cols - 3, to: cols, kind: 'hide', index: 0 };
      hits.push(away);
      strip += ' ' + paintHit('›', v, away);
    }
  }

  const list = visibleEntries(v);
  const listed = chooserItems(v);
  const choices = pickerChoices(v);
  const location = tab.view.kind === 'file' ? tab.view : null;
  const file = 'file' in tab.view ? tab.view.file : undefined;
  const at = location ? list.findIndex((e) => e.file === location.file) : -1;
  const id = tab.view.kind === 'transcript' ? tab.view.id : '';
  const transcript = v.transcripts.find((t) => t.id === id);
  const total = v.entries.length + v.transcripts.length + (v.store ? 1 : 0) + (v.git?.rows.length ?? 0);
  const out = [strip];
  if (wrappedTab >= 0) {
    const padded = cols >= 6;
    const parts = fit(sanitizeCell(v.tabs[wrappedTab].view.title), Math.max(1, cols - (padded ? 5 : 1)));
    parts.forEach((label, i) => {
      const hit: DocsHit = { row: out.length, from: 0, to: displayWidth(label) + (padded ? 2 : 0), kind: 'tab', index: wrappedTab };
      hits.push(hit);
      let piece = padded ? ` ${paintHit(label, v, hit)} ` : paintHit(label, v, hit);
      if (padded && i === parts.length - 1) {
        const close: DocsHit = { row: out.length, from: hit.to, to: hit.to + 2, kind: 'close', index: wrappedTab };
        hits.push(close);
        piece += paintHit('×', v, close) + ' ';
      }
      out.push(wrappedTab === v.active ? shade(piece, depth) : piece);
    });
    if (!padded) {
      const close: DocsHit = { row: out.length, from: 0, to: 1, kind: 'close', index: wrappedTab };
      hits.push(close);
      out.push(paintHit('×', v, close));
    }
  }
  if (!v.save && (v.picker || tab.view.kind === 'chooser')) {
    // The list's heading, as Codex's "Open in sidebar", with the session the pane follows on its right when it fits.
    const heading = v.picker ? 'Open a path' : 'Open in sidebar';
    const title = v.picker ? '' : sanitizeCell(v.title);
    const gap = cols - 1 - displayWidth(heading) - displayWidth(title);
    out.push('');
    if (title && gap >= 2) out.push(bold(heading, depth) + ' '.repeat(gap) + dim(title, depth));
    else out.push(...fit(bold(heading, depth), cols).slice(0, 1), ...(title ? fit(dim(title, depth), cols).slice(0, 2) : []));
    const filter = v.picker ? `Filter: ${v.picker.filter}▏  ${choices.length} paths · enter open · esc cancel`
      : v.filter ? `Filter: ${v.filter}▏  ${listed.length} of ${total}` : '';
    if (filter) out.push(...fit(dim(sanitizeCell(filter), depth), cols).slice(0, 2));
    out.push('');
  } else {
    const sub = v.save ? 'Export preview · enter saves · esc cancels'
      : tab.view.kind === 'transcript' ? (transcript ? `${transcript.kind === 'side-chat' ? 'Side chat' : 'Subagent'} · ${transcript.status}` : 'No longer listed')
      : tab.view.kind === 'trace' ? (tab.view.mode === 'diff' ? `Diff · edit #${tab.view.edit} · read-only` : doc?.status ?? (tab.view.file ? 'Trace file' : 'Session trace'))
      : tab.view.kind === 'tracelet' ? doc?.status ?? 'Tracelet'
      : tab.view.kind === 'summary' ? v.observatory.find(r => r.id === (tab.view as { id: string }).id)?.label ?? 'Summary unavailable'
      : tab.view.kind === 'pending' ? 'Captured pending edits · read-only'
      : tab.view.kind === 'git' ? doc?.status ?? GIT_TITLES[tab.view.git]
      : file ? `${file}${at >= 0 ? `  ${at + 1}/${list.length}` : ''}` : 'Working tree';
    out.push(...fit(dim(sanitizeCell(sub), depth), cols).slice(0, 2));
  }
  if (!v.picker && !v.save && !tab.search && (tab.view.kind === 'summary' || tab.view.kind === 'pending')) {
    const review = tab.view.kind === 'pending' || tab.view.id === 'pending';
    for (const line of fit(`↗ ${review ? 'Review' : 'Observatory'} · alt+o`, cols)) {
      const hit: DocsHit = { row: out.length, from: 0, to: cols, kind: 'jump', index: 0 };
      hits.push(hit);
      out.push(paintHit(line, v, hit));
    }
  }
  if (v.save) out.push(...fit(sanitizeCell(`Save to ${v.save.file}▏${v.save.overwrites ? ' · overwrites existing file' : ''}`), cols).slice(0, 2));
  const search = tab.search && !v.picker ? docMatches(doc, tab.search.query) : undefined;
  const count = search?.matches.length ?? 0;
  const selected = count ? clamp(tab.search!.match, 0, count - 1) : -1;
  if (tab.search && !v.picker) {
    out.push(...fit(`Find: ${sanitizeCell(tab.search.query)}▏  ${count ? `${selected + 1}/${count}` : '0 matches'}`, cols));
  }
  const selecting = !v.picker && !v.save && tab.view.kind !== 'chooser' && liveSelection(tab.select, doc);
  const keys = v.picker || v.save ? '' : selecting ? 'ctrl+c copy · shift+arrows extend · esc clear' : tab.search ? '↑/↓ next/prev · esc close find'
    : tab.view.kind === 'trace' ? traceKeys(tab.view).replace(/\bv /g, embedded ? 'V ' : 'v ')
    : tab.view.kind === 'tracelet' ? 'j/k scroll · t trace · x export trace · o folder · ctrl+f find · q list'
    : tab.view.kind === 'summary' ? '↑/↓ select · enter open · alt+o jump · ctrl+f find · q list'
    : tab.view.kind === 'pending' ? 'j/k scroll · alt+o Review · ctrl+f find · q list'
    : tab.view.kind === 'git' ? (tab.view.detail ? 'j/k scroll · w on GitHub · r read again · ctrl+f find · esc back'
      : 'j/k move · enter open · w on GitHub · r read again · ctrl+f find · q list')
    : tab.view.kind === 'file' ? 'j/k scroll · n/p next/prev · e edit · c copy path · d file diff · ctrl+f find · q list'
    : tab.view.kind === 'diff' ? 'j/k scroll · ctrl+f find · q list'
    : tab.view.kind === 'transcript' ? 'j/k scroll · G follow · n/p next/prev · ctrl+f find · q list'
    : 'type to filter · ↑/↓ · enter read · ctrl+e edit · ctrl+d diff';
  const typing = !!(v.picker || v.save || tab.search) || tab.view.kind === 'chooser';
  const footer = fit(v.message ? sanitizeCell(v.message) : dim(`${keys}${keys ? ' · ' : ''}ctrl+pgup/pgdn tabs · ctrl+w close tab${typing || embedded ? '' : ' · > hide'}`, depth), cols);
  const page = Math.max(0, rows - out.length - footer.length);
  const body: string[] = [];
  let top = 0;
  if (v.save) {
    for (const line of (v.save.lines ?? ['Building the export preview…']).slice(v.save.scroll)) {
      if (body.length >= page) break;
      body.push(...fit(sanitizeCell(line), cols).slice(0, page - body.length));
    }
  } else if (!v.picker && tab.view.kind !== 'chooser') {
    const gutter = doc?.gutter ?? 0;
    const textCols = cols - gutter;
    const first = location?.line && doc ? doc.src[location.line - 1] : undefined;
    const last = location?.line && doc ? doc.src[location.endLine ?? location.line] ?? doc.rows.length : undefined;
    // A trace's cursor line, drawn inverse: Enter on an edit's line shows its diff.
    const line = tab.view.kind === 'trace' && tab.view.mode === 'view' && doc?.src.length ? clamp(tab.view.cursor, 0, doc.src.length - 1) : -1;
    const picked = line < 0 ? null : [doc!.src[line], doc!.src[line + 1] ?? doc!.rows.length];
    for (let i = tab.scroll; doc && i < doc.rows.length && body.length < page; i++) {
      let s = doc.rows[i];
      const plain = stripSgr(doc.rows[i]);
      // The selection in reverse video, as OAK draws its own drag selection (app.ts), under find's marks.
      const cells = selecting ? selectedCells(tab.select!, i, displayWidth(plain)) : null;
      if (cells) s = depth === 'none' ? underlineVisibleSpan(s, cells[0], cells[1] - 1) : reverseVisibleSpan(s, cells[0], cells[1] - 1);
      for (const { from, to, match } of search?.byRow.get(i) ?? []) {
        const left = displayWidth(plain.slice(0, from));
        if (match === selected) {
          // Bold the current result without changing the cells used by the other matches.
          s = reverseVisibleSpan(s, left, displayWidth(plain.slice(0, to)) - 1, depth === 'none' ? undefined : '\x1b[1;30;43m');
        } else s = reverseVisibleSpan(s, left, displayWidth(plain.slice(0, to)) - 1);
      }
      if (first !== undefined && last !== undefined && i >= first && i < last) {
        s = depth === 'none' ? hover(s) : `${ground(depth)}${s.replace(/\x1b\[0m/g, `\x1b[0m${ground(depth)}`)}${' '.repeat(Math.max(0, textCols - displayWidth(plain)))}\x1b[49m`;
      }
      if (picked && i >= picked[0] && i < picked[1]) s = inverse(s + ' '.repeat(Math.max(0, textCols - displayWidth(plain))), depth);
      if (tab.view.kind === 'summary' && doc.actions) {
        const actions = [...doc.actions.keys()];
        const index = actions.findIndex(line => i >= doc.src[line] && i < (doc.src[line + 1] ?? doc.rows.length));
        if (index >= 0) {
          hits.push({ row: out.length + body.length, from: 0, to: cols, kind: 'summary-action', index: actions[index] });
          if (index === clamp(tab.view.cursor, 0, actions.length - 1)) s = inverse(s, depth);
        }
      }
      const links = doc.links?.get(i);
      // A local file link opens in the pane when clicked, as a document link does in Codex's sidebar.
      for (const l of links ?? []) if (/^file:/i.test(l.url)) hits.push({ row: out.length + body.length, from: gutter + l.from, to: gutter + l.to, kind: 'link', index: i, url: l.url });
      const number = doc.lineNumbers?.[i];
      const prefix = gutter ? dim(String(number || '').padStart(gutter - 1) + ' ', depth) : '';
      body.push(prefix + (links ? hyperlinks(s, links) : s));
    }
  } else {
    // The rows as Codex's sidebar lists them: a file's name with its folder dimmed after it; a subagent's or side chat's
    // mark, title and status; the Tracelet first, with what it is on its right. A row leaves the last column empty. A
    // mark is joined to its name by a no-break space, so a long name wraps beside its mark, not under it.
    const fileRow = (file: string, at = '', note = ''): { text: string; hint?: string } => {
      const shown = docsDisplayPath(file, v.cwd, v.home);
      const dir = path.dirname(shown);
      return { text: `·\u00a0${sanitizeCell(path.basename(shown) + at)}${dir === '.' ? '' : `  ${dim(sanitizeCell(dir), depth)}`}${note ? ` ${dim(note, depth)}` : ''}` };
    };
    const items = v.picker ? choices.map((c) => fileRow(c.file, c.line ? `:${c.line}${c.endLine ? `-${c.endLine}` : c.col ? `:${c.col}` : ''}` : ''))
      : listed.map((item) => item.kind === 'file' ? fileRow(item.entry.file, '', item.entry.byHand ? '(opened)' : item.entry.access === 'read' ? '(read)' : '')
        : item.kind === 'store' ? { text: '≡ Tracelet', hint: sanitizeCell(v.store?.copy ? `Copy from ${v.store.copy}` : 'This session\'s activity') }
        : item.kind === 'summary' ? { text: sanitizeCell(item.summary.label) }
        : item.kind === 'git' ? { text: `${GIT_MARKS[item.git]}\u00a0${sanitizeCell(item.label)}` }
        : { text: `${STATUS_MARK[item.transcript.status]}\u00a0${sanitizeCell(item.transcript.title)}  ${dim(item.transcript.status, depth)}` });
    const cursor = v.picker?.cursor ?? v.cursor;
    // A section's heading, with its count, rides on its first row's block, so scrolling and the cursor still count items.
    const counted = (kind: string): number => listed.filter((item) => (item.kind === 'transcript' ? item.transcript.kind : item.kind) === kind).length;
    const section = (name: string, kind: string): string[] => fit(`${bold(name, depth)}  ${counted(kind)}`, cols);
    const heads = (v.picker ? [] : listed).map((item, i): string[] => {
      const before = listed[i - 1];
      const gap = i ? [''] : [];
      if (item.kind === 'store' || item.kind === 'summary') return [];
      // The git rows' block: its heading names the branch.
      if (item.kind === 'git') return before?.kind === 'git' ? [] : [...gap, ...fit(`${bold('Git', depth)}  ${dim(sanitizeCell(v.git?.branch ?? 'detached HEAD'), depth)}`, cols), ''];
      if (item.kind === 'file') return before?.kind === 'file' ? [] : [...gap, ...section('Files', 'file'), ''];
      if (before?.kind === 'transcript' && before.transcript.kind === item.transcript.kind) return [];
      return [...gap, ...section(item.transcript.kind === 'side-chat' ? 'Side chats' : 'Subagents', item.transcript.kind), ''];
    });
    // The Tracelet row alone: the session has no files, as an empty list said before it was there.
    const tail = !v.picker && !v.filter && listed.length > 0 && listed.every((item) => item.kind === 'store' || item.kind === 'summary' || item.kind === 'git')
      ? ['', ...section('Files', 'file'), '', ...fit('No files from this session yet.', cols)] : [];
    // A subagent's own subagents are indented under it (wrapping starts each row bare, so the indent is added after).
    const blocks = items.map(({ text, hint }, i) => {
      const item = v.picker ? undefined : listed[i];
      const indent = item?.kind === 'transcript' ? '  '.repeat(clamp(item.transcript.depth - 1, 0, Math.max(0, Math.floor((cols - 8) / 2)))) : '';
      const room = Math.max(1, cols - 3 - indent.length);
      const used = displayWidth(stripSgr(text));
      const row = !hint ? text : used + 2 + displayWidth(hint) <= room ? text + ' '.repeat(room - used - displayWidth(hint)) + dim(hint, depth) : `${text}  ${dim(hint, depth)}`;
      return [...(heads[i] ?? []), ...fit(row, room).map((line, j) => indent + (j ? line : line.replace('\u00a0', ' ')))];
    });
    const manualTop = v.picker ? v.picker.top : v.top;
    if (manualTop !== null) top = clamp(manualTop, 0, items.length - 1);
    else {
      top = clamp(cursor, 0, blocks.length - 1);
      let used = blocks[top]?.length ?? 0;
      while (top > 0 && used + blocks[top - 1].length <= page) used += blocks[--top].length;
    }
    for (let i = top; i < blocks.length && body.length < page; i++) {
      blocks[i].forEach((line, j) => {
        if (body.length >= page) return;
        const head = heads[i]?.length ?? 0;
        if (j < head) return void body.push(line);
        const text = (j === head && i === cursor ? '› ' : '  ') + line;
        const hit: DocsHit = { row: out.length + body.length, from: 0, to: cols, kind: 'item', index: i };
        hits.push(hit);
        // The selected item is a bar across the pane, as in Codex's sidebar.
        body.push(paintHit(i === cursor ? accent(text + ' '.repeat(Math.max(0, cols - 1 - displayWidth(stripSgr(text)))), depth) : text, v, hit));
      });
    }
    if (body.length < page) body.push(...tail.slice(0, page - body.length));
    if (!items.length) {
      const empty = v.picker ? "No file paths on the agent's screen or in this session." : v.filter ? 'Nothing matches the filter.' : 'No files from this session yet.';
      body.push(...fit(empty, cols).slice(0, page));
    }
    if (v.notice) body.push(...fit(dim(sanitizeCell(v.notice), depth), cols).slice(0, page - body.length));
  }
  while (body.length < page) body.push('');
  return { lines: [...out, ...body, ...footer].slice(0, rows).map(line => depth === 'none' ? stripSgr(line) : line), hits, page, top, body: out.length };
}

/**
 * A row with its links as OSC 8 hyperlinks, opened and closed at their display columns: herdr opens a Ctrl+clicked
 * `http`/`https` link itself and sends a `file://` link to the docs pane (`[[link_handlers]]`). Added last, after find
 * and citation highlighting, since nothing that measures a row reads OSC.
 */
export function hyperlinks(s: string, links: { from: number; to: number; url: string }[]): string {
  const marks = links.filter((l) => /^(https?|file):/i.test(l.url) && !/[\x00-\x1f\x7f]/.test(l.url) && l.to > l.from)
    .flatMap((l) => [{ col: l.from, seq: `\x1b]8;;${l.url}\x1b\\` }, { col: l.to, seq: '\x1b]8;;\x1b\\' }]).sort((a, b) => a.col - b.col);
  if (!marks.length) return s;
  let out = '';
  let col = 0;
  let m = 0;
  for (let i = 0; i < s.length;) {
    if (s[i] === '\x1b') {
      const sgr = /^\x1b\[[0-9;]*m/.exec(s.slice(i, i + 32));
      if (sgr) { out += sgr[0]; i += sgr[0].length; continue; }
    }
    while (m < marks.length && marks[m].col <= col) out += marks[m++].seq;
    const cp = s.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    out += ch;
    col += displayWidth(ch);
    i += ch.length;
  }
  while (m < marks.length) out += marks[m++].seq;
  return out;
}

export function docsFrame(v: DocsView, cols: number, rows: number, doc: RenderedDoc | null, depth: string): string[] {
  return docsLayout(v, cols, rows, doc, depth).lines;
}

export function docsMouse(v0: DocsView, m: MouseEvent, layout: DocsLayout, doc: RenderedDoc | null): DocsAction {
  let v = v0;
  const hit = layout.hits.find((h) => h.row === m.row && h.from <= m.col && m.col < h.to);
  const tab = activeDocsTab(v);
  // A document's rows, where a left drag selects (docs-select.ts): the caret under the pointer, held to the rows shown.
  const reading = !!doc && !v.collapsed && !v.picker && !v.save && tab.view.kind !== 'chooser' && layout.page > 0;
  const pointer = () => caretAt(doc!, tab.scroll + clamp(m.row - layout.body, 0, layout.page - 1), m.col - docGutter(doc));
  const drag = tab.select?.drag;
  if (drag && reading && (m.kind === 'move' || m.kind === 'up')) {
    // The press's cell to the pointer's, both included, whichever way it went. Motion with no button held says that the
    // release was lost (let go outside the pane): it ends the drag where it was, as a release does.
    const lost = m.kind === 'move' && m.button === 3;
    const at = lost ? null : pointer();
    const moved = drag.moved || (!!at && (at.row !== drag.at.row || at.col !== drag.at.col));
    const select: DocsSelection = !at ? tab.select! : at.row > drag.at.row || (at.row === drag.at.row && at.col >= drag.at.col)
      ? { anchor: drag.at, head: { row: at.row, col: at.col + 1 }, doc: doc!, drag: { at: drag.at, moved } }
      : { anchor: { row: drag.at.row, col: drag.at.col + 1 }, head: at, doc: doc!, drag: { at: drag.at, moved } };
    if (m.kind === 'move' && !lost) return { v: setDocsTab(v, { ...tab, select }), effect: null };
    // Let go: a drag keeps its selection and copies it, as OAK's own drag does; a click leaves none.
    const kept = moved ? { anchor: select.anchor, head: select.head, doc: doc! } : undefined;
    return { v: setDocsTab(v, { ...tab, select: kept }), effect: kept ? { t: 'copy-select' } : null };
  }
  if (m.kind === 'down' && m.button === 2 && reading && liveSelection(tab.select, doc)) return { v, effect: { t: 'copy-select' } };
  if (m.kind === 'down' && m.button === 0 && !m.ctrl && !m.alt && !m.shift && reading && hit?.kind !== 'link' && hit?.kind !== 'summary-action'
    && m.row >= layout.body && m.row < layout.body + layout.page) {
    const at = pointer();
    return { v: setDocsTab({ ...v, hover: '' }, { ...tab, select: { anchor: at, head: at, doc: doc!, drag: { at, moved: false } } }), effect: null };
  }
  if (m.kind === 'move') {
    const hovered = hit && hit.kind !== 'link' ? hitId(hit) : '';
    if (hovered !== v.hover) v = { ...v, hover: hovered };
  }
  else if (v.collapsed) {
    if (m.kind === 'down' && m.button === 0 && !m.ctrl && !m.alt && !m.shift && hit?.kind === 'rail-item') {
      return { v, effect: { t: 'rail-item', item: chooserItems({ ...v, filter: '' })[hit.index] } };
    }
    // The rail: ‹ brings the pane back, a tab's name brings it back on that tab; the wheel and the rest do nothing.
    if (m.kind === 'down' && m.button === 0 && !m.ctrl && !m.alt && !m.shift && (hit?.kind === 'expand' || hit?.kind === 'tab')) {
      return { v: hit.kind === 'tab' ? selectTab(v, hit.index) : { ...v, hover: '' }, effect: { t: 'expand' } };
    }
  } else if (m.kind === 'wheel-up' || m.kind === 'wheel-down') {
    const d = m.kind === 'wheel-up' ? -3 : 3;
    if (m.row === 0 || hit?.kind === 'tab' || hit?.kind === 'close') return { v: selectTab(v, (v.active + Math.sign(d) + v.tabs.length) % v.tabs.length), effect: null };
    const tab = activeDocsTab(v);
    const list = v.picker ? pickerChoices(v) : chooserItems(v);
    const top = clamp(layout.top + d, 0, list.length - 1);
    v = { ...v, hover: '' };
    if (v.picker) v.picker = { ...v.picker, top };
    else if (tab.view.kind === 'chooser') v.top = top;
    else v = setDocsTab(v, { ...tab, scroll: clamp(tab.scroll + d, 0, Math.max(0, (doc?.rows.length ?? 0) - layout.page)) });
  } else if (m.kind === 'down' && m.button === 0 && !m.alt && !m.shift && hit?.kind === 'link') {
    // A plain click, or a Ctrl+click that herdr passed on instead of opening the link itself.
    const location = linkLocation(hit.url!);
    if (location) return { v, effect: { t: 'show', ...location, byHand: true } };
  } else if (m.kind === 'down' && m.button === 0 && !m.ctrl && !m.alt && !m.shift && hit) {
    if (hit.kind === 'jump') return { v, effect: { t: 'jump' } };
    if (hit.kind === 'summary-action' && doc?.actions?.has(hit.index)) return { v, effect: { t: 'summary-action', action: doc.actions.get(hit.index)! } };
    if (hit.kind === 'hide') return { v: { ...v, hover: '' }, effect: { t: 'hide' } };
    if (hit.kind === 'tab') v = selectTab(v, hit.index);
    else if (hit.kind === 'close') v = closeTab(v, hit.index);
    else if (v.picker) {
      const choice = pickerChoices(v)[hit.index];
      if (choice) return { v, effect: { t: 'show', ...choice, byHand: true } };
    } else {
      const item = chooserItems(v)[hit.index];
      if (item) return { v: { ...v, cursor: hit.index }, effect: openItem(item) };
    }
  }
  return { v, effect: null };
}

export const docsPathCopy = (file: string): string => `\x1b]52;c;${Buffer.from(path.resolve(file)).toString('base64')}\x07`;
