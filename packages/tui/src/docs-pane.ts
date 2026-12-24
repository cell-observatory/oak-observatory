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
 * herdr and the shared docs controller.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as core from '@oak-observatory/core';
import { createDecoder } from './input';
import { colorDepth as detectColorDepth, setTheme } from './glyphs';
import { activeDocsTab, docsLayout, setDocsTab, showDocsTab, type DocsTabView } from './docs-view';
import { createDocsController } from './docs-controller';
import { createKittyImages } from './doc-images';
import { createClipboard, remoteClipboard } from './clipboard';
import { traceText } from './shared-trace';
import { jumpFromDocs } from './docs-focus';
import { pastePlan } from './frame';
export * from './docs-view';
export * from './docs-content';
export * from './docs-controller';
const firstLine = (s: string): string => traceText(s).trim().split('\n')[0] ?? '';

// --- the process ------------------------------------------------------------------------------------------------------

const ALT_ON = '\x1b[?1049h';
const ALT_OFF = '\x1b[?1049l';
const CURSOR_HIDE = '\x1b[?25l';
const CURSOR_SHOW = '\x1b[?25h';
const MOUSE_ON = '\x1b[?1003h\x1b[?1006h';
const MOUSE_OFF = '\x1b[?1006l\x1b[?1003l';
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

/** The most of the clipboard a Ctrl+V pastes, as in the Observatory. */
const PASTE_MAX = 512 * 1024;
/** How often a pane looks whether OAK's files changed under it (`oak update`, a rebuild). */
const UPDATE_CHECK_MS = 2000;
const TARGET_CHECK_MS = 2000;

/** What `oak update` or a rebuild changes of the CLI a pane runs: its entry point (links followed) and the bundles beside
 *  it (the CLI, and the terminal app the pane runs), each by inode, size and modification time. Empty while the entry
 *  point is missing, as during an install. */
export function cliStamp(cli: string): string {
  let entry: string;
  try { entry = fs.realpathSync(cli); } catch { return ''; }
  return [entry, path.join(path.dirname(entry), 'cli.js'), path.join(path.dirname(entry), 'tui.js')].map((file) => {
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
  let ended = false;
  let sub: ReturnType<typeof core.herdrSubscribe> | undefined;
  let tick: NodeJS.Timeout | undefined;
  const kitty = createKittyImages();
  // OAK's clipboard door, as the terminal app copies (clipboard.ts); what it says goes on the footer. herdr is this pane's
  // terminal, so tmux's buffer is never the way: the escape goes to herdr, which copies it or passes it on.
  const say = (text: string): void => { if (!text || ended) return; docs.state = { ...docs.state, message: text }; paint(); };
  const copyText = createClipboard({ write: text => { out.write(text); }, toast: say, refused: say, remote: remoteClipboard(env), tmux: () => false,
    spawn: (file, args, options) => core.spawnTool(file, args, options), platform: process.platform });
  const docs = createDocsController({ cli: o.cli, env, depth, editor: () => prefs.editor, images: () => kitty.caps,
    jump: target => jumpFromDocs(core, target, env),
    changed: () => paint(), write: text => { out.write(text); }, copy: (text, what) => copyText(text, what), suspend: () => leave(), resume: () => enter(),
    editorDone: () => { controller.editorDone(); refreshAgent(true); }, hide: () => { void collapse(); }, expand: () => { void expand(); } });
  const { show, refreshDiff, openTranscript, openTracelet, openTrace, openGit, constrainScroll, cliRun } = docs;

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

  const cols = (): number => out.columns || 80;
  const rows = (): number => out.rows || 24;
  let painted = false;
  const paint = (): void => {
    if (ended || docs.editing) return;
    const { doc } = docs.snapshot();
    const { lines } = docsLayout(docs.state, cols(), rows(), doc, depth);
    out.write(kitty.flush(doc?.images) + (painted ? '' : '\x1b[2J') + lines.map((l, i) => `\x1b[${i + 1};1H${l}\x1b[0m\x1b[K`).join(''));
    painted = true;
  };

  // --- hidden and opened again
  const saveTabs = (): void => {
    if (!agent.session) return;
    const file = savedTabsFile(stateDir, agent.session);
    const tabs = docs.state.tabs.slice(1).map((t) => ({ view: t.view as SavedTabs['tabs'][number]['view'], scroll: t.scroll }));
    const byHand = docs.state.entries.filter((e) => e.byHand).map((e) => e.file);
    try {
      if (!tabs.length && !byHand.length) { fs.rmSync(file, { force: true }); return; }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ tabs, active: docs.state.active, byHand } satisfies SavedTabs), { mode: 0o600 });
      fs.renameSync(`${file}.tmp`, file);
    } catch { /* the next pane opens on the list */ }
  };
  /** Open the tabs the session's last pane had, in their order, the active one active again. */
  const restoreTabs = (): void => {
    const saved = agent.session ? takeSavedTabs(stateDir, agent.session) : null;
    if (!saved) return;
    for (const file of saved.byHand) if (!docs.state.entries.some((e) => e.file === file)) docs.state = { ...docs.state, entries: [...docs.state.entries, { file, ts: Date.now(), byHand: true }] };
    const opened: number[] = [];
    for (const { view, scroll } of saved.tabs) {
      const before = docs.state.tabs.length;
      if (view.kind === 'file' && typeof view.file === 'string') show({ file: view.file });
      else if (view.kind === 'diff') { docs.state = showDocsTab(docs.state, { kind: 'diff', title: view.title, file: view.file }); refreshDiff(view.file, true); }
      else if (view.kind === 'transcript') openTranscript(view.id, view.title);
      else if (view.kind === 'tracelet') openTracelet();
      else if (view.kind === 'summary') docs.openSummary(view.id);
      else if (view.kind === 'trace') openTrace(view.file);
      else if (view.kind === 'git') openGit(view.git);
      opened.push(docs.state.tabs.length > before ? docs.state.active : -1);
      // A transcript opens at its end, as it always does; the others where they were read.
      const tab = activeDocsTab(docs.state);
      if (docs.state.tabs.length > before && view.kind !== 'transcript' && Number.isSafeInteger(scroll) && scroll > 0) docs.state = setDocsTab(docs.state, { ...tab, scroll });
    }
    const active = saved.active > 0 ? opened[saved.active - 1] ?? -1 : 0;
    if (active >= 0 && active < docs.state.tabs.length) docs.state = { ...docs.state, active, lastTab: active || docs.state.lastTab };
    constrainScroll();
    docs.prepare();
  };

  // --- the terminal
  const enter = (): void => {
    out.write(ALT_ON + CURSOR_HIDE + MOUSE_ON + '\x1b[?2004h');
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
    out.write('\x1b[?2004l' + MOUSE_OFF + CURSOR_SHOW + ALT_OFF);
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
    if (moving || docs.state.collapsed) return;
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
    docs.state = { ...docs.state, collapsed: true, hover: '', picker: null };
    paint();
  };
  /** Back from the rail, to where the split was (as far as herdr allows, if it moved since). */
  const expand = async (): Promise<void> => {
    if (moving) return;
    const r = rail;
    rail = null;
    docs.state = { ...docs.state, collapsed: false, hover: '' };
    docs.prepare();
    if (!r) return paint();
    moving = true;
    try {
      const now = (await herdrLayout())?.splits.find((s) => s.id === r.split);
      if (now && now.ratio - r.ratio > 0.001) await resize(self, 'left', now.ratio - r.ratio);
    } finally { moving = false; }
    if (!ended) paint();
  };

  /** Stops a clipboard read under way (Ctrl+V): its child, and the timer that would otherwise stop it. */
  let cancelPaste: (() => void) | null = null;
  const finish = (opts: { handClosed?: boolean; handoff?: string } = {}): void => {
    if (ended) return;
    ended = true;
    cancelPaste?.();
    // A pane that ends on the rail was hidden by hand: its tabs are kept, and the agent's next focus does not open it.
    if (docs.state.collapsed && !opts.handClosed) { saveTabs(); opts = { ...opts, handClosed: true }; }
    // Recorded before the process exits: a pane that disappears without it was closed by hand.
    if (opts.handClosed && agent.terminal !== '-') { try { core.markDocsHandClosed(stateDir, agent.pane, agent.terminal); } catch { /* unusable id */ } }
    lock('ended');
    sub?.close();
    clearInterval(tick);
    docs.stop();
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
    docs.state = { ...docs.state, message: why };
    paint();
  };
  const restart = (): void => {
    const execve = (process as { execve?: (file: string, args: string[], env: NodeJS.ProcessEnv) => never }).execve;
    if (typeof execve !== 'function') return refuseUpdate('OAK was updated: close this pane with herdr\'s close-pane key and open it again to use the new version.');
    // execve keeps child processes but not timers: a clipboard read is stopped here, or nothing would stop it.
    cancelPaste?.();
    docs.stop();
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
  // What a restart would cut short: the editor, a save prompt, the file picker, a trace build or a clipboard read.
  const busy = (): boolean => !!(docs.editing || docs.state.save || docs.state.picker || docs.building || pasting);
  const restartIfUpdated = (): void => {
    if (!o.cli || !startStamp || probing || Date.now() - lastUpdateCheck < UPDATE_CHECK_MS) return;
    lastUpdateCheck = Date.now();
    const stamp = cliStamp(o.cli);
    const settled = stamp === seenStamp;
    seenStamp = stamp;
    if (!stamp || stamp === startStamp || stamp === refusedStamp || !settled) return;
    if (busy()) return;
    probing = true;
    // The new version loads the terminal app this pane would run: `--version` alone loads only the CLI's bundle.
    const probe = cliRun(['docs', '__pane', '--check'], 64 * 1024, (r) => {
      clearTimeout(timer);
      probing = false;
      if (ended || cliStamp(o.cli!) !== stamp) return;
      if (r.code !== 0) return refuseUpdate(`OAK was updated, but its new version did not start (${firstLine(r.stderr) || `exit ${r.code ?? 'on a signal'}`}): this pane keeps the version it started with.`);
      // Begun while the new version was checked: the update waits for a later tick, as it does for one begun before.
      if (busy()) return;
      restart();
    });
    const timer = setTimeout(() => probe?.kill(), 15000);
  };

  // --- requests from the link and on-demand actions
  const requestFile = core.docsLockFile(stateDir, tab).replace(/\.lock$/, '.request');
  const openPicker = async (): Promise<void> => {
    const owner = agent;
    const screen = await core.herdrRequest('pane.read', { pane_id: owner.pane, source: 'visible', format: 'text' }, { timeoutMs: 3000 })
      .then((r) => r.read.text, () => '');
    if (agent !== owner || ended) return;
    const choices = core.docsPickerChoices(screen, { cwd: agent.cwd ?? docs.state.cwd ?? os.homedir(), files: docs.state.entries.map((e) => e.file) });
    docs.state = { ...docs.state, picker: { choices, filter: '', cursor: 0, top: null }, hover: '' };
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
        if (docs.state.collapsed && ((r?.kind === 'show' && r.file) || r?.kind === 'picker')) await expand();
        if (r?.kind === 'message' && r.text) docs.state = { ...docs.state, message: r.text };
        else if (r?.kind === 'show' && r.file) show({ file: r.file, line: r.line, endLine: r.endLine }, true);
        else if (r?.kind === 'picker') await openPicker();
      }
      if (files.length) docs.prepare();
    } catch { /* state dir is unavailable */ }
    finally { readingRequests = false; }
  };

  // --- focus
  let targetGeneration = 0, lastTargetCheck = Date.now();
  let describing = 0;
  const retarget = async (pane: string): Promise<void> => {
    const generation = ++targetGeneration;
    describing++;
    lastTargetCheck = Date.now();
    try {
      const next = await describe(pane);
      if (ended || controller.ended() || generation !== targetGeneration || controller.agent() !== pane || docs.editing) return;
      if (next.pane === agent.pane) {
        if (next.terminal === agent.terminal && next.session === agent.session) return;
        // A read that failed (herdr busy past its timeout) or found no session (Codex's server slow) proves nothing about
        // the pane: following it would empty the view and reset its tabs until the next read found the session again.
        if (next.terminal === '-' || (next.terminal === agent.terminal && next.session === null)) return;
      }
      agent = next;
      lock('open');
      docs.retarget(agent, true);
      paint();
    } finally {
      describing--;
    }
  };
  // A herdr pane can start another session, or another terminal, without changing its pane id. One bounded read at a
  // time on the tick catches that even when focus stays put. A focus event asks again immediately.
  const refreshAgent = (force = false): void => {
    if (ended || controller.ended() || docs.editing || (!force && (describing || Date.now() - lastTargetCheck < TARGET_CHECK_MS))) return;
    void retarget(controller.agent());
  };
  const controller = core.docsPaneController(self, firstAgent, {
    editing: () => docs.editing,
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
      void retarget(pane);
    },
    end(handoff) {
      finish({ handoff });
    },
  });

  // --- start
  agent = await describe(firstAgent);
  lock('open');
  enter();
  docs.resize(cols(), rows());
  docs.retarget(agent);
  restoreTabs();
  if (rail) docs.state = { ...docs.state, collapsed: true };
  if (env.OAK_DOCS_FILE) show({ file: env.OAK_DOCS_FILE, line: Number(env.OAK_DOCS_LINE) || undefined,
    endLine: Number(env.OAK_DOCS_END_LINE) || undefined }, true);
  if (env.OAK_DOCS_PICKER) await openPicker();
  docs.prepare();
  await takeRequests();

  let lastFocused: string | null = null;
  sub = core.herdrSubscribe([{ type: 'pane.focused' }, { type: 'pane.closed' }], (ev) => {
    const data = ev.data as { pane_id?: string };
    if (!data.pane_id) return;
    if (ev.event === 'pane_focused') {
      lastFocused = data.pane_id;
      controller.focus(data.pane_id);
      if (data.pane_id === controller.agent()) refreshAgent(true);
    } else if (ev.event === 'pane_closed' && data.pane_id === controller.agent()) controller.focus(lastFocused ?? self, true);
  }, { onError: () => { /* reconnects */ } });

  tick = setInterval(() => {
    if (ended || docs.editing) return;
    restartIfUpdated();
    refreshAgent();
    void takeRequests();
    docs.tick();
  }, 400);

  const decoder = createDecoder();
  let escTimer: NodeJS.Timeout | null = null;
  let pasting = false;
  const pasteFromClipboard = (): void => {
    if (!docs.takesPaste() || pasting) return;
    const plan = pastePlan({ tmux: false, remote: remoteClipboard(env), platform: process.platform });
    if (plan.via !== 'tools') return say('Clipboard is on the other machine; paste with the terminal\'s paste command.');
    const owner = agent;
    pasting = true;
    const read = (i: number): void => {
      if (ended || owner !== agent) { pasting = false; return; }
      if (i >= plan.tools.length) { pasting = false; return say('Nothing to paste; use the terminal\'s paste command.'); }
      const [file, args] = plan.tools[i];
      let child;
      try { child = core.spawnTool(file, [...args], { stdio: ['ignore', 'pipe', 'ignore'] }); }
      catch { return read(i + 1); }
      let text = '', bytes = 0, settled = false;
      const finish = (code: number | null): void => {
        if (settled) return;
        settled = true;
        cancelPaste = null;
        clearTimeout(timer);
        if (code !== 0) return read(i + 1);
        pasting = false;
        if (!ended && owner === agent) docs.paste(text);
      };
      const timer = setTimeout(() => { finish(null); child.kill(); }, 2000);
      // Stopped from outside (the pane ends or restarts): no next tool, and nothing pasted.
      cancelPaste = () => { settled = true; cancelPaste = null; pasting = false; clearTimeout(timer); child.kill(); };
      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', (part: string) => {
        if (settled) return;
        text += part;
        bytes += Buffer.byteLength(part); // whole characters: the stream decodes UTF-8
        // As the Observatory does: the first 512 KB, cut where a character ends, and said.
        if (bytes > PASTE_MAX) {
          settled = true; cancelPaste = null; pasting = false; clearTimeout(timer); child.kill();
          if (!ended && owner === agent) docs.paste(core.graphemeHeadBytes(text, PASTE_MAX));
          say(`Pasted the first ${PASTE_MAX / 1024} KB; the clipboard held more.`);
        }
      });
      child.on('error', () => finish(null));
      child.on('close', finish);
    };
    read(0);
  };
  const handle = (events: ReturnType<typeof decoder.push>): void => {
    if (docs.editing) return;
    for (const ev of events) {
      if (ev.t === 'reply' && kitty.reply(ev.raw)) docs.imagesChanged();
      if (ev.t === 'paste') docs.paste(ev.text);
      else if (ev.t === 'key' && ev.ctrl && !ev.alt && ev.key === 'v') pasteFromClipboard();
      else if (ev.t === 'key' || ev.t === 'mouse') docs.handle(ev);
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
    painted = false; docs.resize(cols(), rows()); paint();
  });
}
