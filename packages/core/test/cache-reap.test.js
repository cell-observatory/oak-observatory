/* A session's derived caches go with the session. `oak clean` removes those of a session with neither a folder in the
 * store nor a conversation on this machine (Claude Code's retention deleted its transcript, or Codex's rollout went), and
 * keeps them while the conversation is there in any form OAK reads one. `oak uninstall --all --purge-store` removes every
 * session's. Synthetic sessions only, in private homes. */
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

const core = require('../dist');
const CLI = path.resolve(__dirname, '../../cli/dist/index.js');
const FACTS_V = require('../dist/derived-transcript').TRANSCRIPT_FACTS_VERSION;
const ASKS_V = require('../dist/asks').ASKS_CACHE_VERSION;

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-cache-reap-'));
after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));

let homes = 0;
/** A fresh home for OAK, Claude Code and Codex, and a workspace in it. */
function home() {
  const dir = path.join(base, `home-${++homes}`);
  const work = path.join(dir, 'work');
  fs.mkdirSync(work, { recursive: true });
  Object.assign(process.env, { HOME: dir, USERPROFILE: dir, CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), CODEX_HOME: path.join(dir, 'codex') });
  core.clearFsCache();
  core.forgetCodexSources();
  return { dir, work: fs.realpathSync(work), root: core.rootDir() };
}

function oak(work, ...args) {
  return cp.execFileSync(process.execPath, [CLI, ...args], { cwd: work, env: process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
const clean = (work) => JSON.parse(oak(work, 'clean', '--json'));

const T = (s) => new Date(Date.parse('2026-11-20T09:00:00Z') + s * 1000).toISOString();
/** A Claude Code transcript of one ask and its answer, filed where Claude Code files it for `cwd`. */
function claudeTranscript(id, cwd, ask, folder = core.projectDir(cwd)) {
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${id}.jsonl`);
  const lines = [
    { type: 'user', sessionId: id, cwd, uuid: `${id}-u`, timestamp: T(0), message: { role: 'user', content: ask } },
    { type: 'assistant', sessionId: id, cwd, uuid: `${id}-a`, parentUuid: `${id}-u`, timestamp: T(1), message: { id: `msg-${id}`, role: 'assistant', model: 'claude-fixture', content: [{ type: 'text', text: `Done: ${ask}.` }], usage: { input_tokens: 10, output_tokens: 5 } } },
  ];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}
/** A Codex rollout, plain or compressed as Codex compresses one idle for 7 days, under `tree`. */
function codexRollout(id, cwd, ask, { compressed = false, tree = 'sessions', name } = {}) {
  const dir = tree === 'sessions' ? path.join(process.env.CODEX_HOME, tree, '2026', '11', '13') : path.join(process.env.CODEX_HOME, tree);
  fs.mkdirSync(dir, { recursive: true });
  const text = [
    { timestamp: T(0), type: 'session_meta', payload: { id, timestamp: T(0), cwd, originator: 'codex_cli_rs', cli_version: '0.166.0', model_provider: 'openai' } },
    { timestamp: T(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: ask }] } },
    { timestamp: T(2), type: 'event_msg', payload: { type: 'user_message', message: ask, images: [] } },
    { timestamp: T(3), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Done: ${ask}.` }] } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n';
  const file = path.join(dir, `${name ?? `rollout-2026-11-13T09-00-00-${id}`}.jsonl${compressed ? '.zst' : ''}`);
  fs.writeFileSync(file, compressed ? zlib.zstdCompressSync(Buffer.from(text)) : text);
  return file;
}

const cacheDir = (root, id) => path.join(root, 'changemap-cache', id);
const sidecar = (root, id) => path.join(root, 'session-meta', `${id}.json`);
const searchIndex = (root, id) => path.join(cacheDir(root, id), 'search-index-v5.json');
const ls = (dir) => { try { return fs.readdirSync(dir).sort(); } catch { return null; } };

/** Every kind of derived file a session's cache folder holds, written as OAK names them, and its sidecar: the rule is one
 *  for the folder, never one per cache. Returns the names planted. */
function plantCaches(root, id) {
  const dir = cacheDir(root, id);
  fs.mkdirSync(dir, { recursive: true });
  // This build's own versions, read off the product: an older one's `oak clean` already takes as superseded.
  const names = ['search-index-v5.json', '0123456789abcdef.json', `transcript-facts-v${FACTS_V}-${'a'.repeat(64)}.json`, `asks-v${ASKS_V}.json`,
    `prompts-v${core.PROMPTS_CACHE_VERSION}-0123456789abcdef-v${core.DERIVED_VERSION}.json`, 'conversation.json', 'placements.json',
    `deltas-v${core.STORE_VERSION.deltas}.json`, `units-pending-v${core.DERIVED_VERSION}.json`];
  for (const n of names) fs.writeFileSync(path.join(dir, n), JSON.stringify({ stamp: `${core.MAP_CACHE_VERSION}|live`, synthetic: id }));
  fs.mkdirSync(path.dirname(sidecar(root, id)), { recursive: true });
  fs.writeFileSync(sidecar(root, id), JSON.stringify({ stamp: 'x', parts: { prompt: 'synthetic' } }));
  return names;
}
const hasCaches = (root, id) => fs.existsSync(cacheDir(root, id)) && ls(cacheDir(root, id)).some((n) => n !== 'comments.json') && fs.existsSync(sidecar(root, id));
const noCaches = (root, id) => !(ls(cacheDir(root, id)) ?? []).some((n) => n !== 'comments.json') && !fs.existsSync(sidecar(root, id));

const CLAUDE_A = '7f3e0000-0000-4000-8000-0000000000a1';
const CLAUDE_B = '7f3e0000-0000-4000-8000-0000000000b2';
const CODEX_P = '019a0000-0000-7000-8000-0000000000c3';
const CODEX_Z = '019a0000-0000-7000-8000-0000000000d4';

test('oak clean removes the caches of a Claude session whose transcript retention deleted, and keeps them while it is there', () => {
  const { work, root } = home();
  const a = claudeTranscript(CLAUDE_A, work, 'Port the heron importer');
  const b = claudeTranscript(CLAUDE_B, work, 'Add heron tests');
  // The caches the product makes of a session OAK only read: conversation search's index and the title sidecar.
  core.searchConversations(work, 'heron');
  for (const id of [CLAUDE_A, CLAUDE_B]) {
    assert.ok(fs.existsSync(searchIndex(root, id)), `positive control: search indexed ${id}, which it reads from its transcript alone`);
    assert.ok(fs.existsSync(sidecar(root, id)), `positive control: the title sidecar of ${id} is written`);
    assert.ok(!fs.existsSync(path.join(root, id)), `${id} has no folder in the store`);
  }
  const planted = plantCaches(root, CLAUDE_A);
  // What a person wrote, kept among the caches until 0.11.0: no cache, and oak sync's to put back.
  fs.writeFileSync(path.join(cacheDir(root, CLAUDE_A), 'comments.json'), JSON.stringify({ version: 1, comments: [] }));

  let out = clean(work);
  assert.ok(hasCaches(root, CLAUDE_A) && hasCaches(root, CLAUDE_B), 'a session whose transcript is here keeps its caches');
  assert.deepEqual(ls(cacheDir(root, CLAUDE_A)), [...new Set([...planted, 'comments.json'])].sort(), 'every one of them');

  fs.rmSync(a); // Claude Code's retention
  // A scoped clean names one session's store: the machine-wide sweeps are not its to run.
  fs.mkdirSync(path.join(root, 'scopedSess'), { recursive: true });
  fs.writeFileSync(path.join(root, 'scopedSess', 'log.jsonl'), '');
  oak(work, 'clean', '--session', 'scopedSess', '--json');
  assert.ok(hasCaches(root, CLAUDE_A), 'a scoped clean leaves a gone session\'s caches');

  out = clean(work);
  assert.ok(noCaches(root, CLAUDE_A), `the gone session's caches are removed: ${ls(cacheDir(root, CLAUDE_A))}`);
  assert.deepEqual(ls(cacheDir(root, CLAUDE_A)), ['comments.json'], 'the comments a person wrote stay');
  assert.equal(out.goneSessions, 1, 'counted as one gone session');
  assert.ok(hasCaches(root, CLAUDE_B), 'the session still here keeps its caches');
  assert.ok(fs.existsSync(b), 'and its transcript is untouched');
  // Nothing comes back: the next clean finds nothing more to do.
  assert.equal(clean(work).goneSessions, 0);
});

test('oak clean removes the caches of a Codex session whose rollout went, plain or compressed, and keeps them while it is there', () => {
  const { work, root } = home();
  const plain = codexRollout(CODEX_P, work, 'Port the heron importer');
  const packed = codexRollout(CODEX_Z, work, 'Add heron tests', { compressed: true });
  core.searchConversations(work, 'heron');
  for (const id of [CODEX_P, CODEX_Z]) {
    assert.ok(fs.existsSync(searchIndex(root, id)), `positive control: search indexed the Codex session ${id} from its rollout`);
    plantCaches(root, id);
  }
  // Each rollout's derived transcript, named for the rollout's path: a cache too, kept by its path rather than its id.
  const derived = (file) => path.join(root, 'runtime-transcripts', 'codex', crypto.createHash('sha256').update(path.resolve(file)).digest('hex'));
  assert.ok(fs.existsSync(derived(plain)) && fs.existsSync(derived(packed)), 'positive control: search read both through their derived transcripts');
  clean(work);
  assert.ok(hasCaches(root, CODEX_P), 'a plain rollout keeps its session\'s caches');
  assert.ok(hasCaches(root, CODEX_Z), 'a compressed rollout keeps its session\'s caches');
  assert.ok(fs.existsSync(derived(plain)) && fs.existsSync(derived(packed)), 'and their derived transcripts');

  fs.rmSync(plain);
  let out = clean(work);
  assert.ok(noCaches(root, CODEX_P), 'the plain rollout went: its session\'s caches go');
  assert.ok(!fs.existsSync(derived(plain)), 'and its derived transcript');
  assert.ok(hasCaches(root, CODEX_Z) && fs.existsSync(derived(packed)), 'the compressed one is still there, and keeps both');
  assert.equal(out.goneSessions, 1);

  // A cursor is read only as far as its head: one whose rollout path lies past it (a first prompt of 64 KB or more) is
  // not taken for gone, and waits for the 30 idle days.
  const longDir = path.join(root, 'runtime-transcripts', 'codex', 'f'.repeat(64));
  fs.mkdirSync(longDir, { recursive: true });
  fs.writeFileSync(path.join(longDir, 'cursor.json'), JSON.stringify({ userCopies: [], title: '', firstPrompt: 'p'.repeat(70000), version: 1, source: path.join(work, 'no-such-rollout.jsonl') }));
  fs.writeFileSync(path.join(longDir, 'events.jsonl'), '');

  fs.rmSync(packed);
  out = clean(work);
  assert.ok(noCaches(root, CODEX_Z), 'the compressed rollout went: its session\'s caches go');
  assert.ok(!fs.existsSync(derived(packed)), 'and its derived transcript');
  assert.ok(fs.existsSync(longDir), 'a cursor whose rollout path is past its head is left to the age rule');
  assert.equal(out.goneSessions, 1);
});

test('oak clean keeps the caches of a session whose conversation is here in any form OAK reads one', () => {
  const { dir, work, root } = home();
  const other = path.join(dir, 'other-work');
  fs.mkdirSync(other, { recursive: true });
  const forms = {
    // A transcript in another workspace's project folder.
    '7f3e0000-0000-4000-8000-000000000f01': () => claudeTranscript('7f3e0000-0000-4000-8000-000000000f01', other, 'elsewhere'),
    // A copy oak sync landed from another machine (its recorded folder is that machine's, not one here): the listings
    // leave it out as a mirrored copy, and its caches still belong to a session on this machine.
    '7f3e0000-0000-4000-8000-000000000f02': () => claudeTranscript('7f3e0000-0000-4000-8000-000000000f02', '/synthetic-remote/home/proj', 'copied',
      path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', '-synthetic-remote-home-proj')),
    // A bridge pointer: the conversation lives on Claude Code's bridge.
    '7f3e0000-0000-4000-8000-000000000f03': () => {
      const folder = core.projectDir(work);
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, '7f3e0000-0000-4000-8000-000000000f03.jsonl'), JSON.stringify({ type: 'bridge-session', sessionId: '7f3e0000-0000-4000-8000-000000000f03', bridgeSessionId: 'bridge-synthetic', lastSequenceNum: 3 }) + '\n');
    },
    // The session's own folder of subagent transcripts, which OAK keys by the session's id.
    '7f3e0000-0000-4000-8000-000000000f04': () => {
      const sub = path.join(core.projectDir(work), '7f3e0000-0000-4000-8000-000000000f04', 'subagents');
      fs.mkdirSync(sub, { recursive: true });
      fs.writeFileSync(path.join(sub, 'agent-0f04.jsonl'), JSON.stringify({ type: 'user', isSidechain: true, message: { role: 'user', content: 'sub' } }) + '\n');
    },
    '019a0000-0000-7000-8000-000000000f05': () => codexRollout('019a0000-0000-7000-8000-000000000f05', work, 'plain'),
    '019a0000-0000-7000-8000-000000000f06': () => codexRollout('019a0000-0000-7000-8000-000000000f06', work, 'packed', { compressed: true }),
    '019a0000-0000-7000-8000-000000000f07': () => codexRollout('019a0000-0000-7000-8000-000000000f07', work, 'archived', { tree: 'archived_sessions' }),
    '019a0000-0000-7000-8000-000000000f08': () => codexRollout('019a0000-0000-7000-8000-000000000f08', work, 'archived packed', { tree: 'archived_sessions', compressed: true }),
    // A rollout whose name does not carry its id: only its head says whose it is.
    '019a0000-0000-7000-8000-000000000f09': () => codexRollout('019a0000-0000-7000-8000-000000000f09', work, 'renamed', { name: 'rollout-renamed-by-hand' }),
  };
  for (const [id, make] of Object.entries(forms)) {
    make();
    plantCaches(root, id);
  }
  // The negative beside them, so a pass that removed nothing cannot pass this test.
  const GONE = '7f3e0000-0000-4000-8000-000000000f00';
  plantCaches(root, GONE);
  const out = clean(work);
  for (const id of Object.keys(forms)) assert.ok(hasCaches(root, id), `the caches of ${id} are kept`);
  assert.ok(noCaches(root, GONE), 'the caches of the session with no conversation here go');
  assert.equal(out.goneSessions, 1);
});

test('oak clean leaves the caches of a session with a folder in the store: dropping one is removeSession\'s job', () => {
  const { work, root } = home();
  const S = '7f3e0000-0000-4000-8000-0000000000e5';
  const file = path.join(work, 'heron.py');
  fs.writeFileSync(file, 'a\n');
  core.ensureStore(S);
  core.appendLog(S, { ts: 1000, tool: 'Edit', file, beforeBlob: core.writeBlob(S, Buffer.from('a\n')), afterBlob: core.writeBlob(S, Buffer.from('b\n')), status: 'pending' });
  plantCaches(root, S); // no transcript anywhere: a driven session, or one whose transcript retention took
  const GONE = '7f3e0000-0000-4000-8000-0000000000e6';
  plantCaches(root, GONE);
  const out = clean(work);
  assert.ok(hasCaches(root, S), 'a session with a store folder keeps its caches');
  assert.ok(fs.existsSync(core.logPath(S)), 'and its store');
  assert.ok(noCaches(root, GONE), 'positive control: the same pass removed a gone session\'s');
  assert.equal(out.goneSessions, 1);
});

test('oak uninstall --all --purge-store removes every session\'s derived caches, of sessions with no store folder too, and no conversation', () => {
  const { work, root } = home();
  const t = claudeTranscript(CLAUDE_A, work, 'Port the heron importer');
  const r = codexRollout(CODEX_Z, work, 'Add heron tests', { compressed: true });
  core.searchConversations(work, 'heron');
  core.sessionUsage(work, CLAUDE_A);
  assert.ok(fs.existsSync(searchIndex(root, CLAUDE_A)) && fs.existsSync(searchIndex(root, CODEX_Z)), 'positive control: caches of sessions OAK only read');
  // …and the caches a transcript has by its path, not by a session's id: its usage cursor, its provenance sidecar, and
  // a Codex rollout's derived transcript.
  const byPath = ['usage-cursors', path.join('session-meta', 'provenance'), path.join('runtime-transcripts', 'codex')];
  for (const d of byPath) assert.ok(ls(path.join(root, d))?.length, `positive control: ${d} holds a cache`);
  const S = '7f3e0000-0000-4000-8000-0000000000e7';
  const file = path.join(work, 'heron.py');
  fs.writeFileSync(file, 'a\n');
  core.ensureStore(S);
  core.appendLog(S, { ts: 1000, tool: 'Edit', file, beforeBlob: core.writeBlob(S, Buffer.from('a\n')), afterBlob: core.writeBlob(S, Buffer.from('b\n')), status: 'pending' });
  const GONE = '7f3e0000-0000-4000-8000-0000000000e8';
  for (const id of [CLAUDE_A, CODEX_Z, S, GONE]) plantCaches(root, id);
  fs.writeFileSync(path.join(cacheDir(root, GONE), 'comments.json'), JSON.stringify({ version: 1, comments: [] }));
  const before = { t: fs.readFileSync(t), r: fs.readFileSync(r) };

  const said = oak(work, 'uninstall', '--all', '--purge-store');
  assert.match(said, /purged the tracelets \(1 session\(s\)\)/);
  assert.ok(!fs.existsSync(path.join(root, S)), 'the store session is removed');
  for (const id of [CLAUDE_A, CODEX_Z, S, GONE]) assert.ok(noCaches(root, id), `no derived cache of ${id} is left: ${ls(cacheDir(root, id))}`);
  assert.deepEqual(ls(cacheDir(root, GONE)), ['comments.json'], 'the comments a person wrote stay');
  assert.deepEqual(ls(path.join(root, 'session-meta'))?.filter((n) => n.endsWith('.json')) ?? [], [], 'no session sidecar is left');
  for (const d of byPath) assert.deepEqual(ls(path.join(root, d)) ?? [], [], `nothing is left in ${d}`);
  assert.deepEqual({ t: fs.readFileSync(t), r: fs.readFileSync(r) }, before, 'the transcript and the rollout are untouched');
});
