/**
 * The session docs pane: the markdown files an agent session wrote, beside the agent's herdr pane, read rendered and
 * edited in a terminal editor. herdr starts it as OAK's plugin pane (`oak docs __pane`); an opener (core session-docs.ts)
 * has already taken the tab's lock, which this process claims as its own.
 *
 * This process owns retarget and close: it follows `pane.focused` itself (core docsPaneController), moves to the newly
 * focused agent when it is that agent's right-hand neighbour, and otherwise ends itself, recording that it did so first
 * so an opener can tell it from a hand close. It never ends while its editor runs.
 *
 * The view is a pure function of `DocsView` (docsFrame, docsKey, renderDoc); `runDocsPane` wires it to the terminal,
 * herdr, the index and the file system.
 */
import type { ChildProcess } from 'child_process';
import * as fs from 'fs';
import { isUtf8 } from 'node:buffer';
import * as os from 'os';
import * as path from 'path';
import * as core from '@oak-observatory/core';
import { createDecoder } from './input';
import { colorDepth as detectColorDepth, setTheme } from './glyphs';
import { sanitizeCell, stripSgr, wrapVisible } from './textwidth';
import { activeDocsTab, chooserItems, clamp, docsKey, docsLayout, docsMouse, docsPathCopy, emptyDocsView, followDocsTail,
  homeCursor, scrollToDocsCitation, setDocsTab, showDocsTab, type DocsEntry, type DocsItem, type DocsTabView, type DocsView } from './docs-view';
import { readDocsDiff, renderDocsDiff } from './docs-diff';
import { transcriptRows } from './docs-transcript';
export * from './docs-view';
import { launchEditorHere } from './editor';
import { createKittyImages, renderImageDoc, type DocImage, type ImageCaps } from './doc-images';
import { isImagePath } from './doc-image-decode';
import { renderMarkdown, type DocLink } from './doc-markdown';
import { openTraceArgs, previewRows, revealStoreFolder, TraceViewer, traceText, type ExportPreview } from './shared-trace';
import { TRACELET_REFRESH_MS, traceletCopy, traceletLines, type TraceletJson } from './tracelet-view';

// --- reading and rendering a file -----------------------------------------------------------------------------------

export type DocContent =
  | { kind: 'text'; text: string; size: number; truncated: boolean; stamp: string }
  | { kind: 'binary'; size: number; stamp: string }
  /** An image OAK decodes: doc-images.ts reads it, under its own size limit. */
  | { kind: 'image'; size: number; stamp: string }
  | { kind: 'error'; message: string; stamp: string };

const stampOf = (st: fs.Stats): string => `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;

/** A file's change stamp, or '' when it cannot be read: a replaced file (an editor's atomic save) gets a new inode. */
export function docStamp(file: string): string {
  try { return stampOf(fs.statSync(file)); } catch { return ''; }
}

/** Refuse oversized files before opening them, and check the open descriptor in case the path changed. */
export function readDoc(file: string, max: number = core.DOCS_MAX_BYTES): DocContent {
  let fd: number | undefined;
  let stamp = '';
  try {
    const previewError = (st: fs.Stats): DocContent | null => {
      stamp = stampOf(st);
      if (!st.isFile()) return { kind: 'error', message: 'This path is not a regular file.', stamp };
      if (isImagePath(file)) return { kind: 'image', size: st.size, stamp };
      if (st.size > max) return { kind: 'error', message: `This file is too large to preview (${st.size} bytes, limit ${max}).`, stamp };
      return null;
    };
    const refusal = previewError(fs.statSync(file));
    if (refusal) return refusal;
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    const changed = previewError(st);
    if (changed) return changed;
    if (core.docFileKind(file) === 'image') return { kind: 'error', message: 'Image preview not available yet.', stamp };
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < buf.length) {
      const n = fs.readSync(fd, buf, got, buf.length - got, got);
      if (!n) break;
      got += n;
    }
    const bytes = buf.subarray(0, got);
    if (bytes.includes(0) || !isUtf8(bytes)) return { kind: 'binary', size: st.size, stamp };
    return { kind: 'text', text: bytes.toString('utf8'), size: st.size, truncated: false, stamp };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    const message = code === 'ENOENT' || code === 'ENOTDIR' ? 'This file is missing.'
      : code === 'EACCES' || code === 'EPERM' ? 'This file cannot be read (permission denied).'
      : `This file cannot be read${code ? ` (${code})` : ''}.`;
    return { kind: 'error', message, stamp };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const expandTabs = (s: string): string => {
  if (!s.includes('\t')) return s;
  let out = '';
  for (const ch of s) out += ch === '\t' ? ' '.repeat(4 - (out.length % 4)) : ch;
  return out;
};

/** Whether `file` is a trace `oak export` wrote: a `.json` file whose first key is `"format": "oak-trace"`, read from its
 *  first 4 KiB alone (a trace may be far larger than the pane reads a file; `oak open` reads it, under its own bound).
 *  A trace whose keys another tool wrote in another order is read whole within the pane's bound, and counts when its
 *  top level has `"format": "oak-trace"` and a `formatVersion` number. */
export function isTraceFile(file: string): boolean {
  if (path.extname(file).toLowerCase() !== '.json') return false;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return false;
    const head = Buffer.alloc(4096);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    if (/^\uFEFF?\s*\{\s*"format"\s*:\s*"oak-trace"/.test(head.subarray(0, n).toString('utf8'))) return true;
    if (st.size <= n || st.size > core.DOCS_MAX_BYTES) return false;
    const all = Buffer.alloc(st.size);
    let read = 0;
    for (let got = 1; read < all.length && got > 0; read += got) got = fs.readSync(fd, all, read, all.length - read, read);
    const text = all.subarray(0, read);
    if (!text.includes('"oak-trace"')) return false;
    const value = JSON.parse(text.toString('utf8').replace(/^\uFEFF/, '')) as unknown;
    return !!value && typeof value === 'object' && !Array.isArray(value)
      && (value as { format?: unknown }).format === 'oak-trace' && typeof (value as { formatVersion?: unknown }).formatVersion === 'number';
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The most text a JSON file is pretty-printed to; a larger result is drawn as written. */
export const PRETTY_JSON_MAX = 4 * core.DOCS_MAX_BYTES;

/** A JSON file's text pretty-printed, or as written when it does not parse or would come out too large. */
export function prettyJson(text: string): string {
  try {
    const pretty = JSON.stringify(JSON.parse(text), null, 2);
    return typeof pretty === 'string' && pretty.length <= PRETTY_JSON_MAX ? pretty : text;
  } catch {
    return text; // not JSON, or nested past what JSON.stringify can walk
  }
}

/** One line of a file as the pane may draw it: every terminal control sequence and control character removed. */
export function cleanLine(s: string): string {
  return sanitizeCell(stripSgr(expandTabs(s)));
}

export interface RenderedDoc {
  rows: string[];
  /** The first row of each source line. */
  src: number[];
  /** Each source line's unwrapped text, which find searches across display row boundaries. */
  logicalRows?: string[];
  /** Each row's continuation prefix (its list or quote indentation), which is not part of its line's text. */
  indents?: number[];
  /** The links on each row, drawn as OSC 8 hyperlinks (docs-view.ts). */
  links?: Map<number, DocLink[]>;
  /** The images the rows draw: the pane uploads each once (doc-images.ts). */
  images?: DocImage[];
  /** A trace tab's header line: where the trace came from and when it was built. */
  status?: string;
  /** A trace's edit lines: the edit each one shows, by its source line. */
  edits?: Map<number, number>;
}

/**
 * The file's rows at `cols`. Markdown is laid out as Codex's sidebar lays it out (doc-markdown.ts): headings, lists
 * and task items, tables fitted to the width, code in colour, links with their targets, footnotes, and Mermaid
 * flowcharts, math and local images drawn (`images`: what the terminal can draw; a remote image shows its alt text and
 * URL and is never fetched). Any other text is plain, each line wrapped to the width with its indentation kept.
 */
export function renderDoc(text: string, cols: number, o: { markdown: boolean; depth: 'none' | string; file?: string; images?: ImageCaps | null }): RenderedDoc {
  const width = Math.max(4, cols);
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n').map(cleanLine);
  if (o.markdown) {
    const r = renderMarkdown(lines, width, { depth: o.depth, file: o.file, images: o.images });
    return { rows: r.rows, src: r.src, logicalRows: r.logicalRows, indents: r.indents, ...(r.links.size ? { links: r.links } : {}), ...(r.images.length ? { images: r.images } : {}) };
  }
  const rows: string[] = [];
  const src: number[] = [];
  const indents: number[] = [];
  for (const line of lines) {
    src.push(rows.length);
    // The line's own indentation is kept on every row it wraps to; wrapVisible starts each row bare.
    const lead = /^ */.exec(line)![0];
    const indent = lead.length > width - 8 ? lead.slice(0, Math.max(0, width - 8)) : lead;
    const body = line.slice(lead.length);
    (body ? wrapVisible(body, width - indent.length) : ['']).forEach((part, k) => { rows.push(indent + part); indents.push(k ? indent.length : 0); });
  }
  return { rows, src, logicalRows: lines, indents };
}

// --- the process ------------------------------------------------------------------------------------------------------

const ALT_ON = '\x1b[?1049h';
const ALT_OFF = '\x1b[?1049l';
const CURSOR_HIDE = '\x1b[?25l';
const CURSOR_SHOW = '\x1b[?25h';
const MOUSE_ON = '\x1b[?1003h\x1b[?1006h';
const MOUSE_OFF = '\x1b[?1006l\x1b[?1003l';
/** A transcript tab first reads its last turns, as the Observatory's conversation view does. */
const TRANSCRIPT_TURNS = 50;

/** What the Files chooser's cursor is on, kept across a new listing. */
const itemKey = (item: DocsItem | undefined): string | undefined =>
  !item ? undefined : item.kind === 'file' ? item.entry.file : item.kind === 'store' ? 'store' : `transcript:${item.transcript.id}`;

/** The cursor back on the item it was on in `before`, or within the list. */
function keepCursor(before: DocsView, v: DocsView): DocsView {
  const listed = chooserItems(before);
  // The Store entry alone in the list has the cursor by default, not by choice: the newest file listed after it takes it.
  const key = listed.length === 1 && listed[0].kind === 'store' ? undefined : itemKey(listed[before.cursor]);
  const items = chooserItems(v);
  const at = key ? items.findIndex((item) => itemKey(item) === key) : -1;
  return { ...v, cursor: at >= 0 ? at : key ? clamp(v.cursor, 0, Math.max(0, items.length - 1)) : homeCursor(v) };
}

interface TranscriptTab {
  t: core.SessionTranscript;
  events: core.ConversationEvent[];
  /** Where reading goes on; null until the first read. */
  cursor: number | null;
  loadedAt: number;
  /** The transcript file's stamp when it was last read. */
  stamp: string;
  /** The agent that sent the first prompt read, when it is a subagent's spawn prompt. */
  from?: string;
  rendered: RenderedDoc | null;
  width: number;
}

/** A trace tab's two builds, each by the CLI in a child process: the view (`oak open … --json`) and the raw JSON
 *  (`oak open … --raw`), which is built when it is first shown. `at` is when the last one finished. */
interface TraceRun { child: ChildProcess | null; at: number; error: string }
interface TraceTab {
  /** A trace file; the session's own trace has none. */
  file?: string;
  view: TraceRun & { viewer: TraceViewer | null };
  raw: TraceRun & { text: string | null; truncated: boolean };
  doc: { key: string; doc: RenderedDoc } | null;
}
const traceRun = (): TraceRun => ({ child: null, at: 0, error: '' });
const clock = (ms: number): string => new Date(ms).toTimeString().slice(0, 8);
const firstLine = (s: string): string => traceText(s).trim().split('\n')[0] ?? '';

/** Reveal a session's tracelet folder as the terminal app's tracelet view does: the path always shows, and a file
 *  manager opens where there is one (a headless machine over ssh has none). */
function revealStore(session: string): string {
  const { dir, state } = revealStoreFolder(core, session);
  return state === 'missing' ? `Tracelet folder does not exist: ${dir}` : state === 'unreadable' ? `Tracelet folder cannot be read: ${dir}` : `Tracelet folder: ${dir}`;
}

/** The Tracelet tab's read: `oak tracelet --session <id> --json`, by the CLI in a child process, started at most every
 *  TRACELET_REFRESH_MS and only while the tab is shown. `at` is when the last read finished. */
interface TraceletRead { child: ChildProcess | null; started: number; at: number; error: string; json: string; view: TraceletJson | null;
  /** Its rows, drawn again only when what was read or the width changed: a read that found nothing new keeps them. */
  doc: { width: number; doc: RenderedDoc } | null }
const traceletRead = (): TraceletRead => ({ child: null, started: 0, at: 0, error: '', json: '', view: null, doc: null });

export interface DocsPaneOptions {
  env?: NodeJS.ProcessEnv;
  /** The CLI that runs `oak docs __open`, for the handoff to a new pane beside another agent. */
  cli?: string;
}

interface AgentInfo { pane: string; terminal: string; session: string | null; kind: string | null; cwd: string | null; tab: string }

/** The tabs a pane had when it was hidden (or restarted on a new version of OAK), and the files opened in it by hand: the
 *  next pane that opens for the same session opens them again, once. */
interface SavedTabs { tabs: { view: Exclude<DocsTabView, { kind: 'chooser' }>; scroll: number }[]; active: number; byHand: string[] }

export const savedTabsFile = (stateDir: string, session: string): string => path.join(stateDir, 'docs', `tabs.${session.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);

/** Read and remove a session's saved tabs: null when there are none, or they cannot be read. */
export function takeSavedTabs(stateDir: string, session: string): SavedTabs | null {
  const file = savedTabsFile(stateDir, session);
  let saved: unknown;
  try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } finally { try { fs.rmSync(file, { force: true }); } catch { /* gone */ } }
  const s = saved as Partial<SavedTabs> | null;
  if (!s || !Array.isArray(s.tabs)) return null;
  return { tabs: s.tabs.filter((t) => t && typeof t === 'object' && t.view && typeof t.view === 'object'),
    active: Number.isSafeInteger(s.active) ? s.active! : 0, byHand: Array.isArray(s.byHand) ? s.byHand.filter((f) => typeof f === 'string') : [] };
}

/** How often a pane looks whether OAK's files changed under it (`oak update`, a rebuild). */
const UPDATE_CHECK_MS = 2000;

/** What `oak update` or a rebuild changes of the CLI a pane runs: its entry point (links followed) and the bundle beside
 *  it, each by inode, size and modification time. Empty while the entry point is missing, as during an install. */
export function cliStamp(cli: string): string {
  let entry: string;
  try { entry = fs.realpathSync(cli); } catch { return ''; }
  return [entry, path.join(path.dirname(entry), 'cli.js')].map((file) => {
    try { const st = fs.statSync(file); return `${file}\t${st.ino}\t${st.size}\t${st.mtimeMs}`; } catch { return `${file}\t-`; }
  }).join('\n');
}

async function paneInfo(pane: string): Promise<core.HerdrApi.PaneInfo | null> {
  try { return (await core.herdrRequest('pane.get', { pane_id: pane }, { timeoutMs: 3000 })).pane; } catch { return null; }
}

/** Run the docs pane until it ends itself or is closed. */
export async function runDocsPane(o: DocsPaneOptions = {}): Promise<void> {
  const env = o.env ?? process.env;
  const out = process.stdout;
  const self = env.HERDR_PANE_ID ?? '';
  const stateDir = core.docsStateDir(env);
  let context: Record<string, unknown> = {};
  try { context = JSON.parse(env.HERDR_PLUGIN_CONTEXT_JSON || '{}'); } catch { /* none */ }
  const selfInfo = self ? await paneInfo(self) : null;
  const firstAgent = env.OAK_DOCS_AGENT || String(context.focused_pane_id ?? '');
  if (!selfInfo || !firstAgent) {
    process.stderr.write('OAK docs: this runs as OAK\'s herdr plugin pane (no HERDR_PANE_ID or agent pane)\n');
    process.exitCode = 1;
    return;
  }
  const tab = selfInfo.tab_id;
  const depth = detectColorDepth(env, !!out.isTTY);
  const prefs = core.readPrefs();
  // OAK's palette, in the theme chosen in its options.
  setTheme(prefs.theme);
  let agent: AgentInfo = { pane: firstAgent, terminal: '-', session: null, kind: null, cwd: null, tab };
  let state = emptyDocsView('', null);
  const docs = new Map<string, { content: DocContent; rendered: RenderedDoc | null; width: number }>();
  const diffs = new Map<string, { patch: string; rendered: RenderedDoc | null; width: number; loading: boolean; checked: number }>();
  const transcripts = new Map<string, TranscriptTab>();
  const traces = new Map<string, TraceTab>();
  let tracelet = traceletRead();
  let sourcePaths: string[] = [];
  let editing = false;
  let ended = false;
  let sourcesStamp = '';
  let sub: ReturnType<typeof core.herdrSubscribe> | undefined;
  let tick: NodeJS.Timeout | undefined;
  // Images (doc-images.ts): drawn once the terminal answers the kitty graphics query sent on entering the screen.
  const kitty = createKittyImages();

  const lock = (st: core.DocsLock['state']): void => {
    try { core.writeDocsLock(stateDir, tab, { pid: process.pid, state: st, pane: self, terminal: selfInfo.terminal_id, agent: agent.pane, agentTerminal: agent.terminal }); }
    catch (e) { process.stderr.write(`OAK docs: could not write the lock: ${String((e as Error).message || e)}\n`); }
  };

  /** The session herdr names for a pane; for a Codex pane it does not know, the one OAK finds and tells it (linkCodexPane). */
  const paneSession = async (p: core.HerdrApi.PaneInfo | null): Promise<string | null> => {
    const ref = p?.agent_session;
    if (ref && ref.kind === 'id') return ref.value;
    return p?.agent === 'codex' ? core.linkCodexPane(p.pane_id, { timeoutMs: 3000 }) : null;
  };

  const describe = async (pane: string): Promise<AgentInfo> => {
    const p = await paneInfo(pane);
    const ref = p?.agent_session;
    return { pane, terminal: p?.terminal_id ?? '-', session: await paneSession(p), kind: p?.agent ?? ref?.agent ?? null,
      cwd: p?.foreground_cwd ?? p?.cwd ?? null, tab: p?.tab_id ?? tab };
  };

  const sessionSources = (): string => {
    if (!agent.session) return '';
    return (sourcePaths.length ? sourcePaths : [core.logPath(agent.session)]).map(docStamp).join('|');
  };

  /** The session's agent as the index has it ('claude' or 'codex'). */
  let listedAgent: string | null = null;
  let retryListing = false;
  /** The list again: caught up when the session's files changed (or `catchUp`), read-only otherwise. */
  const refreshList = (catchUp: boolean): void => {
    const s = state;
    if (!agent.session) {
      retryListing = false;
      state = { ...s, entries: s.entries.filter((e) => e.byHand), store: null, notice: 'This pane has no agent session that herdr knows of.' };
      return;
    }
    // The Store section: this machine holds the session's store or transcript, or a copy oak sync fetched of it.
    let store: DocsView['store'] = null;
    try { store = core.sessionHere(agent.session) ? { copy: core.sessionReplica(agent.session)?.machine ?? null } : null; } catch { /* unreadable */ }
    const listed = core.listSessionDocs(agent.session, catchUp ? { catchUp: true, budgetMs: 1500 } : {});
    retryListing = !listed.ok || listed.indexBehind;
    if (!listed.ok) {
      state = keepCursor(s, { ...s, store, notice: `The index cannot be read, so the list may be incomplete: ${listed.reason}` });
      refreshTranscripts();
      return;
    }
    sourcePaths = listed.sources;
    sourcesStamp = sessionSources();
    const listedPaths = new Set(listed.files.map((f) => f.file));
    const byHand = s.entries.filter((e) => e.byHand && !listedPaths.has(e.file));
    const entries: DocsEntry[] = [...listed.files, ...byHand];
    const title = [agent.kind ?? listed.agent ?? 'agent', listed.title, agent.session.slice(0, 8)].filter(Boolean).join(' · ');
    listedAgent = listed.agent;
    state = keepCursor(s, { ...s, entries, store, title, cwd: listed.cwd ?? agent.cwd, notice: listed.behind ? 'The session file listing is incomplete.' : '' });
    refreshTranscripts();
  };

  /** The session's subagents and side chats again, so new ones appear and statuses move. */
  const refreshTranscripts = (): boolean => {
    if (!agent.session) return false;
    let found: ReturnType<typeof core.listSessionTranscripts>;
    try { found = core.listSessionTranscripts(agent.session, { agent: listedAgent ?? agent.kind ?? '', cwd: state.cwd ?? agent.cwd }); }
    catch { return false; }
    const list = [...found.subagents, ...found.sideChats];
    if (JSON.stringify(list) === JSON.stringify(state.transcripts)) return false;
    state = keepCursor(state, { ...state, transcripts: list });
    return true;
  };

  const cols = (): number => out.columns || 80;
  const rows = (): number => out.rows || 24;
  const transcriptDoc = (tr: TranscriptTab): RenderedDoc => {
    if (!tr.rendered || tr.width !== cols()) {
      const lines = transcriptRows(tr.events, cols(), { id: tr.t.id, depth, loadedAt: tr.loadedAt, from: tr.from });
      tr.rendered = { rows: lines.length ? lines : wrapVisible('Nothing in this transcript yet.', cols()), src: [] };
      tr.width = cols();
    }
    return tr.rendered;
  };
  const rendered = (): RenderedDoc | null => {
    const { view } = activeDocsTab(state);
    if (state.picker || view.kind === 'chooser') return null;
    if (view.kind === 'transcript') {
      const tr = transcripts.get(view.id);
      return tr ? transcriptDoc(tr) : null;
    }
    if (view.kind === 'trace') return traceDoc(activeDocsTab(state).id, view);
    if (view.kind === 'tracelet') return traceletDoc();
    if (view.kind === 'diff') {
      const d = diffs.get(view.file ?? '');
      if (!d) return null;
      if (!d.rendered || d.width !== cols()) {
        d.rendered = renderDocsDiff(d.patch, cols(), depth);
        d.width = cols();
      }
      return d.rendered;
    }
    let d = docs.get(view.file);
    if (!d) {
      d = { content: readDoc(view.file), rendered: null, width: 0 };
      docs.set(view.file, d);
    }
    if (!d.rendered || d.width !== cols()) {
      const c = d.content;
      // An image file is drawn fitted to the pane's body (doc-images.ts).
      d.rendered = c.kind === 'image' ? renderImageDoc(view.file, cols(), docsLayout(state, cols(), rows(), null, depth).page, { depth, images: kitty.caps })
        : c.kind === 'text' ? renderDoc(path.extname(view.file).toLowerCase() === '.json' ? prettyJson(c.text) : c.text, cols(),
          { markdown: core.isDocFile(view.file), depth, file: view.file, images: kitty.caps })
        : { rows: [c.kind === 'binary' ? `This is a binary file (${c.size} bytes).` : c.message].flatMap((line) => wrapVisible(line, cols())), src: [] };
      d.width = cols();
    }
    return d.rendered;
  };

  // The rail draws no document: none is rendered for its width.
  const shown = (): RenderedDoc | null => state.collapsed ? null : rendered();
  const layout = () => docsLayout(state, cols(), rows(), shown(), depth);
  let painted = false;
  const paint = (): void => {
    if (ended || editing) return;
    const r = shown();
    const { lines } = docsLayout(state, cols(), rows(), r, depth);
    // Each row placed by address: nothing relies on a newline, so a frame can never scroll the screen. Images the rows
    // draw are uploaded first (doc-images.ts), once each.
    out.write(kitty.flush(r?.images) + (painted ? '' : '\x1b[2J') + lines.map((l, i) => `\x1b[${i + 1};1H${l}\x1b[0m\x1b[K`).join(''));
    painted = true;
  };

  const constrainScroll = (): void => {
    const r = rendered();
    if (!r) return;
    const t = activeDocsTab(state);
    const scroll = clamp(t.scroll, 0, Math.max(0, r.rows.length - layout().page));
    if (scroll !== t.scroll) state = setDocsTab(state, { ...t, scroll });
  };

  const reloadIfChanged = (): boolean => {
    const { view } = activeDocsTab(state);
    if (view.kind !== 'file' || state.picker) return false;
    const doc = docs.get(view.file);
    if (!doc || docStamp(view.file) === doc.content.stamp) return false;
    docs.delete(view.file);
    constrainScroll();
    return true;
  };

  const show = (location: core.DocsLocation, byHand?: boolean): void => {
    const { file, line, endLine, col } = location;
    if (byHand && !state.entries.some((e) => e.file === file)) state = { ...state, entries: [...state.entries, { file, ts: Date.now(), byHand: true }] };
    // A trace someone exported is rendered as `oak open` renders it, read from the file by the CLI.
    if (isTraceFile(file)) return openTrace(file);
    state = showDocsTab(state, { kind: 'file', title: path.basename(file), file, line, endLine, col });
    reloadIfChanged();
    const r = rendered();
    if (line && r) state = scrollToDocsCitation(state, r, layout().page);
    else constrainScroll();
  };

  const refreshDiff = (file?: string, force = false): void => {
    const key = file ?? '';
    const d = diffs.get(key) ?? { patch: 'Reading the working tree diff…', rendered: null, width: 0, loading: false, checked: 0 };
    diffs.set(key, d);
    if (d.loading || (!force && Date.now() - d.checked < 1600)) return;
    d.loading = true;
    void readDocsDiff(agent.cwd ?? state.cwd, file).then((patch) => {
      d.loading = false;
      d.checked = Date.now();
      if (diffs.get(key) !== d || d.patch === patch) return;
      d.patch = patch;
      d.rendered = null;
      const { view } = activeDocsTab(state);
      if (view.kind === 'diff' && view.file === file) { constrainScroll(); paint(); }
    });
  };

  // --- subagent and side chat transcripts
  /** The page of the tab `id`, which may not be the one shown: only the header and footer decide it. */
  const pageOf = (id: string): number => {
    const at = state.tabs.findIndex((tab) => tab.id === id);
    return docsLayout({ ...state, active: Math.max(0, at), picker: null }, cols(), rows(), null, depth).page;
  };
  /** Who sent a subagent's spawn prompt: the subagent that spawned it, else the session's own agent. */
  const parentName = (t: core.SessionTranscript): string =>
    (t.depth > 1 ? state.transcripts.find((x) => x.id === t.parent)?.title : agent.kind ?? listedAgent) || 'the main agent';
  /**
   * Read a transcript tab: its last turns the first time (and again when its file was replaced), then what was appended
   * since, only when its file changed. A tab at the end of its rows stays there. True when its rows changed.
   */
  const readTranscript = (id: string): boolean => {
    const tr = transcripts.get(id);
    if (!tr) return false;
    const stamp = docStamp(tr.t.file);
    if (tr.loadedAt && stamp === tr.stamp) return false;
    tr.stamp = stamp;
    let r: core.ConversationResult;
    try { r = core.sessionTranscriptEvents(tr.t, tr.cursor === null ? { limit: TRANSCRIPT_TURNS } : { since: tr.cursor }); }
    catch { return false; }
    const fresh = tr.cursor === null || !!r.reset;
    if (r.cursor !== null) tr.cursor = r.cursor;
    if (!fresh && !r.events.length) return false;
    const before = fresh ? 0 : transcriptDoc(tr).rows.length;
    tr.events = fresh ? r.events : [...tr.events, ...r.events];
    if (fresh) tr.from = tr.t.kind === 'subagent' && r.truncated === 0 ? parentName(tr.t) : undefined;
    tr.loadedAt = Date.now();
    tr.rendered = null;
    const tab = `transcript:${id}`;
    state = followDocsTail(state, tab, before, transcriptDoc(tr).rows.length, pageOf(tab));
    return true;
  };
  const openTranscript = (id: string): void => {
    const t = state.transcripts.find((x) => x.id === id);
    if (!t) return;
    state = showDocsTab(state, { kind: 'transcript', title: t.title, id });
    if (transcripts.has(id)) return;
    transcripts.set(id, { t, events: [], cursor: null, loadedAt: 0, stamp: '', rendered: null, width: 0 });
    readTranscript(id);
  };

  // --- traces: the session's own, built live from its tracelet, and trace files, each built by the CLI in a child process,
  // never on the input path: a large session takes seconds (jsdiff is slow on scattered changes).
  /** Run the CLI; its stdout is kept up to `cap` bytes, and a child that writes more is stopped there. */
  const cliRun = (args: string[], cap: number, done: (r: { code: number | null; stdout: string; stderr: string; truncated: boolean }) => void): ChildProcess | null => {
    if (!o.cli) {
      done({ code: null, stdout: '', stderr: 'OAK\'s command line is not known to this pane.', truncated: false });
      return null;
    }
    // In the session's folder, as a command run there: a session without a transcript has its trace rooted there.
    const where = state.cwd ?? agent.cwd;
    let cwd: string | undefined;
    try { cwd = where && fs.statSync(where).isDirectory() ? where : undefined; } catch { /* gone: the pane's own */ }
    let child: ChildProcess;
    try { child = core.spawnTool(process.execPath, [o.cli, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); }
    catch (e) {
      done({ code: null, stdout: '', stderr: String((e as Error).message || e), truncated: false });
      return null;
    }
    const out: Buffer[] = [];
    let size = 0, truncated = false, err = '', ended = false;
    child.stdout!.on('data', (b: Buffer) => {
      if (truncated) return;
      if (size + b.length > cap) { out.push(b.subarray(0, cap - size)); truncated = true; child.kill(); return; }
      out.push(b);
      size += b.length;
    });
    child.stderr!.on('data', (b: Buffer) => { if (err.length < 65536) err += b.toString(); });
    const end = (code: number | null, error?: string): void => {
      if (ended) return;
      ended = true;
      done({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: error ?? err, truncated });
    };
    child.on('error', (e) => end(null, e.message));
    child.on('close', (code) => end(code));
    return child;
  };
  const stopTrace = (tr: TraceTab): void => { tr.view.child?.kill(); tr.raw.child?.kill(); };
  /** Build a trace tab's view or raw JSON, unless that build is under way. */
  const runTrace = (id: string, which: 'view' | 'raw'): void => {
    const tr = traces.get(id);
    if (!tr || tr[which].child) return;
    if (!tr.file && !agent.session) return;
    const args = tr.file ? (which === 'view' ? openTraceArgs(tr.file) : ['open', path.resolve(tr.file), '--raw'])
      : ['open', '--session', agent.session!, which === 'view' ? '--json' : '--raw'];
    // The raw JSON is drawn as a file is, so it is read up to the same bound.
    const run = tr[which];
    run.child = cliRun(args, which === 'raw' ? core.DOCS_MAX_BYTES : 2 * core.TRACE_MAX_BYTES, (r) => {
      if (traces.get(id) !== tr) return; // closed, or the pane moved to another agent
      run.child = null;
      run.at = Date.now();
      run.error = '';
      if (r.code !== 0 && !r.truncated) run.error = firstLine(r.stderr) || `oak open exited ${r.code ?? 'on a signal'}`;
      else if (which === 'raw') { tr.raw.text = r.stdout; tr.raw.truncated = r.truncated; }
      else {
        try { tr.view.viewer = new TraceViewer(r.stdout); }
        catch (e) { run.error = `the trace could not be read: ${firstLine(String((e as Error).message || e))}`; }
      }
      if (run.error && activeDocsTab(state).id === id) state = { ...state, message: run.error };
      if (activeDocsTab(state).id === id) constrainScroll();
      paint();
    });
  };
  /** Open the session's trace (no `file`) or a trace file in its tab, on its rendered view, and build it again. */
  const openTrace = (file?: string): void => {
    if (!file && !agent.session) return;
    const id = `trace:${file ?? ''}`;
    state = showDocsTab(state, { kind: 'trace', title: file ? path.basename(file) : 'Session trace', ...(file ? { file } : {}), mode: 'view', cursor: 0 }, id);
    const tab = activeDocsTab(state);
    if (tab.view.kind === 'trace' && tab.view.mode !== 'view') {
      state = setDocsTab(state, { ...tab, view: { ...tab.view, mode: 'view', edit: undefined }, scroll: tab.view.viewScroll ?? 0, search: undefined });
    }
    let tr = traces.get(id);
    if (!tr) traces.set(id, tr = { file, view: { ...traceRun(), viewer: null }, raw: { ...traceRun(), text: null, truncated: false }, doc: null });
    // The raw JSON is built again when it is next shown.
    tr.raw.child?.kill();
    tr.raw = { ...traceRun(), text: null, truncated: false };
    runTrace(id, 'view');
  };
  const rebuildTrace = (): void => {
    const { id, view } = activeDocsTab(state);
    const tr = traces.get(id);
    if (view.kind !== 'trace' || !tr) return;
    if (view.mode === 'raw') return runTrace(id, 'raw');
    if (!tr.raw.child) tr.raw = { ...traceRun(), text: null, truncated: false };
    runTrace(id, 'view');
  };
  /** A trace tab's rows: its view, its raw JSON or an edit's diff, each line cleaned as a file's is (renderDoc). */
  const traceDoc = (id: string, view: Extract<DocsView['tabs'][number]['view'], { kind: 'trace' }>): RenderedDoc | null => {
    const tr = traces.get(id);
    if (!tr) return null;
    const run = view.mode === 'raw' ? tr.raw : tr.view;
    const key = [view.mode, view.edit, cols(), tr.view.at, tr.raw.at, !!run.child, run.error].join(':');
    if (tr.doc?.key === key) return tr.doc.doc;
    const what = tr.file ? 'Trace file' : `Session trace${state.store?.copy ? ` · copy from ${state.store.copy}` : ''}`;
    const verb = tr.file ? 'read' : 'built';
    const when = run.child ? (run.at ? `${verb} ${clock(run.at)} · building again…` : 'building…')
      : run.error ? `could not be ${verb} at ${clock(run.at)}` : run.at ? `${verb} ${clock(run.at)}` : 'not built yet';
    const message = (text: string): RenderedDoc => renderDoc(text, cols(), { markdown: false, depth });
    let doc: RenderedDoc;
    const viewer = tr.view.viewer;
    if (view.mode === 'diff') {
      const edit = viewer ? [...viewer.edits.values()].find((e) => e.n === view.edit) : undefined;
      doc = !edit ? message('This edit is no longer in the trace.') : edit.diff ? renderDocsDiff(traceText(edit.diff), cols(), depth) : message('No diff recorded.');
    } else if (view.mode === 'raw') {
      doc = tr.raw.text === null ? message(run.error || (run.child ? 'Building the raw JSON…' : 'Press r to build the raw JSON.'))
        : renderDoc(tr.raw.text + (tr.raw.truncated ? `\n\n[The first ${core.DOCS_MAX_BYTES} bytes are shown.${tr.file ? '' : ' x exports the whole trace.'}]` : ''), cols(), { markdown: false, depth });
      doc.status = `${what} · raw JSON · ${when}`;
    } else {
      doc = !viewer ? message(run.error || (tr.file ? 'Reading the trace file…' : 'Building the session\'s trace from its tracelet… a large session takes a few seconds.'))
        : { ...renderDoc([viewer.heading, ...viewer.lines].join('\n'), cols(), { markdown: false, depth }),
          edits: new Map([...viewer.edits].map(([line, edit]) => [line + 1, edit.n])) };
      doc.status = `${what} · ${when}`;
    }
    tr.doc = { key, doc };
    return doc;
  };

  // --- the tracelet: read by the CLI in a child process, never on the input path (its activity is the Feed's, which reads
  // the transcript), at most every TRACELET_REFRESH_MS and only while its tab is shown.
  const traceletShown = (): boolean => !state.picker && !state.save && activeDocsTab(state).view.kind === 'tracelet';
  const readTracelet = (): void => {
    const tl = tracelet;
    if (!agent.session || tl.child || Date.now() - tl.started < TRACELET_REFRESH_MS) return;
    tl.started = Date.now();
    tl.child = cliRun(['tracelet', '--session', agent.session, '--json'], 16 * 1024 * 1024, (r) => {
      if (tracelet !== tl) return; // closed, or the pane moved to another agent
      tl.child = null;
      tl.at = Date.now();
      tl.error = '';
      if (r.code !== 0 || r.truncated) tl.error = r.truncated ? 'the tracelet is larger than this pane reads' : firstLine(r.stderr) || `oak tracelet exited ${r.code ?? 'on a signal'}`;
      else if (r.stdout !== tl.json) {
        try { tl.view = JSON.parse(r.stdout) as TraceletJson; tl.json = r.stdout; tl.doc = null; }
        catch (e) { tl.error = `the tracelet could not be read: ${firstLine(String((e as Error).message || e))}`; }
      }
      if (tl.error && !tl.view) tl.doc = null;
      if (traceletShown()) { constrainScroll(); paint(); }
    });
  };
  const openTracelet = (): void => {
    if (!agent.session) return;
    state = showDocsTab(state, { kind: 'tracelet', title: 'Tracelet' }, 'tracelet');
    readTracelet();
  };
  /** The Tracelet tab's rows: its sections, each heading bold, and a header that says whose it is and when it was read. */
  const traceletDoc = (): RenderedDoc => {
    const tl = tracelet;
    const copy = traceletCopy(tl.view) ?? state.store?.copy ?? null;
    const when = tl.error ? `could not be read at ${clock(tl.at)}: ${tl.error}` : tl.at ? `read ${clock(tl.at)}` : 'reading…';
    if (!tl.doc || tl.doc.width !== cols()) {
      let doc: RenderedDoc;
      if (!tl.view) doc = renderDoc(tl.error ? `The tracelet could not be read: ${tl.error}` : 'Reading the session\'s tracelet…', cols(), { markdown: false, depth });
      else {
        const { lines, heads } = traceletLines(tl.view);
        doc = renderDoc(lines.join('\n'), cols(), { markdown: false, depth });
        if (depth !== 'none') for (const h of heads) doc.rows[doc.src[h]] = `\x1b[1m${doc.rows[doc.src[h]]}\x1b[22m`;
      }
      tl.doc = { width: cols(), doc };
    }
    tl.doc.doc.status = `Tracelet${copy ? ` · copy from ${copy}` : ''} · ${when}`;
    return tl.doc.doc;
  };
  const stopTracelet = (): void => { tracelet.child?.kill(); tracelet = traceletRead(); };

  // --- the export prompt and the tracelet's folder
  let preview: object | null = null;
  const saveDest = (file: string): string => path.resolve(state.cwd ?? agent.cwd ?? os.homedir(), file);
  const exportTrace = (): void => {
    const session = agent.session;
    if (!session) return;
    state = { ...state, save: { file: `oak-trace-${session.slice(0, 8)}.json`, lines: null, scroll: 0, overwrites: false } };
    const token = preview = {};
    cliRun(['export', '--session', session, '--preview', '--json'], 16 * 1024 * 1024, (r) => {
      if (preview !== token || !state.save) return;
      preview = null;
      let lines: string[];
      try {
        if (r.code !== 0) throw new Error(firstLine(r.stderr) || `oak export exited ${r.code ?? 'on a signal'}`);
        lines = previewRows(JSON.parse(r.stdout) as ExportPreview);
      } catch (e) {
        state = { ...state, save: null, message: `The export preview failed: ${firstLine(String((e as Error).message || e))}` };
        return paint();
      }
      state = { ...state, save: { ...state.save, lines } };
      paint();
    });
  };
  const saveExport = (file: string): void => {
    const session = agent.session;
    if (!session) return;
    const dest = saveDest(file);
    state = { ...state, save: null, message: `Writing ${dest}…` };
    cliRun(['export', '--session', session, '--out', dest], 1024 * 1024, (r) => {
      state = { ...state, message: r.code === 0 ? `Wrote ${dest}` : `The export failed: ${firstLine(r.stderr) || `oak export exited ${r.code ?? 'on a signal'}`}` };
      paint();
    });
  };
  const reveal = (): void => {
    const session = agent.session;
    if (!session) return;
    const copy = state.store?.copy;
    state = { ...state, message: copy ? `This is ${copy}'s session: its tracelet is on ${copy}, and this machine holds the copy oak sync fetched.` : revealStore(session) };
  };

  // --- hidden and opened again
  const saveTabs = (): void => {
    if (!agent.session) return;
    const file = savedTabsFile(stateDir, agent.session);
    const tabs = state.tabs.slice(1).map((t) => ({ view: t.view as SavedTabs['tabs'][number]['view'], scroll: t.scroll }));
    const byHand = state.entries.filter((e) => e.byHand).map((e) => e.file);
    try {
      if (!tabs.length && !byHand.length) { fs.rmSync(file, { force: true }); return; }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ tabs, active: state.active, byHand } satisfies SavedTabs), { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
    } catch { /* the next pane opens on the list */ }
  };
  /** Open the tabs the session's last pane had, in their order, the active one active again. */
  const restoreTabs = (): void => {
    const saved = agent.session ? takeSavedTabs(stateDir, agent.session) : null;
    if (!saved) return;
    for (const file of saved.byHand) if (!state.entries.some((e) => e.file === file)) state = { ...state, entries: [...state.entries, { file, ts: Date.now(), byHand: true }] };
    const opened: number[] = [];
    for (const { view, scroll } of saved.tabs) {
      const before = state.tabs.length;
      if (view.kind === 'file' && typeof view.file === 'string') show({ file: view.file });
      else if (view.kind === 'diff') { state = showDocsTab(state, { kind: 'diff', title: view.title, file: view.file }); refreshDiff(view.file, true); }
      else if (view.kind === 'transcript') openTranscript(view.id);
      else if (view.kind === 'tracelet') openTracelet();
      else if (view.kind === 'trace') openTrace(view.file);
      opened.push(state.tabs.length > before ? state.active : -1);
      // A transcript opens at its end, as it always does; the others where they were read.
      const tab = activeDocsTab(state);
      if (state.tabs.length > before && view.kind !== 'transcript' && Number.isSafeInteger(scroll) && scroll > 0) state = setDocsTab(state, { ...tab, scroll });
    }
    const active = saved.active > 0 ? opened[saved.active - 1] ?? -1 : 0;
    if (active >= 0 && active < state.tabs.length) state = { ...state, active, lastTab: active || state.lastTab };
    constrainScroll();
  };

  // --- the terminal
  const enter = (): void => {
    out.write(ALT_ON + CURSOR_HIDE + MOUSE_ON);
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.resume();
    // Ask again what the terminal draws, and send images again: the editor had the screen.
    kitty.reset();
    out.write(kitty.probe());
    painted = false;
  };
  const leave = (): void => {
    try { if (process.stdin.isTTY) process.stdin.setRawMode(false); } catch { /* gone */ }
    process.stdin.pause();
    out.write(MOUSE_OFF + CURSOR_SHOW + ALT_OFF);
  };

  // --- the rail. Hidden, the pane stays, held by herdr at its narrowest (a tenth of the split it shares with the agent):
  // the agent's pane grows right over it, and it grows left again by as much. `split` is that split, `ratio` where it was.
  let rail: { split: string; ratio: number } | null = null;
  try {
    const r = JSON.parse(env.OAK_DOCS_RAIL || 'null') as { split?: unknown; ratio?: unknown } | null;
    if (r && typeof r.split === 'string' && typeof r.ratio === 'number') rail = { split: r.split, ratio: r.ratio };
  } catch { /* none */ }
  const herdrLayout = () => core.herdrRequest('pane.layout', { pane_id: self }, { timeoutMs: 3000 }).then((r) => r.layout, () => null);
  const resize = (pane: string, direction: 'left' | 'right', amount: number) =>
    core.herdrRequest('pane.resize', { pane_id: pane, direction, amount }, { timeoutMs: 3000 }).then((r) => r.resize, () => null);
  /** A resize under way: a second > meanwhile would find the split already moved and close the pane. */
  let moving = false;
  /** Narrow to the rail; where herdr does not narrow the pane (zoomed, or no split to move), close it as before, keeping
   *  its tabs for the next pane. */
  const collapse = async (): Promise<void> => {
    if (moving || state.collapsed) return;
    moving = true;
    try { await narrow(); } finally { moving = false; }
  };
  const narrow = async (): Promise<void> => {
    const before = await herdrLayout();
    const after = before && !before.zoomed ? await resize(agent.pane, 'right', 1) : null;
    const width = (l: core.HerdrApi.PaneLayoutSnapshot | null | undefined) => l?.panes.find((p) => p.pane_id === self)?.rect.width ?? 0;
    const moved = after?.changed ? after.layout.splits.find((s) => before!.splits.some((b) => b.id === s.id && s.ratio > b.ratio)) : undefined;
    const was = moved && before!.splits.find((b) => b.id === moved.id)!.ratio;
    if (ended) return;
    if (!moved || was === undefined || width(after!.layout) >= width(before)) {
      if (moved && was !== undefined) await resize(self, 'left', moved.ratio - was);
      saveTabs();
      return finish({ handClosed: true });
    }
    rail = { split: moved.id, ratio: was };
    state = { ...state, collapsed: true, hover: '', picker: null };
    paint();
  };
  /** Back from the rail, to where the split was (as far as herdr allows, if it moved since). */
  const expand = async (): Promise<void> => {
    if (moving) return;
    const r = rail;
    rail = null;
    state = { ...state, collapsed: false, hover: '' };
    if (!r) return paint();
    moving = true;
    try {
      const now = (await herdrLayout())?.splits.find((s) => s.id === r.split);
      if (now && now.ratio - r.ratio > 0.001) await resize(self, 'left', now.ratio - r.ratio);
    } finally { moving = false; }
    if (!ended) paint();
  };

  const finish = (opts: { handClosed?: boolean; handoff?: string } = {}): void => {
    if (ended) return;
    ended = true;
    // A pane that ends on the rail was hidden by hand: its tabs are kept, and the agent's next focus does not open it.
    if (state.collapsed && !opts.handClosed) { saveTabs(); opts = { ...opts, handClosed: true }; }
    // Recorded before the process exits: a pane that disappears without it was closed by hand.
    if (opts.handClosed && agent.terminal !== '-') { try { core.markDocsHandClosed(stateDir, agent.pane, agent.terminal); } catch { /* unusable id */ } }
    lock('ended');
    sub?.close();
    clearInterval(tick);
    for (const tr of traces.values()) stopTrace(tr);
    stopTracelet();
    leave();
    if (opts.handoff && o.cli) {
      // An opener places a new pane beside the agent that took focus; it waits its dwell and checks everything again.
      try {
        const child = core.spawnTool(process.execPath, [o.cli, 'docs', '__open', '--reason', 'focus', '--pane', opts.handoff], { detached: true, stdio: 'ignore', windowsHide: true });
        child.on('error', () => { /* a later focus opens it */ });
        child.unref();
      } catch { /* a later focus opens it */ }
    }
    process.exit(0);
  };

  // --- a new version of OAK. A pane runs the code it started with until it ends, so after `oak update` (or a rebuild) it
  // starts again on the new code in place: the same process (execve), so the same pane, lock and agent. It waits until
  // the files stayed the same for one check and the new CLI answers --version, and for nothing to be under way: the
  // editor, a save, the picker or a trace build.
  const startStamp = o.cli ? cliStamp(o.cli) : '';
  let seenStamp = startStamp, lastUpdateCheck = Date.now(), probing = false;
  /** The files of an update this pane could not start: said once, and tried again when they change. */
  let refusedStamp = '';
  const refuseUpdate = (why: string): void => {
    refusedStamp = seenStamp;
    state = { ...state, message: why };
    paint();
  };
  const restart = (): void => {
    const execve = (process as { execve?: (file: string, args: string[], env: NodeJS.ProcessEnv) => never }).execve;
    if (typeof execve !== 'function') return refuseUpdate('OAK was updated: close this pane with herdr\'s close-pane key and open it again to use the new version.');
    for (const tr of traces.values()) stopTrace(tr);
    stopTracelet();
    leave();
    try {
      // The old install's folder is gone; the new process starts in the new one's.
      try { process.chdir(path.dirname(fs.realpathSync(o.cli!))); } catch { process.chdir(os.homedir()); }
      const next: NodeJS.ProcessEnv = { ...env, OAK_DOCS_AGENT: agent.pane };
      // On the rail, the new version starts on it.
      if (rail) next.OAK_DOCS_RAIL = JSON.stringify(rail); else delete next.OAK_DOCS_RAIL;
      // The new version opens the tabs this one had.
      saveTabs();
      execve.call(process, process.execPath, [process.execPath, ...process.execArgv, ...process.argv.slice(1)], next);
    } catch (e) {
      enter();
      refuseUpdate(`OAK was updated, but this pane could not start its new version (${firstLine(String((e as Error).message || e))}): close it with herdr's close-pane key and open it again.`);
    }
  };
  const restartIfUpdated = (): void => {
    if (!o.cli || !startStamp || probing || Date.now() - lastUpdateCheck < UPDATE_CHECK_MS) return;
    lastUpdateCheck = Date.now();
    const stamp = cliStamp(o.cli);
    const settled = stamp === seenStamp;
    seenStamp = stamp;
    if (!stamp || stamp === startStamp || stamp === refusedStamp || !settled) return;
    if (editing || state.save || state.picker || [...traces.values()].some((tr) => tr.view.child || tr.raw.child)) return;
    probing = true;
    const probe = cliRun(['--version'], 64 * 1024, (r) => {
      clearTimeout(timer);
      probing = false;
      if (ended || cliStamp(o.cli!) !== stamp) return;
      if (r.code !== 0) return refuseUpdate(`OAK was updated, but its new version did not start (${firstLine(r.stderr) || `exit ${r.code ?? 'on a signal'}`}): this pane keeps the version it started with.`);
      restart();
    });
    const timer = setTimeout(() => probe?.kill(), 15000);
  };

  // --- the editor
  const edit = (file: string, line?: number): void => {
    const ed = core.docsEditor(prefs.editor, env, (bin) => core.whichOnPath(bin, env.PATH));
    if (!ed) {
      state = { ...state, message: 'No terminal editor found: set one under Terminal editor in OAK\'s options, or export EDITOR=vim (or nano).' };
      return paint();
    }
    const parts = ed.split(/\s+/).filter(Boolean);
    const args = core.docsEditorArgs(parts[0], file, line);
    editing = true;
    launchEditorHere(parts.join(' '), args, {
      cwd: path.dirname(file),
      suspend: leave,
      resume: () => { editing = false; enter(); },
      status: (msg) => { state = { ...state, message: msg }; paint(); },
      exited: () => {
        editing = false;
        reloadIfChanged();
        paint();
        controller.editorDone();
      },
    });
  };

  // --- requests from the link and on-demand actions
  const requestFile = core.docsLockFile(stateDir, tab).replace(/\.lock$/, '.request');
  const openPicker = async (): Promise<void> => {
    const owner = agent;
    const screen = await core.herdrRequest('pane.read', { pane_id: owner.pane, source: 'visible', format: 'text' }, { timeoutMs: 3000 })
      .then((r) => r.read.text, () => '');
    if (agent !== owner || ended) return;
    const choices = core.docsPickerChoices(screen, { cwd: agent.cwd ?? state.cwd ?? os.homedir(), files: state.entries.map((e) => e.file) });
    state = { ...state, picker: { choices, filter: '', cursor: 0, top: null }, hover: '' };
  };
  let readingRequests = false;
  const takeRequests = async (): Promise<void> => {
    if (readingRequests) return;
    readingRequests = true;
    try {
      const dir = path.dirname(requestFile);
      const base = path.basename(requestFile);
      const files = fs.readdirSync(dir).filter((name) => name === base || (name.startsWith(base + '.') && /^\d+-\d+$/.test(name.slice(base.length + 1)))).sort();
      for (const name of files) {
        const request = path.join(dir, name);
        let r: { kind?: string; file?: string; line?: number; endLine?: number; text?: string; terminal?: string; agent?: string };
        try { r = JSON.parse(fs.readFileSync(request, 'utf8')); } catch { continue; }
        finally { try { fs.unlinkSync(request); } catch { /* gone */ } }
        if (r?.kind === 'yield' && r.terminal === selfInfo.terminal_id && r.agent === agent.pane) return finish();
        // A file or the picker asked for brings the pane back from the rail.
        if (state.collapsed && ((r?.kind === 'show' && r.file) || r?.kind === 'picker')) await expand();
        if (r?.kind === 'message' && r.text) state = { ...state, message: r.text };
        else if (r?.kind === 'show' && r.file) show({ file: r.file, line: r.line, endLine: r.endLine }, true);
        else if (r?.kind === 'picker') await openPicker();
      }
      if (files.length) paint();
    } catch { /* state dir is unavailable */ }
    finally { readingRequests = false; }
  };

  // --- focus
  const controller = core.docsPaneController(self, firstAgent, {
    editing: () => editing,
    async facts(focused) {
      const [p, layout] = await Promise.all([paneInfo(focused), core.herdrRequest('pane.layout', { pane_id: self }, { timeoutMs: 3000 }).then((r) => r.layout, () => null)]);
      const session = await paneSession(p);
      let files = 0;
      if (session) { const l = core.listSessionDocs(session, { markdownOnly: true }); files = l.ok ? l.files.length : 0; }
      const rect = (id: string) => layout?.panes.find((x) => x.pane_id === id)?.rect;
      const a = rect(focused), me = rect(self);
      const neighbour = !!a && !!me && me.y === a.y && me.height === a.height && Math.abs(me.x - (a.x + a.width)) <= 1;
      return { focusedAgent: !!session, focusedFiles: files, neighbour, agentGone: !(await paneInfo(controller.agent())) };
    },
    retarget(pane) {
      void (async () => {
        agent = await describe(pane);
        lock('open');
        state = { ...emptyDocsView(state.title, agent.cwd), entries: state.entries.filter((e) => e.byHand), collapsed: state.collapsed };
        docs.clear();
        diffs.clear();
        transcripts.clear();
        for (const tr of traces.values()) stopTrace(tr);
        traces.clear();
        stopTracelet();
        preview = null;
        sourcePaths = [];
        sourcesStamp = '';
        refreshList(true);
        paint();
      })();
    },
    end(handoff) {
      finish({ handoff });
    },
  });

  // --- start
  agent = await describe(firstAgent);
  lock('open');
  enter();
  state = emptyDocsView(agent.kind ?? 'agent', agent.cwd);
  state.message = 'Reading the session\'s files…';
  paint();
  refreshList(true);
  state.message = '';
  restoreTabs();
  if (rail) state = { ...state, collapsed: true };
  if (env.OAK_DOCS_FILE) show({ file: env.OAK_DOCS_FILE, line: Number(env.OAK_DOCS_LINE) || undefined,
    endLine: Number(env.OAK_DOCS_END_LINE) || undefined }, true);
  if (env.OAK_DOCS_PICKER) await openPicker();
  paint();
  await takeRequests();

  let lastFocused: string | null = null;
  sub = core.herdrSubscribe([{ type: 'pane.focused' }, { type: 'pane.closed' }], (ev) => {
    const data = ev.data as { pane_id?: string };
    if (!data.pane_id) return;
    if (ev.event === 'pane_focused') {
      lastFocused = data.pane_id;
      controller.focus(data.pane_id);
    } else if (ev.event === 'pane_closed' && data.pane_id === controller.agent()) controller.focus(lastFocused ?? self, true);
  }, { onError: () => { /* reconnects */ } });

  let lastSourcesCheck = 0;
  tick = setInterval(() => {
    if (ended || editing) return;
    restartIfUpdated();
    let dirty = reloadIfChanged();
    void takeRequests();
    const { view } = activeDocsTab(state);
    if (view.kind === 'diff') refreshDiff(view.file);
    if (traceletShown()) readTracelet();
    for (const id of transcripts.keys()) if (readTranscript(id)) dirty = true;
    if (Date.now() - lastSourcesCheck > 2000) {
      lastSourcesCheck = Date.now();
      if (sessionSources() !== sourcesStamp || retryListing) { refreshList(true); dirty = true; }
      else if (refreshTranscripts()) dirty = true;
    }
    if (dirty) paint();
  }, 400);

  const decoder = createDecoder();
  let escTimer: NodeJS.Timeout | null = null;
  const lineAtScroll = (): number | undefined => {
    const r = rendered();
    if (!r?.src.length) return undefined;
    const { scroll } = activeDocsTab(state);
    let line = 0;
    while (line + 1 < r.src.length && r.src[line + 1] <= scroll) line++;
    return line + 1;
  };
  const handle = (events: ReturnType<typeof decoder.push>): void => {
    if (editing) return;
    for (const ev of events) {
      // The terminal's answers to the image queries: render again when what it draws changed.
      if (ev.t === 'reply' && kitty.reply(ev.raw)) for (const d of docs.values()) d.rendered = null;
      if (ev.t !== 'key' && ev.t !== 'mouse') continue;
      const screen = layout();
      const active = activeDocsTab(state);
      const r = ev.t === 'key' ? docsKey(state, ev, Math.max(1, screen.page), shown()) : docsMouse(state, ev, screen, shown());
      state = r.v;
      const e = r.effect;
      if (e?.t === 'hide') void collapse();
      if (e?.t === 'expand') void expand();
      if (e?.t === 'show') show(e, e.byHand);
      if (e?.t === 'edit') {
        const { view } = activeDocsTab(state);
        const item = chooserItems(state)[state.cursor];
        const file = view.kind === 'file' ? view.file : item?.kind === 'file' ? item.entry.file : undefined;
        if (file) return edit(file, view.kind === 'file' ? lineAtScroll() : undefined);
      }
      if (e?.t === 'copy') {
        out.write(docsPathCopy(e.file));
        state.message = 'Path sent to the clipboard.';
      }
      if (e?.t === 'diff') {
        state = showDocsTab(state, { kind: 'diff', title: e.file ? `Diff · ${path.basename(e.file)}` : 'Diff', file: e.file });
        refreshDiff(e.file, true);
      }
      if (e?.t === 'transcript') openTranscript(e.id);
      if (e?.t === 'tracelet') openTracelet();
      if (e?.t === 'trace') openTrace();
      if (e?.t === 'trace-rebuild') rebuildTrace();
      if (e?.t === 'export') exportTrace();
      if (e?.t === 'export-save') saveExport(e.file);
      if (e?.t === 'reveal') reveal();
      if (!state.save) preview = null;
      else {
        const file = state.save.file.trim();
        const overwrites = !!file && fs.existsSync(saveDest(file));
        if (overwrites !== state.save.overwrites) state = { ...state, save: { ...state.save, overwrites } };
      }
      const after = activeDocsTab(state);
      if (active.view !== after.view) {
        reloadIfChanged();
        if (after.view.kind === 'diff') refreshDiff(after.view.file);
        // The raw JSON is built when it is first shown.
        if (after.view.kind === 'trace' && after.view.mode === 'raw' && traces.get(after.id)?.raw.at === 0) runTrace(after.id, 'raw');
        constrainScroll();
      }
      for (const file of docs.keys()) if (!state.tabs.some(({ view }) => view.kind === 'file' && view.file === file)) docs.delete(file);
      for (const file of diffs.keys()) if (!state.tabs.some(({ view }) => view.kind === 'diff' && (view.file ?? '') === file)) diffs.delete(file);
      for (const id of transcripts.keys()) if (!state.tabs.some(({ view }) => view.kind === 'transcript' && view.id === id)) transcripts.delete(id);
      for (const [id, tr] of traces) if (!state.tabs.some((tab) => tab.id === id)) { stopTrace(tr); traces.delete(id); }
      if (tracelet.started && !state.tabs.some((tab) => tab.view.kind === 'tracelet')) stopTracelet();
    }
    paint();
  };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    if (escTimer) clearTimeout(escTimer);
    handle(decoder.push(chunk));
    if (decoder.pending() === '\x1b') escTimer = setTimeout(() => handle(decoder.flush()), 50);
  });
  // An image file is fitted to the pane's height as well as its width: render it again (doc-images.ts).
  out.on('resize', () => {
    for (const d of docs.values()) if (d.content.kind === 'image') d.rendered = null;
    painted = false; constrainScroll(); paint();
  });
}
