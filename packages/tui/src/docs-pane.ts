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
import * as fs from 'fs';
import { isUtf8 } from 'node:buffer';
import * as os from 'os';
import * as path from 'path';
import * as core from '@oak-observatory/core';
import { createDecoder } from './input';
import { colorDepth as detectColorDepth } from './glyphs';
import { sanitizeCell, stripSgr, wrapVisible } from './textwidth';
import { activeDocsTab, chooserItems, clamp, docsKey, docsLayout, docsMouse, docsPathCopy, emptyDocsView, followDocsTail,
  scrollToDocsCitation, setDocsTab, showDocsTab, visibleEntries, type DocsEntry, type DocsItem, type DocsView } from './docs-view';
import { readDocsDiff, renderDocsDiff } from './docs-diff';
import { transcriptRows } from './docs-transcript';
export * from './docs-view';
import { launchEditorHere } from './editor';
import { createKittyImages, renderImageDoc, type DocImage, type ImageCaps } from './doc-images';
import { isImagePath } from './doc-image-decode';
import { renderMarkdown, type DocLink } from './doc-markdown';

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
  !item ? undefined : item.kind === 'file' ? item.entry.file : `transcript:${item.transcript.id}`;

/** The cursor back on the item it was on in `before`, or within the list. */
function keepCursor(before: DocsView, v: DocsView): DocsView {
  const key = itemKey(chooserItems(before)[before.cursor]);
  const items = chooserItems(v);
  const at = key ? items.findIndex((item) => itemKey(item) === key) : -1;
  return { ...v, cursor: at >= 0 ? at : clamp(v.cursor, 0, Math.max(0, items.length - 1)) };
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


export interface DocsPaneOptions {
  env?: NodeJS.ProcessEnv;
  /** The CLI that runs `oak docs __open`, for the handoff to a new pane beside another agent. */
  cli?: string;
}

interface AgentInfo { pane: string; terminal: string; session: string | null; kind: string | null; cwd: string | null; tab: string }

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
  let agent: AgentInfo = { pane: firstAgent, terminal: '-', session: null, kind: null, cwd: null, tab };
  let state = emptyDocsView('', null);
  const docs = new Map<string, { content: DocContent; rendered: RenderedDoc | null; width: number }>();
  const diffs = new Map<string, { patch: string; rendered: RenderedDoc | null; width: number; loading: boolean; checked: number }>();
  const transcripts = new Map<string, TranscriptTab>();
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

  const describe = async (pane: string): Promise<AgentInfo> => {
    const p = await paneInfo(pane);
    const ref = p?.agent_session;
    return { pane, terminal: p?.terminal_id ?? '-', session: ref && ref.kind === 'id' ? ref.value : null, kind: p?.agent ?? ref?.agent ?? null,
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
      state = { ...s, entries: s.entries.filter((e) => e.byHand), notice: 'This pane has no agent session that herdr knows of.' };
      return;
    }
    const listed = core.listSessionDocs(agent.session, catchUp ? { catchUp: true, budgetMs: 1500 } : {});
    retryListing = !listed.ok || listed.indexBehind;
    if (!listed.ok) {
      state = { ...s, notice: `The index cannot be read, so the list may be incomplete: ${listed.reason}` };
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
    state = keepCursor(s, { ...s, entries, title, cwd: listed.cwd ?? agent.cwd, notice: listed.behind ? 'The session file listing is incomplete.' : '' });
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
        : c.kind === 'text' ? renderDoc(c.text, cols(), { markdown: core.isDocFile(view.file), depth, file: view.file, images: kitty.caps })
        : { rows: [c.kind === 'binary' ? `This is a binary file (${c.size} bytes).` : c.message].flatMap((line) => wrapVisible(line, cols())), src: [] };
      d.width = cols();
    }
    return d.rendered;
  };

  const layout = () => docsLayout(state, cols(), rows(), rendered(), depth);
  let painted = false;
  const paint = (): void => {
    if (ended || editing) return;
    const r = rendered();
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

  const finish = (opts: { handClosed?: boolean; handoff?: string } = {}): void => {
    if (ended) return;
    ended = true;
    // Recorded before the process exits: a pane that disappears without it was closed by hand.
    if (opts.handClosed && agent.terminal !== '-') { try { core.markDocsHandClosed(stateDir, agent.pane, agent.terminal); } catch { /* unusable id */ } }
    lock('ended');
    sub?.close();
    clearInterval(tick);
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
      const ref = p?.agent_session;
      const session = ref && ref.kind === 'id' ? ref.value : null;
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
        state = { ...emptyDocsView(state.title, agent.cwd), entries: state.entries.filter((e) => e.byHand) };
        docs.clear();
        diffs.clear();
        transcripts.clear();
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
    let dirty = reloadIfChanged();
    void takeRequests();
    const { view } = activeDocsTab(state);
    if (view.kind === 'diff') refreshDiff(view.file);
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
      const r = ev.t === 'key' ? docsKey(state, ev, Math.max(1, screen.page), rendered()) : docsMouse(state, ev, screen, rendered());
      state = r.v;
      const e = r.effect;
      if (e?.t === 'quit') return finish({ handClosed: true });
      if (e?.t === 'show') show(e, e.byHand);
      if (e?.t === 'edit') {
        const { view } = activeDocsTab(state);
        const file = view.kind === 'file' ? view.file : visibleEntries(state)[state.cursor]?.file;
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
      const after = activeDocsTab(state);
      if (active.view !== after.view) {
        reloadIfChanged();
        if (after.view.kind === 'diff') refreshDiff(after.view.file);
        constrainScroll();
      }
      for (const file of docs.keys()) if (!state.tabs.some(({ view }) => view.kind === 'file' && view.file === file)) docs.delete(file);
      for (const file of diffs.keys()) if (!state.tabs.some(({ view }) => view.kind === 'diff' && (view.file ?? '') === file)) diffs.delete(file);
      for (const id of transcripts.keys()) if (!state.tabs.some(({ view }) => view.kind === 'transcript' && view.id === id)) transcripts.delete(id);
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
