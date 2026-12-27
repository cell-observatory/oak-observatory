/**
 * Delegated agents: agents OAK starts from a brief, each a full Claude Code or Codex session in its own herdr tab
 * (`oak agent start --brief`), tracked with a state OAK derives itself.
 *
 * Each agent is one record, `<store>/delegated/<id>.json`, which the index mirrors (its `delegated` table). The agent's
 * session id arrives by the agent's own hooks: the tab's shell exports `OAK_DELEGATED=<id>`, the agent inherits it, and
 * the first hook its session runs writes `<id>.session` (linkDelegated), first one wins. A Codex agent whose thread OAK
 * made on the shared Codex server (codex-server.ts) runs its hooks in that server, outside the tab: OAK writes the link.
 *
 * The state is never herdr's `agent_status` (it said `unknown` for Codex agents that had finished and for one still
 * working). It comes from what OAK reads already (deriveDelegatedState):
 * - done: the report the agent was told to write exists, written since it started, or since `oak agent tell` last
 *   reopened it (a done agent told more scope works again: its report before then ended the work before);
 * - gone: its process or its pane ended without that report;
 * - blocked: its session's raised hand (a permission prompt, a question, a wait for input), or for a Codex thread the
 *   shared server has loaded, the server's own word that it waits on an approval or an answer;
 * - errored: its last turn stopped on an error (Codex's `error` event, Claude Code's API error message), with the error's
 *   text: it sits at its composer until someone sends again;
 * - starting: no session yet;
 * - working: a turn in progress (Claude Code's `claude agents` says busy, or its transcript; Codex's shared server, or
 *   its rollout);
 * - waiting: the turn ended, and there is no report.
 * Each state carries when it began (`since`), from the evidence where it has a time (the report's write, the hand),
 * else when OAK first saw it.
 */
import * as fs from 'fs';
import * as path from 'path';
import { createHash, randomBytes } from 'crypto';
import { keepFromOldClean, isSafeSessionId, rootDir, withFileMutation, withPrefsMutation } from './store';
import { claudeConfigDir } from './paths';
import { graphemeHead } from './graphemes';
import { delegatedDir, delegatedSessionPath, isDelegatedId, linkDelegated } from './delegated-link';
import type { HerdrOptions } from './herdr';
export { linkDelegated, delegatedDir, isDelegatedId, delegatedFromEnv } from './delegated-link';
import type { PaneProcessInfo, SessionSnapshot } from './herdr-api';

export const DELEGATED_KINDS = ['claude', 'codex'] as const;
export type DelegatedKind = (typeof DELEGATED_KINDS)[number];
export const DELEGATED_STATES = ['queued', 'starting', 'working', 'waiting', 'blocked', 'errored', 'done', 'gone'] as const;
export type DelegatedState = (typeof DELEGATED_STATES)[number];

export interface DelegatedAgent {
  id: string;
  /** The brief's `# Title`, or its file name. */
  title: string;
  brief: string;
  /** The tree it works in. */
  cwd: string;
  worktree?: import('./agent-worktree').AgentWorktree;
  out: string;
  /** The report it was told to write, which marks it done. */
  report: string;
  kind: DelegatedKind;
  /** Claude Code's agent type (`--agent`). */
  agentType: string | null;
  model: string | null;
  effort: string | null;
  sandbox: string | null;
  /** The saved machine it runs on; null for this machine. */
  machine: string | null;
  workspace: string | null;
  tab: string | null;
  pane: string | null;
  /** The name herdr knows the agent by. */
  herdrName: string | null;
  pid: number | null;
  session: string | null;
  /** The delegated agent or session that started it. */
  parent: string | null;
  startedMs: number;
  /** When it reached done or gone; null again while a tell has reopened it. */
  endedMs: number | null;
  /** Each time `oak agent tell` reopened it once it was done: when, and when the work before had ended. The first one's
   *  `endedMs` is when it was first done; a report counts as the end only when written since the last one. */
  reopens?: { at: number; endedMs: number | null }[];
  /** When `oak agent close` closed its tab; the row stays. */
  closedMs: number | null;
  state: DelegatedState;
  since: number;
  /** Why it did not start, or the error its last turn stopped on (`errored`). */
  error?: string;
  after?: string[];
  afterAny?: boolean;
  queuedMs?: number;
  /** Saved until the detached start has run. Paths on a saved machine stay that machine's paths. */
  launch?: Omit<DelegatedStartOptions, 'herdr' | 'sleep' | 'patience' | 'log' | 'handOff'>;
  lastMessageMs?: number | null;
  messages?: { id: string; from: string; at: number; text: string }[];
  /** For an agent started from here on a saved machine (`machine`): its id there, and what was last read of it there
   *  (from this machine's index when oak sync keeps that machine current, else over ssh), and when. */
  remoteId?: string;
  /** When its start there was stopped at its deadline with no answer (it may have gone on there): a retry of that start is
   *  refused while the agent lives. */
  unansweredMs?: number;
  remote?: { via: 'index' | 'ssh'; readMs: number; tokens: number | null; cost: number | null; workers: DelegatedWorker[] };
  /** A Codex agent whose thread is on the shared Codex server: its control socket, and the thread. */
  codexServer?: { socket: string; thread: string };
  /** The permission mode a Claude agent started in (auto, or dontAsk where auto mode is unavailable), and the mode the
   *  caller, prefs or extra args asked for when OAK replaced it. */
  permissionMode?: string;
  permissionModeReplaced?: string;
  /** The approval policy a Codex agent started with: never, or null where its own args set one. */
  approvalPolicy?: string | null;
  /** The CLI's config that trusts the agent's folder, and whether OAK wrote that trust for this start. */
  trust?: { file: string; written: boolean };
}

/** What deriveDelegatedState reads. Each field is null when it cannot be told. */
export interface DelegatedEvidence {
  session: string | null;
  report: { mtimeMs: number; size: number } | null;
  /** The session's raised hand (capture.ts AttentionState). */
  hand: { kind: string; ts: number } | null;
  /** The transcript or rollout: a turn in progress (`open`) or ended. */
  turn: 'open' | 'ended' | null;
  /** The CLI's own status for the session: Claude Code's (`claude agents --json`), or the shared Codex server's. */
  native: 'busy' | 'idle' | null;
  /** The agent's process and pane: false once either has ended. */
  alive: boolean | null;
  /** The last write to its transcript or rollout. */
  lastActiveMs: number | null;
  /** The error its last turn stopped on, and when (turnError). */
  turnError?: { message: string; ts: number } | null;
}

const recordPath = (id: string): string => path.join(delegatedDir(), `${id}.json`);

function readSessionLink(id: string): string | null {
  try {
    const s = fs.readFileSync(delegatedSessionPath(id), 'utf8').trim();
    return isSafeSessionId(s) ? s : null;
  } catch {
    return null;
  }
}

function parseRecord(raw: unknown): DelegatedAgent | null {
  const r = raw as Partial<DelegatedAgent> | null;
  if (!r || typeof r !== 'object' || !isDelegatedId(r.id) || !DELEGATED_KINDS.includes(r.kind as DelegatedKind)) return null;
  if (typeof r.startedMs !== 'number' || !DELEGATED_STATES.includes(r.state as DelegatedState)) return null;
  return r as DelegatedAgent;
}

export function readDelegated(id: string): DelegatedAgent | null {
  if (!isDelegatedId(id)) return null;
  try {
    const rec = parseRecord(JSON.parse(fs.readFileSync(recordPath(id), 'utf8')));
    if (rec && !rec.session) rec.session = readSessionLink(id);
    return rec;
  } catch {
    return null;
  }
}

/** Every record, newest first. */
export function listDelegatedRecords(): DelegatedAgent[] {
  let names: string[];
  try {
    names = fs.readdirSync(delegatedDir());
  } catch {
    return [];
  }
  const out: DelegatedAgent[] = [];
  for (const n of names) if (n.endsWith('.json')) { const r = readDelegated(n.slice(0, -5)); if (r) out.push(r); }
  return out.sort((a, b) => b.startedMs - a.startedMs || a.id.localeCompare(b.id));
}

export function writeDelegated(rec: DelegatedAgent): void {
  const dir = delegatedDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  keepFromOldClean(dir);
  withFileMutation(recordPath(rec.id), () => {
    // A refresh may have read before a tell finished. Keep every delivered message in the record.
    const previous = readDelegated(rec.id);
    // One that read before a tell reopened it would put back the done the reopen ended.
    if (previous && (previous.reopens?.length ?? 0) > (rec.reopens?.length ?? 0)) {
      Object.assign(rec, { state: previous.state, since: previous.since, endedMs: previous.endedMs, reopens: previous.reopens });
      if (previous.error === undefined) delete rec.error;
      else rec.error = previous.error;
    }
    if (previous?.closedMs != null) {
      rec.closedMs = previous.closedMs;
      if (rec.state !== 'done') Object.assign(rec, { state: previous.state === 'done' ? 'done' : 'gone',
        endedMs: previous.endedMs ?? previous.closedMs, since: isTerminalDelegated(previous.state) ? previous.since : previous.closedMs });
    }
    if (previous?.messages?.length) {
      rec.messages = [...new Map([...previous.messages, ...(rec.messages ?? [])].map(m => [m.id, m])).values()].sort((a, b) => a.at - b.at);
      rec.lastMessageMs = rec.messages[rec.messages.length - 1].at;
    }
    const tmp = `${recordPath(rec.id)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, recordPath(rec.id));
  });
}

/** A free id from a name: the name itself, else the name with the first free `-<n>`. */
export function delegatedIdFor(name: string, taken: ReadonlySet<string> = new Set()): string {
  const base = graphemeHead(name.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[^A-Za-z0-9]+/, ''), 56) || `agent-${randomBytes(3).toString('hex')}`;
  const free = (id: string) => !taken.has(id) && !fs.existsSync(recordPath(id));
  if (free(base)) return base;
  for (let n = 2; ; n++) if (free(`${base}-${n}`)) return `${base}-${n}`;
}

/** A brief's title: its first `# ` heading, else its file name. */
export function briefTitle(text: string, file: string): string {
  const m = /^#[ \t]+(.+?)[ \t#]*$/m.exec(graphemeHead(text, 16384));
  return (m?.[1] ?? path.basename(file).replace(/\.md$/i, '')).replace(/\s+/g, ' ').trim();
}

/** What the agent is handed: its brief, its tree and folder, and the report that ends it. */
export function delegatedPrompt(rec: Pick<DelegatedAgent, 'id' | 'title' | 'brief' | 'cwd' | 'out' | 'report'>): string {
  return `# ${rec.id}: ${rec.title}\n\nYour brief is ${rec.brief}. Read it and follow it. Work only in ${rec.cwd} and write to ${rec.out}/. ` +
    `When you finish, write ${rec.report} and end your last message with DONE.`;
}

const HAND_BLOCKS = new Set(['permission', 'question', 'input']);
const TERMINAL = new Set<DelegatedState>(['done', 'gone']);
export const isTerminalDelegated = (s: DelegatedState): boolean => TERMINAL.has(s);

/** When its current work began: its start, or the tell that last reopened it. Only a report written since ends it. */
export function delegatedWorkFrom(rec: Pick<DelegatedAgent, 'startedMs' | 'reopens'>): number {
  return Math.max(rec.startedMs, rec.reopens?.[rec.reopens.length - 1]?.at ?? 0);
}

/** The state the evidence shows, and when it began: the evidence's own time where it has one (the report's write, the
 *  hand's), the previous `since` while the state holds, else `now`. Done and gone are final; only a tell reopens done. */
export function deriveDelegatedState(rec: Pick<DelegatedAgent, 'state' | 'since' | 'startedMs' | 'reopens'>, e: DelegatedEvidence, now: number): { state: DelegatedState; since: number; error?: string } {
  const from = delegatedWorkFrom(rec);
  const keep = (state: DelegatedState, at?: number | null): { state: DelegatedState; since: number } =>
    ({ state, since: rec.state === state ? rec.since : Math.round(Math.min(now, Math.max(from, at ?? now))) });
  if (TERMINAL.has(rec.state)) return { state: rec.state, since: rec.since };
  if (rec.state === 'queued') return { state: rec.state, since: rec.since };
  // A report is the end of the work once the turn that wrote it has ended (or the agent has): one still being written
  // read as done, so `oak agent wait` and `--after` went on and a parent closing on done cut it off (2026-12-07). With
  // no word on the turn at all, the report is all there is.
  if (e.report && e.report.size > 0 && e.report.mtimeMs >= from) {
    const busy = e.alive !== false && (e.native === 'busy' || (e.native !== 'idle' && e.hand?.kind !== 'idle-done' && e.turn === 'open'));
    if (!busy) return keep('done', e.report.mtimeMs);
  }
  if (e.alive === false) return keep('gone');
  if (e.hand && HAND_BLOCKS.has(e.hand.kind)) return keep('blocked', e.hand.ts);
  if (e.turnError) return { ...keep('errored', e.turnError.ts), error: e.turnError.message };
  // No session yet: starting, or blocked as an older OAK left a row at its folder-trust prompt, until one links.
  if (!e.session) return keep(rec.state === 'blocked' ? 'blocked' : 'starting', rec.startedMs);
  if (e.native === 'busy') return keep('working');
  // The Stop hook's hand: the turn ended, whatever a transcript tail still shows.
  if (e.hand?.kind === 'idle-done') return keep('waiting', e.hand.ts);
  if (e.native === 'idle' || e.turn === 'ended') return keep('waiting', e.lastActiveMs);
  return keep('working');
}

/** The process herdr shows in a pane's foreground that is the agent: its CLI by name or argument, the foreground group's
 *  leader (the job the shell started) first. None while the shell holds the terminal: a process of the shell's own that
 *  names the CLI as it starts it is not the agent (2026-12-02: one recorded so ended at once, and the row read gone while
 *  Claude Code waited at its folder-trust prompt). */
export function agentPid(info: PaneProcessInfo | null | undefined, kind: DelegatedKind): number | null {
  const shell = info?.shell_pid, group = info?.foreground_process_group_id;
  if (process.platform !== 'win32' && group != null && group === shell) return null; // POSIX job control; Windows not checked
  const cli = (info?.foreground_processes ?? []).filter((p) => p.pid !== shell &&
    [p.name, p.argv0 ?? '', ...(p.argv ?? [])].map((w) => path.basename(String(w))).some((w) => w === kind || w.startsWith(`${kind}-`) || w === `${kind}.js`));
  return (cli.find((p) => p.pid === group) ?? cli[0])?.pid ?? null;
}

/** Whether a recorded pid still runs the agent: alive, and on Linux its command line still names the agent's CLI (a
 *  pid the system has since given to another program is not the agent). */
export function agentAlive(pid: number, kind: DelegatedKind): boolean {
  if (!(require('./daemon') as typeof import('./daemon')).pidAlive(pid, { reaped: true })) return false;
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes(kind);
  } catch {
    return true; // no /proc (macOS): the pid is all there is
  }
}

/** Claude Code's registry changes when an agent starts or stops. Revalidate it even inside the memo window. */
function nativeRegistryStamp(): string {
  const dir = path.join(claudeConfigDir(), 'sessions');
  try {
    return fs.readdirSync(dir).filter(n => /^\d+\.json$/.test(n)).sort().map(n => {
      const st = fs.statSync(path.join(dir, n));
      return `${n}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    }).join('|');
  } catch { return ''; }
}

/** Claude Code's running sessions, shared by CLI and editor processes for ten seconds. Process liveness and
 *  transcripts are still read each refresh; a registry change also expires this answer immediately. */
export function claudeNativeStatus(bin = process.env.CLAUDE_BIN || 'claude'): Map<string, { status: 'busy' | 'idle'; pid: number | null }> {
  type Status = { status: 'busy' | 'idle'; pid: number | null };
  const key = createHash('sha256').update(JSON.stringify([bin, process.env.PATH, claudeConfigDir()])).digest('hex');
  const file = path.join(rootDir(), 'native-status', `${key}.json`);
  const stamp = nativeRegistryStamp();
  const cached = (): Map<string, Status> | undefined => {
    try {
      const c = JSON.parse(fs.readFileSync(file, 'utf8'));
      const age = Date.now() - c.at;
      if (age >= 0 && age < 10_000 && c.stamp === stamp && Array.isArray(c.rows)) return new Map(c.rows);
    } catch { /* absent, expired or incomplete */ }
    return undefined;
  };
  const read = (): Map<string, Status> => {
    const out = new Map<string, Status>();
    const r = (require('./spawn') as typeof import('./spawn')).spawnToolSync(bin, ['agents', '--json', '--all'], { encoding: 'utf8', timeout: 5000 });
    if (r.error || r.status !== 0) return out;
    let rows: unknown;
    try { rows = JSON.parse(String(r.stdout || '[]')); } catch { return out; }
    for (const row of Array.isArray(rows) ? rows : []) {
      const o = row as Record<string, unknown>;
      const id = typeof o?.sessionId === 'string' ? o.sessionId : null;
      const status = o?.status === 'busy' || o?.status === 'idle' ? o.status : null;
      if (id && status) out.set(id, { status, pid: typeof o.pid === 'number' ? o.pid : null });
    }
    return out;
  };
  const hit = cached();
  if (hit) return hit;
  try {
    // Recheck under the lock: simultaneous windows share the first reader's command too.
    return withPrefsMutation(file, () => {
      const hit = cached();
      if (hit) return hit;
      const at = Date.now(), rows = read();
      const tmp = `${file}.${process.pid}.tmp`;
      try {
        fs.writeFileSync(tmp, JSON.stringify({ at, stamp, rows: [...rows] }), { mode: 0o600 });
        fs.renameSync(tmp, file);
      } catch { /* an unwritable cache does not discard the command's answer */ }
      finally { try { fs.unlinkSync(tmp); } catch { /* renamed or unwritable */ } }
      return rows;
    }, 6000);
  } catch { return read(); } // an unavailable cache must not prevent a live read
}

/** How much of a transcript's or rollout's end turnError reads: an error ends the turn, so it is among the last records. */
const ERROR_TAIL_BYTES = 64 * 1024;
/** The text each agent's error record holds: a tail without it has no error, and is read no further. */
const ERROR_MARK: Record<DelegatedKind, string> = { codex: '"type":"error"', claude: '"isApiErrorMessage":true' };

/**
 * The error a session's last turn stopped on, from the end of its file: Codex's `error` event (`event_msg`, a provider's
 * "Selected model is at capacity", say), or Claude Code's API error message (an assistant record with
 * `isApiErrorMessage`), with its text and when it was written. Null when the turn after it began (a prompt sent again:
 * Codex's `task_started`, a person's message to Claude Code) or a reply followed it, and when there is none.
 */
export function turnError(file: string, kind: DelegatedKind): { message: string; ts: number } | null {
  let text: string;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const start = Math.max(0, size - ERROR_TAIL_BYTES);
      const buf = Buffer.alloc(size - start);
      text = buf.toString('utf8', 0, fs.readSync(fd, buf, 0, buf.length, start));
      if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  // From the line of the last error on: what came after it says whether the turn went on.
  const at = text.lastIndexOf(ERROR_MARK[kind]);
  if (at < 0) return null;
  let err: { message: string; ts: number } | null = null;
  for (const line of text.slice(text.lastIndexOf('\n', at) + 1).split('\n')) {
    if (!line.includes(kind === 'codex' ? '"type":"' : '"role":"')) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    const ts = Date.parse(o?.timestamp) || 0;
    if (kind === 'codex') {
      const p = o?.type === 'event_msg' ? o.payload : null;
      if (p?.type === 'error') err = { message: String(p.message ?? 'error'), ts };
      else if (p?.type === 'task_started' || p?.type === 'agent_message') err = null;
    } else if (o?.type === 'assistant') {
      const said = Array.isArray(o.message?.content) ? o.message.content.filter((b: any) => b?.type === 'text').map((b: any) => String(b.text)).join(' ') : '';
      err = o.isApiErrorMessage === true ? { message: said.trim() || 'API error', ts } : null;
    } else if (o?.type === 'user' && !o.isMeta && !(Array.isArray(o.message?.content) && o.message.content.some((b: any) => b?.type === 'tool_result'))) err = null;
  }
  return err;
}

/** One session's evidence from this machine's files: its report, raised hand, and turn. */
function fileEvidence(rec: DelegatedAgent): Omit<DelegatedEvidence, 'native' | 'alive'> {
  const e: Omit<DelegatedEvidence, 'native' | 'alive'> = { session: rec.session, report: null, hand: null, turn: null, lastActiveMs: null };
  try {
    const st = fs.statSync(rec.report);
    if (st.isFile()) e.report = { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    /* not written yet */
  }
  if (!rec.session || rec.machine) return e;
  const capture = require('./capture') as typeof import('./capture');
  const hand = capture.readAttention(rec.session);
  if (hand) e.hand = { kind: hand.kind, ts: hand.ts };
  if (rec.kind === 'codex') {
    const { findCodexRollout, codexTurnOpen, codexRolloutHead } = require('./codex') as typeof import('./codex');
    const rollout = findCodexRollout(rec.session);
    // A thread made on the shared server before its brief went over holds no turn yet: it is starting (or waits on the
    // user), not waiting.
    const head = rollout && rec.codexServer ? codexRolloutHead(rollout) : null;
    if (head?.whole && !head.userMsg) e.session = null;
    else if (rollout) {
      const open = codexTurnOpen(rollout);
      e.turn = open === null ? null : open ? 'open' : 'ended';
      e.turnError = turnError(rollout, 'codex');
      try { e.lastActiveMs = fs.statSync(rollout).mtimeMs; } catch { /* gone meanwhile */ }
    }
  } else {
    const { transcriptForSession } = require('./asks') as typeof import('./asks');
    const transcript = transcriptForSession(rec.session);
    if (transcript) {
      const { agentPhaseDetail } = require('./actions') as typeof import('./actions');
      const phase = agentPhaseDetail(transcript, rec.session).phase;
      e.turn = phase === 'working' || phase === 'awaiting-permission' || phase === 'awaiting-input' ? 'open' : 'ended';
      e.turnError = turnError(transcript, 'claude');
      try { e.lastActiveMs = fs.statSync(transcript).mtimeMs; } catch { /* gone meanwhile */ }
    }
  }
  return e;
}

/** What a herdr snapshot says of the agents it holds: each pane that is there, and each pane's reported session. */
export interface PaneEvidence {
  /** Panes herdr has, by id, with the session herdr knows for each. Null when herdr could not be asked. */
  panes: Map<string, { session: string | null }> | null;
}

export function paneEvidence(snapshot: Pick<SessionSnapshot, 'panes'> | null): PaneEvidence {
  if (!snapshot) return { panes: null };
  return { panes: new Map((snapshot.panes ?? []).map((p) => [p.pane_id, { session: p.agent_session?.value ?? null }])) };
}

export interface DelegatedRefreshOptions {
  now?: number;
  /** Records already read by the caller, updated in place as they are when read here. */
  records?: DelegatedAgent[];
  /** herdr's snapshot of each machine (`local` for this one), where it was read; a machine absent was not asked. */
  herdr?: Map<string, PaneEvidence>;
  /** Claude Code's own status; asked only when a live Claude agent needs it. */
  native?: () => Map<string, { status: 'busy' | 'idle'; pid: number | null }>;
  /** The shared Codex server's state of the threads it has loaded (codexThreadStatuses), read by the caller: this refresh
   *  cannot wait on the server. Absent, a Codex agent's state comes from its rollout and hooks alone. */
  codex?: Map<string, import('./codex-server').CodexThreadStatus>;
}

/**
 * Every record with its state derived now, written back where it changed. A record in a final state (done, gone) is
 * read and not asked again. An agent started from here on a saved machine is derived there: its row here keeps what was
 * last read of it (applyRemoteDelegated).
 */
export function refreshDelegated(opts: DelegatedRefreshOptions = {}): DelegatedAgent[] {
  const now = opts.now ?? Date.now();
  const records = opts.records ?? listDelegatedRecords();
  let native: Map<string, { status: 'busy' | 'idle'; pid: number | null }> | null = null;
  let treeBudget = 1;
  for (const rec of [...records].sort((a, b) => (a.worktree?.state?.readMs ?? 0) - (b.worktree?.state?.readMs ?? 0))) {
    // At most one bounded worktree read per refresh; saved timestamps also throttle new CLI processes.
    if (!rec.machine && rec.worktree && !rec.worktree.removedMs && treeBudget > 0 && now - (rec.worktree.state?.readMs ?? 0) >= 30000) {
      treeBudget--;
      rec.worktree.state = (require('./agent-worktree') as typeof import('./agent-worktree')).readAgentWorktree(rec.worktree, now);
      try { writeDelegated(rec); } catch { /* the next refresh retries */ }
    }
    // An agent on a saved machine is derived there, and read from there (applyRemoteDelegated).
    if (TERMINAL.has(rec.state) || rec.state === 'queued' || rec.machine) continue;
    const panes = opts.herdr?.get('local')?.panes ?? null;
    const pane = panes && rec.pane ? panes.get(rec.pane) : undefined;
    let changed = false;
    if (!rec.session && pane?.session && isSafeSessionId(pane.session)) {
      rec.session = pane.session;
      changed = true;
    }
    const e: DelegatedEvidence = { ...fileEvidence(rec), native: null, alive: null };
    // A closed tab ended its agent with it; a pane herdr no longer has did too.
    if (rec.closedMs !== null || (panes && rec.pane && !pane)) e.alive = false;
    if (!rec.machine && e.alive !== false) {
      if (rec.kind === 'claude' && rec.session) {
        native ??= (opts.native ?? claudeNativeStatus)();
        const n = native.get(rec.session);
        if (n) {
          e.native = n.status;
          if (n.pid && n.pid !== rec.pid) { rec.pid = n.pid; changed = true; }
        }
      }
      // The server's word on a thread it has loaded outranks a hook's hand, which can outlast its prompt (an answered
      // question's stays up until the next tool call).
      const server = rec.kind === 'codex' && rec.session ? opts.codex?.get(rec.session) : undefined;
      if (server) {
        e.native = server.status;
        e.hand = server.hand ? { kind: server.hand, ts: e.hand?.ts ?? now } : null;
      }
      if (rec.pid !== null) e.alive = agentAlive(rec.pid, rec.kind);
    }
    const next = deriveDelegatedState(rec, e, now);
    if (next.state !== rec.state || next.since !== rec.since || (next.state === 'errored' && next.error !== rec.error)) {
      if (next.state === 'errored') rec.error = next.error;
      else if (rec.state === 'errored' || rec.state === 'blocked' || rec.state === 'starting') delete rec.error;
      rec.state = next.state;
      rec.since = next.since;
      if (TERMINAL.has(next.state)) rec.endedMs = next.since;
      changed = true;
    }
    if (changed) {
      try { writeDelegated(rec); } catch { /* shown as derived; written by the next refresh */ }
    }
  }
  return records;
}

/** The settings `oak agent start` takes its defaults from (prefs.json `agents`), each overridden by its flag. */
export function delegatedDefaults(kind: DelegatedKind, cwd = process.cwd()): import('./prefs').AgentStartPrefs {
  const prefs = require('./prefs') as typeof import('./prefs');
  const root = (require('./session') as typeof import('./session')).repoRoot(cwd);
  const local = root ? prefs.readPrefs(prefs.projectPrefsPath(root)).agents?.[kind] : undefined;
  return { ...prefs.readPrefs().agents?.[kind], ...local };
}

/** The folders a Codex workspace-write sandbox may write besides its workspace: the extra ones, and the output folder. */
function codexWritableRoots(o: { out?: string; cwd?: string; writableRoots?: string[] }): string[] {
  return [...new Set([...(o.writableRoots ?? []), ...(o.out ? [o.out] : [])].map(p => path.resolve(o.cwd ?? process.cwd(), p.startsWith('~/') || p.startsWith('~\\') ? path.join(require('os').homedir(), p.slice(2)) : p)))];
}

/**
 * Every Claude agent starts in auto mode, whatever mode its flag, prefs or extra args ask for: Claude Code 2.1.352 stops
 * for a person in each other mode it has (manual, acceptEdits and plan ask before acting; bypassPermissions shows a dialog
 * to accept first; measured). Where auto mode is unavailable to the account, Claude Code starts in manual mode instead,
 * saying nothing (measured with `disableAutoMode`): OAK then starts it again in dontAsk, which denies what it would ask.
 */
export const CLAUDE_AGENT_MODE = 'auto';
export const CLAUDE_FALLBACK_MODE = 'dontAsk';
/** The footer of a Claude Code that started in a mode that asks a person (2.1.352: "⏸ manual mode on"). */
const ASKING_MODE = /\b(?:manual mode|accept edits|plan mode) on\b/;

/** Claude Code's extra args without the permission flags OAK decides, and the modes they asked for. */
function claudeArgsWithoutModes(args: readonly string[] = []): { args: string[]; modes: string[] } {
  const kept: string[] = [], modes: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--permission-mode') modes.push(args[++i] ?? '');
    else if (a.startsWith('--permission-mode=')) modes.push(a.slice('--permission-mode='.length));
    else if (a === '--dangerously-skip-permissions') modes.push('bypassPermissions');
    else kept.push(a);
  }
  return { args: kept, modes };
}

/** The modes other than auto a Claude agent was asked to start in, which OAK replaces; null where none was. */
export function replacedClaudeMode(o: { permissionMode?: string | null; args?: readonly string[] }): string | null {
  const asked = [...new Set([o.permissionMode ?? '', ...claudeArgsWithoutModes(o.args).modes])].filter((m) => m && m !== CLAUDE_AGENT_MODE);
  return asked.length ? asked.join(', ') : null;
}

/** The line a start says where it replaced the mode a Claude agent was asked to start in. */
export const claudeModeNote = (id: string, replaced: string): string =>
  `${id}: Claude Code starts in auto mode, not ${replaced}: OAK starts every Claude agent in auto mode, so it never waits for a person`;

/** Whether a Codex agent's own args set its approval policy: then OAK adds none. */
export function codexArgsSetApproval(args: readonly string[] = []): boolean {
  return args.some((a, i) => /^(?:-a|--ask-for-approval)(?:=|$)/.test(a) || a === '--dangerously-bypass-approvals-and-sandbox' || a === '--approve-for-me'
    || /^(?:--config=)?approval_policy=/.test(a) && (a.startsWith('--config=') || args[i - 1] === '-c' || args[i - 1] === '--config'));
}

/** The arguments herdr starts each CLI with. Claude Code: auto mode (dontAsk with `fallback`). Codex: approval never, in
 *  its sandbox, unless its own args set an approval policy. */
export function delegatedArgs(kind: DelegatedKind, o: { model?: string | null; effort?: string | null; sandbox?: string | null; permissionMode?: string | null; agentType?: string | null; out?: string; cwd?: string; args?: string[]; writableRoots?: string[]; fallback?: boolean }): string[] {
  const args: string[] = [];
  if (kind === 'claude') {
    if (o.agentType) args.push('--agent', o.agentType);
    args.push('--permission-mode', o.fallback ? CLAUDE_FALLBACK_MODE : CLAUDE_AGENT_MODE);
    if (o.model) args.push('--model', o.model);
    if (o.effort) args.push('--effort', o.effort);
    return [...args, ...claudeArgsWithoutModes(o.args).args];
  }
  if (o.model) args.push('-c', `model=${JSON.stringify(o.model)}`);
  if (o.effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(o.effort)}`);
  args.push('-c', 'check_for_update_on_startup=false');
  if (o.sandbox) args.push('-s', o.sandbox);
  if (!codexArgsSetApproval(o.args)) args.push('-a', 'never');
  // The output folder is outside the tree: a sandbox that writes only the workspace must be let write it too.
  const roots = codexWritableRoots(o);
  if (roots.length) args.push('-c', `sandbox_workspace_write.writable_roots=${JSON.stringify(roots)}`);
  return [...args, ...(o.args ?? [])];
}

/** Trust the agent's folder (as given and as resolved) in its CLI's own config before the CLI starts, so it shows no
 *  folder-trust prompt: OAK answers none. Says so in one line where OAK wrote the trust. */
function trustAgentFolder(kind: DelegatedKind, id: string, cwd: string, log: (line: string) => void): NonNullable<DelegatedAgent['trust']> {
  let real = cwd;
  try { real = fs.realpathSync(cwd); } catch { /* the folder as given */ }
  const forms = [...new Set([cwd, real])];
  const cli = CLI_NAME[kind];
  let file = '', written = false;
  try {
    if (kind === 'claude') {
      file = (require('./paths') as typeof import('./paths')).claudeJsonPath();
      written = (require('./claude-trust') as typeof import('./claude-trust')).trustClaudeFolder(forms, file) !== null;
    } else {
      const home = (require('./codex') as typeof import('./codex')).codexHome();
      file = path.join(home, 'config.toml');
      // Trusted already, by its own table or its repository's main checkout's.
      if (!(require('./codex-server') as typeof import('./codex-server')).codexFolderTrusted(cwd))
        written = (require('./codex-hook-trust') as typeof import('./codex-hook-trust')).trustCodexFolder(home, forms).length > 0;
    }
  } catch (error) {
    throw new Error(`${id}: could not trust ${cwd} in ${file || `${cli}'s config`} (${String((error as Error).message || error)}); OAK starts no agent that would wait at ${cli}'s folder-trust prompt`);
  }
  if (written) log(`${id}: trusted ${cwd} in ${file}, so ${cli} starts there without its folder-trust prompt`);
  return { file, written };
}

/** Words on a pane's screen. */
const TRUST = /Is this a project you created or one you trust|trust the (?:files|contents) (?:in|of) this|allow Codex to work in this folder|Trust this folder\?\s+Codex can/i; // the last: Codex 0.166
// Claude Code's composer: its "? for shortcuts" footer, or its prompt line framed by two rules (Claude Code 2.1.329, with
// auto mode on, drew no such footer). A numbered choice between rules is a menu.
const READY: Record<DelegatedKind, RegExp> = { claude: /for shortcuts|^─{8,}.*\n[❯>](?:[ \u00a0](?!\s*\d+\.).*)?\n─{8,}/m, codex: /Ask Codex|\? for shortcuts/ };
const WORKING = /esc to interrupt/;
const CLI_NAME: Record<DelegatedKind, string> = { claude: 'Claude Code', codex: 'Codex' };
/** Why a start ended at a prompt that asks a person (`what`, in the agent's tab): OAK answers none, and leaves no agent
 *  waiting at one. */
const promptRefusal = (rec: Pick<DelegatedAgent, 'id' | 'title'>, what: string): string =>
  `${what} in herdr tab "${rec.id}: ${rec.title}". OAK answers no prompt and leaves no agent waiting on a person: it closed the tab, and the agent did not start.`;
const trustRefusal = (rec: Pick<DelegatedAgent, 'kind' | 'id' | 'title' | 'cwd' | 'trust'>): string =>
  promptRefusal(rec, `${CLI_NAME[rec.kind]} showed its folder-trust prompt for ${rec.cwd}${rec.trust ? `, although ${rec.trust.file} trusts that folder${rec.trust.written ? ' (OAK wrote that trust for this start)' : ''},` : ''}`);

export interface DelegatedStartOptions {
  kind: DelegatedKind;
  brief: string;
  cwd: string;
  name?: string;
  title?: string;
  out?: string;
  report?: string;
  agentType?: string | null;
  model?: string | null;
  effort?: string | null;
  sandbox?: string | null;
  permissionMode?: string | null;
  args?: string[];
  writableRoots?: string[];
  worktree?: string | boolean;
  workspace?: string | null;
  parent?: string | null;
  herdr?: HerdrOptions;
  /** Waits between polls (tests pass a short one). */
  sleep?: (ms: number) => Promise<void>;
  /** Scales every wait (tests pass a small one). */
  patience?: number;
  log?: (line: string) => void;
  /** Continues a start that waits for its CLI's composer, apart from the start (tests pass their own): `oak agent __brief`. */
  handOff?: (id: string, o: DelegatedStartOptions) => Promise<void> | void;
}

/** The modes an agent starts in: a Claude agent's permission mode, and the mode it replaces; a Codex agent's approval policy. */
function agentModes(o: Pick<DelegatedStartOptions, 'kind' | 'permissionMode' | 'args'>): Pick<DelegatedAgent, 'permissionMode' | 'permissionModeReplaced' | 'approvalPolicy'> {
  if (o.kind === 'codex') return { approvalPolicy: codexArgsSetApproval(o.args) ? null : 'never' };
  const replaced = replacedClaudeMode(o);
  return { permissionMode: CLAUDE_AGENT_MODE, ...(replaced ? { permissionModeReplaced: replaced } : {}) };
}

function prepareDelegatedAgent(o: DelegatedStartOptions, machine: string | null = null, taken?: ReadonlySet<string>): DelegatedAgent {
  const brief = machine ? o.brief : path.resolve(o.brief);
  const cwd = machine ? o.cwd : path.resolve(o.cwd);
  const id = delegatedIdFor(o.name || path.basename(brief).replace(/(?:-brief)?\.md$/i, ''), taken);
  // With --worktree the repository is checked now (a dirty or missing one is refused before anything is recorded), and
  // the output folder sits beside its root, as the agent's worktree will.
  const root = !machine && o.worktree ? (require('./agent-worktree') as typeof import('./agent-worktree')).checkAgentRepository(cwd) : cwd;
  const out = o.out ?? path.join(path.dirname(root), `${id}-out`);
  const now = Date.now();
  return {
    id, title: o.title || (machine ? path.basename(brief) : briefTitle(fs.readFileSync(brief, 'utf8'), brief)), brief, cwd,
    out: machine ? out : path.resolve(out), report: o.report ? (machine ? o.report : path.resolve(o.report)) : path.join(machine ? out : path.resolve(out), 'report.md'),
    kind: o.kind, agentType: o.agentType ?? null, model: o.model ?? null, effort: o.effort ?? null,
    sandbox: o.kind === 'codex' ? o.sandbox ?? null : null, machine, workspace: o.workspace ?? null, tab: null, pane: null,
    herdrName: `oak-${id}`, pid: null, session: null, parent: o.parent ?? null, startedMs: now, endedMs: null, closedMs: null,
    state: 'starting', since: now, lastMessageMs: null, ...agentModes(o),
  };
}

/** Refuse unknown dependencies and cycles before creating a row or starting a process. */
export function queueDelegatedAgent(o: NonNullable<DelegatedAgent['launch']>, after: string[], afterAny = false, machine: string | null = null): DelegatedAgent {
  const rec = prepareDelegatedAgent(o, machine);
  if (!after.length) throw new Error('--after needs at least one delegated agent id');
  const visiting = new Set([rec.id]), visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new Error(`dependency cycle at ${id}`);
    if (visited.has(id)) return;
    const dep = readDelegated(id);
    if (!dep) throw new Error(`unknown dependency ${id} (oak agent list shows them)`);
    visiting.add(id);
    for (const parent of dep.after ?? []) visit(parent);
    visiting.delete(id); visited.add(id);
  };
  for (const id of after) visit(id);
  rec.state = 'queued'; rec.queuedMs = rec.since; rec.after = [...new Set(after)]; rec.afterAny = afterAny;
  rec.launch = { ...o, brief: rec.brief, cwd: rec.cwd, out: rec.out, report: rec.report, name: rec.id };
  writeDelegated(rec);
  return rec;
}

/** The row of a start forwarded to a saved machine, written before that machine is asked, under the id it is told to use
 *  there (`--name`): a start whose answer never comes keeps a row that `oak agent list` finds there. The id is free here
 *  and among `taken`, the ids that machine has. */
export function reserveDelegatedAgent(o: NonNullable<DelegatedAgent['launch']>, machine: string, taken?: ReadonlySet<string>): DelegatedAgent {
  const rec = prepareDelegatedAgent(o, machine, taken);
  rec.remoteId = rec.id;
  writeDelegated(rec);
  return rec;
}

/** A queued start's decision from refreshed records, including saved machines' records from the database. */
export function delegatedDependencies(rec: DelegatedAgent, records: readonly DelegatedAgent[]): { ready: boolean; error?: string } {
  for (const id of rec.after ?? []) {
    const dep = records.find(r => r.id === id);
    if (!dep) return { ready: false, error: `Dependency ${id} no longer exists` };
    if (dep.state === 'gone' && !rec.afterAny) return { ready: false, error: `Dependency ${id} is gone; ${rec.id} will not start` };
  }
  return { ready: (rec.after ?? []).every(id => records.some(r => r.id === id && (r.state === 'done' || (rec.afterAny && r.state === 'gone')))) };
}

/** Shared by the initial brief and follow-up messages: herdr pastes text, then submits the composer. herdr names an agent
 *  once its hooks report it, which can come after its composer shows (Claude Code 2.1.329): an agent herdr does not
 *  name yet is asked again, for up to 30 s. */
async function sendDelegatedPrompt(target: string, text: string, opts: HerdrOptions, sleep: (ms: number) => Promise<void>): Promise<void> {
  const herdr = require('./herdr') as typeof import('./herdr');
  for (let i = 0; ; i++) {
    try { await herdr.herdrRequest('agent.prompt', { target, text }, opts); break; }
    catch (error) {
      const why = String((error as Error).message || error);
      // herdr refuses the text while it sees the agent at a prompt of its own (Codex 0.166 at its folder-trust prompt):
      // nothing was typed.
      if (/is blocked and requires interactive input/i.test(why)) throw Object.assign(new Error(why), { held: true });
      if (i >= 60 || !/not an active named agent/i.test(why)) throw error;
      await sleep(500);
    }
  }
  await sleep(1000);
  await herdr.herdrRequest('agent.send_keys', { target, keys: ['Enter'] }, opts);
}

export function validateDelegatedMessage(text: string): void {
  if (!text.trim()) throw new Error('agent tell: the message is empty');
  if (/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text)) throw new Error('agent tell: control characters are not allowed (only tabs and newlines)');
}

/** A recipient no tell reaches: gone, closed, queued, or done on a saved machine (a done agent here takes more scope
 *  while its chatbox runs). */
const untellable = (rec: DelegatedAgent): boolean =>
  rec.state === 'gone' || (rec.state === 'done' && !!rec.machine) || rec.closedMs != null || rec.state === 'queued';

/** Check every recipient before touching a composer. A shell, a trust prompt or a question is never a chatbox. A blocked
 *  row (a raised hand, or a folder-trust prompt it waited at) takes a message once its screen shows the composer. A done
 *  agent takes one while its pane is there and its CLI still runs in it; the tell reopens it (tellDelegatedAgent). */
export async function checkDelegatedTell(ids: readonly string[], opts: HerdrOptions = {}): Promise<DelegatedAgent[]> {
  const records = ids.map(id => {
    const rec = readDelegated(id);
    if (!rec) throw new Error(`no delegated agent "${id}" (oak agent list shows them)`);
    if (untellable(rec)) throw new Error(`${id} is ${rec.closedMs != null ? 'closed' : rec.state}; cannot tell it`);
    if (rec.machine) throw new Error(`${id} runs on ${rec.machine}`);
    return rec;
  });
  const herdr = require('./herdr') as typeof import('./herdr');
  const snapshot = await herdr.herdrSnapshot(opts);
  refreshDelegated({ records, herdr: new Map([['local', paneEvidence(snapshot)]]) });
  for (const rec of records) {
    if (untellable(rec)) throw new Error(`${rec.id} is ${rec.closedMs != null ? 'closed' : rec.state}; cannot tell it`);
    if (!rec.pane || !rec.herdrName) throw new Error(`${rec.id} has no running chatbox`);
    // A done agent whose chatbox has ended stays done: said as done, not as gone.
    const ended = (why: string) => new Error(rec.state === 'done' ? `${rec.id} is done, and ${why}; cannot tell it` : `${rec.id} is gone; ${why}`);
    const pane = snapshot.panes.find(p => p.pane_id === rec.pane);
    if (!pane) throw ended('its pane no longer exists');
    const info = await herdr.herdrRequest('pane.process_info', { pane_id: rec.pane }, opts);
    if (agentPid(info.process_info, rec.kind) === null) throw ended(`${rec.kind} no longer runs in its pane`);
    const screen = (await herdr.herdrRequest('pane.read', { pane_id: rec.pane, source: 'visible', format: 'text', strip_ansi: true }, opts)).read.text;
    // A working agent takes the message: its composer stays on screen, and Claude Code queues what is typed there. The
    // text would answer a prompt, or be lost, only where something else holds the screen. A blocked row alone does not
    // refuse: the hand behind it can outlast its prompt (a question's, answered, stays up until the next tool call), so
    // the composer must show, where a working agent's hint alone would do.
    const why = TRUST.test(screen) ? 'its folder-trust prompt is up, which OAK does not answer'
      : pane.agent_status === 'blocked' ? 'herdr reports it waiting on a prompt (a permission or a question)'
      : !READY[rec.kind].test(screen) && (rec.state === 'blocked' || !WORKING.test(screen)) ? 'no composer on its screen (a permission prompt, a question or a menu holds it)'
      : null;
    if (why) throw new Error(`${rec.id}: ${rec.kind}'s composer is not available: ${why}; open its herdr tab`);
  }
  return records;
}

/** Record only after submission. A failed acknowledgement names the pane, so an uncertain send is not retried blindly. */
export async function tellDelegatedAgent(id: string, text: string, from: string, opts: HerdrOptions = {}): Promise<DelegatedAgent> {
  validateDelegatedMessage(text);
  const [rec] = await checkDelegatedTell([id], opts);
  try {
    await sendDelegatedPrompt(rec.herdrName!, text, opts, ms => new Promise(r => setTimeout(r, ms)));
  } catch (e) {
    throw new Error(`${id}: delivery was not confirmed; check pane ${rec.pane} before retrying (${String((e as Error).message || e)})`);
  }
  const latest = readDelegated(id) ?? rec;
  const at = Date.now();
  latest.messages = [...(latest.messages ?? []), { id: randomBytes(12).toString('hex'), from, at, text }];
  latest.lastMessageMs = at;
  // The brief, sent to a row an older OAK left blocked at a folder-trust prompt that someone answered: the wait is over.
  if (latest.state === 'blocked' && !latest.session) { Object.assign(latest, { state: 'starting', since: at }); delete latest.error; }
  // More scope for a done agent reopens it: it works from now, and only a report written since ends it again.
  if (latest.state === 'done' && latest.closedMs == null) {
    latest.reopens = [...(latest.reopens ?? []), { at, endedMs: latest.endedMs ?? latest.since }];
    Object.assign(latest, { state: 'working', since: at, endedMs: null });
    delete latest.error;
  }
  try { writeDelegated(latest); }
  catch (e) { throw new Error(`${id}: message sent, but its record could not be saved: ${String((e as Error).message || e)}`); }
  return latest;
}

/** The Codex agent's thread, made on the shared Codex server with every permission the embedded launch's flags give, or
 *  null for the embedded launch, with one line saying why: no shared server runs or starts, Codex does not trust the
 *  folder yet (thread/start would record it trusted without asking), or the server did not save the thread. Never on
 *  Windows. */
async function codexServerThread(rec: DelegatedAgent, o: DelegatedStartOptions, log: (line: string) => void): Promise<{ socket: string; thread: string } | null> {
  if (process.platform === 'win32') return null;
  const server = require('./codex-server') as typeof import('./codex-server');
  const { socket, started, error } = server.ensureCodexSharedServer();
  const embedded = 'Codex runs embedded in its tab, out of the phone\'s reach';
  if (!socket) { log(`${rec.id}: ${embedded}: the shared Codex server did not start (codex remote-control start: ${error})`); return null; }
  if (started) log(`${rec.id}: started the shared Codex server, with remote control`);
  if (!server.codexFolderTrusted(rec.cwd)) { log(`${rec.id}: Codex's config does not trust ${rec.cwd}; ${embedded}`); return null; }
  const roots = codexWritableRoots({ ...o, out: rec.out, cwd: rec.cwd });
  try {
    const [started] = await server.codexServerCall(socket, [{ method: 'thread/start', params: {
      cwd: rec.cwd, ...(o.sandbox ? { sandbox: o.sandbox } : {}), ...(o.model ? { model: o.model } : {}), ...(codexArgsSetApproval(o.args) ? {} : { approvalPolicy: 'never' }),
      config: { ...(o.effort ? { model_reasoning_effort: o.effort } : {}), ...(roots.length ? { 'sandbox_workspace_write.writable_roots': roots } : {}),
        // Its tool calls' shells, as the tab's shell gave them before: `oak finding add`, a nested `oak agent start`.
        'shell_environment_policy.set.OAK_DELEGATED': rec.id },
    } }]) as [{ thread?: { id?: string; path?: string } }];
    const thread = started?.thread?.id, rollout = started?.thread?.path;
    if (!thread || !isSafeSessionId(thread)) throw new Error('thread/start named no thread');
    // A thread is saved with its first turn or its name; the TUI can resume only a saved one. Named as its tab.
    await server.codexServerCall(socket, [{ method: 'thread/name/set', params: { threadId: thread, name: `${rec.id}: ${rec.title}` } }]);
    if (!rollout || !fs.existsSync(rollout)) throw new Error('no rollout after thread/name/set');
    return { socket, thread };
  } catch (error) {
    log(`${rec.id}: the shared Codex server did not save the new thread (${String((error as Error).message || error)}); ${embedded}`);
    return null;
  }
}

/**
 * Start an agent from a brief in a new herdr tab on this machine, and record it. No agent OAK starts waits on a person:
 * 0. Its folder is trusted in its CLI's own config (trustAgentFolder), and its CLI starts in a mode that asks no one:
 *    Claude Code in auto mode, whatever mode was asked for (the start says so in one line), Codex with approval never.
 * 1. The tab, labelled `<id>: <title>`, with `DISABLE_AUTO_UPDATE=true` (oh-my-zsh's update prompt ate the first keys)
 *    and `OAK_DELEGATED=<id>` (the hooks' link to its session), opened without focus.
 * 2. Once its shell holds the pane idle, herdr starts the CLI. herdr's start can time out while the agent has in fact
 *    started, so a failure is checked against the pane's own processes before it is believed.
 * 3. The CLI's composer. A Claude Code that shows a mode that asks a person there (auto mode is unavailable to the
 *    account) has its tab closed, and starts again in a new tab in dontAsk. OAK answers no prompt: a folder-trust prompt
 *    that shows all the same ends the start, loudly: the tab is closed, the row gone, saying why, and the start fails. A
 *    CLI still running with no composer after two minutes is still starting: the row says so, and the start returns,
 *    its brief left to a job of its own (deliverDelegatedBrief).
 * 4. The brief is handed over, and an Enter follows (the prompt sat in the composer until one was sent). A brief herdr
 *    refuses because it sees the agent at a prompt ends the start the same way.
 */
export async function startDelegatedAgent(o: DelegatedStartOptions, queued?: DelegatedAgent): Promise<DelegatedAgent> {
  const herdr = require('./herdr') as typeof import('./herdr');
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const patience = o.patience ?? 1;
  const log = o.log ?? (() => undefined);
  const rec = queued ?? prepareDelegatedAgent(o);
  const { id, title, out } = rec;
  let cwd = rec.cwd;
  fs.mkdirSync(out, { recursive: true });
  const req = <M extends import('./herdr').Method>(method: M, params: import('./herdr').Params<M>, timeoutMs?: number) =>
    herdr.herdrRequest(method, params, { ...o.herdr, ...(timeoutMs ? { timeoutMs } : {}) });
  const cancelled = (): boolean => !!queued && readDelegated(id)?.closedMs != null;
  await herdr.herdrSnapshot(o.herdr); // the protocol gate, before anything changes
  if (cancelled()) throw new Error(`${id}: queued start cancelled`);
  // The worktree is made at launch, so a queued agent starts from its base as it is when it starts.
  const trees = require('./agent-worktree') as typeof import('./agent-worktree');
  const worktree = o.worktree ? trees.createAgentWorktree(cwd, id, typeof o.worktree === 'string' ? o.worktree : 'HEAD') : trees.detectAgentWorktree(cwd);
  if (worktree) { rec.worktree = worktree; cwd = rec.cwd = worktree.path; }
  // 0. Trust, and a mode that asks no one.
  rec.trust = trustAgentFolder(o.kind, id, cwd, log);
  Object.assign(rec, agentModes(o));
  if (rec.permissionModeReplaced) log(claudeModeNote(id, rec.permissionModeReplaced));
  const thread = o.kind === 'codex' ? await codexServerThread(rec, o, log) : null;
  const info = async () => (await req('pane.process_info', { pane_id: rec.pane! }).catch(() => null))?.process_info ?? null;
  const screen = async () => (await req('pane.read', { pane_id: rec.pane!, source: 'visible', format: 'text', strip_ansi: true }).catch(() => null))?.read.text ?? '';
  const giveUp = (why: string): never => {
    Object.assign(rec, { state: 'gone', since: Date.now(), endedMs: Date.now(), error: why });
    writeDelegated(rec);
    throw new Error(`${why}. The tab stays open in herdr (pane ${rec.pane}).`);
  };
  // A prompt that asks a person: OAK answers none and leaves no agent at one. The tab goes, and the start fails, saying why.
  const refuse = async (why: string): Promise<never> => {
    try { await req('tab.close', { tab_id: rec.tab! }); } catch { /* closed already */ }
    Object.assign(rec, { state: 'gone', since: Date.now(), endedMs: Date.now(), error: why });
    writeDelegated(rec);
    throw new Error(why);
  };
  const { paneForeground } = require('./herdr-tabs') as typeof import('./herdr-tabs');
  // 1–2. The tab, its shell, and the CLI in it. On the shared server, the TUI resumes the thread with the same flags,
  //    which it applies to every turn; the thread holds the writable folders.
  const launch = async (fallback: boolean): Promise<void> => {
    const created = await req('tab.create', {
      cwd, label: `${id}: ${title}`, focus: false, env: { DISABLE_AUTO_UPDATE: 'true', OAK_DELEGATED: id },
      ...(o.workspace ? { workspace_id: o.workspace } : {}),
    });
    const pane = created.root_pane.pane_id;
    if (cancelled()) {
      await req('tab.close', { tab_id: created.tab.tab_id });
      if (o.worktree && rec.worktree) { try { trees.removeAgentWorktree(rec.worktree); } catch { /* it keeps changes: left for review */ } }
      throw new Error(`${id}: queued start cancelled`);
    }
    Object.assign(rec, { workspace: created.tab.workspace_id ?? null, tab: created.tab.tab_id ?? null, pane, pid: null,
      startedMs: Date.now(), since: Date.now(), state: 'starting' });
    delete rec.launch;
    // Its hooks run in the server, where no OAK_DELEGATED reaches them: OAK links its session (it reads as starting until
    // its first turn, fileEvidence).
    if (thread) { rec.codexServer = thread; rec.session = thread.thread; }
    writeDelegated(rec);
    if (thread) linkDelegated(thread.thread, { OAK_DELEGATED: id });
    for (let i = 0; i < 60 * patience && paneForeground(await info()) !== 'idle'; i++) await sleep(500);
    const args = thread ? ['--remote', `unix://${thread.socket}`, ...delegatedArgs('codex', { ...o, out: undefined, writableRoots: undefined, cwd }), 'resume', thread.thread]
      : delegatedArgs(o.kind, { ...o, out, cwd, fallback });
    try {
      await req('agent.start', { kind: o.kind, name: rec.herdrName!, pane_id: pane, args, timeout_ms: 90000 }, 95000);
    } catch (error) {
      let pid: number | null = null;
      for (let i = 0; i < 10 * patience && pid === null; i++) { pid = agentPid(await info(), o.kind); if (pid === null) await sleep(1000); }
      if (pid === null) giveUp(`${o.kind} did not start: ${String((error as Error).message || error)}`);
      log(`herdr's start said "${String((error as Error).message || error)}", but ${o.kind} runs in the pane`);
    }
    rec.pid = agentPid(await info(), o.kind);
    if (thread) {
      const socketPath = o.herdr?.socketPath ?? herdr.herdrSocketPath(o.herdr?.env);
      const { recordCodexRemotePane } = require('./codex-server') as typeof import('./codex-server');
      const refused = await recordCodexRemotePane(thread.thread, { paneId: pane, socketPath }, ['codex', ...args], o.herdr, sleep);
      if (refused) log(`${id}: herdr did not take the session's report (${refused}); its tab follows the screen`);
    }
  };
  await launch(false);
  // 3. The composer.
  const cli = CLI_NAME[o.kind];
  let ready = false;
  for (let i = 0; i < 240 * patience && !ready; i++) {
    // herdr can answer agent.start before the CLI is in the pane's foreground (launch_pending): its pid comes later.
    if (rec.pid === null) rec.pid = agentPid(await info(), o.kind);
    const s = await screen();
    if (TRUST.test(s)) return refuse(trustRefusal(rec));
    ready = READY[o.kind].test(s);
    const asking = ready && o.kind === 'claude' ? ASKING_MODE.exec(s) : null;
    // Not even dontAsk took (not seen; a managed setting might do it): the start ends rather than leave one asking.
    if (asking && rec.permissionMode !== CLAUDE_AGENT_MODE) return refuse(promptRefusal(rec, `Claude Code started with "${asking[0]}", which asks a person, in ${rec.permissionMode} as well as in auto mode`));
    if (asking) {
      // Auto mode is unavailable to the account: Claude Code started in a mode that asks a person. herdr starts no second
      // agent in a pane, nor one under a name a pane still holds (0.9.5, measured): the tab goes, and a new one starts it.
      log(`${id}: auto mode is unavailable here (Claude Code started with "${asking[0]}", which asks a person), so OAK starts it again in ${CLAUDE_FALLBACK_MODE}, which denies what it would ask about`);
      try { await req('tab.close', { tab_id: rec.tab! }); } catch { /* closed already */ }
      // Its session, linked by its hooks, ended with the tab: the next one links.
      try { fs.unlinkSync(delegatedSessionPath(id)); } catch { /* none linked */ }
      rec.session = null;
      rec.permissionMode = CLAUDE_FALLBACK_MODE;
      await launch(true);
      ready = false;
      i = -1;
      continue;
    }
    if (!ready) await sleep(500);
  }
  if (!ready) {
    // A CLI still starting (Codex booting slow MCP servers, a slow first run) is not gone: the row stays starting, saying
    // so, and its brief waits for its composer apart from this command. One that has ended is.
    const pid = agentPid(await info(), o.kind) ?? rec.pid;
    if (pid === null || !agentAlive(pid, o.kind)) giveUp(`${o.kind}'s composer never appeared`);
    rec.pid = pid;
    rec.error = `${cli} is still starting: its composer has not appeared yet. OAK sends the brief once it does.`;
    writeDelegated(rec);
    // Handed off before the line is written: a start run over ssh may have lost its stderr by now.
    await (o.handOff ?? handOffBrief)(id, o);
    log(`${id}: ${rec.error}`);
    return readDelegated(id) ?? rec;
  }
  if (cancelled()) throw new Error(`${id}: queued start cancelled`);
  // 4. The brief. herdr refuses it while it sees the agent at a prompt (2026-12-02: Codex 0.166 at its folder-trust
  //    prompt, after OAK had read a screen it took for the composer); nothing was typed.
  try {
    await sendDelegatedPrompt(rec.herdrName!, delegatedPrompt(rec), o.herdr ?? {}, sleep);
  } catch (error) {
    if (!(error as { held?: boolean }).held) throw error;
    return refuse(TRUST.test(await screen()) ? trustRefusal(rec) : promptRefusal(rec, `herdr refused the brief, because ${cli} shows a prompt that asks a person`));
  }
  let working = false;
  for (let i = 0; i < 60 * patience && !working; i++) { working = WORKING.test(await screen()); if (!working) await sleep(1000); }
  if (!working) log(`${o.kind} has not shown a turn at work yet; \`oak agent list\` follows it`);
  rec.pid = agentPid(await info(), o.kind) ?? rec.pid;
  if (cancelled()) return readDelegated(id)!;
  writeDelegated(rec);
  return rec;
}

/** Continue a start's wait for its CLI's composer in a job that outlives the command (`oak agent __brief <id>`, detached
 *  as the queued start's `__after` is); in this process where it is not the oak CLI, or the job could not start. */
async function handOffBrief(id: string, o: DelegatedStartOptions): Promise<void> {
  const cli = (require('./cli-entry') as typeof import('./cli-entry')).oakCliEntry();
  if (cli) {
    try {
      const child = (require('./spawn') as typeof import('./spawn')).spawnTool(process.execPath, [cli, 'agent', '__brief', id], { detached: true, stdio: 'ignore', windowsHide: true });
      await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
      child.unref();
      return;
    } catch { /* waited for here */ }
  }
  await deliverDelegatedBrief(id, { herdr: o.herdr, sleep: o.sleep });
}

/** Whether a live job holds a brief's lock: the pid it names is running, or it names none yet and was taken a moment ago. */
function briefLockHeld(lock: string): boolean {
  try {
    const pid = Number(fs.readFileSync(lock, 'utf8').trim());
    if (pid > 0) return (require('./daemon') as typeof import('./daemon')).pidAlive(pid, { reaped: true });
    return Date.now() - fs.statSync(lock).mtimeMs < 5000;
  } catch {
    return false; // gone meanwhile
  }
}

/**
 * The brief of a CLI still starting when its start returned (startDelegatedAgent, step 3): once the composer shows, the
 * brief goes over, and an Enter follows. One job a row (`<id>.brief-lock`), and it sends the brief once. It ends without
 * sending when the CLI exits (the row gone, saying why), when the row is closed or has ended, and when herdr no longer
 * answers for the pane. A prompt that asks a person ends it as it ends a start: the tab is closed, and the row is gone,
 * saying why. A failed send it cannot retry blindly leaves the brief in `<out>/brief-prompt.md`, and the row's reason
 * says how to send it.
 */
export async function deliverDelegatedBrief(id: string, o: { herdr?: HerdrOptions; sleep?: (ms: number) => Promise<void> } = {}): Promise<DelegatedAgent | null> {
  const herdr = require('./herdr') as typeof import('./herdr');
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const opts = o.herdr ?? {};
  const first = readDelegated(id);
  if (!first?.pane || !first.herdrName || first.machine) return first;
  const lock = path.join(delegatedDir(), `${id}.brief-lock`);
  let fd: number | undefined;
  for (let tries = 0; fd === undefined; tries++) {
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
      fs.writeSync(fd, String(process.pid));
    } catch {
      // Another job waits for it, unless the job that took it was killed (a logout, a reboot): with no job left, the brief
      // was never sent, and every later job left at the lock. The lock names its job's pid; one with none is just taken.
      if (tries > 0 || briefLockHeld(lock)) return first;
      try { fs.unlinkSync(lock); } catch { /* taken over already */ }
    }
  }
  try {
    for (let unanswered = 0; ;) {
      const rec = readDelegated(id);
      if (!rec || rec.closedMs != null || isTerminalDelegated(rec.state)) return rec;
      const info = await herdr.herdrRequest('pane.process_info', { pane_id: rec.pane! }, opts).then((r) => r.process_info, () => null);
      // Its pane closed, or herdr stopped: the list derives what became of it.
      if (!info) { if (++unanswered >= 20) return rec; await sleep(1000); continue; }
      unanswered = 0;
      // Declined, or ended: the pane is a shell again, and the prompt's text may still be on its screen.
      if (agentPid(info, rec.kind) === null) {
        Object.assign(rec, { state: 'gone', since: Date.now(), endedMs: Date.now(), error: rec.state === 'starting'
          ? `${rec.kind} ended before its composer appeared; OAK sent it no brief`
          : `${rec.kind} exited at the prompt it waited at (declined, or the CLI ended); OAK sent it no keys and no brief` });
        writeDelegated(rec);
        return rec;
      }
      const screen = await herdr.herdrRequest('pane.read', { pane_id: rec.pane!, source: 'visible', format: 'text', strip_ansi: true }, opts).then((r) => r.read.text, () => '');
      // A prompt that asks a person, where the start would have ended it: OAK answers none, and leaves no agent at one.
      const end = async (why: string): Promise<DelegatedAgent> => {
        if (rec.tab) await herdr.herdrRequest('tab.close', { tab_id: rec.tab }, opts).catch(() => undefined);
        Object.assign(rec, { state: 'gone', since: Date.now(), endedMs: Date.now(), error: why });
        writeDelegated(rec);
        return rec;
      };
      // Still starting when the start returned, it now shows its folder-trust prompt, or a Claude Code started in auto mode
      // shows a mode that asks a person (auto mode is unavailable here).
      if (TRUST.test(screen)) return end(trustRefusal(rec));
      const asking = rec.kind === 'claude' && rec.permissionMode && READY.claude.test(screen) ? ASKING_MODE.exec(screen) : null;
      if (asking) return end(promptRefusal(rec, `Claude Code started with "${asking[0]}", which asks a person, ${rec.permissionMode === CLAUDE_AGENT_MODE ? 'because auto mode is unavailable here' : `in ${rec.permissionMode} as well as in auto mode`}`));
      if (READY[rec.kind].test(screen)) {
        try {
          await sendDelegatedPrompt(rec.herdrName!, delegatedPrompt(rec), opts, sleep);
        } catch (error) {
          if ((error as { held?: boolean }).held) return end(promptRefusal(rec, `herdr refused the brief, because ${CLI_NAME[rec.kind]} shows a prompt that asks a person`));
          const file = path.join(rec.out, 'brief-prompt.md');
          fs.mkdirSync(rec.out, { recursive: true });
          fs.writeFileSync(file, delegatedPrompt(rec));
          const latest = readDelegated(id) ?? rec;
          latest.error = `The brief may not have been sent (${String((error as Error).message || error)}): check herdr tab "${id}: ${rec.title}", then send it with: oak agent tell ${id} --file ${file}`;
          writeDelegated(latest);
          return latest;
        }
        const latest = readDelegated(id) ?? rec;
        // The wait for its composer is over (a row an older OAK left blocked at a folder-trust prompt included).
        if (latest.state === 'blocked') Object.assign(latest, { state: 'starting', since: Date.now() });
        if (latest.state === 'starting') delete latest.error;
        writeDelegated(latest);
        return latest;
      }
      await sleep(1000);
    }
  } finally {
    fs.closeSync(fd);
    try { fs.unlinkSync(lock); } catch { /* removed already */ }
  }
}

/** Close an agent's herdr tab and keep its row, marked closed (its state then follows: done with its report, else gone).
 *  A Codex agent on the shared Codex server has its turn at work there interrupted first; a Codex agent's commands that
 *  still run are stopped once its tab is closed. */
export async function closeDelegatedAgent(id: string, opts: HerdrOptions & { removeWorktree?: boolean } = {}): Promise<DelegatedAgent> {
  let rec = readDelegated(id);
  if (!rec && opts.removeWorktree) {
    const worktree = (require('./agent-worktree') as typeof import('./agent-worktree')).closeOrphanAgentWorktree(id);
    const now = Date.now();
    rec = { id, title: id, brief: '', cwd: worktree.path, out: '', report: '', kind: 'claude', agentType: null, model: null, effort: null, sandbox: null,
      machine: null, workspace: null, tab: null, pane: null, herdrName: null, pid: null, session: null, parent: null, startedMs: now,
      endedMs: now, closedMs: now, state: 'gone', since: now, worktree };
  }
  if (!rec) throw new Error(`no delegated agent "${id}" (oak agent list shows them)`);
  if (rec.state === 'queued' && rec.launch) {
    Object.assign(rec, { closedMs: Date.now(), endedMs: Date.now(), since: Date.now(), state: 'gone', error: 'Queued start cancelled' });
    delete rec.launch;
    writeDelegated(rec);
    return rec;
  }
  if (rec.machine) throw new Error(`${id} runs on ${rec.machine}: its tab is closed there (oak agent close does that)`);
  // A turn on the shared server goes on without its tab: it is stopped first, and the thread stays.
  if (rec.codexServer) {
    try { await (require('./codex-server') as typeof import('./codex-server')).interruptCodexTurn(rec.codexServer.socket, rec.codexServer.thread); }
    catch (error) { throw new Error(`${id}: could not stop its turn on the shared Codex server: ${String((error as Error).message || error)}; its tab stays open (try again, or stop the turn in its tab)`); }
  }
  if (rec.tab) {
    const herdr = require('./herdr') as typeof import('./herdr');
    try {
      await herdr.herdrRequest('tab.close', { tab_id: rec.tab }, opts);
    } catch (error) {
      // A tab herdr no longer has is closed already.
      if (!/not.?found|no such|unknown tab/i.test(String((error as Error).message || error))) throw error;
    }
  }
  // The commands its thread started run on without the turn, the tab or the server (codex-server.ts says why).
  const thread = rec.codexServer?.thread ?? (rec.kind === 'codex' ? rec.session : null);
  if (thread) {
    try { await (require('./codex-server') as typeof import('./codex-server')).stopCodexThreadCommands(thread, id, rec.codexServer?.socket ?? null); }
    catch (error) { throw new Error(`${id}: could not stop the commands its Codex thread started: ${String((error as Error).message || error)}`); }
  }
  if (opts.removeWorktree) {
    if (!rec.worktree) throw new Error(`${id} has no recorded worktree`);
    (require('./agent-worktree') as typeof import('./agent-worktree')).removeAgentWorktree(rec.worktree);
  }
  rec.closedMs = Date.now();
  writeDelegated(rec);
  return refreshDelegated().find((r) => r.id === id) ?? rec;
}

/** One of a delegated agent's in-process workers (a Claude Code subagent of its session) still at it. */
export interface DelegatedWorker {
  id: string;
  /** The delegated agent whose session spawned it. */
  parent: string;
  session: string;
  title: string;
  state: 'working' | 'blocked';
  model: string | null;
  tokens: number;
  lastActiveMs: number;
}

/** A delegated agent as the list shows it: its record, its session's tokens and list-price cost (null where the index
 *  cannot say), and its workers still at it. */
export interface DelegatedRow extends DelegatedAgent {
  tokens: number | null;
  cost: number | null;
  workers: DelegatedWorker[];
}

/** Each session's tokens (input + output + cache creation) and list-price cost, from the local index, read without a
 *  catch-up. Empty where there is no index. */
export function delegatedUsage(sessions: readonly string[]): Map<string, { tokens: number; cost: number; model: string; effort: string }> {
  const out = new Map<string, { tokens: number; cost: number; model: string; effort: string }>();
  if (!sessions.length) return out;
  const api = require('./index/api') as typeof import('./index/api');
  const ix = api.openIndexReadOnly();
  if (!ix.ok) return out;
  try {
    const usage = ix.db.prepare('SELECT sum(input + output + cache_create) AS tokens, sum(cost) AS cost FROM usage_messages WHERE machine_id IN (SELECT machine_id FROM machines) AND session_id = ?');
    const meta = ix.db.prepare("SELECT model, effort FROM sessions WHERE session_id = ? ORDER BY last_active_ms DESC LIMIT 1");
    for (const s of sessions) {
      const u = usage.get(s) as { tokens: number | null; cost: number | null } | undefined;
      const m = meta.get(s) as { model: string; effort: string } | undefined;
      out.set(s, { tokens: u?.tokens ?? 0, cost: u?.cost ?? 0, model: m?.model ?? '', effort: m?.effort ?? '' });
    }
  } catch {
    /* an index without these columns answers nothing */
  } finally {
    ix.close();
  }
  return out;
}

/** The workers of a Claude agent's session still at it (subagents.ts activeWorkers). */
function workersOf(rec: DelegatedAgent, now: number): DelegatedWorker[] {
  if (rec.kind !== 'claude' || !rec.session || rec.machine) return [];
  const transcript = (require('./asks') as typeof import('./asks')).transcriptForSession(rec.session);
  if (!transcript) return [];
  return (require('./subagents') as typeof import('./subagents')).activeWorkers(transcript, rec.session, now).map((w) => ({
    id: w.agentId, parent: rec.id, session: rec.session!, title: w.title, state: w.phase === 'working' ? 'working' as const : 'blocked' as const,
    model: w.model || null, tokens: w.tokens, lastActiveMs: w.lastActiveMs,
  }));
}

/** The agents started from here on saved machines, read from this machine's index where oak sync keeps that machine
 *  current (index/api.ts indexedMachineDelegated): the machines read so, by label. The rest are read over ssh by the
 *  CLI (`oak agent list`, `wait`), or keep what was last read of them. */
export function refreshRemoteFromIndex(records: readonly DelegatedAgent[], now = Date.now()): Set<string> {
  const done = new Set<string>();
  const byMachine = new Map<string, DelegatedAgent[]>();
  for (const r of records) if (r.machine && !r.launch && !isTerminalDelegated(r.state)) {
    const group = byMachine.get(r.machine);
    if (group) group.push(r);
    else byMachine.set(r.machine, [r]);
  }
  if (!byMachine.size) return done;
  const api = require('./index/api') as typeof import('./index/api');
  for (const [label, recs] of byMachine) {
    const indexed = api.indexedMachineDelegated(label, now);
    if (!indexed) continue;
    done.add(label);
    const byId = new Map<string, DelegatedAgent>();
    for (const agent of indexed.agents) {
      const id = agent.id;
      if (!byId.has(id)) byId.set(id, agent);
    }
    for (const rec of recs) {
      const there = byId.get(rec.remoteId ?? rec.id);
      if (there) applyRemoteDelegated(rec, there, 'index', now);
    }
  }
  return done;
}

/** The list every surface shows: the records refreshed (refreshDelegated, and refreshRemoteFromIndex), those whose tab
 *  was closed left out unless `all`, each with its usage and its workers. A caller that already refreshed its records
 *  remotely passes `refreshRemote: false`. */
export function listDelegated(opts: DelegatedRefreshOptions & { all?: boolean; refreshRemote?: boolean } = {}): DelegatedRow[] {
  const now = opts.now ?? Date.now();
  const recs = refreshDelegated({ ...opts, now }).filter((r) => opts.all || r.closedMs === null);
  if (opts.refreshRemote !== false) refreshRemoteFromIndex(recs, now);
  const usage = delegatedUsage(recs.map((r) => r.session).filter((s): s is string => !!s));
  return recs.map((r) => {
    const u = r.session ? usage.get(r.session) : undefined;
    // An agent on a saved machine: its usage as this index holds it (oak sync brought that machine's), else as read there.
    const tokens = u?.tokens || r.remote?.tokens || (u ? u.tokens : null);
    const cost = u?.cost || r.remote?.cost || (u ? u.cost : null);
    return {
      ...r, lastMessageMs: r.lastMessageMs ?? null, model: r.model ?? (u?.model || null), effort: r.effort ?? (u?.effort || null), tokens: tokens ?? null, cost: cost ?? null,
      workers: isTerminalDelegated(r.state) ? [] : r.machine ? r.remote?.workers ?? [] : workersOf(r, now),
    };
  });
}

/** herdr's snapshot of each machine that has a live delegated agent (this one over its socket, a saved machine through
 *  herdr's forwarding), as refreshDelegated reads it. A machine that could not be asked is left out: its agents keep
 *  the evidence of their files and processes. */
export async function delegatedPanes(records: readonly DelegatedAgent[], opts: HerdrOptions = {}): Promise<Map<string, PaneEvidence>> {
  const herdr = require('./herdr') as typeof import('./herdr');
  const out = new Map<string, PaneEvidence>();
  if (!records.some((r) => !isTerminalDelegated(r.state) && r.pane && !r.machine)) return out;
  try {
    out.set('local', paneEvidence(await herdr.herdrSnapshot(opts)));
  } catch {
    /* herdr is not running here: the agents' processes and files still say */
  }
  return out;
}

/** A row of the index's `delegated` table (another machine's, as oak sync brought it) as a record. */
export function delegatedFromRow(row: Record<string, unknown>): DelegatedAgent {
  const str = (k: string): string | null => (typeof row[k] === 'string' ? (row[k] as string) : null);
  const num = (k: string): number | null => (typeof row[k] === 'number' ? (row[k] as number) : null);
  return {
    ...(str('worktree_json') ? { worktree: (require('./agent-worktree') as typeof import('./agent-worktree')).parseAgentWorktree(str('worktree_json')!) } : {}),
    id: str('id') ?? '', title: str('title') ?? '', brief: str('brief') ?? '', cwd: str('cwd') ?? '', out: str('out') ?? '', report: str('report') ?? '',
    kind: (str('kind') ?? 'claude') as DelegatedKind, agentType: str('agent_type'), model: str('model'), effort: str('effort'), sandbox: str('sandbox'),
    machine: str('machine'), workspace: str('workspace'), tab: str('tab'), pane: str('pane'), herdrName: null, pid: null, session: str('session_id'),
    parent: str('parent'), startedMs: num('started_ms') ?? 0, endedMs: num('ended_ms'), closedMs: num('closed_ms'),
    state: (str('state') ?? 'starting') as DelegatedState, since: num('since_ms') ?? 0, ...(str('error') ? { error: str('error')! } : {}),
  };
}

/** Take what a saved machine says of an agent started there from here (its own row, from its `oak agent list --json` or
 *  from this machine's index) into the row here, and write it. Closed is this machine's to say as well. */
export function applyRemoteDelegated(rec: DelegatedAgent, there: Partial<DelegatedRow> & DelegatedAgent, via: 'index' | 'ssh', now = Date.now()): DelegatedAgent {
  for (const k of ['state', 'since', 'endedMs', 'session', 'model', 'effort', 'workspace', 'tab', 'pane', 'title', 'lastMessageMs', 'messages', 'reopens'] as const) {
    if (there[k] !== undefined && there[k] !== null) (rec as unknown as Record<string, unknown>)[k] = there[k];
  }
  if (there.closedMs !== null && there.closedMs !== undefined) rec.closedMs ??= there.closedMs;
  if (there.worktree) rec.worktree = there.worktree;
  if (there.error) rec.error = there.error;
  else delete rec.error;
  rec.remote = { via, readMs: now, tokens: there.tokens ?? null, cost: there.cost ?? null, workers: (there.workers ?? []).map((w) => ({ ...w, parent: rec.id })) };
  writeDelegated(rec);
  return rec;
}

/** What a wait watches so a change shows at once (watch.ts createWatcher, which polls where it cannot watch): the
 *  records' folder (a session linked, a row written), and for each of this machine's live agents its report's folder,
 *  its transcript's or rollout's folder, and its session's store (a raised hand). */
export function delegatedWatchRoots(records: readonly DelegatedAgent[]): import('./watch').WatchRoot[] {
  const roots = new Map<string, import('./watch').WatchRoot>();
  const add = (dir: string, kind: 'store' | 'activity', relevant: (name: string | null) => boolean): void => {
    const key = `${kind}:${path.resolve(dir)}`;
    const had = roots.get(key);
    // Two agents in one folder: either's file is worth a look.
    roots.set(key, { dir, kind, relevant: had ? (n) => had.relevant(n, dir) || relevant(n) : (n) => relevant(n), fanout: (d) => [d] });
  };
  const named = (file: string) => (n: string | null): boolean => n === null || path.basename(n) === path.basename(file);
  add(delegatedDir(), 'store', () => true);
  for (const r of records) {
    if (r.machine || isTerminalDelegated(r.state)) continue;
    add(path.dirname(r.report), 'store', named(r.report));
    if (!r.session) continue;
    add((require('./store') as typeof import('./store')).storeDir(r.session), 'store', (n) => n === null || /attention/.test(n));
    const file = r.kind === 'codex' ? (require('./codex') as typeof import('./codex')).findCodexRollout(r.session) : (require('./asks') as typeof import('./asks')).transcriptForSession(r.session);
    if (file) add(path.dirname(file), 'activity', named(file));
  }
  return [...roots.values()];
}
