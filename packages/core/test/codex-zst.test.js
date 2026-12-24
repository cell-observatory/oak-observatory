/* Codex keeps a rollout idle for 7 days compressed (`rollout-<time>-<uuid>.jsonl.zst`, zstd). Every reader must show
 * one as it shows the same rollout plain. Synthetic rollouts only, in private homes; zstd from node:zlib. */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const core = require('../dist');
const CLI = path.resolve(__dirname, '../../cli/dist/index.js');

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-codex-zst-'));
after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
const work = path.join(base, 'work');
fs.mkdirSync(work, { recursive: true });

let homes = 0;
/** A fresh home for OAK and Codex: every variable OAK resolves them by points inside it. */
function home() {
  const dir = path.join(base, `home-${++homes}`);
  fs.mkdirSync(dir, { recursive: true });
  Object.assign(process.env, { HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), CODEX_HOME: path.join(dir, 'codex') });
  core.clearFsCache();
  core.forgetCodexSources();
  return dir;
}

const MTIME = new Date('2026-11-20T10:00:00Z');
const at = (s) => new Date(Date.parse('2026-11-20T09:00:00Z') + s * 1000).toISOString();
/** A rollout of `turns` turns, shaped as Codex writes one: its session_meta, then per turn a turn_context, the
 *  person's prompt (as a response item and an event), a shell call and its output, a token count and the reply. */
function rolloutText(id, prompts, extra = {}) {
  const lines = [{ timestamp: at(0), type: 'session_meta', payload: { id, timestamp: at(0), cwd: work, originator: 'codex_cli_rs', cli_version: '0.166.0', model_provider: 'openai', ...extra } }];
  let s = 1, tin = 0, tout = 0;
  prompts.forEach((text, i) => {
    const turn = `turn-${i + 1}`;
    lines.push({ timestamp: at(s++), type: 'turn_context', payload: { turn_id: turn, cwd: work, model: 'gpt-fixture-codex', effort: 'high', approval_policy: 'on-request' } });
    lines.push({ timestamp: at(s++), type: 'event_msg', payload: { type: 'task_started', turn_id: turn, model_context_window: 272000 } });
    lines.push({ timestamp: at(s++), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
    lines.push({ timestamp: at(s++), type: 'event_msg', payload: { type: 'user_message', message: text, images: [] } });
    lines.push({ timestamp: at(s++), type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: `rg -n heron${i} src` }), call_id: `call-${i}` } });
    lines.push({ timestamp: at(s++), type: 'response_item', payload: { type: 'function_call_output', call_id: `call-${i}`, output: `src/heron${i}.py:1: heron line` } });
    tin += 1200; tout += 80;
    lines.push({ timestamp: at(s++), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: tin, cached_input_tokens: 400 * (i + 1), output_tokens: tout, total_tokens: tin + tout },
      last_token_usage: { input_tokens: 1200, cached_input_tokens: 400, output_tokens: 80, total_tokens: 1280 }, model_context_window: 272000 },
      rate_limits: { primary: { used_percent: 12, window_minutes: 300, resets_at: 1795000000 }, secondary: { used_percent: 30, window_minutes: 10080, resets_at: 1795500000 } } } });
    lines.push({ timestamp: at(s++), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Done with the heron step ${i + 1}.` }] } });
    lines.push({ timestamp: at(s++), type: 'event_msg', payload: { type: 'agent_message', message: `Done with the heron step ${i + 1}.` } });
    lines.push({ timestamp: at(s++), type: 'event_msg', payload: { type: 'task_complete', turn_id: turn, last_agent_message: `Done with the heron step ${i + 1}.` } });
  });
  return lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
}
const ID = '019a0000-0000-7000-8000-00000000c0de';
const PROMPTS = ['Port the heron importer to the new parser', 'Now add tests for the heron importer'];
/** Where Codex files a rollout, compressed or not: `<tree>/2026/11/13/rollout-<time>-<id>.jsonl[.zst]`. */
function place(text, { id = ID, compressed = true, tree = 'sessions', mtime = MTIME } = {}) {
  const dir = path.join(process.env.CODEX_HOME, tree, '2026', '11', '13');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-11-13T09-00-00-${id}.jsonl${compressed ? '.zst' : ''}`);
  fs.writeFileSync(file, compressed ? zlib.zstdCompressSync(Buffer.from(text)) : text);
  fs.utimesSync(file, mtime, mtime); // Codex keeps the plain file's modification time on the compressed one
  return file;
}
/** A JSON value with what tells the two homes apart made equal: the home's path, the rollout's `.zst`, and the folder of
 *  its derived transcript (named by a hash of the rollout's path). */
// The home as JSON spells it: a Windows path's backslashes are escaped there.
const same = (value, dir) => value == null ? null : JSON.parse(JSON.stringify(value).split(JSON.stringify(dir).slice(1, -1)).join('<home>').split('.jsonl.zst').join('.jsonl')
  .replace(/runtime-transcripts([/\\]+)codex([/\\]+)[0-9a-f]{64}/g, 'runtime-transcripts$1codex$2<hash>'));

/** What every surface reads of one session, in the home that holds it. */
function readAll(dir, tree = 'sessions', id = ID) {
  const row = core.sessionMeta(work).sessions.find((r) => r.id === id) ?? null;
  const conversation = core.conversationEvents(id);
  const file = core.findCodexRollout(id);
  return same({
    row: row && { ...row, current: undefined },
    rollout: file,
    sources: core.codexSessionSources().filter((s) => s.id === id),
    conversation: { agent: conversation.agent, events: conversation.events.map((e) => e.update), transcript: conversation.transcriptPath },
    prompts: core.sessionPrompts(work, id).map((p) => ({ text: p.text, ts: p.ts })),
    usage: file && core.codexUsage(file),
    deltas: file && core.codexUsageDeltas(file),
    breakdown: core.codexBreakdown('session', 0, null, path.join(process.env.CODEX_HOME, tree)).buckets,
    search: core.searchConversations(work, 'heron importer').hits.map((h) => ({ session: h.session, prompt: h.prompt, title: h.title })),
    turnOpen: file && core.codexTurnOpen(file),
    lastTurn: file && core.lastTurnMs(file, 'codex'),
    describe: core.describeSession(id),
  }, dir);
}

test('a compressed rollout reads as the same rollout plain: listing, conversation, prompts, usage, search', () => {
  const text = rolloutText(ID, PROMPTS);
  const plainHome = home(); place(text, { compressed: false });
  const plain = readAll(plainHome);
  const zstHome = home(); const zst = place(text);
  const compressed = readAll(zstHome);
  assert.ok(plain.row, 'positive control: the plain rollout lists');
  assert.equal(plain.prompts.length, 2, 'positive control: the plain rollout has its two prompts');
  assert.ok(plain.search.length > 0, 'positive control: search finds the plain rollout');
  assert.equal(core.findCodexRollout(ID), zst);
  assert.deepEqual(compressed, plain);
});

test('an archived compressed rollout lists as an archived plain one does', () => {
  const text = rolloutText(ID, PROMPTS);
  const plainHome = home(); place(text, { compressed: false, tree: 'archived_sessions' });
  const plain = readAll(plainHome, 'archived_sessions');
  const zstHome = home(); place(text, { tree: 'archived_sessions' });
  const compressed = readAll(zstHome, 'archived_sessions');
  assert.equal(plain.sources[0]?.archived, true, 'positive control: the plain one is archived');
  assert.ok(plain.breakdown.length > 0, 'positive control: the archived plain rollout has usage');
  assert.deepEqual(compressed, plain);
});

test('when a rollout is there both plain and compressed, the plain one is read, as Codex reads it', () => {
  // Codex compresses by writing the .zst and then removing the plain file, and a resumed session first writes the plain
  // file back from the .zst, then removes the .zst and appends to the plain one: between the two steps both are there,
  // and the plain one is the newer (codex-rs rollout/src/compression.rs, rust-v0.166.0).
  home();
  place(rolloutText(ID, PROMPTS.slice(0, 1)));
  const plain = place(rolloutText(ID, [...PROMPTS, 'Resume: finish the heron importer']), { compressed: false });
  assert.equal(core.findCodexRollout(ID), plain);
  assert.deepEqual(core.codexSessionSources().filter((s) => s.id === ID).map((s) => s.file), [plain]);
  assert.deepEqual(core.sessionPrompts(work, ID).map((p) => p.text), [...PROMPTS, 'Resume: finish the heron importer']);
  // A lookup that found the compressed one before the plain one came back moves to the plain one.
  home();
  const zst = place(rolloutText(ID, PROMPTS.slice(0, 1)));
  assert.equal(core.findCodexRollout(ID), zst);
  const back = place(rolloutText(ID, PROMPTS), { compressed: false });
  core.forgetCodexSources();
  assert.equal(core.findCodexRollout(ID), back);
});

test('a hook-recorded rollout path that Codex has since compressed is found compressed', () => {
  home();
  const zst = place(rolloutText(ID, PROMPTS));
  core.handleCodexHookPayload({ session_id: ID, cwd: work, hook_event_name: 'SessionStart', transcript_path: zst.slice(0, -'.zst'.length), model: 'gpt-fixture-codex' });
  assert.equal(core.readCodexAgentMeta(ID)?.transcriptPath, zst.slice(0, -'.zst'.length), 'positive control: the hook recorded the plain path');
  assert.equal(core.findCodexRollout(ID), zst);
});

// Every listing reads each rollout's head, and a head read of a damaged compressed rollout grows its prefix reads to the
// whole file before it gives up: 58 MiB at every Docs pane listing for a 36 MiB file (0.13.0 release review, round 3).
test('a compressed rollout that will not decompress is not read again for its head while it is unchanged; a passing read error is not remembered', (t) => {
  home();
  const bad = place('', { id: '019a0000-0000-7000-8000-0000000000cc' });
  fs.writeFileSync(bad, Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), Buffer.alloc(256 * 1024, 7)]));
  let opens = 0;
  const open = fs.openSync, readFile = fs.readFileSync;
  t.mock.method(fs, 'openSync', (f, ...rest) => { if (f === bad) opens++; return open(f, ...rest); });
  assert.equal(core.codexRolloutHead(bad, true), null, 'control: its head cannot be read');
  assert.ok(opens > 0, 'control: the first read opened it');
  opens = 0;
  assert.equal(core.codexRolloutHead(bad, true), null);
  assert.equal(opens, 0, 'unchanged, it is not read again');
  // Rewritten whole, it is read again.
  const good = rolloutText('019a0000-0000-7000-8000-0000000000cc', ['Keep the ibis importer']);
  fs.writeFileSync(bad, zlib.zstdCompressSync(Buffer.from(good), { pledgedSrcSize: Buffer.byteLength(good) }));
  assert.equal(core.codexRolloutHead(bad, true)?.meta?.id, '019a0000-0000-7000-8000-0000000000cc');
  // A whole read that fails once (EMFILE) is not taken for a rollout that will not decompress: doctor's next look reads it.
  const other = place(good, { id: '019a0000-0000-7000-8000-0000000000dd' });
  let fail = true;
  t.mock.method(fs, 'readFileSync', (f, ...rest) => {
    if (f === other && fail) { fail = false; throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' }); }
    return readFile(f, ...rest);
  });
  assert.deepEqual(core.codexUnreadableRollouts().map((u) => [path.basename(u.file), u.reason]), [[path.basename(other), 'EMFILE: too many open files']], 'control: the failing read');
  assert.deepEqual(core.codexUnreadableRollouts(), [], 'read again once the error passed');
});

// A whole read that fails (the doctor's, a turn read's) says nothing of the head: a rollout damaged after its first block
// still has one. And a damaged rollout put back in place with its size and modification time kept is read again
// (0.13.0 release review, round 4).
test('a compressed rollout damaged after its head keeps its head once a whole read of it failed; one restored in place is read again', () => {
  home();
  const id = '019a0000-0000-7000-8000-0000000000ee';
  // Blocks of lines that compress poorly after the head, so the damage lands far past the first block.
  let seed = 1;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
  const filler = Array.from({ length: 60000 }, (_, n) => JSON.stringify({ timestamp: at(100), type: 'event_msg',
    payload: { type: 'fixture', n, r: rnd().toString(36) + rnd().toString(36) } })).join('\n') + '\n';
  const file = place(rolloutText(id, PROMPTS) + filler, { id });
  const whole = fs.readFileSync(file);
  const bad = Buffer.from(whole);
  const from = Math.floor(bad.length * 0.8);
  for (let i = from; i < from + 64; i++) bad[i] ^= 0xff;
  fs.writeFileSync(file, bad);
  fs.utimesSync(file, MTIME, MTIME);
  assert.equal(core.codexRolloutHead(file, true)?.meta?.id, id, 'control: its head decodes');
  assert.ok(core.codexUnreadableRollouts().some((u) => u.file === file), 'control: a whole read of it fails');
  assert.equal(core.codexRolloutHead(file, true)?.meta?.id, id, 'its head is still read after that');
  // Put back as it was: the same inode, size and modification time; only its change time moves.
  const was = fs.statSync(file);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  fs.writeFileSync(file, whole);
  fs.utimesSync(file, MTIME, MTIME);
  const now = fs.statSync(file);
  assert.deepEqual([now.ino, now.size, now.mtimeMs], [was.ino, was.size, was.mtimeMs], 'control: a rewrite in place');
  assert.ok(!core.codexUnreadableRollouts().some((u) => u.file === file), 'restored, it is read again');
});

// The head read compared its reads with the size its stat gave: a rollout cut shorter after that stat was read again and
// again, forever, holding up the listing (0.13.0 release review, round 5). In a child process, so a regression fails here.
test('a compressed rollout cut shorter after its head read\'s stat still gives its head, and the read ends', () => {
  home();
  const id = '019a0000-0000-7000-8000-0000000000ef';
  const file = place(rolloutText(id, PROMPTS), { id });
  const script = `const fs = require('node:fs'); const core = require(${JSON.stringify(path.resolve(__dirname, '../dist'))});
    const file = ${JSON.stringify(file)}, stat = fs.statSync;
    // The stat taken before the file was cut: a megabyte longer than what is read.
    fs.statSync = function (f, ...rest) { const st = stat.call(this, f, ...rest); return f === file ? Object.assign(Object.create(Object.getPrototypeOf(st)), st, { size: st.size + (1 << 20) }) : st; };
    const head = core.codexRolloutHead(file, true);
    process.stdout.write(String(head?.meta?.id));`;
  const r = cp.spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 20_000, env: process.env });
  assert.equal(r.error?.code, undefined, 'the read ends');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, id);
});

// A memo of a rollout that decompressed is keyed on its change time too: replaced in place with its size and modification
// time kept, its new content is read (0.13.0 release review, round 5).
test('a compressed rollout replaced in place with its size and modification time kept is read anew', () => {
  home();
  // Two sessions' rollouts that compress to the same length: their lengths differ by a few bytes, so 64 hold a pair.
  const byLength = new Map();
  for (let i = 0; i < 64; i++) {
    const id = `019a0000-0000-7000-8000-00000000b0${i.toString(16).padStart(2, '0')}`;
    const bytes = zlib.zstdCompressSync(Buffer.from(rolloutText(id, PROMPTS)));
    byLength.set(bytes.length, [...(byLength.get(bytes.length) ?? []), { id, bytes }]);
  }
  const [one, two] = [...byLength.values()].find((same) => same.length > 1) ?? [];
  assert.ok(one && two && two.bytes.length === one.bytes.length, 'control: the replacement is as long');
  const [a, b, next] = [one.id, two.id, two.bytes];
  const file = place(rolloutText(a, PROMPTS), { id: a });
  assert.ok(!core.codexUnreadableRollouts().some((u) => u.file === file), 'control: a whole read decompresses it, and is remembered');
  assert.equal(core.codexRolloutHead(file, true)?.meta?.id, a, 'control: read from the memo');
  const was = fs.statSync(file);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  fs.writeFileSync(file, next);
  fs.utimesSync(file, MTIME, MTIME);
  const now = fs.statSync(file);
  assert.deepEqual([now.ino, now.size, now.mtimeMs], [was.ino, was.size, was.mtimeMs], 'control: a rewrite in place');
  assert.equal(core.codexRolloutHead(file, true)?.meta?.id, b);
});

test('a compressed rollout that will not decompress crashes nothing and is reported with its reason', () => {
  home();
  const good = place(rolloutText('019a0000-0000-7000-8000-0000000000aa', ['Keep the egret importer']), { id: '019a0000-0000-7000-8000-0000000000aa' });
  const garbage = place('', { id: ID }); fs.writeFileSync(garbage, 'not zstd at all\n');
  // Truncated: the frame states its size, and a cut file holds less (node:zlib decodes a cut frame without an error).
  const cutId = '019a0000-0000-7000-8000-0000000000bb';
  // It spans several zstd blocks and loses its last eighth, so its first block, which holds its head, is whole.
  const cutText = rolloutText(cutId, PROMPTS) + Array.from({ length: 200 }, (_, i) => JSON.stringify({ timestamp: at(100 + i), type: 'response_item', payload: { type: 'reasoning', summary: [], encrypted_content: require('node:crypto').randomBytes(3072).toString('base64') } }) + '\n').join('');
  const cut = place('', { id: cutId }); const whole = zlib.zstdCompressSync(Buffer.from(cutText), { pledgedSrcSize: Buffer.byteLength(cutText) });
  fs.writeFileSync(cut, whole.subarray(0, whole.length - (whole.length >> 3)));
  // A session OAK captured lists from its store, as one whose rollout is gone does.
  core.handleCodexHookPayload({ session_id: ID, cwd: work, hook_event_name: 'UserPromptSubmit', transcript_path: garbage.slice(0, -4), prompt: 'Port the heron importer', turn_id: 'turn-1', model: 'gpt-fixture-codex' });
  const rows = core.sessionMeta(work).sessions;
  assert.ok(rows.find((r) => r.id === '019a0000-0000-7000-8000-0000000000aa'), 'positive control: a good compressed rollout still lists');
  const row = rows.find((r) => r.id === ID);
  assert.ok(row, 'the captured session still lists');
  assert.equal(row.agent, 'codex');
  assert.equal(core.findCodexRollout(ID), garbage);
  assert.equal(core.conversationEvents(ID).events.length, 0);
  // Where OAK reports what it cannot read: the session's integrity report, and doctor's list of rollouts.
  const issue = core.captureIntegrity(ID).issues.find((i) => i.code === 'codex-rollout-unreadable');
  assert.ok(issue, 'the integrity report names the unreadable rollout');
  assert.match(issue.message, /could not be read/);
  const unreadable = core.codexUnreadableRollouts().map((u) => ({ file: u.file, reason: u.reason }));
  assert.deepEqual(unreadable.map((u) => u.file).sort(), [cut, garbage].sort());
  assert.match(unreadable.find((u) => u.file === cut).reason, /truncated/);
  assert.match(unreadable.find((u) => u.file === garbage).reason, /zstd/);
  assert.ok(!unreadable.some((u) => u.file === good));
  // A cut rollout reads as far as it decodes, as a plain one with a torn tail does: it lists with its asks, and its
  // integrity report says why the rest cannot be read. The garbage one has nothing to read (doctor names it, above).
  assert.ok(rows.find((r) => r.id === cutId), 'the truncated rollout lists');
  assert.deepEqual(core.sessionPrompts(work, cutId).map((p) => p.text), PROMPTS);
  assert.match(core.captureIntegrity(cutId).issues.find((i) => i.code === 'codex-rollout-unreadable')?.message ?? '', /truncated/);
  const check = core.diagnose({ cwd: work }).find((c) => c.id === 'codex-rollouts');
  assert.equal(check?.level, 'warn', 'doctor names them');
  assert.match(check.detail, /^2 compressed rollouts could not be read/);
  // Negative control: with only readable compressed rollouts, doctor has nothing to say about them.
  home();
  place(rolloutText(ID, PROMPTS));
  assert.deepEqual(core.codexUnreadableRollouts(), []);
  assert.equal(core.diagnose({ cwd: work }).find((c) => c.id === 'codex-rollouts'), undefined);
});

test('a compressed rollout\'s head is decoded from the start of the file, not the whole file', () => {
  home();
  // Large, and not very compressible: each turn carries 3 KB of random reasoning, as Codex's encrypted reasoning does.
  const lines = rolloutText(ID, PROMPTS).trim().split('\n');
  for (let i = 0; i < 400; i++) lines.push(JSON.stringify({ timestamp: at(100 + i), type: 'response_item', payload: { type: 'reasoning', summary: [], encrypted_content: require('node:crypto').randomBytes(3072).toString('base64') } }));
  const text = lines.join('\n') + '\n';
  const plainFile = place(text, { compressed: false });
  const plainHead = core.codexRolloutHead(plainFile);
  fs.rmSync(plainFile);
  const zst = place(text);
  assert.ok(fs.statSync(zst).size > 256 * 1024, 'positive control: the compressed file is larger than the first prefix read');
  const DIST = require.resolve('../dist');
  const code = `const z=require('zlib'),orig=z.zstdDecompressSync;let most=0;z.zstdDecompressSync=function(b,o){const out=orig.call(this,b,o);most=Math.max(most,out.length);return out;};
const core=require(${JSON.stringify(DIST)});process.stdout.write(JSON.stringify({head:core.codexRolloutHead(${JSON.stringify(zst)}),most}));`;
  const r = cp.spawnSync(process.execPath, ['-e', code], { env: process.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.head, plainHead);
  assert.equal(out.head.whole, false);
  assert.ok(out.most > 0 && out.most < Buffer.byteLength(text) / 4, `decoded ${out.most} of ${Buffer.byteLength(text)} bytes for the head`);
});

test('a Node with no zstd crashes nothing, says why, and reads a conversation another process derived', () => {
  home();
  const zst = place(rolloutText(ID, PROMPTS));
  const derived = core.conversationEvents(ID).events.length; // derived here, where zstd is there
  assert.ok(derived > 0, 'positive control: the conversation reads where zstd is there');
  const DIST = require.resolve('../dist');
  const code = `const z=require('zlib');delete z.zstdDecompressSync;const core=require(${JSON.stringify(DIST)});
const rows=core.sessionMeta(${JSON.stringify(work)}).sessions.length;
process.stdout.write(JSON.stringify({rows,events:core.conversationEvents(${JSON.stringify(ID)}).events.length,unreadable:core.codexUnreadableRollouts(),
  check:core.diagnose({cwd:${JSON.stringify(work)}}).find(c=>c.id==='codex-rollouts')}));`;
  const r = cp.spawnSync(process.execPath, ['-e', code], { env: process.env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.events, derived, 'the derived transcript another process wrote is read without decompressing');
  assert.deepEqual(out.unreadable.map((u) => u.file), [zst]);
  assert.match(out.unreadable[0].reason, /cannot decompress zstd \(Node 22\.15 or later can\)/);
  assert.equal(out.check.fix, 'Run OAK on Node 22.15 or later.');
});

test('`oak sessions --json` lists a compressed rollout as it lists the same rollout plain (the local index)', () => {
  const text = rolloutText(ID, PROMPTS);
  const listing = (dir) => {
    const r = cp.spawnSync(process.execPath, [CLI, 'sessions', '--json', '--root', work], { cwd: work, encoding: 'utf8', env: { ...process.env } });
    assert.equal(r.status, 0, r.stderr);
    const row = JSON.parse(r.stdout).sessions.find((x) => x.id === ID);
    return same(row && { ...row, current: undefined }, dir);
  };
  const plainHome = home(); place(text, { compressed: false });
  const plain = [listing(plainHome), listing(plainHome)]; // cold, then from the index
  const zstHome = home(); place(text);
  const compressed = [listing(zstHome), listing(zstHome)];
  assert.ok(plain[0], 'positive control: the plain rollout lists');
  assert.deepEqual(plain[1], plain[0]);
  assert.deepEqual(compressed, plain);
});

test('node:zlib loads only when a compressed rollout is read: a plain capture hook never loads it (0.13.0 review)', () => {
  // The capture hook runs on every edit; loading zlib's bindings there cost every edit time for rollouts it never reads.
  const dir = home();
  const watch = path.join(dir, 'watch-zlib.cjs');
  fs.writeFileSync(watch, "const M = require('module'), load = M._load; M._load = function (r, ...a) { if (r === 'zlib' || r === 'node:zlib') process.stderr.write('ZLIB-LOADED\\n'); return load.call(this, r, ...a); };\n");
  const file = path.join(work, 'plain-edit.ts');
  fs.writeFileSync(file, 'const value = false;\n');
  const env = { ...process.env, OAK_NO_BACKGROUND: '1' };
  const payload = { session_id: 'zlib-capture', cwd: work, hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_use_id: 'zlib-1', tool_input: { file_path: file, old_string: 'false', new_string: 'true' } };
  const hook = cp.spawnSync(process.execPath, ['--require', watch, CLI, 'capture'], { input: JSON.stringify(payload), encoding: 'utf8', env, timeout: 60000 });
  assert.equal(hook.status, 0, hook.stderr);
  assert.ok(!hook.stderr.includes('ZLIB-LOADED'), 'a plain edit loads no zlib');
  // Positive control: reading a compressed rollout loads it.
  place(rolloutText(ID, PROMPTS));
  const read = cp.spawnSync(process.execPath, ['--require', watch, '-e', `const c = require(${JSON.stringify(path.resolve(__dirname, '../dist'))}); process.stdout.write(String(c.conversationEvents(${JSON.stringify(ID)}).events.length))`],
    { encoding: 'utf8', env, timeout: 60000 });
  assert.equal(read.status, 0, read.stderr);
  assert.ok(Number(read.stdout) > 0, `the compressed rollout was read: ${read.stdout}`);
  assert.ok(read.stderr.includes('ZLIB-LOADED'), 'reading a compressed rollout loads zlib');
});
