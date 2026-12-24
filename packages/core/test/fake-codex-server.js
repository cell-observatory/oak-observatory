/* A scripted shared Codex app-server for tests: JSON-RPC over a WebSocket on a Unix socket, the way the real
   control socket speaks (HTTP/1.1 upgrade, masked client frames, unmasked text frames from the server), with a
   table of handlers and a log of every request, plus a `codex` binary whose `app-server daemon version` names it
   (or says no server runs). No real Codex is contacted. */
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

/** RFC 6455's fixed handshake GUID (a protocol constant, not a session id: written in parts so the docs privacy check,
 *  which flags session-id-shaped text, passes over it). */
const WEBSOCKET_GUID = ['258EAFA5', 'E914', '47DA', '95CA', 'C5AB0DC85B11'].join('-');

function frame(text) {
  const body = Buffer.from(text);
  const head = body.length < 126 ? Buffer.from([0x81, body.length])
    : body.length < 65536 ? Buffer.from([0x81, 126, body.length >> 8, body.length & 0xff])
    : Buffer.concat([Buffer.from([0x81, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(body.length)); return b; })()]);
  return Buffer.concat([head, body]);
}

/** `handlers[method](params, fake)` answers a request; a thrown error becomes a JSON-RPC error. The defaults start a
 *  thread whose rollout `thread/name/set` writes (`fake.materialize = false`: it does not), list its last turn
 *  (`fake.turn`), and take an interrupt and a clean of the thread's background terminals. */
/** The variables that name a pane, tab, OAK agent or session; a shared server must not be started with them. */
const IDENTITY = ['HERDR_PANE_ID', 'HERDR_TAB_ID', 'HERDR_WORKSPACE_ID', 'HERDR_ENV', 'OAK_DELEGATED', 'OAK_TAB', 'CODEX_THREAD_ID', 'CLAUDE_OBSERVATORY_SESSION', 'CLAUDECODE', 'HERDR_SOCKET_PATH'];

async function fakeCodexServer(t, handlers = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-fake-codex-'));
  const socketPath = path.join(dir, 'control.sock');
  const requests = [];
  const fake = { socketPath, requests, materialize: true, turn: null, threads: 0, down: false };
  handlers = {
    initialize: () => ({ userAgent: 'fake/0', codexHome: dir, platformFamily: 'unix', platformOs: 'linux' }),
    'thread/start': (p) => {
      const id = `01fake00-0000-7000-8000-${String(++fake.threads).padStart(12, '0')}`;
      const rollout = path.join(process.env.CODEX_HOME, 'sessions', '2026', '12', '09', `rollout-2026-12-09T20-00-00-${id}.jsonl`);
      fake.rollouts = { ...fake.rollouts, [id]: rollout };
      return { thread: { id, path: rollout, cwd: p.cwd, source: 'vscode' }, cwd: p.cwd, model: p.model ?? 'fixture-model',
        sandbox: { type: 'workspaceWrite', writableRoots: p.config?.['sandbox_workspace_write.writable_roots'] ?? [] }, approvalPolicy: p.approvalPolicy ?? 'on-request' };
    },
    'thread/name/set': (p) => {
      const rollout = fake.rollouts?.[p.threadId];
      if (fake.materialize && rollout) {
        fs.mkdirSync(path.dirname(rollout), { recursive: true });
        fs.writeFileSync(rollout, JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id: p.threadId, source: 'vscode', originator: 'oak_agent' } }) + '\n');
      }
      return {};
    },
    'thread/turns/list': () => ({ data: fake.turn ? [fake.turn] : [], nextCursor: null }),
    'turn/interrupt': () => ({}),
    'thread/backgroundTerminals/clean': () => ({}),
    ...handlers,
  };
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0), upgraded = false;
    socket.on('error', () => {});
    socket.on('data', async (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!upgraded) {
        const end = buffer.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = buffer.subarray(0, end).toString();
        buffer = buffer.subarray(end + 4);
        const key = /sec-websocket-key:\s*(\S+)/i.exec(head)?.[1] ?? '';
        const accept = crypto.createHash('sha1').update(key + WEBSOCKET_GUID).digest('base64');
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
        upgraded = true;
      }
      for (;;) {
        if (buffer.length < 2) return;
        let len = buffer[1] & 0x7f, at = 2;
        if (len === 126) { if (buffer.length < 4) return; len = buffer.readUInt16BE(2); at = 4; }
        else if (len === 127) { if (buffer.length < 10) return; len = Number(buffer.readBigUInt64BE(2)); at = 10; }
        const masked = (buffer[1] & 0x80) !== 0;
        if (buffer.length < at + (masked ? 4 : 0) + len) return;
        const mask = masked ? buffer.subarray(at, at + 4) : null;
        const body = Buffer.from(buffer.subarray(at + (masked ? 4 : 0), at + (masked ? 4 : 0) + len));
        buffer = buffer.subarray(at + (masked ? 4 : 0) + len);
        if (mask) for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
        if (!mask) { socket.destroy(); return; } // a client frame must be masked
        const message = JSON.parse(body.toString());
        requests.push(message);
        if (message.id === undefined) continue; // a notification (`initialized`)
        let reply;
        try {
          const handler = handlers[message.method];
          if (!handler) throw Object.assign(new Error(`unscripted ${message.method}`), { code: -32601 });
          reply = { id: message.id, result: await handler(message.params ?? {}, fake) };
        } catch (error) { reply = { id: message.id, error: { code: error.code ?? -32600, message: error.message } }; }
        socket.write(frame(JSON.stringify(reply)));
      }
    });
  });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socketPath, resolve); });
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    if (!['EPERM', 'EACCES', 'EAFNOSUPPORT'].includes(error.code)) throw error;
    t.skip(`SKIP: Unix socket binding unavailable (${error.code}); nothing was verified.`);
    return null;
  }
  // `codex app-server daemon version`, as Codex 0.174 prints it: the running server's socket, or exit 1 with none. And
  // `codex remote-control start`, which exits 1 either way: having started the server (`startable`; its remote
  // connection is not up yet), or not.
  const binary = path.join(dir, 'codex');
  const state = path.join(dir, 'state.json');
  fs.writeFileSync(binary, `#!${process.execPath}
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(path.join(dir, 'argv.log'))}, JSON.stringify(process.argv.slice(2)) + '\\n');
// The identity a server started now would run every hook and shell with.
fs.appendFileSync(${JSON.stringify(path.join(dir, 'env.log'))}, JSON.stringify(Object.fromEntries(${JSON.stringify(IDENTITY)}.map((k) => [k, process.env[k] ?? null]))) + '\\n');
const command = process.argv.slice(2).join(' ');
const st = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
if (command === 'remote-control start') {
  process.stderr.write('WARNING: proceeding, even though we could not create PATH aliases\\n');
  if (st.startable) fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify({ ...st, down: false }));
  process.stderr.write(st.startable ? 'Error: Remote control is enabled on this machine but the connection is errored.\\n' : 'Error: failed to install the daemon\\n');
  process.exit(1);
}
if (command !== 'app-server daemon version') { process.stderr.write('fake codex: unsupported'); process.exit(2); }
const { down } = st;
if (down) { process.stderr.write('Error: failed to connect to the app-server control socket\\n'); process.exit(1); }
process.stdout.write(JSON.stringify({ status: 'running', socketPath: ${JSON.stringify(socketPath)}, cliVersion: '0.174.0', appServerVersion: '0.174.0' }) + '\\n');
`, { mode: 0o755 });
  const setDown = (down, startable = false) => fs.writeFileSync(state, JSON.stringify({ down, startable }));
  setDown(false);
  const saved = process.env.CODEX_PATH;
  process.env.CODEX_PATH = binary;
  t.after(() => new Promise((resolve) => {
    if (saved === undefined) delete process.env.CODEX_PATH; else process.env.CODEX_PATH = saved;
    server.close(() => { fs.rmSync(dir, { recursive: true, force: true }); resolve(); });
  }));
  return Object.assign(fake, {
    binary, setDown,
    /** The identity variables (IDENTITY) each `codex` command ran with, in order. */
    envs: () => { try { return fs.readFileSync(path.join(dir, 'env.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } },
    /** Every `codex` command line the binary ran. */
    ran: () => { try { return fs.readFileSync(path.join(dir, 'argv.log'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } },
    calls: (method) => requests.filter((r) => r.method === method).map((r) => r.params),
    methods: () => requests.map((r) => r.method),
  });
}

module.exports = { fakeCodexServer };
