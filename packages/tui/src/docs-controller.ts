/** Shared session docs controller. Reads happen on retarget, input, resize and tick; a host paints snapshot() only. */
import type { ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as defaultCore from '@oak-observatory/core';
import type * as core from '@oak-observatory/core';
import { wrapVisible } from './textwidth';
import { copiedWhat, liveSelection, selectionText } from './docs-select';
import { activeDocsTab, chooserItems, clamp, docsKey, docsLayout, docsMouse, docsPaste, docsTakesPaste, docsPathCopy, emptyDocsView, followDocsTail,
  homeCursor, scrollToDocsCitation, setDocsTab, showDocsTab, type DocsEntry, type DocsItem, type DocsView } from './docs-view';
import { readDocsDiff, renderDocsDiff } from './docs-diff';
import { createGitSource, gitDoc, gitRows, GIT_TITLES, type GitDetail, type GitDoc, type GitShown, type GitTabKind } from './docs-git';

import { transcriptRows } from './docs-transcript';
import { launchEditorHere } from './editor';
import { renderImageDoc, type ImageCaps } from './doc-images';
import { docStamp, isTraceFile, readDoc, renderDoc, prettyJson, type DocContent, type RenderedDoc } from './docs-content';
import { openTraceArgs, previewRows, revealStoreFolder, TraceViewer, traceText, type ExportPreview } from './shared-trace';
import { TRACELET_REFRESH_MS, traceletCopy, traceletLines, type TraceletJson } from './tracelet-view';
import type { ColorDepth } from './glyphs';
import type { KeyEvent, MouseEvent } from './input';
import { createServeWorker } from './backend';
import { observatoryRows, summaryDocument, type DocsJump, type SummaryAction } from './docs-observatory';

/** A transcript tab first reads its last turns, as the Observatory's conversation view does. */
const TRANSCRIPT_TURNS = 50;

/** What the Files chooser's cursor is on, kept across a new listing. */
const itemKey = (item: DocsItem | undefined): string | undefined =>
  !item ? undefined : item.kind === 'summary' ? `summary:${item.summary.id}` : item.kind === 'file' ? item.entry.file : item.kind === 'store' ? 'store' : item.kind === 'git' ? `git:${item.git}` : `transcript:${item.transcript.id}`;

/** The cursor back on the item it was on in `before`, or within the list. */
function keepCursor(before: DocsView, v: DocsView): DocsView {
  const listed = chooserItems(before);
  // The rows above the files (the Tracelet row, the git rows) alone in the list have the cursor on its home by default,
  // not by choice: the newest file listed after them takes it.
  const key = listed.every((item) => item.kind === 'store' || item.kind === 'summary' || item.kind === 'git') && before.cursor === homeCursor(before)
    ? undefined : itemKey(listed[before.cursor]);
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
function revealStore(c: typeof defaultCore, session: string): string {
  const { dir, state } = revealStoreFolder(c, session);
  return state === 'missing' ? `Tracelet folder does not exist: ${dir}` : state === 'unreadable' ? `Tracelet folder cannot be read: ${dir}` : `Tracelet folder: ${dir}`;
}

/** The Tracelet tab's read: `oak tracelet --session <id> --json`, by the CLI in a child process, started at most every
 *  TRACELET_REFRESH_MS and only while the tab is shown. `at` is when the last read finished. */
interface TraceletRead { child: ChildProcess | null; started: number; at: number; error: string; json: string; view: TraceletJson | null;
  /** Its rows, drawn again only when what was read or the width changed: a read that found nothing new keeps them. */
  doc: { width: number; doc: RenderedDoc } | null }
const traceletRead = (): TraceletRead => ({ child: null, started: 0, at: 0, error: '', json: '', view: null, doc: null });


export interface DocsSnapshot { view: DocsView; doc: RenderedDoc | null; message?: string }
export interface DocsListingRead {
  session: string;
  listed: core.DocsListing;
  store: DocsView['store'];
  transcripts: ReturnType<typeof core.listSessionTranscripts> | null;
}
export interface DocsTarget { session: string | null; kind?: string | null; cwd: string | null }
export interface DocsControllerOptions {
  core?: typeof defaultCore;
  cli?: string;
  env?: NodeJS.ProcessEnv;
  depth: ColorDepth;
  embedded?: boolean;
  editor?(): string | undefined;
  images?(): ImageCaps | null;
  changed?(): void;
  write?(text: string): void;
  /** Copy text through the host's clipboard door (clipboard.ts), which says what it copied (`what`) or why it could not. */
  copy?(text: string, what: string): void;
  suspend?(): void;
  resume?(): void;
  editorDone?(): void;
  hide?(): void;
  expand?(): void;
  jump?(target: DocsJump): Promise<string> | string;
  listingRead?(target: DocsTarget): Promise<DocsListingRead>;
  summaryRead?(session: string, cwd: string): Promise<core.DocsSessionSummary>;
}
export function createDocsController(o: DocsControllerOptions) {
  const core = o.core ?? defaultCore;
  const env = o.env ?? process.env;
  const depth = o.depth;
  let agent: DocsTarget = { session: null, cwd: null };
  let width = 80, height = 24;
  let state = emptyDocsView('', null);
  const docs = new Map<string, { content: DocContent; rendered: RenderedDoc | null; width: number }>();
  const diffs = new Map<string, { patch: string; rendered: RenderedDoc | null; width: number; loading: boolean; checked: number }>();
  const transcripts = new Map<string, TranscriptTab>();
  const traces = new Map<string, TraceTab>();
  let tracelet = traceletRead();
  // The Git and GitHub rows (docs-git.ts): read on the tick while a row, its tab or the rail is shown.
  const git = createGitSource({ core, env, cwd: () => state.cwd ?? agent.cwd, session: () => agent.session, changed: () => { applyGit(); paint(); } });
  /** The rows' labels again, from what the reads found and the session's files; the cursor stays on its item. */
  const applyGit = (): void => {
    const rows = gitRows(git.data, state.entries);
    if (JSON.stringify(rows) !== JSON.stringify(state.git)) state = keepCursor(state, { ...state, git: rows });
  };
  let editing = false;
  let ended = false;
  let viewsWorker: ReturnType<typeof createServeWorker> | undefined;
  let summaryGeneration = 0, summaryBusy = false, summaryNext = 0;
  let summary: core.DocsSessionSummary | null = null;
  const summaryDocs = new Map<string, { row: object; width: number; doc: RenderedDoc }>();
  const pendingDocs = new Map<string, { patch: string; width: number; doc: RenderedDoc }>();
  const pendingReads = new Set<ChildProcess>();
  const refreshSummary = (): void => {
    if (!agent.session || summaryBusy || Date.now() < summaryNext || (!o.cli && !o.summaryRead)) return;
    const session = agent.session, cwd = state.cwd ?? agent.cwd ?? process.cwd(), generation = summaryGeneration;
    const started = Date.now();
    summaryBusy = true;
    const read = o.summaryRead ? o.summaryRead(session, cwd) : (viewsWorker ??= createServeWorker(core, cwd, o.cli!))
      .request(['docs-summary'], ['--session', session, '--root', cwd]).then(line => {
        if (!line) throw new Error('Summary worker did not answer.');
        const data = JSON.parse(line);
        if (!data['docs-summary']) throw new Error(data.__problems?.['docs-summary'] ?? 'Summary unavailable.');
        return data['docs-summary'] as core.DocsSessionSummary;
      });
    void read.then(data => {
      if (ended || generation !== summaryGeneration || data.session !== agent.session) return;
      summary = data;
      const rows = observatoryRows(data, state.transcripts);
      if (JSON.stringify(rows) !== JSON.stringify(state.observatory)) state = keepCursor(state, { ...state, observatory: rows });
      if (state.notice.startsWith('Summary:')) state = { ...state, notice: '' };
      constrainScroll(); paint();
    }, error => {
      if (ended || generation !== summaryGeneration) return;
      state = { ...state, notice: `Summary: ${firstLine(String(error))} · last reading may be stale`,
        observatory: state.observatory.map(row => ({ ...row, label: row.label.replace(/ · stale$/, '') + ' · stale', rail: row.rail && { ...row.rail, tone: 'warn' } })) }; paint();
    }).finally(() => {
      if (generation !== summaryGeneration) return;
      summaryBusy = false;
      summaryNext = Date.now() + Math.max(2000, 2 * (Date.now() - started));
    });
  };
  let listingBusy = false, listingNext = 0;
  let listingPending: Promise<void> | null = null;
  let listedAgent: string | null = null;
  /** Reopened transcript tabs whose transcript the listing has not named yet, or did not name. */
  const awaitingTranscripts = new Map<string, 'waiting' | 'gone'>();
  /** The cold listing and every refresh run in the views worker, including the store and subagent lookups. */
  const refreshList = (): void => {
    if (!agent.session) {
      state = { ...state, entries: state.entries.filter((e) => e.byHand), store: null, notice: 'This pane has no agent session that herdr knows of.' };
      return;
    }
    if (listingBusy || Date.now() < listingNext) return;
    if (!o.cli && !o.listingRead) {
      state = { ...state, notice: 'Session file listing requires the OAK CLI.' };
      return;
    }
    const target = { ...agent }, session = agent.session, generation = summaryGeneration, started = Date.now();
    listingBusy = true;
    const read = Promise.resolve().then(() => {
      if (ended || generation !== summaryGeneration) throw new Error('Session changed.');
      return o.listingRead ? o.listingRead(target)
        : (viewsWorker ??= createServeWorker(core, target.cwd ?? process.cwd(), o.cli!))
          .request(['docs-list'], ['--session', session, '--root', target.cwd ?? process.cwd(), '--agent', target.kind ?? '']).then(line => {
            if (!line) throw new Error('Docs worker did not answer.');
            const data = JSON.parse(line);
            if (!data['docs-list']) throw new Error(data.__problems?.['docs-list'] ?? 'File listing unavailable.');
            return data['docs-list'] as DocsListingRead;
          });
    });
    listingPending = read.then(({ session: readSession, listed, store, transcripts: found }) => {
      if (ended || generation !== summaryGeneration || readSession !== agent.session) return;
      const s = state;
      if (!listed.ok) {
        state = keepCursor(s, { ...s, store, notice: `The index cannot be read, so the list may be incomplete: ${listed.reason}` });
      } else {
        listedAgent = listed.agent;
        const listedPaths = new Set(listed.files.map((f) => f.file));
        const byHand = s.entries.filter((e) => e.byHand && !listedPaths.has(e.file));
        const entries: DocsEntry[] = [...listed.files, ...byHand];
        const title = [agent.kind ?? listed.agent ?? 'agent', listed.title, session.slice(0, 8)].filter(Boolean).join(' · ');
        state = keepCursor(s, { ...s, entries, store, title, cwd: listed.cwd ?? agent.cwd,
          notice: listed.behind ? 'The session file listing is incomplete.' : '' });
        applyGit();
      }
      if (found) {
        const list = [...found.subagents, ...found.sideChats];
        if (JSON.stringify(list) !== JSON.stringify(state.transcripts)) {
          state = keepCursor(state, { ...state, transcripts: list });
          if (summary) state = keepCursor(state, { ...state, observatory: observatoryRows(summary, list) });
        }
        for (const [id] of awaitingTranscripts) {
          const t = list.find((x) => x.id === id);
          if (t) { awaitingTranscripts.delete(id); startTranscript(t); } else awaitingTranscripts.set(id, 'gone');
        }
      }
      constrainScroll(); paint();
    }).catch(error => {
      if (ended || generation !== summaryGeneration) return;
      state = { ...state, notice: `Files: ${traceText(String(error)).trim()} · last reading may be stale` }; paint();
    }).finally(() => {
      if (generation !== summaryGeneration) return;
      listingBusy = false;
      listingPending = null;
      listingNext = Date.now() + Math.max(2000, 2 * (Date.now() - started));
    });
  };

  const cols = (): number => width;
  const rows = (): number => height;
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
    if (view.kind === 'summary') {
      const row = state.observatory.find(r => r.id === view.id);
      if (!row) return { rows: ['Summary unavailable.'], src: [] };
      let cached = summaryDocs.get(row.id);
      if (!cached || cached.row !== row || cached.width !== cols()) {
        cached = { row, width: cols(), doc: summaryDocument(row, cols()) }; summaryDocs.set(row.id, cached);
      }
      return cached.doc;
    }
    if (view.kind === 'pending') {
      const cached = pendingDocs.get(view.file);
      if (!cached) return { rows: ['Reading captured diffs…'], src: [] };
      if (cached.width !== cols()) { cached.doc = renderDocsDiff(cached.patch, cols(), depth); cached.width = cols(); }
      return cached.doc;
    }
    if (view.kind === 'transcript') {
      const tr = transcripts.get(view.id);
      if (tr) return transcriptDoc(tr);
      const awaiting = awaitingTranscripts.get(view.id);
      return awaiting ? { rows: wrapVisible(awaiting === 'waiting' ? 'Reading the session\'s transcripts…' : 'This session no longer lists this transcript.', cols()), src: [] } : null;
    }
    if (view.kind === 'trace') return traceDoc(activeDocsTab(state).id, view);
    if (view.kind === 'tracelet') return traceletDoc();
    if (view.kind === 'git') return gitTabDoc(view);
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
      const text = c.kind === 'text' ? (path.extname(view.file).toLowerCase() === '.json' ? prettyJson(c.text) : c.text) : '';
      // An image file is drawn fitted to the pane's body (doc-images.ts).
      d.rendered = c.kind === 'image' ? renderImageDoc(view.file, cols(), docsLayout(state, cols(), rows(), null, depth, o.embedded).page, { depth, images: o.images?.() })
        // All text files, including patches, pass through the reader's gutter and syntax layout.
        : c.kind === 'text' ? renderDoc(text, cols(),
          { markdown: core.isDocFile(view.file), depth, file: view.file, images: o.images?.() })
        : { rows: [c.kind === 'binary' ? `This is a binary file (${c.size} bytes).` : c.message].flatMap((line) => wrapVisible(line, cols())), src: [] };
      d.width = cols();
    }
    return d.rendered;
  };

  // The rail draws no document: none is rendered for its width.
  const shown = (): RenderedDoc | null => state.collapsed ? null : rendered();
  const layout = () => docsLayout(state, cols(), rows(), shown(), depth, o.embedded);
  let snapshot: DocsSnapshot = { view: state, doc: null };
  const paint = (): void => {
    if (ended || editing) return;
    snapshot = { view: state, doc: shown() };
    o.changed?.();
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
    void readDocsDiff(state.cwd ?? agent.cwd, file).then((patch) => {
      d.loading = false;
      d.checked = Date.now();
      if (ended || diffs.get(key) !== d || d.patch === patch) return;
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
    return docsLayout({ ...state, active: Math.max(0, at), picker: null }, cols(), rows(), null, depth, o.embedded).page;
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
  const startTranscript = (t: core.SessionTranscript): void => {
    if (transcripts.has(t.id)) return;
    transcripts.set(t.id, { t, events: [], cursor: null, loadedAt: 0, stamp: '', rendered: null, width: 0 });
    readTranscript(t.id);
  };
  /** `title` reopens a tab saved before a hide or an update: the session's transcripts are listed by then only if the
   *  listing was quick, so the tab shows now and its transcript is read once the listing names it. */
  const openTranscript = (id: string, title?: string): void => {
    const t = state.transcripts.find((x) => x.id === id);
    if (!t) {
      if (title === undefined) return;
      state = showDocsTab(state, { kind: 'transcript', title, id });
      if (!transcripts.has(id)) awaitingTranscripts.set(id, 'waiting');
      return;
    }
    state = showDocsTab(state, { kind: 'transcript', title: t.title, id });
    startTranscript(t);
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
  const openSummary = (id: string): void => {
    const row = state.observatory.find(r => r.id === id);
    const title = row?.label.split(' · ')[0] ?? ({ session: 'Session', pending: 'Pending edits', usage: 'Usage', agents: 'Agents' } as Record<string, string>)[id];
    if (title) state = showDocsTab(state, { kind: 'summary', id, title, cursor: 0 });
  };
  const actSummary = (action: SummaryAction): void => {
    if (action.t === 'transcript') return openTranscript(action.id);
    if (action.t === 'agent') {
      if (action.file && docStamp(action.file)) return show({ file: action.file });
      void jump(action.jump); return;
    }
    state = showDocsTab(state, { kind: 'pending', title: `Pending · ${path.basename(action.file)}`, file: action.file });
    const generation = summaryGeneration, session = agent.session!;
    let child: ChildProcess | null = null;
    child = cliRun(['diff', '--ids', action.ids.join(','), '--patch', '--json', '--session', session], 4 * 1024 * 1024, r => {
      if (child) pendingReads.delete(child);
      if (ended || generation !== summaryGeneration) return;
      let patch = r.stderr || 'Captured diffs could not be read.';
      if (r.code === 0 && !r.truncated) try {
        const data = JSON.parse(r.stdout);
        patch = action.ids.map(id => `Edit #${id}\n${data.patches?.[id] ?? data.errors?.[id] ?? 'Unavailable'}`).join('\n');
      } catch { /* show error */ }
      pendingDocs.set(action.file, { patch, width: cols(), doc: renderDocsDiff(patch, cols(), depth) }); paint();
    });
    if (child) pendingReads.add(child);
  };
  const jump = async (target: DocsJump): Promise<void> => {
    const generation = summaryGeneration;
    let message: string;
    try { message = await o.jump?.(target) ?? 'No OAK app is connected to this Docs view.'; }
    catch (e) { message = firstLine(String(e)); }
    if (!ended && generation === summaryGeneration) { state = { ...state, message }; paint(); }
  };
  const jumpSelected = (): void => {
    const view = activeDocsTab(state).view;
    const item = chooserItems(state)[state.cursor];
    const row = view.kind === 'summary' ? state.observatory.find(r => r.id === view.id)
      : view.kind === 'chooser' && item?.kind === 'summary' ? item.summary : undefined;
    const action = view.kind === 'summary' ? row?.items[clamp(view.cursor, 0, (row?.items.length ?? 1) - 1)]?.action : undefined;
    const target: DocsJump | undefined = action?.t === 'agent' ? action.jump : action?.t === 'transcript'
      ? { session: agent.session!, tab: 'observatory', agentId: action.id } : view.kind === 'transcript'
      ? { session: agent.session!, tab: 'observatory', agentId: view.id } : row?.jump;
    if (target || agent.session) void jump(target ?? { session: agent.session!, tab: view.kind === 'pending' ? 'review' : 'observatory' });
  };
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
      if (ended || traces.get(id) !== tr) return; // closed, or the pane moved to another agent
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
      if (ended || tracelet !== tl) return; // closed, or the pane moved to another agent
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

  // --- the Git and GitHub rows' tabs
  let gitCache: { key: string; entries: DocsEntry[]; doc: GitDoc } | null = null;
  const gitTabDoc = (view: Extract<DocsView['tabs'][number]['view'], { kind: 'git' }>): GitDoc => {
    const key = JSON.stringify([git.version, view.git, view.sel ?? null, view.detail ?? null, cols()]);
    if (gitCache?.key === key && gitCache.entries === state.entries) return gitCache.doc;
    const doc = gitDoc(view, git.data, state.entries, view.detail ? git.detail(view.detail) : null, cols(), depth, (patch) => renderDocsDiff(patch, cols(), depth));
    gitCache = { key, entries: state.entries, doc };
    return doc;
  };
  /** What is shown, for the git reads: the list (and whether its CI or PR row is on screen), the rail, a git tab. */
  const gitShown = (): GitShown => {
    const tab = activeDocsTab(state);
    const open = !state.collapsed && !state.picker && !state.save;
    return { list: open && tab.view.kind === 'chooser', rail: state.collapsed, tab: open && tab.view.kind === 'git' ? tab.view.git : null,
      detail: open && tab.view.kind === 'git' ? tab.view.detail : undefined,
      ghRows: () => {
        const { top, page } = layout();
        return chooserItems(state).some((item, i) => item.kind === 'git' && (item.git === 'ci' || item.git === 'prs') && i >= top && i < top + page);
      } };
  };
  const openGit = (kind: GitTabKind): void => {
    state = showDocsTab(state, { kind: 'git', title: GIT_TITLES[kind], git: kind }, `git:${kind}`);
    git.tick(gitShown());
  };
  /** A GitHub page in the browser. A machine with no display (a pane over ssh) gets the link on the clipboard instead. */
  const browse = (url: string): void => {
    if (!/^https?:\/\/[^\s\x00-\x1f\x7f]+$/i.test(url)) { state = { ...state, message: 'Not a web address.' }; return; }
    if (process.platform === 'linux' && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
      o.write?.(`\x1b]52;c;${Buffer.from(url).toString('base64')}\x07`);
      state = { ...state, message: `No browser on this machine (no display); the link is on the clipboard: ${url}` };
      return;
    }
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
    try {
      // windowsHide: false: the browser is a window to show.
      const child = core.spawnTool(cmd, [url], { stdio: 'ignore', detached: true, windowsHide: false });
      child.on('error', () => { state = { ...state, message: `The browser could not be opened (${cmd}): ${url}` }; paint(); });
      child.unref();
      state = { ...state, message: `Opened ${url}` };
    } catch { state = { ...state, message: `The browser could not be opened (${cmd}): ${url}` }; }
  };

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
    const owner = agent;
    const dest = saveDest(file);
    state = { ...state, save: null, message: `Writing ${dest}…` };
    cliRun(['export', '--session', session, '--out', dest], 1024 * 1024, (r) => {
      if (ended || agent !== owner) return;
      state = { ...state, message: r.code === 0 ? `Wrote ${dest}` : `The export failed: ${firstLine(r.stderr) || `oak export exited ${r.code ?? 'on a signal'}`}` };
      paint();
    });
  };
  const reveal = (): void => {
    const session = agent.session;
    if (!session) return;
    const copy = state.store?.copy;
    state = { ...state, message: copy ? `This is ${copy}'s session: its tracelet is on ${copy}, and this machine holds the copy oak sync fetched.` : revealStore(core, session) };
  };

  // --- the editor
  const edit = (file: string, line?: number): void => {
    const ed = core.docsEditor(o.editor?.(), env, (bin) => core.whichOnPath(bin, env.PATH));
    if (!ed) {
      state = { ...state, message: 'No terminal editor found: set one under Terminal editor in OAK\'s options, or export EDITOR=vim (or nano).' };
      return paint();
    }
    const parts = ed.split(/\s+/).filter(Boolean);
    const args = core.docsEditorArgs(parts[0], file, line);
    editing = true;
    launchEditorHere(parts.join(' '), args, {
      core,
      cwd: path.dirname(file),
      suspend: () => o.suspend?.(),
      resume: () => { editing = false; o.resume?.(); },
      status: (msg) => { state = { ...state, message: msg }; paint(); },
      exited: () => {
        editing = false;
        reloadIfChanged();
        paint();
        o.editorDone?.();
      },
    });
  };

  const lineAtScroll = (): number | undefined => {
    const r = rendered();
    if (!r?.src.length) return undefined;
    const { scroll } = activeDocsTab(state);
    let line = 0;
    while (line + 1 < r.src.length && r.src[line + 1] <= scroll) line++;
    return line + 1;
  };
  /** Copy the active tab's selection, ended when `consume`: false when it has none. The text is read here, on a copy,
   *  never while painting. */
  const copySelection = (consume: boolean): boolean => {
    const tab = activeDocsTab(state);
    const doc = shown();
    if (state.picker || state.save || !liveSelection(tab.select, doc)) return false;
    const text = selectionText(doc!, tab.select);
    if (consume) state = setDocsTab(state, { ...tab, select: undefined });
    if (!text) state = { ...state, message: 'nothing copied: the selection holds no text' };
    else o.copy?.(text, copiedWhat(text));
    return true;
  };
  const checkSave = (): void => {
    if (!state.save) preview = null;
    else {
      const file = state.save.file.trim();
      const overwrites = !!file && fs.existsSync(saveDest(file));
      if (overwrites !== state.save.overwrites) state = { ...state, save: { ...state.save, overwrites } };
    }
  };
  const takesPaste = (): boolean => !ended && !editing && docsTakesPaste(state);
  const paste = (raw: string): void => {
    if (!takesPaste()) return;
    state = docsPaste(state, raw, Math.max(1, layout().page), shown());
    checkSave();
    paint();
  };
  const handle = (ev: KeyEvent | MouseEvent): void => {
    if (ended || editing) return;
    const screen = layout();
    const active = activeDocsTab(state);
    const r = ev.t === 'key' ? docsKey(state, ev, Math.max(1, screen.page), shown(), o.embedded) : docsMouse(state, ev, screen, shown());
    state = r.v;
    const e = r.effect;
    if (e?.t === 'hide') o.hide?.();
    if (e?.t === 'expand') o.expand?.();
    if (e?.t === 'summary') openSummary(e.id);
    if (e?.t === 'summary-action') actSummary(e.action);
    if (e?.t === 'jump') jumpSelected();
    if (e?.t === 'rail-item') {
      if (e.item.kind === 'summary') openSummary(e.item.summary.id);
      else if (e.item.kind === 'git') openGit(e.item.git);
      o.expand?.();
    }
    if (e?.t === 'show') show(e, e.byHand);
    if (e?.t === 'edit') {
      const { view } = activeDocsTab(state);
      const item = chooserItems(state)[state.cursor];
      const file = view.kind === 'file' ? view.file : item?.kind === 'file' ? item.entry.file : undefined;
      if (file) return edit(file, view.kind === 'file' ? lineAtScroll() : undefined);
    }
    if (e?.t === 'copy') {
      o.write?.(docsPathCopy(e.file));
      state.message = 'Path sent to the clipboard.';
    }
    if (e?.t === 'copy-select') copySelection(!!e.consume);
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
    if (e?.t === 'git') openGit(e.git);
    if (e?.t === 'browse') browse(e.url);
    if (e?.t === 'git-refresh') { git.force(); git.tick(gitShown()); state = { ...state, message: 'Reading again…' }; }
    checkSave();
    const after = activeDocsTab(state);
    if (active.view !== after.view) {
      reloadIfChanged();
      if (after.view.kind === 'diff') refreshDiff(after.view.file);
      // The raw JSON is built when it is first shown.
      if (after.view.kind === 'trace' && after.view.mode === 'raw' && traces.get(after.id)?.raw.at === 0) runTrace(after.id, 'raw');
      // A git tab, or its detail, shown: what it needs is read now, not at the next tick.
      if (after.view.kind === 'git') git.tick(gitShown());
      constrainScroll();
    }
    for (const file of docs.keys()) if (!state.tabs.some(({ view }) => view.kind === 'file' && view.file === file)) docs.delete(file);
    for (const file of diffs.keys()) if (!state.tabs.some(({ view }) => view.kind === 'diff' && (view.file ?? '') === file)) diffs.delete(file);
    for (const id of transcripts.keys()) if (!state.tabs.some(({ view }) => view.kind === 'transcript' && view.id === id)) transcripts.delete(id);
    for (const id of awaitingTranscripts.keys()) if (!state.tabs.some(({ view }) => view.kind === 'transcript' && view.id === id)) awaitingTranscripts.delete(id);
    for (const [id, tr] of traces) if (!state.tabs.some((tab) => tab.id === id)) { stopTrace(tr); traces.delete(id); }
    if (tracelet.started && !state.tabs.some((tab) => tab.view.kind === 'tracelet')) stopTracelet();
    git.keep(state.tabs.flatMap(({ view }): GitDetail[] => view.kind === 'git' && view.detail ? [view.detail] : []));
    paint();
  };
  const tick = (): void => {
    if (ended || editing) return;
    refreshSummary();
    let dirty = reloadIfChanged();
    const { view } = activeDocsTab(state);
    if (view.kind === 'diff') refreshDiff(view.file);
    if (traceletShown()) readTracelet();
    git.tick(gitShown());
    for (const id of transcripts.keys()) if (readTranscript(id)) dirty = true;
    refreshList();
    if (dirty) paint();
  };
  const stop = (): void => {
    summaryGeneration++; summaryBusy = false; summaryNext = 0; listingBusy = false; listingNext = 0;
    listingPending = null;
    awaitingTranscripts.clear();
    viewsWorker?.close(); viewsWorker = undefined;
    for (const child of pendingReads) child.kill(); pendingReads.clear();
    for (const tr of traces.values()) stopTrace(tr);
    stopTracelet();
    git.stop();
  };
  return {
    get state(): DocsView { return state; },
    set state(value: DocsView) { state = value; },
    get editing(): boolean { return editing; },
    get building(): boolean { return [...traces.values()].some(tr => tr.view.child || tr.raw.child); },
    /** The file list, the summary or a git read is under way. */
    get reading(): boolean { return listingBusy || summaryBusy || git.busy; },
    snapshot: (): DocsSnapshot => snapshot,
    ready: (): Promise<void> => listingPending ?? Promise.resolve(),
    prepare: paint,
    resize(cols: number, rows: number): void {
      if (cols === width && rows === height) return;
      width = Math.max(1, cols); height = Math.max(1, rows);
      for (const d of docs.values()) if (d.content.kind === 'image') d.rendered = null;
      constrainScroll(); paint();
    },
    imagesChanged(): void { for (const d of docs.values()) d.rendered = null; paint(); },
    retarget(target: DocsTarget, keepByHand = false): void {
      agent = target;
      state = { ...emptyDocsView(target.kind ?? 'agent', target.cwd),
        entries: keepByHand ? state.entries.filter(e => e.byHand) : [], collapsed: keepByHand && state.collapsed };
      stop(); docs.clear(); diffs.clear(); transcripts.clear(); traces.clear(); git.reset(); gitCache = null;
      summary = null; summaryDocs.clear(); pendingDocs.clear();
      preview = null; listedAgent = null;
      refreshList(); refreshSummary(); paint();
    },
    /** Ctrl+C where the host takes it (the Observatory's copy-or-quit): copy and end the selection, if there is one. */
    copySelection(): boolean { if (ended || editing) return false; const copied = copySelection(true); if (copied) paint(); return copied; },
    handle, takesPaste, paste, tick, show, refreshDiff, openTranscript, openTracelet, openTrace, openSummary, openGit, constrainScroll, cliRun, stop,
    close(): void { ended = true; preview = null; stop(); traces.clear(); diffs.clear(); transcripts.clear(); docs.clear(); },
  };
}
