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
import * as os from 'os';
import * as path from 'path';
import * as core from '@oak-observatory/core';
import { mdIsFence } from '@oak-observatory/core';
import { mdAnsiLine } from './frame';
import { createDecoder, type KeyEvent } from './input';
import { colorDepth as detectColorDepth } from './glyphs';
import { fuzzyMatch, sanitizeCell, stripSgr, wrapVisible } from './textwidth';
import { launchEditorHere } from './editor';

// --- reading and rendering a file -----------------------------------------------------------------------------------

export type DocContent =
  | { kind: 'text'; text: string; size: number; truncated: boolean; stamp: string }
  | { kind: 'binary'; size: number; stamp: string }
  | { kind: 'error'; message: string; stamp: string };

const stampOf = (st: fs.Stats): string => `${st.ino}:${st.size}:${st.mtimeMs}`;

/** A file's change stamp, or '' when it cannot be read: a replaced file (an editor's atomic save) gets a new inode. */
export function docStamp(file: string): string {
  try { return stampOf(fs.statSync(file)); } catch { return ''; }
}

/** At most `max` bytes of `file`: text, or why it is not shown (binary, unreadable). */
export function readDoc(file: string, max: number = core.DOCS_MAX_BYTES): DocContent {
  let fd: number | undefined;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return { kind: 'error', message: 'not a regular file', stamp: stampOf(st) };
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(Math.min(st.size, max));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const bytes = buf.subarray(0, n);
    if (bytes.subarray(0, 8192).includes(0)) return { kind: 'binary', size: st.size, stamp: stampOf(st) };
    return { kind: 'text', text: bytes.toString('utf8'), size: st.size, truncated: st.size > max, stamp: stampOf(st) };
  } catch (e) {
    return { kind: 'error', message: String((e as NodeJS.ErrnoException).code || (e as Error).message || e), stamp: '' };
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
}

/**
 * The file's rows at `cols`: markdown through the dashboard's line renderer (headings, lists, emphasis, tables as
 * written), a fenced block as a block (its fences dim, its body tinted and not read as markdown), every line wrapped to
 * the width; any other text plain.
 */
export function renderDoc(text: string, cols: number, o: { markdown: boolean; depth: 'none' | string }): RenderedDoc {
  const rows: string[] = [];
  const src: number[] = [];
  const width = Math.max(4, cols);
  // The line's own indentation is kept on every row it wraps to (code, nested lists); wrapVisible starts each row bare.
  const wrap = (lead: string, body: string, tint = (x: string) => x): string[] => {
    const indent = lead.length > width - 8 ? lead.slice(0, Math.max(0, width - 8)) : lead;
    if (!body) return [indent];
    return wrapVisible(tint(body), width - indent.length).map((r) => indent + r);
  };
  const split = (s: string): [string, string] => {
    const lead = /^ */.exec(s)![0];
    return [lead, s.slice(lead.length)];
  };
  let fence = false;
  for (const raw of text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n')) {
    src.push(rows.length);
    const line = cleanLine(raw);
    let out: string[];
    if (!o.markdown) out = wrap(...split(line));
    else if (mdIsFence(line)) {
      fence = !fence;
      out = wrap(...split(line), (x) => (o.depth === 'none' ? x : `\x1b[2m${x}\x1b[0m`));
    } else if (fence) {
      const [lead, body] = split(line);
      out = wrap(`  ${lead}`, body, (x) => (o.depth === 'none' ? x : `\x1b[36m${x}\x1b[39m`));
    } else out = wrap(...split(mdAnsiLine(line, o.depth)));
    rows.push(...(out.length ? out : ['']));
  }
  return { rows, src };
}

// --- the view -----------------------------------------------------------------------------------------------------

export interface DocsEntry {
  file: string;
  ts: number;
  /** Opened from a link or the picker, not written by the session: listed until the pane ends. */
  byHand?: boolean;
}

export interface DocsView {
  /** "claude · <title> · <session>" */
  title: string;
  cwd: string | null;
  home: string;
  entries: DocsEntry[];
  mode: 'list' | 'file' | 'picker';
  filter: string;
  cursor: number;
  /** The file in the file view. */
  shown: string | null;
  scroll: number;
  picker: { choices: { file: string; line?: number }[]; filter: string; cursor: number; back: 'list' | 'file' } | null;
  message: string;
  /** What the list cannot say on its own: the index is behind or unreadable. */
  notice: string;
}

export function emptyDocsView(title = '', cwd: string | null = null, home = os.homedir()): DocsView {
  return { title, cwd, home, entries: [], mode: 'list', filter: '', cursor: 0, shown: null, scroll: 0, picker: null, message: '', notice: '' };
}

/** A path as the list shows it: under the agent's folder relative to it, under the home with `~`. */
export function docsDisplayPath(file: string, cwd: string | null, home: string): string {
  if (cwd && (file === cwd || file.startsWith(cwd.endsWith(path.sep) ? cwd : cwd + path.sep))) return path.relative(cwd, file) || path.basename(file);
  if (home && file.startsWith(home + path.sep)) return '~' + file.slice(home.length);
  return file;
}

export function visibleEntries(v: DocsView): DocsEntry[] {
  if (!v.filter) return v.entries;
  return v.entries.filter((e) => fuzzyMatch(docsDisplayPath(e.file, v.cwd, v.home), v.filter) !== null);
}

const pickerChoices = (v: DocsView): { file: string; line?: number }[] =>
  !v.picker ? [] : v.picker.filter ? v.picker.choices.filter((c) => fuzzyMatch(docsDisplayPath(c.file, v.cwd, v.home), v.picker!.filter) !== null) : v.picker.choices;

export type DocsEffect = { t: 'show'; file: string; line?: number; byHand?: boolean } | { t: 'edit' } | { t: 'quit' } | null;

const printable = (k: KeyEvent): boolean => !k.ctrl && !k.alt && [...k.key].length === 1 && k.key >= ' ';
const clamp = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, n));

/**
 * One key. List: type to filter, up and down to choose, enter to read. File: j k space b g G to scroll, n and p (or ]
 * and [) for the next and previous file, e to edit, q or esc back to the list. Picker: type to filter, enter to open,
 * esc to cancel. Ctrl+C or Ctrl+Q closes the pane, as closing it by hand does.
 */
export function docsKey(v0: DocsView, k: KeyEvent, page: number, docRows: number): { v: DocsView; effect: DocsEffect } {
  const v: DocsView = { ...v0, message: '' };
  const none = { v, effect: null as DocsEffect };
  if (k.ctrl && (k.key === 'c' || k.key === 'q')) return { v, effect: { t: 'quit' } };
  if (v.mode === 'picker' && v.picker) {
    const p = { ...v.picker };
    v.picker = p;
    const list = pickerChoices(v);
    if (k.key === 'escape') { v.mode = p.back; v.picker = null; return none; }
    if (k.key === 'enter') {
      const c = list[p.cursor];
      if (!c) return none;
      v.picker = null;
      return { v, effect: { t: 'show', file: c.file, line: c.line, byHand: true } };
    }
    if (k.key === 'up' || (k.ctrl && k.key === 'p')) p.cursor = clamp(p.cursor - 1, 0, Math.max(0, list.length - 1));
    else if (k.key === 'down' || (k.ctrl && k.key === 'n')) p.cursor = clamp(p.cursor + 1, 0, Math.max(0, list.length - 1));
    else if (k.key === 'backspace') { p.filter = p.filter.slice(0, -1); p.cursor = 0; }
    else if (printable(k)) { p.filter += k.key; p.cursor = 0; }
    return none;
  }
  const list = visibleEntries(v);
  if (v.mode === 'list') {
    if (k.key === 'enter') {
      const e = list[v.cursor];
      return e ? { v, effect: { t: 'show', file: e.file } } : none;
    }
    if (k.key === 'escape') {
      if (v.filter) { v.filter = ''; v.cursor = 0; }
      else if (v.shown) v.mode = 'file';
      return none;
    }
    if (k.key === 'tab' && v.shown) { v.mode = 'file'; return none; }
    if (k.key === 'up' || (k.ctrl && k.key === 'p')) v.cursor = clamp(v.cursor - 1, 0, Math.max(0, list.length - 1));
    else if (k.key === 'down' || (k.ctrl && k.key === 'n')) v.cursor = clamp(v.cursor + 1, 0, Math.max(0, list.length - 1));
    else if (k.key === 'pgup') v.cursor = clamp(v.cursor - page, 0, Math.max(0, list.length - 1));
    else if (k.key === 'pgdn') v.cursor = clamp(v.cursor + page, 0, Math.max(0, list.length - 1));
    else if (k.ctrl && k.key === 'e') {
      const e = list[v.cursor];
      return e ? { v, effect: { t: 'edit' } } : none;
    } else if (k.key === 'backspace') { v.filter = v.filter.slice(0, -1); v.cursor = 0; }
    else if (printable(k)) { v.filter += k.key; v.cursor = 0; }
    return none;
  }
  // The file view.
  const max = Math.max(0, docRows - page);
  const step = (d: number): { v: DocsView; effect: DocsEffect } => {
    if (!list.length) return none;
    const at = list.findIndex((e) => e.file === v.shown);
    const next = list[((at < 0 ? (d > 0 ? -1 : 0) : at) + d + list.length) % list.length];
    v.cursor = list.indexOf(next);
    return { v, effect: { t: 'show', file: next.file } };
  };
  switch (k.key) {
    case 'j': case 'down': v.scroll = clamp(v.scroll + 1, 0, max); break;
    case 'k': case 'up': v.scroll = clamp(v.scroll - 1, 0, max); break;
    case ' ': case 'pgdn': v.scroll = clamp(v.scroll + Math.max(1, page - 1), 0, max); break;
    case 'b': case 'pgup': v.scroll = clamp(v.scroll - Math.max(1, page - 1), 0, max); break;
    case 'g': case 'home': v.scroll = 0; break;
    case 'G': case 'end': v.scroll = max; break;
    case 'n': case ']': return step(1);
    case 'p': case '[': return step(-1);
    case 'e': return { v, effect: { t: 'edit' } };
    case 'q': case 'escape': case 'backspace': case 'h': case 'left': v.mode = 'list'; break;
    case '/': v.mode = 'list'; v.filter = ''; v.cursor = 0; break;
  }
  return none;
}

const fit = (s: string, cols: number): string[] => (s ? wrapVisible(s, Math.max(4, cols)) : ['']);
const dim = (s: string, depth: string): string => (depth === 'none' ? s : `\x1b[2m${s}\x1b[0m`);
const bold = (s: string, depth: string): string => (depth === 'none' ? s : `\x1b[1m${s}\x1b[22m`);
const inverse = (s: string, depth: string): string => (depth === 'none' ? `> ${s}` : `\x1b[7m${s}\x1b[27m`);

/** The screen: exactly `rows` lines. Text is wrapped, never cut. */
export function docsFrame(v: DocsView, cols: number, rows: number, doc: RenderedDoc | null, depth: 'none' | string): string[] {
  const out: string[] = [];
  const head = fit(bold(`OAK docs · ${v.title}`, depth), cols).slice(0, 2);
  out.push(...head);
  let sub: string;
  const list = visibleEntries(v);
  if (v.mode === 'picker') sub = `open: ${v.picker?.filter ?? ''}▏  ${pickerChoices(v).length} paths · enter open · esc cancel`;
  else if (v.mode === 'file' && v.shown) {
    const at = list.findIndex((e) => e.file === v.shown);
    sub = `${docsDisplayPath(v.shown, v.cwd, v.home)}${at >= 0 ? `  ${at + 1}/${list.length}` : ''}`;
  } else sub = `filter: ${v.filter}▏  ${list.length} of ${v.entries.length}`;
  out.push(...fit(dim(sub, depth), cols).slice(0, 2));
  const footer = v.message
    ? fit(v.message, cols)
    : fit(dim(v.mode === 'file' ? 'j/k scroll · n/p next/prev · e edit · q list · ctrl+q close' : v.mode === 'list' ? 'type to filter · ↑/↓ · enter read · ctrl+e edit · ctrl+q close' : '', depth), cols);
  const bodyRows = Math.max(0, rows - out.length - footer.length);
  const body: string[] = [];
  if (v.mode === 'file') {
    for (let i = v.scroll; i < (doc?.rows.length ?? 0) && body.length < bodyRows; i++) body.push(doc!.rows[i]);
  } else {
    const items = v.mode === 'picker' ? pickerChoices(v).map((c) => ({ label: `${docsDisplayPath(c.file, v.cwd, v.home)}${c.line ? `:${c.line}` : ''}`, hand: false }))
      : list.map((e) => ({ label: docsDisplayPath(e.file, v.cwd, v.home), hand: !!e.byHand }));
    const cursor = v.mode === 'picker' ? v.picker?.cursor ?? 0 : v.cursor;
    const blocks = items.map((it, i) => fit(`${it.label}${it.hand ? dim(' (opened)', depth) : ''}`, cols - 2).map((l, j) => (j === 0 ? `${i === cursor ? '›' : ' '} ` : '  ') + (i === cursor ? inverse(l, depth) : l)));
    // The first block shown keeps the cursor's block on screen.
    let top = 0;
    let used = 0;
    for (let i = cursor; i >= 0; i--) {
      used += blocks[i]?.length ?? 0;
      if (used > bodyRows) break;
      top = i;
    }
    for (let i = top; i < blocks.length && body.length < bodyRows; i++) for (const l of blocks[i]) if (body.length < bodyRows) body.push(l);
    if (!items.length) {
      const empty = v.mode === 'picker' ? 'No file paths on the agent\'s screen or in this session.' : v.filter ? 'Nothing matches the filter.' : 'No markdown files from this session yet.';
      for (const l of fit(empty, cols)) if (body.length < bodyRows) body.push(l);
    }
    if (v.notice) for (const l of fit(dim(v.notice, depth), cols)) if (body.length < bodyRows) body.push(l);
  }
  while (body.length < bodyRows) body.push('');
  return [...out, ...body, ...footer].slice(0, rows);
}

// --- the process ------------------------------------------------------------------------------------------------------

const ALT_ON = '\x1b[?1049h';
const ALT_OFF = '\x1b[?1049l';
const CURSOR_HIDE = '\x1b[?25l';
const CURSOR_SHOW = '\x1b[?25h';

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
  let doc: { file: string; content: DocContent; rendered: RenderedDoc | null; width: number } | null = null;
  let editing = false;
  let ended = false;
  let sourcesStamp = '';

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
    return [docStamp(core.logPath(agent.session))].join('|');
  };

  /** The list again: caught up when the session's files changed (or `catchUp`), read-only otherwise. */
  const refreshList = (catchUp: boolean): void => {
    const s = state;
    if (!agent.session) {
      state = { ...s, entries: s.entries.filter((e) => e.byHand), notice: 'This pane has no agent session that herdr knows of.' };
      return;
    }
    const listed = core.listSessionDocs(agent.session, catchUp ? { catchUp: true, budgetMs: 1500 } : {});
    sourcesStamp = sessionSources();
    if (!listed.ok) {
      state = { ...s, notice: `The index cannot be read, so the list may be incomplete: ${listed.reason}` };
      return;
    }
    const byHand = s.entries.filter((e) => e.byHand && !listed.files.some((f) => f.file === e.file));
    const entries: DocsEntry[] = [...listed.files, ...byHand];
    const title = [agent.kind ?? listed.agent ?? 'agent', listed.title, agent.session.slice(0, 8)].filter(Boolean).join(' · ');
    const cursorFile = visibleEntries(s)[s.cursor]?.file;
    state = { ...s, entries, title, cwd: listed.cwd ?? agent.cwd, notice: listed.behind ? 'The index is catching up; files written in the last moments may be missing.' : '' };
    const at = cursorFile ? visibleEntries(state).findIndex((e) => e.file === cursorFile) : -1;
    state.cursor = at >= 0 ? at : clamp(state.cursor, 0, Math.max(0, visibleEntries(state).length - 1));
  };

  const cols = (): number => out.columns || 80;
  const rows = (): number => out.rows || 24;
  const bodyRows = (): number => Math.max(1, rows() - 5);

  const rendered = (): RenderedDoc | null => {
    if (!doc) return null;
    if (doc.rendered && doc.width === cols()) return doc.rendered;
    const c = doc.content;
    const lines = c.kind === 'text'
      ? renderDoc(c.text, cols(), { markdown: core.isDocFile(doc.file), depth })
      : { rows: [c.kind === 'binary' ? `A binary file (${c.size} bytes): not shown.` : `This file cannot be read: ${c.message}.`], src: [0] };
    if (c.kind === 'text' && c.truncated) lines.rows.push('', dim(`Only the first ${core.DOCS_MAX_BYTES} of ${c.size} bytes are shown.`, depth));
    doc.rendered = lines;
    doc.width = cols();
    return lines;
  };

  let painted = false;
  const paint = (): void => {
    if (ended || editing) return;
    const lines = docsFrame(state, cols(), rows(), rendered(), depth);
    // Each row placed by address: nothing relies on a newline, so a frame can never scroll the screen.
    out.write((painted ? '' : '\x1b[2J') + lines.map((l, i) => `\x1b[${i + 1};1H${l}\x1b[0m\x1b[K`).join(''));
    painted = true;
  };

  const show = (file: string, line?: number, byHand?: boolean): void => {
    const s = state;
    let entries = s.entries;
    if (byHand && !entries.some((e) => e.file === file)) entries = [...entries, { file, ts: Date.now(), byHand: true }];
    const content = readDoc(file);
    doc = { file, content, rendered: null, width: 0 };
    state = { ...s, entries, mode: 'file', shown: file, scroll: 0 };
    const r = rendered();
    if (line && r) state.scroll = clamp(r.src[line - 1] ?? 0, 0, Math.max(0, r.rows.length - bodyRows()));
  };

  /** The shown file changed on disk (an editor's atomic replace too): read again, keeping the place. */
  const reloadIfChanged = (): boolean => {
    if (!doc) return false;
    const now = docStamp(doc.file);
    if (now === doc.content.stamp) return false;
    doc = { file: doc.file, content: readDoc(doc.file), rendered: null, width: 0 };
    const r = rendered();
    state = { ...state, scroll: clamp(state.scroll, 0, Math.max(0, (r?.rows.length ?? 0) - bodyRows())) };
    return true;
  };

  // --- the terminal
  const enter = (): void => {
    out.write(ALT_ON + CURSOR_HIDE);
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.resume();
    painted = false;
  };
  const leave = (): void => {
    try { if (process.stdin.isTTY) process.stdin.setRawMode(false); } catch { /* gone */ }
    process.stdin.pause();
    out.write(CURSOR_SHOW + ALT_OFF);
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
  const takeRequest = async (): Promise<void> => {
    let text: string;
    const mine = `${requestFile}.${process.pid}`;
    try { fs.renameSync(requestFile, mine); text = fs.readFileSync(mine, 'utf8'); } catch { return; }
    finally { try { fs.rmSync(mine, { force: true }); } catch { /* gone */ } }
    let r: { kind?: string; file?: string; line?: number; text?: string; agent?: string };
    try { r = JSON.parse(text); } catch { return; }
    if (r.kind === 'message' && r.text) state = { ...state, message: r.text };
    else if (r.kind === 'show' && r.file) show(r.file, r.line, true);
    else if (r.kind === 'picker') {
      let screen = '';
      try { screen = (await core.herdrRequest('pane.read', { pane_id: agent.pane, source: 'visible', format: 'text' }, { timeoutMs: 3000 })).read.text; } catch { /* nothing on screen */ }
      const choices = core.docsPickerChoices(screen, { cwd: agent.cwd ?? state.cwd ?? os.homedir(), files: state.entries.map((e) => e.file) });
      state = { ...state, mode: 'picker', picker: { choices, filter: '', cursor: 0, back: state.mode === 'file' ? 'file' : 'list' } };
    }
    paint();
  };

  // --- focus
  const controller = core.docsPaneController(self, firstAgent, {
    editing: () => editing,
    async facts(focused) {
      const [p, layout] = await Promise.all([paneInfo(focused), core.herdrRequest('pane.layout', { pane_id: self }, { timeoutMs: 3000 }).then((r) => r.layout, () => null)]);
      const ref = p?.agent_session;
      const session = ref && ref.kind === 'id' ? ref.value : null;
      let files = 0;
      if (session) { const l = core.listSessionDocs(session); files = l.ok ? l.files.length : 0; }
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
        doc = null;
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
  if (env.OAK_DOCS_FILE) show(env.OAK_DOCS_FILE, Number(env.OAK_DOCS_LINE) || undefined, true);
  paint();
  await takeRequest();

  let lastFocused: string | null = null;
  const sub = core.herdrSubscribe([{ type: 'pane.focused' }, { type: 'pane.closed' }], (ev) => {
    const data = ev.data as { pane_id?: string };
    if (!data.pane_id) return;
    if (ev.event === 'pane_focused') {
      lastFocused = data.pane_id;
      controller.focus(data.pane_id);
    } else if (ev.event === 'pane_closed' && data.pane_id === controller.agent()) controller.focus(lastFocused ?? self, true);
  }, { onError: () => { /* reconnects */ } });

  let lastSourcesCheck = 0;
  const tick = setInterval(() => {
    if (ended || editing) return;
    let dirty = reloadIfChanged();
    if (fs.existsSync(requestFile)) void takeRequest();
    if (Date.now() - lastSourcesCheck > 2000) {
      lastSourcesCheck = Date.now();
      if (sessionSources() !== sourcesStamp) { refreshList(true); dirty = true; }
    }
    if (dirty) paint();
  }, 400);

  const decoder = createDecoder();
  let escTimer: NodeJS.Timeout | null = null;
  const handle = (events: ReturnType<typeof decoder.push>): void => {
    for (const ev of events) {
      if (ev.t !== 'key' || editing) continue;
      const r = docsKey(state, ev, bodyRows(), rendered()?.rows.length ?? 0);
      state = r.v;
      const e = r.effect;
      if (e?.t === 'quit') return finish({ handClosed: true });
      if (e?.t === 'show') show(e.file, e.line, e.byHand);
      if (e?.t === 'edit') {
        const file = state.mode === 'file' ? state.shown : visibleEntries(state)[state.cursor]?.file;
        if (file) return edit(file, state.mode === 'file' ? lineAtScroll() : undefined);
      }
    }
    paint();
  };
  const lineAtScroll = (): number | undefined => {
    const r = rendered();
    if (!r) return undefined;
    let line = 0;
    while (line + 1 < r.src.length && r.src[line + 1] <= state.scroll) line++;
    return line + 1;
  };
  process.stdin.on('data', (chunk) => {
    if (escTimer) clearTimeout(escTimer);
    handle(decoder.push(chunk));
    if (decoder.pending() === '\x1b') escTimer = setTimeout(() => handle(decoder.flush()), 50);
  });
  out.on('resize', () => { painted = false; paint(); });
}
