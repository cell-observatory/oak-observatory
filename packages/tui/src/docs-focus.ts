/** Docs-to-OAK handoff. One private local socket per running app, scoped to this host, store and herdr server.
 * No daemon is started, no broadcast is sent, and an ambiguous destination is never guessed. */
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { createHash, randomBytes } from 'crypto';
import type * as Core from '@oak-observatory/core';
import type { DocsJump } from './docs-observatory';

type CoreApi = typeof Core;
const LIMIT = 4096;
export function docsFocusDir(root: string, socket: string, host = os.hostname()): string {
  const key = createHash('sha256').update(JSON.stringify([root, socket, host])).digest().subarray(0, 8).toString('hex');
  const leaf = `oak-docs-${process.getuid?.() ?? 'user'}-${key}`;
  const dir = path.join(os.tmpdir(), leaf);
  // macOS limits the entire socket path to 104 bytes; its default TMPDIR alone can be 56 bytes.
  return Buffer.byteLength(path.join(dir, '2147483647-ffffffff.sock')) < 100 ? dir : path.join('/tmp', leaf);
}
function privateDir(dir: string, create = false): boolean {
  try {
    if (create) fs.mkdirSync(dir, { mode: 0o700 });
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') return false; }
  try {
    const s = fs.lstatSync(dir);
    return s.isDirectory() && (process.platform === 'win32' || (s.uid === process.getuid?.() && (s.mode & 0o077) === 0));
  } catch { return false; }
}
function validJump(c: CoreApi, v: unknown): v is DocsJump {
  if (!v || typeof v !== 'object') return false;
  const r = v as DocsJump;
  return typeof r.session === 'string' && c.isSafeSessionId(r.session) && ['observatory', 'review'].includes(r.tab)
    && (r.agentId === undefined || typeof r.agentId === 'string' && /^[\w.-]{1,160}$/.test(r.agentId))
    && (r.machine === undefined || typeof r.machine === 'string' && /^[\w.-]{1,160}$/.test(r.machine));
}
const endpointDir = (c: CoreApi, env: NodeJS.ProcessEnv) => docsFocusDir(c.rootDir(), c.herdrSocketPath(env));

export async function serveDocsFocus(c: CoreApi, apply: (jump: DocsJump) => string | Promise<string>, env = process.env) {
  const dir = endpointDir(c, env);
  // The herdr Docs pane is supported on Unix. No transport is installed on Windows.
  if (process.platform === 'win32' || !privateDir(dir, true)) return { close() {} };
  const file = path.join(dir, `${process.pid}-${randomBytes(4).toString('hex')}.sock`);
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.on('error', () => {});
    socket.setEncoding('utf8'); socket.setTimeout(2000, () => socket.destroy());
    let text = '', handled = false;
    socket.on('data', chunk => {
      if (handled) return;
      text += chunk;
      if (Buffer.byteLength(text) > LIMIT) { handled = true; socket.destroy(); return; }
      if (!text.includes('\n')) return;
      handled = true;
      void (async () => {
        try {
          const request = JSON.parse(text.slice(0, text.indexOf('\n')));
          if (request.op === 'probe') return socket.end(JSON.stringify({ ok: true, pane: !!env.HERDR_PANE_ID }) + '\n');
          if (request.op !== 'jump' || !validJump(c, request.target)) throw new Error('Invalid Docs jump.');
          const message = await apply(request.target);
          socket.end(JSON.stringify({ ok: true, message }) + '\n');
        } catch (e) { socket.end(JSON.stringify({ ok: false, message: String((e as Error).message || e) }) + '\n'); }
      })();
    });
  });
  try {
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(file, resolve); });
    fs.chmodSync(file, 0o600);
  } catch { server.close(); return { close() {} }; }
  return { close() { for (const s of sockets) s.destroy(); server.close(); try { fs.unlinkSync(file); } catch { /* already removed */ } } };
}

function request(file: string, value: object): Promise<{ ok?: boolean; pane?: boolean; message?: string } | null> {
  return new Promise(resolve => {
    const socket = net.createConnection(file);
    let text = '', done = false;
    const finish = (v: { ok?: boolean; pane?: boolean; message?: string } | null) => { if (!done) { done = true; socket.destroy(); resolve(v); } };
    socket.setEncoding('utf8'); socket.setTimeout(1500, () => finish(null));
    socket.on('error', () => finish(null)); socket.on('close', () => finish(null));
    socket.on('connect', () => socket.write(JSON.stringify(value) + '\n'));
    socket.on('data', chunk => {
      text += chunk;
      if (Buffer.byteLength(text) > LIMIT) return finish(null);
      if (text.includes('\n')) try { finish(JSON.parse(text.slice(0, text.indexOf('\n')))); } catch { finish(null); }
    });
  });
}

export async function jumpFromDocs(c: CoreApi, target: DocsJump, env = process.env): Promise<string> {
  if (!validJump(c, target)) return 'Invalid Docs jump.';
  const absent = 'No matching OAK app is running on this machine. Open OAK here, then try again.';
  const dir = endpointDir(c, env);
  if (!privateDir(dir)) return absent;
  const files = fs.readdirSync(dir).filter(n => /^\d+-[a-f0-9]{8}\.sock$/.test(n));
  if (files.length > 64) return 'Too many OAK endpoints. Close unused OAK apps and try again.';
  const live = (await Promise.all(files.map(async name => {
    const file = path.join(dir, name);
    try { if (!fs.lstatSync(file).isSocket()) return null; } catch { return null; }
    return (await request(file, { op: 'probe' }))?.ok ? file : null;
  }))).filter((v): v is string => !!v);
  if (!live.length) return absent;
  if (live.length > 1) return 'Several OAK apps use this herdr server. Close the extra apps or pin the session in OAK.';
  const reply = await request(live[0], { op: 'jump', target });
  return reply?.message ?? 'OAK stopped answering. Try the jump again.';
}
