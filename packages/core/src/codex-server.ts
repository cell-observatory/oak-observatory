/**
 * The shared Codex server: the app-server daemon `codex remote-control start` runs, which the user's phone reaches. A
 * thread a Codex process holds in its own embedded server cannot be driven from there ("already has an active writer"),
 * so OAK makes its Codex agents' threads on the shared server and runs `codex --remote … resume <id>` in their tabs.
 * When none runs, OAK starts it, with remote control (ensureCodexSharedServer). Not on Windows, where OAK keeps the
 * embedded launch.
 *
 * Verified against Codex 0.174 with a private server: the control socket speaks JSON-RPC in WebSocket text frames (an
 * HTTP/1.1 upgrade on the Unix socket); `codex app-server daemon version` names the running server's socket, and exits 1
 * having started nothing when none runs. `codex remote-control start` starts the server with remote control in a few
 * seconds, leaves a running one alone, and exits 1 while the server's remote connection is not up yet.
 */
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { spawnToolSync } from './spawn';
import { codexHome } from './codex';
import type { HerdrOptions } from './herdr';
import type { Check } from './diagnose';

/** The running shared server's control socket, or null: none runs, there is no codex, or this is Windows. */
export function codexSharedServer(platform: NodeJS.Platform = process.platform): string | null {
  if (platform === 'win32') return null;
  try {
    const r = spawnToolSync(process.env.CODEX_PATH || 'codex', ['app-server', 'daemon', 'version'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    if (r.status !== 0 || r.error) return null;
    const v = JSON.parse(String(r.stdout)) as { status?: unknown; socketPath?: unknown };
    return v.status === 'running' && typeof v.socketPath === 'string' && v.socketPath ? v.socketPath : null;
  } catch {
    return null;
  }
}

/**
 * The environment a shared server OAK starts gets: this process's, less what names the pane, tab, OAK agent or session
 * it runs for. The server outlives them and runs every thread's hooks and shells with what it was started with: one
 * started from an agent's pane (`HERDR_PANE_ID`, `OAK_DELEGATED`) made every session on it read as that pane's, and every
 * agent started from those sessions as that agent's child.
 */
export function codexServerEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out = (require('./herdr-install') as typeof import('./herdr-install')).stripSessionIdentity(env);
  for (const key of ['HERDR_PANE_ID', 'HERDR_TAB_ID', 'HERDR_WORKSPACE_ID', 'HERDR_ENV', 'HERDR_PLUGIN_CONTEXT_JSON', 'OAK_DELEGATED', 'OAK_TAB',
    'CODEX_THREAD_ID', 'CLAUDE_OBSERVATORY_SESSION']) delete out[key];
  return out;
}

/** Inspect only the app-server listening on our shared socket. A server already running keeps the environment it
 *  started with; cleaning a later client's environment cannot remove its pane identity. No values are reported. */
export function diagnoseCodexServer(opts: {
  platform?: NodeJS.Platform;
  socket?: string | null;
  listPids?: () => number[];
  readCmdline?: (pid: number) => string | null;
  readEnviron?: (pid: number) => string | null;
  run?: (file: string, args: string[]) => { status: number | null; stdout: string };
  defaultSocket?: string;
} = {}): Check {
  const row = { id: 'codex-server-env', label: 'shared Codex server environment' };
  const unknown = (why: string): Check => ({ ...row, level: 'warn', detail: `not inspected — ${why}` });
  const platform = opts.platform ?? process.platform;
  if (platform === 'win32') return { ...row, level: 'ok', detail: 'not applicable: OAK uses embedded Codex on Windows; shared-server environments are not inspected' };
  const socket = opts.socket === undefined ? codexSharedServer(platform) : opts.socket;
  if (!socket) return { ...row, level: 'ok', detail: 'no shared Codex server found' };
  // Codex's daemon starts its server with a bare `--listen unix://`, its default socket under CODEX_HOME: the socket
  // `codex app-server daemon version` reports for it.
  const defaultSocket = opts.defaultSocket ?? path.join(codexHome(), 'app-server-control', 'app-server-control.sock');
  const listens = [`unix://${socket}`, ...(socket === defaultSocket ? ['unix://'] : [])];
  const verdict = (pid: number, env: string | null, separator: RegExp): Check => {
    if (!env || !env.split(separator).some(token => /^[A-Za-z_][A-Za-z0-9_]*=/.test(token)))
      return unknown(`the environment of the shared Codex server (pid ${pid}) could not be read`);
    if (env.split(separator).some(token => token.startsWith('HERDR_PANE_ID='))) return {
      ...row, level: 'warn',
      detail: `the shared Codex server (pid ${pid}) carries HERDR_PANE_ID; hooks for its remote sessions inherit the starting pane's identity`,
      fix: 'After finishing its active sessions, stop the shared Codex server and start it from a terminal outside herdr, with HERDR_PANE_ID unset. OAK removes pane identity when it starts a server.',
    };
    return { ...row, level: 'ok', detail: `the shared Codex server (pid ${pid}) carries no HERDR_PANE_ID` };
  };
  const read = (file: string): string | null => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
  try {
    if (platform === 'linux') {
      const pids = opts.listPids ? opts.listPids() : fs.readdirSync('/proc').filter(name => /^\d+$/.test(name)).map(Number);
      for (const pid of pids) {
        const argv = (opts.readCmdline ? opts.readCmdline(pid) : read(`/proc/${pid}/cmdline`))?.split('\0') ?? [];
        if (argv[1] !== 'app-server' || !/(?:^|\/)codex$/.test(argv[0] ?? '')) continue;
        if (!argv.some((arg, i) => listens.some(listen => arg === `--listen=${listen}` || arg === '--listen' && argv[i + 1] === listen))) continue;
        return verdict(pid, opts.readEnviron ? opts.readEnviron(pid) : read(`/proc/${pid}/environ`), /\0/);
      }
    } else if (platform === 'darwin') {
      const run = opts.run ?? ((file: string, args: string[]) => {
        const r = spawnToolSync(file, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
        return { status: r.status, stdout: String(r.stdout ?? '') };
      });
      const listing = run('ps', ['-axo', 'pid=,command=']);
      if (listing.status !== 0) return unknown('ps could not list the shared Codex server');
      for (const line of listing.stdout.split('\n')) {
        const match = /^\s*(\d+)\s+(.*)$/.exec(line);
        if (!match || !/^(?:.*\/)codex app-server\s|^codex app-server\s/.test(match[2])) continue;
        // BSD ps does not quote arguments; match the known socket as a whole, including spaces in its path.
        if (!listens.some(listen => ['--listen ', '--listen='].some(flag => (match[2] + ' ').includes(`${flag}${listen} `)))) continue;
        const pid = Number(match[1]);
        const env = run('ps', ['-Eo', 'command=', '-p', String(pid)]);
        return verdict(pid, env.status === 0 ? env.stdout : null, /\s+/);
      }
    } else return unknown(`reading process environments is not supported on ${platform}`);
  } catch {
    return unknown('the shared Codex server process or its environment could not be read');
  }
  return unknown('the shared socket is running, but its server process could not be identified');
}

/**
 * The shared server's control socket, the server started with remote control when none runs, so the phone reaches what
 * OAK runs on it: `started` when this call started it, else `error` says why none runs. Null on Windows.
 */
export function ensureCodexSharedServer(platform: NodeJS.Platform = process.platform): { socket: string | null; started: boolean; error?: string } {
  const running = codexSharedServer(platform);
  if (running || platform === 'win32') return { socket: running, started: false };
  let error = '';
  try {
    const r = spawnToolSync(process.env.CODEX_PATH || 'codex', ['remote-control', 'start'], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'ignore', 'pipe'], env: codexServerEnv() });
    error = r.error ? String(r.error.message) : String(r.stderr ?? '').trim().split('\n').filter((l) => !/^WARNING:/.test(l)).pop() ?? '';
  } catch (e) {
    error = String((e as Error).message || e);
  }
  // Its exit status is not the answer (1 while the remote connection comes up): the running server is.
  const socket = codexSharedServer(platform);
  return socket ? { socket, started: true } : { socket: null, started: false, error: error || 'it did not start' };
}

/** A thread's state on the shared server, as OAK's states read it: a turn running (`busy`) or not (`idle`), and while one
 *  runs the hand it raised: an approval (`permission`), or a question for the user (`question`). */
export interface CodexThreadStatus { status: 'busy' | 'idle'; hand: 'permission' | 'question' | null }

/**
 * The shared server's state of each thread it has loaded: the ones a Codex window (`codex --remote`) or the phone has
 * open; a thread whose window quit is unloaded. Two requests: `thread/loaded/list`, then `thread/list` restricted to those
 * ids, which reads the server's index with each thread's live status (Codex 0.179: four threads in 8 ms; a turn held on an
 * approval read `active` with `waitingOnApproval`). An ephemeral thread is never indexed, so never listed: it has no
 * rollout, so no session of OAK's. Empty when no server runs, on Windows, or when it does not answer; a thread it has not
 * loaded is not in the map.
 */
export async function codexThreadStatuses(socket: string | null = codexSharedServer(), timeoutMs = 3000): Promise<Map<string, CodexThreadStatus>> {
  const out = new Map<string, CodexThreadStatus>();
  if (!socket) return out;
  try {
    const [loaded] = await codexServerCall(socket, [{ method: 'thread/loaded/list', params: {} }], timeoutMs) as [{ data?: unknown } | undefined];
    const ids = (Array.isArray(loaded?.data) ? loaded.data : []).filter((id): id is string => typeof id === 'string');
    // thread/list takes at most 100 ids.
    for (let i = 0; i < ids.length; i += 100) {
      const chunk = ids.slice(i, i + 100);
      const [list] = await codexServerCall(socket, [{ method: 'thread/list', params: { includedThreadIds: chunk, limit: chunk.length } }], timeoutMs) as [{ data?: unknown } | undefined];
      for (const t of Array.isArray(list?.data) ? list.data : []) {
        const { id, status } = (t ?? {}) as { id?: unknown; status?: { type?: unknown; activeFlags?: unknown } };
        if (typeof id !== 'string') continue;
        if (status?.type === 'idle') out.set(id, { status: 'idle', hand: null });
        else if (status?.type === 'active') {
          const flags = Array.isArray(status.activeFlags) ? status.activeFlags : [];
          out.set(id, { status: 'busy', hand: flags.includes('waitingOnApproval') ? 'permission' : flags.includes('waitingOnUserInput') ? 'question' : null });
        }
      }
    }
  } catch { /* no answer: nothing is known */ }
  return out;
}

/** One frame from the client: final, text, masked (RFC 6455 requires a client to mask). */
function clientFrame(text: string): Buffer {
  const body = Buffer.from(text);
  const n = body.length;
  const head = n < 126 ? Buffer.from([0x81, 0x80 | n])
    : n < 65536 ? Buffer.from([0x81, 0x80 | 126, n >> 8, n & 0xff])
    : Buffer.concat([Buffer.from([0x81, 0x80 | 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; })()]);
  const mask = randomBytes(4);
  for (let i = 0; i < n; i++) body[i] ^= mask[i & 3];
  return Buffer.concat([head, mask, body]);
}

/**
 * Make these JSON-RPC calls in order on the server at `socket`, after its handshake (`initialize`, then `initialized`),
 * and give their results. An error answer rejects with its method and text; a socket that is not there rejects with its
 * error (ENOENT, ECONNREFUSED). `experimentalApi` opts the connection into the server's experimental methods.
 */
export function codexServerCall(socket: string, calls: { method: string; params: unknown }[], timeoutMs = 10000, experimentalApi = false): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection(socket);
    const results: unknown[] = [];
    let buffer = Buffer.alloc(0), upgraded = false, message: Buffer[] = [], next = -1, settled = false;
    const done = (error: Error | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      if (error) reject(error); else resolve(results);
    };
    const timer = setTimeout(() => done(new Error(`the shared Codex server did not answer in ${timeoutMs} ms`)), timeoutMs);
    const send = (o: unknown): void => { conn.write(clientFrame(JSON.stringify(o))); };
    const ask = (): void => {
      next++;
      if (next === calls.length) return done(null);
      send({ id: next + 1, method: calls[next].method, params: calls[next].params });
    };
    const answer = (text: string): void => {
      let o: { id?: unknown; method?: unknown; result?: unknown; error?: { message?: unknown } };
      try { o = JSON.parse(text); } catch { return; }
      // Notifications and the server's own requests carry a method: none is OAK's to answer.
      if (o.method !== undefined || typeof o.id !== 'number') return;
      if (next < 0) {
        if (o.id !== 0) return;
        if (o.error) return done(new Error(`initialize: ${String(o.error.message ?? 'refused')}`));
        send({ method: 'initialized' });
        return ask();
      }
      if (o.id !== next + 1) return;
      if (o.error) return done(new Error(`${calls[next].method}: ${String(o.error.message ?? 'refused')}`));
      results.push(o.result);
      ask();
    };
    conn.on('error', (error) => done(error));
    conn.on('close', () => done(new Error('the shared Codex server closed the connection')));
    conn.on('connect', () => {
      conn.write(`GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    });
    conn.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) return;
        const status = buffer.subarray(0, buffer.indexOf('\r\n')).toString();
        if (!/^HTTP\/1\.1 101\b/.test(status)) return done(new Error(`the shared Codex server refused the connection: ${status}`));
        buffer = buffer.subarray(end + 4);
        upgraded = true;
        send({ id: 0, method: 'initialize', params: { clientInfo: { name: 'oak_agent', version: '1' }, ...(experimentalApi ? { capabilities: { experimentalApi: true } } : {}) } });
      }
      while (!settled && buffer.length >= 2) {
        const fin = (buffer[0] & 0x80) !== 0, op = buffer[0] & 0x0f;
        let len = buffer[1] & 0x7f, at = 2;
        if (len === 126) { if (buffer.length < 4) return; len = buffer.readUInt16BE(2); at = 4; }
        else if (len === 127) { if (buffer.length < 10) return; len = Number(buffer.readBigUInt64BE(2)); at = 10; }
        if (buffer.length < at + len) return;
        const body = buffer.subarray(at, at + len);
        buffer = buffer.subarray(at + len);
        if (op === 0x8) return done(new Error('the shared Codex server closed the connection'));
        if (op === 0x9) { // ping: a pong with the same body, masked
          const mask = randomBytes(4), pong = Buffer.from(body);
          for (let i = 0; i < pong.length; i++) pong[i] ^= mask[i & 3];
          conn.write(Buffer.concat([Buffer.from([0x8a, 0x80 | pong.length]), mask, pong]));
          continue;
        }
        if (op !== 0x1 && op !== 0x0) continue;
        message.push(Buffer.from(body));
        if (!fin) continue;
        const text = Buffer.concat(message).toString('utf8');
        message = [];
        answer(text);
      }
    });
  });
}

/**
 * Whether Codex trusts `cwd` already, as its config says: the folder's own `[projects."<path>"]` entry decides, else the
 * entry of its repository's main checkout (Codex trusts a worktree and a subfolder of a trusted repository). thread/start
 * with a workspace-write sandbox in a git folder Codex has no word on records it trusted, without asking anyone, where
 * Codex's own launch asks: OAK uses the shared server only where the answer is already yes.
 */
export function codexFolderTrusted(cwd: string): boolean {
  let projects: Record<string, { trust_level?: unknown }>;
  try {
    const { parse } = require('smol-toml') as { parse(text: string): Record<string, unknown> };
    projects = (parse(fs.readFileSync(path.join(codexHome(), 'config.toml'), 'utf8')).projects ?? {}) as typeof projects;
  } catch {
    return false;
  }
  const level = (dir: string): unknown => {
    for (const p of new Set([dir, (() => { try { return fs.realpathSync(dir); } catch { return dir; } })()])) {
      if (Object.prototype.hasOwnProperty.call(projects, p)) return projects[p]?.trust_level ?? null;
    }
    return undefined;
  };
  const own = level(cwd);
  if (own !== undefined) return own === 'trusted';
  const r = spawnToolSync('git', ['-C', cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
  const common = r.status === 0 ? String(r.stdout).trim() : '';
  return !!common && path.basename(common) === '.git' && level(path.dirname(common)) === 'trusted';
}

/**
 * A Codex session resumed through the shared server runs its hooks in the server, outside every herdr pane: they cannot
 * link the session to its pane, nor tell herdr which session the pane holds. OAK does it for them where it knows the
 * pane: the link the tab sync reads (`remote`, so the hooks start that sync without a pane of their own), and herdr's
 * report with the command that resumes the session after herdr restarts. Null once herdr took the report, else why not.
 */
export async function recordCodexRemotePane(session: string, pane: { paneId: string; socketPath?: string }, resumeArgv: string[], opts: HerdrOptions = {},
  sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): Promise<string | null> {
  const { storeDir } = require('./store') as typeof import('./store');
  const link: import('./herdr-link').HerdrPaneLink = { paneId: pane.paneId, ...(pane.socketPath ? { socketPath: pane.socketPath } : {}), at: Date.now(), remote: true };
  const save = (): void => {
    fs.mkdirSync(storeDir(session), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(storeDir(session), 'herdr.json'), JSON.stringify(link), { mode: 0o600 });
  };
  save();
  // herdr takes a resume command only from a reporter that holds the pane, which herdr:codex does once herdr's screen
  // detection has seen Codex there: a report made as the TUI starts is refused, and asked again for up to 15 s.
  for (let tries = 0; ; tries++) {
    try {
      await (require('./herdr') as typeof import('./herdr')).herdrRequest('pane.report_agent_session', {
        pane_id: pane.paneId, source: 'herdr:codex', agent: 'codex', agent_session_id: session, resume_argv: resumeArgv,
        // Sequenced, as a session start: it replaces a session the pane held before (herdr 0.9.5, verified).
        seq: Date.now() * 1_000_000, session_start_source: 'resume',
      }, { ...opts, ...(pane.socketPath ? { socketPath: pane.socketPath } : {}) });
      break;
    } catch (error) {
      const why = String((error as Error).message || error);
      if (tries >= 30 || !/requires the reporter to hold the pane/.test(why)) return why;
      await sleep(500);
    }
  }
  link.reported = true;
  save();
  return null;
}

const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isCodexArgv = (argv: string[]): boolean => !!argv[0] && /^codex(?:\.exe)?$/i.test(path.basename(argv[0]));

/** The session a `codex … resume <id>` command line names, or null. */
export function codexResumeId(argv: string[]): string | null {
  if (!isCodexArgv(argv)) return null;
  const at = argv.indexOf('resume');
  return at > 0 && THREAD_ID.test(argv[at + 1] ?? '') ? argv[at + 1] : null;
}

/** When a process started, ms, from its elapsed time as `ps` gives it (Linux and macOS), or null. */
export function processStartedMs(pid: number, now = Date.now()): number | null {
  try {
    const r = spawnToolSync('ps', ['-o', 'etime=', '-p', String(pid)], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(String(r.stdout ?? ''));
    if (r.status !== 0 || !m) return null;
    const [d, h, min, sec] = [m[1], m[2], m[3], m[4]].map((x) => Number(x ?? 0));
    return now - (((d * 24 + h) * 60 + min) * 60 + sec) * 1000;
  } catch { return null; }
}

/** How long after its window started a new session's thread is made (it is made as the window starts, before a prompt). */
const NEW_THREAD_WINDOW_MS = { before: 5_000, after: 60_000 };

/**
 * The session a Codex pane holds where herdr does not know it. A session on the shared server runs its hooks in the
 * server, outside every pane, so they cannot tell herdr which pane holds it; OAK does so itself only for a session it
 * started or resumed. Read here from the pane's Codex process: the id its `codex … resume <id>` names; else, for a new
 * session, the one thread the shared server has open that its window made (Codex's terminal app, in the process's folder,
 * as the process started; no subagent's) and no other pane holds. Null where that is not exactly one thread.
 */
export async function codexPaneSession(pane: string, opts: HerdrOptions & { socket?: string | null; startedMs?: (pid: number) => number | null } = {}):
  Promise<{ session: string; resumeArgv: string[] } | null> {
  const { herdrRequest } = require('./herdr') as typeof import('./herdr');
  const info = await herdrRequest('pane.process_info', { pane_id: pane }, opts).then((r) => r.process_info, () => null);
  const proc = info?.foreground_processes?.find((p) => isCodexArgv(p.argv?.length ? p.argv : [p.name]));
  if (!proc) return null;
  const argv = proc.argv ?? [];
  const resumed = codexResumeId(argv);
  if (resumed) return { session: resumed, resumeArgv: ['codex', ...argv.slice(1)] };
  const socket = opts.socket !== undefined ? opts.socket : codexSharedServer();
  const started = (opts.startedMs ?? processStartedMs)(proc.pid);
  if (!socket || started === null || !proc.cwd) return null;
  const held = new Set<string>();
  const panes = await herdrRequest('pane.list', {}, opts).then((r) => r.panes, () => null);
  if (!panes) return null;
  for (const p of panes) if (p.pane_id !== pane && p.agent_session?.value) held.add(p.agent_session.value);
  const real = (dir: string): string => { try { return fs.realpathSync(dir); } catch { return dir; } };
  const cwd = real(proc.cwd);
  try {
    const [loaded] = await codexServerCall(socket, [{ method: 'thread/loaded/list', params: {} }], 3000) as [{ data?: unknown } | undefined];
    const ids = (Array.isArray(loaded?.data) ? loaded.data : []).filter((id): id is string => typeof id === 'string' && !held.has(id)).slice(0, 100);
    if (!ids.length) return null;
    const [list] = await codexServerCall(socket, [{ method: 'thread/list', params: { includedThreadIds: ids, limit: ids.length } }], 3000) as [{ data?: unknown } | undefined];
    type Thread = { id?: unknown; cwd?: unknown; createdAt?: unknown; originator?: unknown; parentThreadId?: unknown; attachedToThreadId?: unknown };
    const made = (Array.isArray(list?.data) ? list.data as Thread[] : []).filter((t) => typeof t.id === 'string' && t.originator === 'codex-tui'
      && !t.parentThreadId && !t.attachedToThreadId && typeof t.cwd === 'string' && real(t.cwd) === cwd && typeof t.createdAt === 'number'
      && t.createdAt * 1000 >= started - NEW_THREAD_WINDOW_MS.before && t.createdAt * 1000 <= started + NEW_THREAD_WINDOW_MS.after);
    if (made.length !== 1) return null;
    const id = made[0].id as string;
    return { session: id, resumeArgv: ['codex', '--remote', `unix://${socket}`, 'resume', id] };
  } catch { return null; }
}

/**
 * Find the session of a Codex pane herdr does not know (codexPaneSession) and record it as OAK does for a session it
 * resumed (recordCodexRemotePane): herdr then shows it, and the session's hooks reach the pane through the link. The
 * session, or null where none is found or herdr refuses it.
 */
export async function linkCodexPane(pane: string, opts: HerdrOptions & { socket?: string | null; startedMs?: (pid: number) => number | null } = {}): Promise<string | null> {
  const found = await codexPaneSession(pane, opts);
  if (!found) return null;
  const refused = await recordCodexRemotePane(found.session, { paneId: pane, ...(opts.socketPath ? { socketPath: opts.socketPath } : {}) }, found.resumeArgv, opts);
  return refused === null ? found.session : null;
}

/** Interrupt the thread's turn at work, if one is: the turn goes on when the TUI that started it exits. A server that
 *  is gone has no turn running. */
export async function interruptCodexTurn(socket: string, thread: string): Promise<void> {
  let list: { data?: { id?: string; status?: string }[] };
  try {
    [list] = await codexServerCall(socket, [{ method: 'thread/turns/list', params: { threadId: thread, limit: 1 } }]) as [typeof list];
  } catch (error) {
    if (['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
    throw error;
  }
  const turn = list?.data?.[0];
  if (turn?.id && turn.status === 'inProgress') await codexServerCall(socket, [{ method: 'turn/interrupt', params: { threadId: thread, turnId: turn.id } }]);
}

/**
 * The processes on this machine that a Codex thread's commands run in, their children with them: Codex 0.174 puts
 * `CODEX_THREAD_ID=<thread>` in each command's environment (a subagent's commands carry its root thread's id), and an
 * OAK agent's commands carry `OAK_DELEGATED=<id>`. A process counts only with both, and never this process or one it
 * runs under (an agent that closes itself). Linux only, where /proc shows a process's environment; elsewhere none.
 */
export function codexThreadProcesses(thread: string, agent: string): number[] {
  const own = new Set<number>();
  for (let pid = process.pid; pid > 1 && !own.has(pid);) {
    own.add(pid);
    try { const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); pid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]); } catch { break; }
  }
  let entries: string[];
  try { entries = fs.readdirSync('/proc'); } catch { return []; }
  return entries.filter((e) => /^\d+$/.test(e) && !own.has(Number(e)) && codexThreadTied(Number(e), thread, agent)).map(Number);
}

function codexThreadTied(pid: number, thread: string, agent: string): boolean {
  let env: string[];
  try { env = fs.readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0'); } catch { return false; }
  return env.includes(`CODEX_THREAD_ID=${thread}`) && env.includes(`OAK_DELEGATED=${agent}`);
}

/**
 * Stop every command a Codex thread started that still runs. A command outlives its turn (an interrupt leaves it running
 * in the background), the TUI that started it, and the server, and Codex's own stop does not reach one in its bwrap
 * sandbox: it ends the sandbox's outer process, and the command runs on (Codex 0.174). So the server is asked first,
 * where there is one (`thread/backgroundTerminals/clean`, an experimental method: an answer that is no is no worse than
 * none), and then each process still tied to the thread (codexThreadProcesses) is sent SIGTERM, and SIGKILL after 2 s.
 */
export async function stopCodexThreadCommands(thread: string, agent: string, socket: string | null): Promise<void> {
  if (socket) {
    try { await codexServerCall(socket, [{ method: 'thread/backgroundTerminals/clean', params: { threadId: thread } }], 10000, true); }
    catch { /* gone, busy, or a Codex without the method: the processes are stopped below */ }
  }
  const signal = (pid: number, name: NodeJS.Signals): void => {
    try { process.kill(pid, name); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  };
  const pids = codexThreadProcesses(thread, agent);
  if (!pids.length) return;
  for (const pid of pids) signal(pid, 'SIGTERM');
  for (let i = 0; i < 20 && pids.some((pid) => codexThreadTied(pid, thread, agent)); i++) await new Promise((r) => setTimeout(r, 100));
  // Again from the top: a child started meanwhile is stopped too, and a pid reused since is not.
  for (const pid of codexThreadProcesses(thread, agent)) signal(pid, 'SIGKILL');
}
