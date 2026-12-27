// The session docs pane's core: which markdown files a session wrote (from the index), when an opener may open the pane,
// what the pane does when focus moves, the lock that keeps one pane per tab, and how a selected path is resolved.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const core = require('../dist');
const { indexFixture, ask, reply } = require('./fixtures/index-fixture.cjs');

const skip = !core.indexRuntime().ok && `no node:sqlite with FTS5 in ${process.version}`;
// The docs pane itself runs on Linux and macOS only (herdr plugin entries; kickDocsOpen returns on Windows): its locks are
// named after herdr tab ids, which hold a colon, and its paths are POSIX ones.
const POSIX = { skip: process.platform === 'win32' && 'the session docs pane is Linux and macOS only' };
const SESSION = '0d0c0000-0000-4000-8000-000000000001';

function caughtUp() {
  const ix = core.useIndex({ budgetMs: Infinity, inlineBytes: Infinity });
  assert.ok(ix.ok, ix.reason);
  return ix;
}

/** A file in the fixture's work folder, written now, with a fixed mtime so nothing depends on the clock. */
function put(f, rel, body = '# doc\n') {
  const file = path.join(f.work, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
}

/** A Claude tool call and its result in a transcript. */
const call = (id, name, input, s) => reply(`m-${id}`, [{ type: 'tool_use', id, name, input }], s);
const result = (id, isError, s) => ({ type: 'user', timestamp: `2026-10-01T11:00:${String(s).padStart(2, '0')}.000Z`, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: isError ? 'failed' : 'ok', ...(isError ? { is_error: true } : {}) }] } });

test('session docs: warm discovery replays only appended events and revalidates citations', { skip }, t => {
  const f = indexFixture(t, core);
  const first = put(f, 'first.md'), second = put(f, 'second.md'), late = path.join(f.work, 'late.md');
  const records = [ask('Inspect synthetic files', 0), ...Array.from({ length: 30 }, (_, i) =>
    reply(`long-${i}`, [{ type: 'text', text: 'Synthetic explanatory text. '.repeat(500) }], i + 1)),
    reply('links', [{ type: 'text', text: 'Long line '.repeat(2000) + '[first](first.md) and [later](late.md)' }], 32)];
  const transcript = f.claude(SESSION, f.work, records);
  caughtUp().close();
  const conversation = require('../dist/conversation'), read = conversation.conversationEvents;
  let events = [], bytes = 0;
  t.mock.method(conversation, 'conversationEvents', (...args) => {
    const r = read(...args); events.push(...r.events);
    bytes += r.events.reduce((n, e) => n + (e.update.content?.text?.length ?? 0), 0); return r;
  });
  const list = () => { const r = core.listSessionDocs(SESSION); assert.ok(r.ok, r.reason); return r.files; };
  const initial = list(); assert.deepEqual(initial.map(d => d.file), [first]); assert.ok(bytes > 400000);
  events = []; bytes = 0;
  assert.deepEqual(list(), initial); assert.equal(events.length, 0, 'unchanged history emits no events');
  fs.appendFileSync(transcript, f.lines([reply('new-link', [{ type: 'text', text: '[second](second.md)' }], 33)]));
  assert.deepEqual(list().map(d => d.file), [second, first]);
  assert.ok(bytes < 100, `a tiny append replayed ${bytes} characters`);
  assert.equal(events.filter(e => e.update.sessionUpdate === 'agent_message_chunk').length, 1);
  put(f, 'late.md'); events = []; bytes = 0;
  assert.deepEqual(list().map(d => d.file), [second, first, late]); assert.equal(events.length, 0);
  fs.unlinkSync(first); assert.deepEqual(list().map(d => d.file), [second, late]);
  // A rewritten and then truncated source must replace its evidence, including old citations.
  fs.writeFileSync(transcript, f.lines([ask('Replacement', 0), reply('replacement', [{ type: 'text', text: '[second](second.md)' }], 1)]));
  assert.deepEqual(list().map(d => d.file), [second]);
  fs.truncateSync(transcript, 0); assert.deepEqual(list(), []);
});

// A cited path is a short piece of a long message; V8 keeps the whole message alive for it unless the piece is copied.
test('session docs: the evidence cache keeps the cited paths, not the long messages they were read from', { skip }, t => {
  require('node:v8').setFlagsFromString('--expose-gc');
  const gc = require('node:vm').runInNewContext('gc');
  const { clearFsCache } = require('../dist/fscache');
  const f = indexFixture(t, core);
  const sessions = Array.from({ length: 4 }, (_, i) => `0d0c0000-0000-4000-8000-00000000e0${String(i).padStart(2, '0')}`);
  for (const [i, session] of sessions.entries()) {
    f.claude(session, f.work, [ask('Inspect synthetic documents', 0), ...Array.from({ length: 4 }, (_, j) => {
      put(f, `document-${i}-${j}-with-long-name.md`);
      return reply(`m-${j}`, [{ type: 'text', text: `${'Synthetic explanatory text. '.repeat(38000)} See [it](document-${i}-${j}-with-long-name.md).` }], j + 1);
    })]);
  }
  caughtUp().close();
  const heap = () => { clearFsCache(); for (let i = 0; i < 4; i++) gc(); return process.memoryUsage().heapUsed; };
  const before = heap();
  for (const session of sessions) { const r = core.listSessionDocs(session); assert.ok(r.ok, r.reason); assert.equal(r.files.length, 4); }
  // About 16 MiB of messages were read; the 16 paths kept are a few hundred bytes.
  const kept = (heap() - before) / 1048576;
  assert.ok(kept < 4, `the cache keeps ${kept.toFixed(1)} MiB after reading 4 sessions of 4 MiB each`);
});

// An idle Docs pane lists its session every few seconds: a catch-up walks every source, so it runs when the session changed.
test('session docs: a listing that may catch up does so when its session changed, not on every unchanged poll', { skip }, t => {
  const f = indexFixture(t, core);
  const first = put(f, 'first.md'), second = put(f, 'second.md');
  const transcript = f.claude(SESSION, f.work, [ask('Inspect synthetic files', 0), reply('links', [{ type: 'text', text: '[first](first.md)' }], 1)]);
  caughtUp().close();
  const api = require('../dist/index/api'), use = api.useIndex;
  let catchUps = 0;
  t.mock.method(api, 'useIndex', (...args) => { catchUps++; return use(...args); });
  const list = () => { const r = core.listSessionDocs(SESSION, { catchUp: true, budgetMs: 5000 }); assert.ok(r.ok, r.reason); return r.files.map(d => d.file); };
  assert.deepEqual(list(), [first]);
  const settled = catchUps;
  assert.deepEqual(list(), [first]);
  assert.deepEqual(list(), [first]);
  assert.equal(catchUps, settled, 'an unchanged session lists without catching up');
  fs.appendFileSync(transcript, f.lines([reply('new-link', [{ type: 'text', text: '[second](second.md)' }], 2)]));
  assert.deepEqual(list(), [second, first]);
  assert.equal(catchUps, settled + 1, 'a changed session catches up once');
  assert.deepEqual(list(), [second, first]);
  assert.equal(catchUps, settled + 1, 'and then lists without catching up again');
});

// The rule compares times: the clock stepped back (a VM resumed, NTP corrected it) must not hold a listing's catch-ups
// off for the length of the step, nor make the session's newly written files look older than the last catch-up.
for (const back of [0, 3600e3]) test(`session docs: a file the session writes after the clock steps back ${back ? 'an hour' : '(control: no step)'} is listed at the next poll`, { skip }, t => {
  const f = indexFixture(t, core);
  const first = put(f, 'first.md');
  f.claude(SESSION, f.work, [ask('Inspect synthetic files', 0), reply('links', [{ type: 'text', text: '[first](first.md)' }], 1)]);
  const list = () => { const r = core.listSessionDocs(SESSION, { catchUp: true, budgetMs: 5000 }); assert.ok(r.ok, r.reason); return r.files.map(d => d.file); };
  assert.deepEqual(list(), [first]);
  const real = Date.now;
  t.mock.method(Date, 'now', () => real() - back);
  const wrote = put(f, 'wrote.md'), at = new Date(Date.now());
  fs.utimesSync(wrote, at, at);
  core.ensureStore(SESSION);
  core.appendLog(SESSION, { ts: Date.now(), tool: 'Write', file: wrote, beforeBlob: null, afterBlob: core.writeBlob(SESSION, Buffer.from('# doc\n')), status: 'pending' });
  fs.utimesSync(core.logPath(SESSION), at, at);
  assert.ok(list().includes(wrote), 'the captured write is listed');
});

test('session docs: unchanged polls settle after a backward clock step, and older-dated writes still catch up', { skip }, t => {
  const f = indexFixture(t, core);
  const first = put(f, 'first.md');
  const transcript = f.claude(SESSION, f.work, [ask('Inspect synthetic files', 0), reply('links', [{ type: 'text', text: '[first](first.md)' }], 1)]);
  const api = require('../dist/index/api'), use = api.useIndex;
  let catchUps = 0;
  t.mock.method(api, 'useIndex', (...args) => { catchUps++; return use(...args); });
  const list = () => { const r = core.listSessionDocs(SESSION, { catchUp: true, budgetMs: 5000 }); assert.ok(r.ok, r.reason); return r; };
  assert.deepEqual(list().files.map(d => d.file), [first]);
  const real = Date.now;
  t.mock.method(Date, 'now', () => real() - 3600e3);
  list();
  const settled = catchUps;
  for (let i = 0; i < 5; i++) {
    const r = list();
    assert.deepEqual(r.files.map(d => d.file), [first]);
    assert.equal(catchUps, settled, 'unchanged polls do not catch up for the length of the clock step');
    assert.equal(r.indexBehind, false, 'the completed catch-up stays current on the stepped-back clock');
  }
  for (const name of ['second.md', 'third.md']) {
    const file = put(f, name), at = new Date(Date.now());
    core.ensureStore(SESSION);
    core.appendLog(SESSION, { ts: Date.now(), tool: 'Write', file, beforeBlob: null, afterBlob: core.writeBlob(SESSION, Buffer.from('# doc\n')), status: 'pending' });
    fs.utimesSync(core.logPath(SESSION), at, at);
    assert.ok(fs.statSync(core.logPath(SESSION)).mtimeMs < fs.statSync(transcript).mtimeMs,
      'the unchanged transcript remains the newest source: its maximum mtime cannot identify this write');
    const before = catchUps;
    assert.ok(list().files.some(d => d.file === file), 'a write on the older clock is listed at the next poll');
    assert.equal(catchUps, before + 1);
    assert.equal(list().indexBehind, false);
    assert.equal(catchUps, before + 1, 'the new write settles too');
  }
});

test('session docs: periodic catch-up finds an arriving record after a backward clock step with unchanged session sources', { skip }, t => {
  const f = indexFixture(t, core);
  const first = put(f, 'first.md'), childDoc = put(f, 'child.md');
  const transcript = f.claude(SESSION, f.work, [ask('Inspect synthetic files', 0), reply('links', [{ type: 'text', text: '[first](first.md)' }], 1)]);
  caughtUp().close();
  // Start with an existing session and a due periodic gate, so this reader remembers its unchanged sources.
  let monotonic = Math.ceil(performance.now()) + 30_000, wall = Date.now();
  t.mock.method(performance, 'now', () => monotonic);
  t.mock.method(Date, 'now', () => wall);
  const api = require('../dist/index/api'), use = api.useIndex;
  let catchUps = 0;
  t.mock.method(api, 'useIndex', (...args) => { catchUps++; return use(...args); });
  const list = () => { const r = core.listSessionDocs(SESSION, { catchUp: true, budgetMs: 5000 }); assert.ok(r.ok, r.reason); return r.files.map(d => d.file); };
  assert.deepEqual(list(), [first]);
  assert.equal(catchUps, 1, 'the first listing catches up and remembers the source stamps');
  const settled = catchUps;
  wall -= 3600e3;
  assert.deepEqual(list(), [first]);
  assert.equal(catchUps, settled, 'the backward step alone does not change any remembered source');
  const before = fs.statSync(transcript);
  // A record arriving outside the three session sources, as a restored log can: only catch-up reads it.
  const { RecordWriter } = require('../dist/index/records');
  const host = core.machineHostTag(), writer = new RecordWriter(new Set([host]));
  writer.row(host, 'actions', { session_id: SESSION, seq: 99, ts: Date.now(), tool: 'Write', category: 'edit',
    target: childDoc, path_abs: childDoc, is_error: 0 });
  writer.flush();
  // Both clocks advance by the elapsed time. The wall clock remains behind its value at the last catch-up.
  monotonic += 29_999; wall += 29_999;
  assert.deepEqual(list(), [first]);
  assert.equal(catchUps, settled, 'the periodic gate has not expired');
  monotonic += 1; wall += 1;
  const periodic = list();
  assert.equal(catchUps, settled + 1, 'the periodic gate expires after 30 seconds despite the backward clock step');
  assert.ok(periodic.includes(childDoc), 'the periodic catch-up lists the arriving write despite the backward clock step');
  assert.equal(fs.statSync(transcript).mtimeMs, before.mtimeMs);
  assert.equal(fs.statSync(transcript).size, before.size);
  assert.equal(fs.existsSync(core.logPath(SESSION)), false, 'no captured edit moved the session log');
});

test('session docs: patch results appended after their calls retain write evidence', { skip }, t => {
  const f = indexFixture(t, core), file = put(f, 'from-patch.txt');
  const transcript = f.rollout(SESSION, f.work, [
    { type: 'response_item', timestamp: '2026-10-01T10:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Write the fixture' }] } },
    { type: 'response_item', timestamp: '2026-10-01T10:00:02Z', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'patch', input: '*** Begin Patch\n*** Add File: from-patch.txt\n+synthetic\n*** End Patch' } },
  ]);
  caughtUp().close();
  assert.deepEqual(core.listSessionDocs(SESSION).files, []);
  fs.appendFileSync(transcript, f.lines([{ type: 'response_item', timestamp: '2026-10-01T10:00:03Z', payload: { type: 'custom_tool_call_output', call_id: 'patch', output: 'Success' } }]));
  const listed = core.listSessionDocs(SESSION);
  assert.ok(listed.ok, listed.reason); assert.deepEqual(listed.files.map(d => [d.file, d.access]), [[file, 'written']]);
  assert.deepEqual(core.listSessionDocs(SESSION).files, listed.files);
});

test('session docs: every indexed file type is listed, with read and written access and markdown-only opening', { skip }, async (t) => {
  const f = indexFixture(t, core);
  const plan = put(f, 'docs/plan.md');
  const notes = put(f, 'docs/notes.markdown');
  const readOnly = put(f, 'docs/read-only.md');
  const failed = put(f, 'docs/failed.md');
  const fromAction = put(f, 'docs/from-transcript.md');
  const code = put(f, 'src/code.ts', 'x');
  const image = put(f, 'diagram.PNG', 'x');
  const cited = put(f, 'docs/cited file.txt', 'x');
  // Captured edits (what the capture hook records, a subagent's included: they sit under the parent session).
  f.store(SESSION, f.work, [
    ['docs/plan.md', null, '# plan', 1_000],
    ['src/code.ts', null, 'x', 5_000],
    ['diagram.PNG', null, 'x', 4_000],
    ['docs/notes.markdown', null, '# notes', 2_000],
    ['docs/plan.md', '# plan', '# plan 2', 3_000], // the same file again: listed once, at its newest write
  ]);
  // The transcript: a Write capture did not record, a Read, and a failed Write.
  f.claude(SESSION, f.work, [
    ask('Write the docs'),
    call('w1', 'Write', { file_path: fromAction, content: '# t' }, 10), result('w1', false, 11),
    call('r1', 'Read', { file_path: readOnly }, 12), result('r1', false, 13),
    call('w2', 'Write', { file_path: failed, content: '# f' }, 14), result('w2', true, 15),
    reply('m-citation', [{ type: 'text', text: 'See [details](<docs/cited file.txt#L1-L2>) and [code](src/code.ts:1).' }], 16),
  ]);
  const ix = caughtUp();
  try {
    const docs = core.sessionDocsFrom(ix.db, SESSION);
    const ts = Object.fromEntries(docs.map((d) => [d.file, d.ts]));
    assert.deepEqual(docs.map((d) => d.file), [readOnly, fromAction, code, image, plan, notes]);
    assert.equal(ts[plan], 3_000, 'a file written twice carries its newest write');
    // Newest first: the transcript's write (2026) is newer than the store's (1970 + seconds).
    assert.equal(docs.find((d) => d.file === readOnly).access, 'read');
    assert.equal(docs.find((d) => d.file === image).kind, 'image');
    assert.equal(docs.find((d) => d.file === code).kind, 'file');
    assert.ok(!docs.some((d) => d.file === failed), 'a failed write is not listed');
    const listed = core.listSessionDocs(SESSION);
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.files.find((d) => d.file === cited)?.access, 'read');
    assert.equal(listed.files.find((d) => d.file === code)?.access, 'written', 'a citation does not erase a write');
    assert.deepEqual(core.listSessionDocs(SESSION, { markdownOnly: true }).files.map((d) => d.file), [fromAction, plan, notes]);
    const { spawn } = require('node:child_process');
    const { once } = require('node:events');
    const cli = path.resolve(__dirname, '../../cli/dist/index.js');
    const output = path.join(f.dir, 'files.json');
    const fd = fs.openSync(output, 'w');
    const child = spawn(process.execPath, [cli, 'docs', '--session', SESSION, '--json'], { stdio: ['ignore', fd, 'inherit'] });
    fs.closeSync(fd);
    assert.deepEqual(await once(child, 'exit'), [0, null]);
    assert.deepEqual(JSON.parse(fs.readFileSync(output, 'utf8')).files, listed.files);
  } finally { ix.close(); }
});

test('session docs: all successful Codex patch paths are included even without capture', { skip }, (t) => {
  const f = indexFixture(t, core);
  const id = '0d0c0000-0000-4000-8000-0000000000c2';
  const src = put(f, 'lib.ts', 'export const n = 1;');
  const dest = put(f, 'docs/renamed.txt', 'renamed');
  const fail = put(f, 'ignored.txt', 'ignored');
  const tool = (call_id, input) => ({ type: 'response_item', timestamp: '2026-10-01T10:00:02Z', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id, input } });
  const result = (call_id, is_error) => ({ type: 'response_item', timestamp: '2026-10-01T10:00:03Z', payload: { type: 'custom_tool_call_output', call_id, output: 'fixture', is_error } });
  f.rollout(id, f.work, [
    { type: 'response_item', timestamp: '2026-10-01T10:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Update the fixture files' }] } },
    tool('patch-good', '*** Begin Patch\n*** Add File: lib.ts\n+export const n = 1;\n*** Update File: docs/old.txt\n*** Move to: docs/renamed.txt\n*** End Patch'),
    result('patch-good', false),
    tool('patch-failed', `*** Begin Patch\n*** Add File: ${fail}\n+ignored\n*** End Patch`),
    result('patch-failed', true),
  ]);
  caughtUp().close();
  const listed = core.listSessionDocs(id);
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.files.map(({ file, access }) => [file, access]), [[dest, 'written'], [src, 'written']]);
});

test('session docs: a subagent\'s write and a Codex apply_patch write are listed under their session', { skip }, (t) => {
  const f = indexFixture(t, core);
  const sub = put(f, 'docs/sub.md', 'before\n');
  // A subagent's Write: Claude Code sends the parent session id with the subagent's agent_id.
  const hook = (event) => core.handleHookPayload({ session_id: SESSION, agent_id: 'sub-1', cwd: f.work, hook_event_name: event, tool_use_id: 'sw1', tool_name: 'Write', tool_input: { file_path: sub } });
  hook('PreToolUse');
  fs.writeFileSync(sub, '# written by a subagent\n');
  hook('PostToolUse');
  // Codex: apply_patch is fanned out per file by the capture hook.
  const codex = '0d0c0000-0000-4000-8000-0000000000c1';
  const patched = put(f, 'docs/patched.md', 'before\n');
  const patch = (event) => core.handleCodexHookPayload({ session_id: codex, cwd: f.work, hook_event_name: event, tool_use_id: 'cp1', tool_name: 'apply_patch', turn_id: 'turn',
    tool_input: { command: `*** Begin Patch\n*** Update File: ${patched}\n@@\n-before\n+after\n*** End Patch` } });
  patch('PreToolUse');
  fs.writeFileSync(patched, 'after\n');
  patch('PostToolUse');
  const ix = caughtUp();
  try {
    assert.deepEqual(core.sessionDocsFrom(ix.db, SESSION).map((d) => d.file), [sub]);
    assert.deepEqual(core.sessionDocsFrom(ix.db, codex).map((d) => d.file), [patched]);
  } finally { ix.close(); }
});

test('session docs: another machine\'s rows, a missing file and a directory are left out; ties break by path', { skip }, (t) => {
  const f = indexFixture(t, core);
  const b = put(f, 'b.md');
  const a = put(f, 'a.md');
  fs.mkdirSync(path.join(f.work, 'dir.md'));
  f.store(SESSION, f.work, [['b.md', null, 'b', 7_000], ['a.md', null, 'a', 7_000], ['gone.md', null, 'g', 8_000], ['dir.md', null, 'd', 9_000]]);
  // The same session id in a replica's log: another machine's paths are never listed here.
  const dir = path.join(core.syncDir(), 'replicas', 'a1b2c3d4e5f6', SESSION);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'log.jsonl'), JSON.stringify({ id: 1, uid: 'u1', ts: 9_999, tool: 'Edit', file: b.replace('b.md', 'replica.md'), beforeBlob: null, afterBlob: 'f'.repeat(64), status: 'pending' }) + '\n');
  put(f, 'replica.md');
  const ix = caughtUp();
  try {
    assert.deepEqual(core.sessionDocsFrom(ix.db, SESSION).map((d) => d.file), [a, b]);
  } finally { ix.close(); }
});

test('session docs: the listing reads the index read-only without catching up, and says when it cannot', { skip }, (t) => {
  const f = indexFixture(t, core);
  const plan = put(f, 'plan.md');
  f.store(SESSION, f.work, [['plan.md', null, '# p', 1_000]]);
  const none = core.listSessionDocs(SESSION);
  assert.equal(none.ok, false, 'no index yet: unreadable, not an empty list');
  assert.match(none.reason, /\S/);
  caughtUp().close();
  const listed = core.listSessionDocs(SESSION);
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.files.map((d) => d.file), [plan]);
  // A write after the index caught up: the read-only listing does not see it, and says it is behind.
  const later = put(f, 'later.md');
  f.store(SESSION, f.work, [['later.md', null, '# l', Date.now() + 1000]]);
  const t0 = fs.statSync(core.logPath(SESSION)).mtimeMs;
  fs.utimesSync(core.logPath(SESSION), new Date(t0 + 60_000), new Date(t0 + 60_000));
  const behind = core.listSessionDocs(SESSION);
  assert.equal(behind.ok, true);
  assert.equal(behind.behind, true);
  assert.ok(!behind.files.some((d) => d.file === later));
  const fresh = core.listSessionDocs(SESSION, { catchUp: true, budgetMs: Infinity });
  assert.equal(fresh.ok && fresh.behind, false);
  assert.ok(fresh.files.some((d) => d.file === later));
});

// --- when an opener opens -------------------------------------------------------------------------------------

const base = { reason: 'focus', autoOpen: true, target: 'w1:p1', focused: 'w1:p1', agent: true, files: 2, live: false, cols: 160, zoomed: false, handClosed: false };
const why = (d) => (d.open ? 'open' : d.why);

test('session docs: an opener opens only when every condition holds', () => {
  const table = [
    [{}, 'open'],
    [{ focused: 'w1:p2' }, 'focus moved'],
    [{ focused: null }, 'focus moved'],
    [{ autoOpen: false }, 'auto-open is off'],
    [{ agent: false }, 'not an agent pane'],
    [{ files: 0 }, 'no markdown files'],
    [{ live: true }, 'a docs pane is open in this tab'],
    [{ zoomed: true }, 'the tab is zoomed'],
    [{ cols: 119 }, 'the pane is narrower than 120 columns'],
    [{ cols: 120 }, 'open'],
    [{ handClosed: true }, 'closed by hand'],
    [{ reason: 'capture' }, 'open'],
    [{ reason: 'capture', autoOpen: false }, 'auto-open is off'],
    // The on-demand action and a link open whatever auto-open, width, files and a hand close say; never a second pane.
    [{ reason: 'demand', autoOpen: false, files: 0, cols: 40, zoomed: true, handClosed: true, agent: false, focused: 'w1:p9' }, 'open'],
    [{ reason: 'link', autoOpen: false, files: 0, cols: 40, handClosed: true }, 'open'],
    [{ reason: 'demand', live: true }, 'a docs pane is open in this tab'],
    [{ reason: 'link', live: true }, 'a docs pane is open in this tab'],
  ];
  for (const [change, expected] of table) assert.equal(why(core.decideDocsOpen({ ...base, ...change })), expected, JSON.stringify(change));
});

// --- what the docs pane does when focus moves ---------------------------------------------------------------------

const pane = { self: 'w1:p3', agent: 'w1:p1', focused: 'w1:p2', focusedAgent: true, focusedFiles: 1, neighbour: false, editing: false, agentGone: false };

test('session docs: the docs pane stays, retargets, ends or defers by the table', () => {
  const table = [
    [{ focused: 'w1:p3' }, 'stay'], // the docs pane itself
    [{ focused: 'w1:p1' }, 'stay'], // its own agent
    [{ focused: 'w1:p1', editing: true }, 'stay'],
    [{ neighbour: true }, 'retarget'], // stacked agents: it is the right-hand neighbour of the newly focused one
    [{ neighbour: false }, 'end'], // another agent elsewhere: an opener places a new one
    [{ focusedFiles: 0, neighbour: true }, 'end'],
    [{ focusedAgent: false }, 'end'],
    [{ neighbour: true, editing: true }, 'defer'], // never ends or moves while its editor runs
    [{ focusedAgent: false, editing: true }, 'defer'],
    [{ agentGone: true, focused: 'w1:p3' }, 'end'],
    [{ agentGone: true, focused: 'w1:p3', editing: true }, 'defer'],
  ];
  for (const [change, expected] of table) assert.equal(core.decideDocsPane({ ...pane, ...change }), expected, JSON.stringify(change));
});

/** Lookups a test resolves by hand, in any order. */
function deferred() {
  const pending = [];
  const facts = (focused) => new Promise((resolve) => pending.push({ focused, resolve }));
  return { pending, facts };
}
const flush = () => new Promise((r) => setImmediate(r));

test('session docs: out-of-order focus lookups never apply a stale decision', async () => {
  const d = deferred();
  const done = [];
  let editing = false;
  const c = core.docsPaneController('w1:p3', 'w1:p1', {
    facts: d.facts, editing: () => editing,
    retarget: (p) => done.push(`retarget ${p}`), end: () => done.push('end'),
  });
  c.focus('w1:p2'); // an agent whose pane this one neighbours
  c.focus('w1:p5'); // then a plain shell
  assert.equal(d.pending.length, 2);
  // The newest lookup answers first: a shell, so the pane ends.
  d.pending[1].resolve({ focusedAgent: false, focusedFiles: 0, neighbour: false });
  await flush();
  // The older one answers later: it must not retarget a pane that has already ended.
  d.pending[0].resolve({ focusedAgent: true, focusedFiles: 3, neighbour: true });
  await flush();
  assert.deepEqual(done, ['end']);
  // Ended: later focus changes do nothing.
  c.focus('w1:p2');
  await flush();
  assert.equal(d.pending.length, 2);
  assert.deepEqual(done, ['end']);
});

test('session docs: a stale answer is dropped even when the newer one has not answered yet', async () => {
  const d = deferred();
  const done = [];
  const c = core.docsPaneController('w1:p3', 'w1:p1', {
    facts: d.facts, editing: () => false, retarget: (p) => done.push(`retarget ${p}`), end: () => done.push('end'),
  });
  c.focus('w1:p2');
  c.focus('w1:p1'); // back to its own agent before the lookup answered: nothing to do
  d.pending[0].resolve({ focusedAgent: true, focusedFiles: 3, neighbour: true });
  await flush();
  assert.deepEqual(done, []);
  assert.equal(c.agent(), 'w1:p1');
});

test('session docs: a request while the editor runs is coalesced and decided again when it exits', async () => {
  const d = deferred();
  const done = [];
  let editing = true;
  const c = core.docsPaneController('w1:p3', 'w1:p1', {
    facts: d.facts, editing: () => editing, retarget: (p) => done.push(`retarget ${p}`), end: () => done.push('end'),
  });
  c.focus('w1:p5');
  d.pending[0].resolve({ focusedAgent: false, focusedFiles: 0, neighbour: false });
  await flush();
  c.focus('w1:p2');
  d.pending[1].resolve({ focusedAgent: true, focusedFiles: 1, neighbour: true });
  await flush();
  assert.deepEqual(done, [], 'nothing ends or moves while the editor runs');
  // The editor STARTS between a lookup and its answer: the decision still waits.
  editing = false;
  c.focus('w1:p5');
  editing = true;
  d.pending[2].resolve({ focusedAgent: false, focusedFiles: 0, neighbour: false });
  await flush();
  assert.deepEqual(done, []);
  editing = false;
  c.editorDone();
  // One decision for the coalesced requests, on the newest focus (w1:p5), looked up again.
  assert.equal(d.pending.length, 4);
  assert.equal(d.pending[3].focused, 'w1:p5');
  d.pending[3].resolve({ focusedAgent: false, focusedFiles: 0, neighbour: false });
  await flush();
  assert.deepEqual(done, ['end']);
});

test('session docs: a retarget moves the pane to the new agent, and focus on that agent then keeps it', async () => {
  const d = deferred();
  const done = [];
  const c = core.docsPaneController('w1:p3', 'w1:p1', {
    facts: d.facts, editing: () => false, retarget: (p) => done.push(`retarget ${p}`), end: () => done.push('end'),
  });
  c.focus('w1:p2');
  d.pending[0].resolve({ focusedAgent: true, focusedFiles: 1, neighbour: true });
  await flush();
  assert.deepEqual(done, ['retarget w1:p2']);
  assert.equal(c.agent(), 'w1:p2');
  c.focus('w1:p2');
  await flush();
  assert.equal(d.pending.length, 1, 'its own agent needs no lookup');
});

// --- the lock: one docs pane per tab ------------------------------------------------------------------------------

function stateDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-docs-state-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const DEAD = 2 ** 22 + 12345; // above Linux's default pid_max, so never a live process

test('session docs: the lock admits one opener, and a dead pane that never ended itself counts as closed by hand', POSIX, (t) => {
  const dir = stateDir(t);
  const entry = { pid: process.pid, state: 'opening', pane: '-', terminal: '-', agent: 'w1:p1', agentTerminal: 'term-1' };
  assert.equal(core.takeDocsLock(dir, 'w1:t1', entry), true);
  assert.equal(core.takeDocsLock(dir, 'w1:t1', entry), false, 'a second opener in the same tab is refused');
  assert.equal(core.takeDocsLock(dir, 'w1:t2', entry), true, 'another tab has its own lock');
  assert.equal(core.docsLockLive(core.readDocsLock(dir, 'w1:t1')), true);
  // The pane process claims the lock; then it dies without recording that it ended itself (prefix+x).
  core.writeDocsLock(dir, 'w1:t1', { ...entry, pid: DEAD, state: 'open', pane: 'w1:p3', terminal: 'term-3' });
  assert.equal(core.docsLockLive(core.readDocsLock(dir, 'w1:t1')), false);
  assert.equal(core.docsHandClosed(dir, 'w1:p1', 'term-1'), false);
  assert.equal(core.takeDocsLock(dir, 'w1:t1', entry), true, 'a dead pane\'s lock is taken over');
  assert.equal(core.docsHandClosed(dir, 'w1:p1', 'term-1'), true, '…and its agent pane is marked closed by hand');
  assert.equal(core.docsHandClosed(dir, 'w1:p1', 'term-other'), false, 'a new terminal in a reused pane id is not');
  // A pane that ended itself is not a hand close.
  core.writeDocsLock(dir, 'w1:t1', { ...entry, pid: DEAD, state: 'ended', agent: 'w1:p7', agentTerminal: 'term-7', pane: 'w1:p8', terminal: 'term-8' });
  assert.equal(core.takeDocsLock(dir, 'w1:t1', entry), true);
  assert.equal(core.docsHandClosed(dir, 'w1:p7', 'term-7'), false);
  // The on-demand action clears the mark.
  core.clearDocsHandClosed(dir, 'w1:p1', 'term-1');
  assert.equal(core.docsHandClosed(dir, 'w1:p1', 'term-1'), false);
});

test('session docs: an opening lock whose opener died is live for a moment, then stale without a hand close', POSIX, (t) => {
  const dir = stateDir(t);
  core.writeDocsLock(dir, 'w1:t1', { pid: DEAD, state: 'opening', pane: '-', terminal: '-', agent: 'w1:p1', agentTerminal: 'term-1' });
  const lock = core.readDocsLock(dir, 'w1:t1');
  assert.equal(core.docsLockLive(lock, lock.mtimeMs + 1000), true, 'the pane process may not have claimed it yet');
  assert.equal(core.docsLockLive(lock, lock.mtimeMs + 10_000), false);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(core.docsLockFile(dir, 'w1:t1'), old, old);
  assert.equal(core.takeDocsLock(dir, 'w1:t1', { pid: process.pid, state: 'opening', pane: '-', terminal: '-', agent: 'w1:p1', agentTerminal: 'term-1' }), true);
  assert.equal(core.docsHandClosed(dir, 'w1:p1', 'term-1'), false);
});

test('session docs: the lock line is one the focus hook reads in sh: pid, then state', POSIX, (t) => {
  const dir = stateDir(t);
  core.writeDocsLock(dir, 'w1:t1', { pid: 4242, state: 'open', pane: 'w1:p3', terminal: 'term-3', agent: 'w1:p1', agentTerminal: 'term-1' });
  assert.equal(fs.readFileSync(core.docsLockFile(dir, 'w1:t1'), 'utf8'), '4242 open w1:p3 term-3 w1:p1 term-1\n');
  assert.equal(core.docsLockFile(dir, 'w1:t1'), path.join(dir, 'docs', 'w1:t1.lock'));
  assert.throws(() => core.docsLockFile(dir, '../t1'), /tab id/);
});

// --- the opener, end to end with fake herdr calls -------------------------------------------------------------------

function fakeHerdr(dir, over = {}) {
  const calls = [];
  let focused = 'w1:p1';
  const io = {
    calls,
    setFocus: (p) => { focused = p; },
    sleep: async () => { calls.push('sleep'); await flush(); },
    focused: async () => { calls.push('focused'); return focused; },
    target: async () => ({ agent: true, session: SESSION, terminal: 'term-1', tab: 'w1:t1', cols: 160, zoomed: false, ...over }),
    files: async () => over.files ?? 2,
    open: async () => { calls.push('open'); },
  };
  return io;
}

test('session docs: two concurrent openers for one tab open one pane', async (t) => {
  const dir = stateDir(t);
  const a = fakeHerdr(dir);
  const b = fakeHerdr(dir);
  const opts = { reason: 'focus', target: 'w1:p1', autoOpen: true, stateDir: dir };
  const [ra, rb] = await Promise.all([core.runDocsOpener({ ...opts, io: a }), core.runDocsOpener({ ...opts, io: b })]);
  assert.equal([ra, rb].filter((r) => r.open).length, 1, JSON.stringify([ra, rb]));
  assert.equal(a.calls.filter((c) => c === 'open').length + b.calls.filter((c) => c === 'open').length, 1);
});

test('session docs: focus that moves during the dwell opens nothing, and the lock is left free', async (t) => {
  const dir = stateDir(t);
  const io = fakeHerdr(dir);
  const sleep = io.sleep;
  io.sleep = async (ms) => { assert.equal(ms, core.DOCS_DWELL_MS); io.setFocus('w1:p2'); await sleep(ms); };
  const r = await core.runDocsOpener({ reason: 'focus', target: 'w1:p1', autoOpen: true, stateDir: dir, io });
  assert.deepEqual(r, { open: false, why: 'focus moved' });
  assert.ok(!io.calls.includes('open'));
  assert.equal(core.readDocsLock(dir, 'w1:t1'), null);
});

test('session docs: a failed open releases the lock', async (t) => {
  const dir = stateDir(t);
  const io = fakeHerdr(dir);
  io.open = async () => { throw new Error('plugin pane refused'); };
  await assert.rejects(core.runDocsOpener({ reason: 'focus', target: 'w1:p1', autoOpen: true, stateDir: dir, io }), /refused/);
  assert.equal(core.readDocsLock(dir, 'w1:t1'), null);
});

test('session docs: the on-demand opener clears a hand close and skips the dwell', POSIX, async (t) => {
  const dir = stateDir(t);
  core.writeDocsLock(dir, 'w1:t1', { pid: DEAD, state: 'open', pane: 'w1:p3', terminal: 'term-3', agent: 'w1:p1', agentTerminal: 'term-1' });
  const auto = fakeHerdr(dir);
  assert.deepEqual(await core.runDocsOpener({ reason: 'focus', target: 'w1:p1', autoOpen: true, stateDir: dir, io: auto }), { open: false, why: 'closed by hand' });
  const demand = fakeHerdr(dir);
  assert.deepEqual(await core.runDocsOpener({ reason: 'demand', target: 'w1:p1', autoOpen: false, stateDir: dir, io: demand }), { open: true });
  assert.ok(!demand.calls.includes('sleep'));
  assert.equal(core.docsHandClosed(dir, 'w1:p1', 'term-1'), false);
});

// --- a selected path ------------------------------------------------------------------------------------------------

function tree(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oak-docs-link-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'work');
  for (const rel of ['work/docs/plan.md', 'work/my notes.md', 'work/src/app.ts', 'home/todo.md', 'work/b.md']) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), 'x');
  }
  fs.mkdirSync(path.join(cwd, 'dir.md'));
  return { root, home, cwd };
}

test('session docs: a selection resolves as written, then unwrapped, then without a line suffix', (t) => {
  const { home, cwd } = tree(t);
  const at = (text) => core.resolveDocsLink(text, { cwd, home });
  const ok = (text, rel, line, col) => assert.deepEqual(at(text), { ok: true, file: path.join(cwd, rel), ...(line ? { line } : {}), ...(col ? { col } : {}) }, text);
  ok('docs/plan.md', 'docs/plan.md');
  ok(path.join(cwd, 'docs/plan.md'), 'docs/plan.md');
  ok('  docs/plan.md \n', 'docs/plan.md');
  ok('`docs/plan.md`', 'docs/plan.md');
  ok('"docs/plan.md",', 'docs/plan.md');
  ok('(docs/plan.md).', 'docs/plan.md');
  ok('[docs/plan.md]', 'docs/plan.md');
  ok("'my notes.md'", 'my notes.md'); // internal spaces are kept
  ok('docs/plan.md:12', 'docs/plan.md', 12);
  ok('docs/plan.md:12:4', 'docs/plan.md', 12, 4);
  assert.deepEqual(at('docs/plan.md:12-14'), { ok: true, file: path.join(cwd, 'docs/plan.md'), line: 12, endLine: 14 });
  assert.deepEqual(at('docs/plan.md#L12-L14'), { ok: true, file: path.join(cwd, 'docs/plan.md'), line: 12, endLine: 14 });
  ok('`src/app.ts:7`.', 'src/app.ts', 7);
  assert.deepEqual(at('~/todo.md'), { ok: true, file: path.join(home, 'todo.md') });
  const fail = (text, re) => { const r = at(text); assert.equal(r.ok, false, text); assert.match(r.error, re, text); };
  fail('docs/missing.md', /not an existing file/);
  fail('dir.md', /not an existing file/);
  fail('docs/plan.md\nsrc/app.ts', /one line/);
  fail('docs/plan.md b.md', /several paths/);
  fail('', /nothing selected/);
  fail('https://example.invalid/x.md', /herdr opens/);
  // Blank lines around one line are dropped; blank lines between two are not.
  ok('\n \n  docs/plan.md  \n\t\n', 'docs/plan.md');
  fail('docs/plan.md\n\nsrc/app.ts', /one line/);
  // Linear in the selection: many newlines between two words once took seconds (polynomial regex backtracking).
  const t0 = process.hrtime.bigint();
  fail('a' + '\n '.repeat(40000) + 'x', /one line/);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.ok(ms < 250, `a 40,000-line selection took ${ms.toFixed(0)} ms`);
});

test('session docs: a file:// link resolves on this machine only', POSIX, (t) => {
  const { home, cwd } = tree(t);
  const file = path.join(cwd, 'my notes.md');
  const url = 'file://' + file.split('/').map(encodeURIComponent).join('/');
  assert.deepEqual(core.resolveDocsLink(url, { cwd: '/', home }), { ok: true, file });
  assert.deepEqual(core.resolveDocsLink(url + '#L2-L5', { cwd, home }), { ok: true, file, line: 2, endLine: 5 });
  assert.deepEqual(core.resolveDocsLink(url + ':2-5', { cwd, home }), { ok: true, file, line: 2, endLine: 5 });
  assert.deepEqual(core.resolveDocsLink(url.replace('file://', 'file://localhost'), { cwd: '/', home }), { ok: true, file });
  assert.deepEqual(core.resolveDocsLink(url.replace('file://', `file://${os.hostname()}`), { cwd: '/', home }), { ok: true, file });
  const away = core.resolveDocsLink(url.replace('file://', 'file://elsewhere.invalid'), { cwd: '/', home });
  assert.equal(away.ok, false);
  assert.match(away.error, /another machine/);
});

test('session docs: the picker offers the paths on screen that resolve, bottom first, then the session\'s files', (t) => {
  const { home, cwd } = tree(t);
  const screen = [
    'Wrote docs/plan.md and src/app.ts:7-9',
    'see "my notes.md"?',
    'missing: docs/gone.md, folder dir.md',
    'Updated `b.md`.',
    'docs/pl', // clipped at the edge: offered only if it resolves
  ].join('\n');
  const extra = [path.join(cwd, 'docs/plan.md'), path.join(home, 'todo.md')];
  assert.deepEqual(core.docsPickerChoices(screen, { cwd, home, files: extra }), [
    { file: path.join(cwd, 'b.md') },
    { file: path.join(cwd, 'my notes.md') },
    { file: path.join(cwd, 'docs/plan.md') },
    { file: path.join(cwd, 'src/app.ts'), line: 7, endLine: 9 },
    { file: path.join(home, 'todo.md') },
  ]);
});

// --- the editor -----------------------------------------------------------------------------------------------------

test('session docs: the editor is a terminal one: the setting, $VISUAL, $EDITOR, then nvim vim vi nano; never a GUI one', () => {
  const on = (names) => (bin) => (names.includes(bin) ? `/usr/bin/${bin}` : null);
  const pick = (prefsEditor, env, have = []) => core.docsEditor(prefsEditor, env, on(have));
  assert.equal(pick('vim -u NONE', { VISUAL: 'nano', EDITOR: 'vi' }), 'vim -u NONE');
  assert.equal(pick('code -w', { VISUAL: 'nano', EDITOR: 'vi' }), 'nano', 'a GUI setting is passed over');
  assert.equal(pick(undefined, { VISUAL: 'code -w', EDITOR: 'hx' }), 'hx');
  assert.equal(pick('', {}, ['nano', 'vi']), '/usr/bin/vi');
  assert.equal(pick('', {}, ['nano', 'vim', 'nvim']), '/usr/bin/nvim');
  assert.equal(pick('', { EDITOR: 'cursor' }, []), null);
  assert.deepEqual(core.docsEditorArgs('nvim', '/x/a.md', 12), ['+12', '/x/a.md']);
  assert.deepEqual(core.docsEditorArgs('/usr/bin/vi', '/x/a.md', 3), ['+3', '/x/a.md']);
  assert.deepEqual(core.docsEditorArgs('nano', '/x/a.md', 12), ['/x/a.md'], 'only the vi family gets +N');
  assert.deepEqual(core.docsEditorArgs('vim', '/x/a.md'), ['/x/a.md']);
});

// --- the off switch -------------------------------------------------------------------------------------------------

test('session docs: docsAutoOpen is on by default and only off is stored', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-docs-prefs-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'prefs.json');
  assert.equal(core.readPrefs(file).docsAutoOpen, undefined);
  core.writePrefs({ ...core.readPrefs(file), docsAutoOpen: false }, file);
  assert.match(fs.readFileSync(file, 'utf8'), /"docsAutoOpen": false/);
  assert.equal(core.readPrefs(file).docsAutoOpen, false);
  core.writePrefs({ ...core.readPrefs(file), docsAutoOpen: true }, file);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /docsAutoOpen/);
});

test('session docs: ending for another agent with files names it, so an opener can place a pane beside it', async () => {
  const d = deferred();
  const ends = [];
  const make = () => core.docsPaneController('w1:p3', 'w1:p1', { facts: d.facts, editing: () => false, retarget: () => {}, end: (to) => ends.push(to ?? null) });
  make().focus('w1:p2');
  d.pending[0].resolve({ focusedAgent: true, focusedFiles: 2, neighbour: false });
  await flush();
  make().focus('w1:p5');
  d.pending[1].resolve({ focusedAgent: false, focusedFiles: 0, neighbour: false });
  await flush();
  assert.deepEqual(ends, ['w1:p2', null]);
});

test('session docs: "no markdown" is remembered per session until one of its sources changes, and the cache is bounded', (t) => {
  const dir = stateDir(t);
  const src = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(src, '{}\n');
  assert.equal(core.docsNoMarkdownCached(dir, SESSION), false);
  core.noteDocsNoMarkdown(dir, SESSION, [src, path.join(dir, 'missing-log.jsonl')]);
  assert.equal(core.docsNoMarkdownCached(dir, SESSION), true);
  fs.appendFileSync(src, '{}\n');
  assert.equal(core.docsNoMarkdownCached(dir, SESSION), false, 'the transcript grew');
  core.noteDocsNoMarkdown(dir, SESSION, [src]);
  fs.writeFileSync(path.join(dir, 'missing-log.jsonl'), '');
  assert.equal(core.docsNoMarkdownCached(dir, SESSION), true, 'only the sources it was noted with count');
  for (let i = 0; i < core.DOCS_NO_MD_CACHE + 5; i++) core.noteDocsNoMarkdown(dir, `s-${i}`, [src]);
  assert.equal(fs.readdirSync(path.join(dir, 'docs', 'no-md')).length, core.DOCS_NO_MD_CACHE);
});

test('session docs: the capture hook starts the opener on a session\'s first markdown write in a herdr pane, once, detached', POSIX, (t) => {
  const spawn = require('../dist/spawn');
  const { setOakCliEntry } = require('../dist/cli-entry');
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-docs-capture-'));
  const saved = { pane: process.env.HERDR_PANE_ID, bg: process.env.OAK_NO_BACKGROUND };
  process.env.HERDR_PANE_ID = 'w1:p1';
  delete process.env.OAK_NO_BACKGROUND; // spawnTool is mocked: nothing starts
  const spawned = [];
  t.mock.method(spawn, 'spawnTool', (file, args, options) => {
    spawned.push({ file, args, detached: options?.detached, stdio: options?.stdio });
    return Object.assign(new (require('node:events').EventEmitter)(), { unref() {} });
  });
  // Linking the session's pane asks herdr; there is none here.
  t.mock.method(require('../dist/herdr-context'), 'herdrPaneContextSync', () => ({ nested: false }));
  setOakCliEntry('/fixture/oak/dist/cli.js');
  t.after(() => {
    setOakCliEntry(undefined);
    if (saved.pane === undefined) delete process.env.HERDR_PANE_ID; else process.env.HERDR_PANE_ID = saved.pane;
    if (saved.bg !== undefined) process.env.OAK_NO_BACKGROUND = saved.bg;
    fs.rmSync(work, { recursive: true, force: true });
  });
  const write = (session, rel, body, id) => {
    const file = path.join(work, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const hook = (event) => core.handleHookPayload({ session_id: session, cwd: work, hook_event_name: event, tool_use_id: id, tool_name: 'Write', tool_input: { file_path: file } });
    hook('PreToolUse');
    fs.writeFileSync(file, body);
    hook('PostToolUse');
    return file;
  };
  const a = '0d0c0000-0000-4000-8000-0000000000a1';
  write(a, 'src/code.ts', 'x\n', 'a1');
  assert.deepEqual(spawned, [], 'a write that is not markdown starts nothing');
  assert.ok(!fs.existsSync(path.join(core.storeDir(a), 'docs-first-md')), '…and leaves no marker');
  const plan = write(a, 'docs/plan.md', '# plan\n', 'a2');
  assert.deepEqual(spawned, [{ file: process.execPath, args: ['/fixture/oak/dist/cli.js', 'docs', '__open', '--reason', 'capture', '--pane', 'w1:p1', '--session', a, '--file', plan], detached: true, stdio: 'ignore' }]);
  write(a, 'docs/notes.MD', '# notes\n', 'a3');
  write(a, 'docs/plan.md', '# plan 2\n', 'a4');
  assert.equal(spawned.length, 1, 'once per session');
  // A Codex apply_patch is a markdown write too.
  const c = '0d0c0000-0000-4000-8000-0000000000c2';
  const patched = path.join(work, 'docs/codex.markdown');
  fs.writeFileSync(patched, 'before\n');
  const patch = (event) => core.handleCodexHookPayload({ session_id: c, cwd: work, hook_event_name: event, tool_use_id: 'cp2', tool_name: 'apply_patch', turn_id: 'turn',
    tool_input: { command: `*** Begin Patch\n*** Update File: ${patched}\n@@\n-before\n+after\n*** End Patch` } });
  patch('PreToolUse');
  fs.writeFileSync(patched, 'after\n');
  patch('PostToolUse');
  assert.deepEqual(spawned.slice(1).map((s) => s.args.slice(1)), [['docs', '__open', '--reason', 'capture', '--pane', 'w1:p1', '--session', c, '--file', patched]]);
  // Outside herdr, or with no oak CLI registered: nothing, and no marker, so a later write in herdr still opens.
  const d = '0d0c0000-0000-4000-8000-0000000000d1';
  delete process.env.HERDR_PANE_ID;
  write(d, 'docs/a.md', '# a\n', 'd1');
  process.env.HERDR_PANE_ID = 'w1:p1';
  setOakCliEntry(undefined);
  write(d, 'docs/b.md', '# b\n', 'd2');
  setOakCliEntry('/fixture/oak/dist/cli.js');
  assert.equal(spawned.length, 2);
  assert.ok(!fs.existsSync(path.join(core.storeDir(d), 'docs-first-md')));
  write(d, 'docs/c.md', '# c\n', 'd3');
  assert.equal(spawned.length, 3);
  // A failed spawn throws nothing; the edit is still recorded.
  const e = '0d0c0000-0000-4000-8000-0000000000e1';
  spawn.spawnTool.mock.mockImplementation(() => { throw new Error('EAGAIN: fork failed'); });
  const failed = write(e, 'docs/e.md', '# e\n', 'e1');
  assert.ok(core.readLog(e).some((r) => r.file === failed), 'the edit is recorded');
});

test('session docs: the capture hook\'s own bundle checks the extension without carrying the docs pane\'s index code', () => {
  // esbuild keeps each bundled module's path in a comment; `npm test` builds the bundles first.
  const bundle = path.resolve(__dirname, '../../cli/dist/capture.js');
  assert.ok(fs.existsSync(bundle), 'build the CLI first (npm run build in packages/cli)');
  const modules = [...fs.readFileSync(bundle, 'utf8').matchAll(/^\/\/ (\S+\.js)$/gm)].map(([, m]) => m);
  assert.ok(modules.includes('../core/dist/doc-file.js') && modules.includes('../core/dist/herdr-link.js'), 'control: the comments are read');
  assert.ok(!modules.includes('../core/dist/session-docs.js'), 'session-docs.ts stays out of the capture bundle');
});

test('session docs: `oak docs __open` runs from its own bundle, which holds neither the terminal app nor the full CLI', async () => {
  const dist = path.resolve(__dirname, '../../cli/dist');
  const modules = [...fs.readFileSync(path.join(dist, 'docs-open.js'), 'utf8').matchAll(/^\/\/ (\S+\.js)$/gm)].map(([, m]) => m);
  assert.ok(modules.includes('../core/dist/session-docs.js'), 'control: the module comments are read');
  assert.ok(!modules.some((m) => m.startsWith('../tui/')), 'no terminal app');
  assert.ok(!modules.includes('../core/dist/index.js'), 'core module by module, not its index');
  // The launcher sends the command there: a bad reason is refused by the opener's own usage line.
  const run = require('node:util').promisify(require('node:child_process').execFile);
  await assert.rejects(run(process.execPath, [path.join(dist, 'index.js'), 'docs', '__open', '--reason', 'nope'], { timeout: 15000 }), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /^oak: --reason focus\|capture\|demand\|link\|click$/m);
    return true;
  });
});

test('session docs: the public open command splits beside its own agent and queues ranges for a running pane', POSIX, async (t) => {
  const { execFile } = require('node:child_process');
  const run = require('node:util').promisify(execFile);
  const { root, cwd } = tree(t);
  const state = path.join(root, 'plugin-state');
  const fake = path.join(root, 'fake-herdr.cjs');
  const rpcLog = path.join(root, 'requests.jsonl');
  fs.writeFileSync(fake, [
    "const fs = require('node:fs');",
    "const { EventEmitter } = require('node:events');",
    "const net = require('node:net');",
    "net.createConnection = () => {",
    "  const socket = new EventEmitter();",
    "  socket.setEncoding = () => {};",
    "  socket.destroy = () => {};",
    "  socket.write = (bytes) => {",
    "    const q = JSON.parse(bytes);",
    "    fs.appendFileSync(process.env.FIXTURE_RPC_LOG, JSON.stringify(q) + '\\n');",
    "    let result;",
    "    if (q.method === 'pane.get') result = { type: 'pane', pane: { pane_id: q.params.pane_id, tab_id: 'w1:t1', terminal_id: q.params.pane_id === 'w1:p2' ? 't-docs' : 't-agent', foreground_cwd: process.env.FIXTURE_CWD, agent_session: { kind: 'id', value: 's-fixture' } } };",
    "    if (q.method === 'plugin.pane.open') result = { type: 'plugin_pane_opened', pane_id: 'w1:p2' };",
    "    if (q.method === 'events.subscribe') result = { type: 'subscription_started' };",
    "    if (q.method === 'pane.read') result = { type: 'pane_read', read: { text: 'docs/plan.md:2-3' } };",
    "    if (!result) throw new Error('unexpected fake herdr request: ' + q.method);",
    "    queueMicrotask(() => socket.emit('data', JSON.stringify({ id: q.id, result }) + '\\n'));",
    "  };",
    "  queueMicrotask(() => socket.emit('connect'));",
    "  return socket;",
    "};",
    "if (process.env.FIXTURE_INPUT) setInterval(() => {",
    "  const file = process.env.FIXTURE_INPUT;",
    "  if (!fs.existsSync(file)) return;",
    "  const input = fs.readFileSync(file);",
    "  fs.unlinkSync(file);",
    "  process.stdin.emit('data', input);",
    "}, 40);",
    "",
  ].join('\n'));
  const cli = path.resolve(__dirname, '../../cli/dist/index.js');
  const env = {
    ...process.env, HERDR_PANE_ID: 'w1:p1', HERDR_PLUGIN_STATE_DIR: state, HERDR_SOCKET_PATH: path.join(root, 'unused.sock'),
    HERDR_PLUGIN_CONTEXT_JSON: '{"focused_pane_id":"w1:p9"}', FIXTURE_CWD: cwd, FIXTURE_RPC_LOG: rpcLog,
  };
  const cliArgs = ['--require', fake, cli, 'docs'];
  const open = (file) => run(process.execPath, [...cliArgs, 'open', file], { env, timeout: 10000 });
  await open('docs/plan.md:2-3');
  const requests = fs.readFileSync(rpcLog, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(requests[0].params, { pane_id: 'w1:p1' }, 'uses its own pane, regardless of plugin focus context');
  const split = requests.find((q) => q.method === 'plugin.pane.open');
  assert.deepEqual(split.params.env, { OAK_DOCS_AGENT: 'w1:p1', OAK_DOCS_FILE: path.join(cwd, 'docs/plan.md'), OAK_DOCS_LINE: '2', OAK_DOCS_END_LINE: '3' });
  assert.equal(split.params.target_pane_id, 'w1:p1');
  assert.equal(split.params.direction, 'right');
  assert.equal(split.params.focus, false);

  core.writeDocsLock(state, 'w1:t1', { pid: process.pid, state: 'open', pane: 'w1:p2', terminal: 't-docs', agent: 'w1:p1', agentTerminal: 't-agent' });
  await open('src/app.ts#L4-L6');
  await open('missing.txt:2');
  const queue = fs.readdirSync(path.join(state, 'docs')).filter((name) => name.includes('.request.')).sort();
  assert.equal(queue.length, 2);
  const messages = queue.map((name) => JSON.parse(fs.readFileSync(path.join(state, 'docs', name), 'utf8')));
  assert.deepEqual(messages, [
    { kind: 'show', file: path.join(cwd, 'src/app.ts'), line: 4, endLine: 6 },
    { kind: 'show', file: path.join(cwd, 'missing.txt'), line: 2 },
  ]);
  assert.equal(fs.readFileSync(rpcLog, 'utf8').match(/plugin\.pane\.open/g).length, 1);
  await assert.rejects(run(process.execPath, [...cliArgs, 'open', 'docs/plan.md'], { env: { ...env, HERDR_PANE_ID: '' }, timeout: 10000 }), { code: 1 });

  // Exercise the pane process over pipes, with the pretend split's environment and queued requests.
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const output = path.join(root, 'frames');
  const input = path.join(root, 'input');
  const fd = fs.openSync(output, 'w');
  const pane = spawn(process.execPath, [...cliArgs, '__pane'], {
    env: { ...env, ...split.params.env, HERDR_PANE_ID: 'w1:p2', FIXTURE_INPUT: input, NO_COLOR: '1' },
    stdio: ['ignore', fd, fd],
  });
  const exited = once(pane, 'exit');
  fs.closeSync(fd);
  t.after(() => { if (pane.exitCode === null) pane.kill(); });
  const seen = async (marker) => {
    for (let i = 0; i < 160; i++) {
      if (fs.readFileSync(output, 'utf8').includes(marker)) return;
      if (pane.exitCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.fail(`pane did not draw ${JSON.stringify(marker)}. Last frame bytes: ${JSON.stringify(fs.readFileSync(output, 'utf8').slice(-1000))}`);
  };
  await seen('\x1b[?1003h\x1b[?1006h');
  await seen('This file is missing.');
  await open('docs/plan.md:2-3');
  const plan = path.join(cwd, 'docs/plan.md');
  fs.writeFileSync(plan, `before\nnew cited line\nlast cited line\n${'x '.repeat(36)}alpha butter\n`);
  // The requested range is in the opener's payload above. With no colour, its text is plain; only the host's row resets remain.
  await seen('new cited line');
  await seen('last cited line');
  const styles = [...fs.readFileSync(output, 'utf8').matchAll(/\x1b\[([0-9;:]*)m/g)].map(m => m[1]);
  assert.ok(styles.every(style => style === '0'), 'no SGR decoration in the no-colour pane');
  fs.writeFileSync(input, '\x06alpha butter');
  await seen('Find: alpha butter▏  1/1');
  await run('git', ['init', '-q'], { cwd });
  fs.writeFileSync(path.join(cwd, 'a-new.txt'), 'untracked fixture\n');
  fs.writeFileSync(input, '\x04');
  await seen('+untracked fixture');
  fs.writeFileSync(path.join(cwd, 'a-new.txt'), 'refreshed fixture\n');
  await seen('+refreshed fixture');
  const moved = run(process.execPath, [...cliArgs, 'open', 'src/app.ts:1'], { env: { ...env, HERDR_PANE_ID: 'w1:p3' }, timeout: 10000 });
  await seen('\x1b[?1006l\x1b[?1003l');
  assert.deepEqual(await exited, [0, null]);
  await moved;
  const splits = fs.readFileSync(rpcLog, 'utf8').trim().split('\n').map(JSON.parse).filter((q) => q.method === 'plugin.pane.open');
  assert.deepEqual(splits.map((s) => s.params.target_pane_id), ['w1:p1', 'w1:p3']);
  assert.equal(core.docsHandClosed(state, 'w1:p1', 't-agent'), false, 'yielding the pane is not a hand close');
});

const docTimestamp = (seconds) => new Date(Date.parse('2026-10-01T10:00:00Z') + seconds * 1000).toISOString();
const bashResult = (id, seconds, content = 'ok') => ({
  type: 'user', timestamp: docTimestamp(seconds), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
});
const codexEvent = (seconds, payload) => ({ type: 'response_item', timestamp: docTimestamp(seconds), payload });
const codexCall = (id, seconds, name, input) => codexEvent(seconds, { type: 'function_call', name, call_id: id, arguments: JSON.stringify(input) });
const codexOutput = (id, seconds, output) => codexEvent(seconds, { type: 'function_call_output', call_id: id, output });
const stampDoc = (file, seconds) => {
  const epoch = Date.parse(docTimestamp(seconds)) / 1000;
  fs.utimesSync(file, epoch, epoch);
  return file;
};

for (const agent of ['claude', 'codex']) test(`session docs: ${agent} shell writes and focus cache`, { skip: skip || POSIX.skip }, async (t) => {
  const f = indexFixture(t, core);
  const state = process.env.HERDR_PLUGIN_STATE_DIR;
  process.env.HERDR_PLUGIN_STATE_DIR = path.join(f.dir, 'plugin-state');
  t.after(() => { if (state === undefined) delete process.env.HERDR_PLUGIN_STATE_DIR; else process.env.HERDR_PLUGIN_STATE_DIR = state; });
  const sub = path.join(f.work, 'sub');
  const outside = path.join(f.dir, 'destination');
  fs.mkdirSync(outside);
  const source = put(f, 'sub/x.md');
  const generated = path.join(sub, 'out', 'report.md');
  fs.mkdirSync(path.dirname(generated));
  fs.writeFileSync(path.join(sub, 'gen.py'), 'from pathlib import Path\nPath("out/report.md").write_text("# generated")\n');
  const script = `F=x.md; cp $F "${outside}"/$F && /usr/bin/python3 gen.py`;
  const child = require('node:child_process').spawn('sh', ['-c', script], { cwd: sub, stdio: 'ignore' });
  assert.deepEqual(await require('node:events').once(child, 'exit'), [0, null]);
  const named = stampDoc(path.join(outside, 'x.md'), 2);
  stampDoc(generated, 8);
  stampDoc(source, -60);
  const output = stampDoc(put(f, 'sub/node_modules/printed.markdown'), 5);
  const message = stampDoc(put(f, 'sub/node_modules/mentioned.md'), 5);
  const citation = stampDoc(put(f, 'sub/node_modules/cited.md'), 5);
  const outsideWindow = stampDoc(put(f, 'sub/outside-window.md'), 20);
  const wrongFolder = stampDoc(put(f, 'cwd-generated.md'), 5);
  const old = stampDoc(put(f, 'sub/preserved.md'), 1.9);
  const late = stampDoc(put(f, 'sub/late.md'), 8.1);
  const sibling = stampDoc(put(f, 'sub/sibling.md'), 5);
  const otherAction = stampDoc(put(f, 'sub/other-action.md'), 5);
  const skipped = stampDoc(put(f, 'sub/node_modules/dependency.md'), 5);
  const deep = stampDoc(put(f, 'sub/a/b/c/deep.md'), 5);
  const tooDeep = stampDoc(put(f, 'sub/a/b/c/d/e/f/g/too-deep.md'), 5);
  const linked = path.join(outside, 'linked.md');
  fs.writeFileSync(linked, '# linked');
  stampDoc(linked, 5);
  fs.symlinkSync(outside, path.join(sub, 'link'));
  const fragment = path.join(outside, 'variable.md');
  fs.writeFileSync(fragment, '# variable');
  stampDoc(fragment, 5);
  const command = `${agent === 'claude' ? 'cd sub && ' : ''}${script}; echo wrong > "$VAR"${fragment}`;
  const answer = `${'Synthetic prose '.repeat(1200)}see <${message}> and [citation](${citation}) and [written](${named})`;
  const transcript = agent === 'claude'
    ? f.claude(SESSION, f.work, [ask('Generate reports', 0), call('sh', 'Bash', { command }, 3),
      bashResult('sh', 6, `Wrote ${output}`), reply('answer', [{ type: 'text', text: answer }], 25)])
    : f.rollout(SESSION, f.work, [
      codexEvent(1, { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Generate reports' }] }),
      codexCall('sh', 3, 'exec_command', { cmd: command, workdir: sub }),
      codexOutput('sh', 6, `Wrote ${output}`),
      codexEvent(25, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer }] }),
    ]);
  f.store('0d0c0000-0000-4000-8000-000000000009', f.work, [['sub/sibling.md', null, '# sibling', Date.parse(docTimestamp(5))]]);
  f.claude('0d0c0000-0000-4000-8000-000000000008', f.work, [
    ask('Write another report', 1), call('other-write', 'Write', { file_path: otherAction, content: '# report' }, 4),
  ]);
  caughtUp().close();
  const focus = () => core.listSessionDocs(SESSION, { markdownOnly: true });
  assert.deepEqual(focus().files, [], 'a cold focus does not read the transcript or scan');
  const listed = core.listSessionDocs(SESSION);
  assert.ok(listed.ok, listed.reason);
  // Four folders down is found now; a walk goes six down, and a folder below that makes the listing incomplete.
  for (const file of [named, generated, deep]) assert.equal(listed.files.find(d => d.file === file)?.access, 'written', file);
  assert.equal(listed.behind, true, 'a folder deeper than the walk goes');
  assert.equal(listed.files.find(d => d.file === citation)?.access, 'read');
  for (const file of [old, late, sibling, otherAction, skipped, fragment, linked, path.join(sub, 'link', 'linked.md'),
    wrongFolder, outsideWindow, output, message, tooDeep]) {
    assert.ok(!listed.files.some(d => d.file === file), file);
  }
  assert.deepEqual(focus().files, listed.files.filter(d => d.access === 'written'));
  stampDoc(named, 20);
  assert.ok(!focus().files.some(d => d.file === named), 'a cached path still has to match the discovered write');
  fs.appendFileSync(transcript, '\n');
  const stale = focus();
  assert.deepEqual(stale.files.map(d => d.file).sort(), [generated, deep].sort(), 'a transcript append keeps unchanged cached writes available on focus');
  assert.equal(stale.behind, true, 'stale positives cannot establish that the session has no other markdown');
  // A different session claimed a formerly inferred write after the cache was saved. The focus check asks the index
  // again, and a cached file removed or replaced by a directory is no longer a document.
  f.store('0d0c0000-0000-4000-8000-000000000007', f.work, [['sub/out/report.md', null, '# claimed', Date.parse(docTimestamp(5))]]);
  caughtUp().close();
  fs.unlinkSync(deep);
  fs.mkdirSync(deep);
  const conversation = require('../dist/conversation'), discovery = require('../dist/docs-discovery');
  t.mock.method(conversation, 'conversationEvents', () => assert.fail('focus must not read the transcript'));
  t.mock.method(discovery, 'discoverDocs', () => assert.fail('focus must not scan working folders'));
  assert.deepEqual(focus().files, [], 'stale positives still check modification time, regular files and other sessions\' writes');
  assert.equal(focus().behind, true, 'an empty stale cache cannot seed the no-markdown shortcut');
});

test('session docs: stale focus discoveries stay incomplete even after another reader catches up the index', { skip: skip || POSIX.skip }, t => {
  const f = indexFixture(t, core);
  process.env.HERDR_PLUGIN_STATE_DIR = path.join(f.dir, 'plugin-state');
  const file = stampDoc(put(f, 'note.md'), 4);
  const transcript = f.claude(SESSION, f.work, [ask('Write a note', 0),
    call('sh', 'Bash', { command: 'printf note > note.md' }, 3), bashResult('sh', 5, 'done')]);
  caughtUp().close();
  const listed = core.listSessionDocs(SESSION);
  assert.equal(listed.ok, true); assert.equal(listed.behind, false);
  assert.deepEqual(listed.files.map(d => d.file), [file]);
  fs.appendFileSync(transcript, '\n');
  caughtUp().close();
  const focus = () => core.listSessionDocs(SESSION, { markdownOnly: true });
  const stale = focus();
  assert.equal(stale.indexBehind, false, 'the index itself is current');
  assert.deepEqual(stale.files.map(d => d.file), [file], 'an unchanged cached write can still open on focus');
  assert.equal(stale.behind, true, 'a stale discovery is incomplete even with a current index');
  fs.unlinkSync(file);
  assert.deepEqual(focus().files, []);
  assert.equal(focus().behind, true, 'no positives remain, but this is still no proof of no markdown');
});

test('session docs: in a repository git finds a script\'s markdown at any depth, ignored folders are walked, build and broad folders are not', { skip: skip || POSIX.skip }, (t) => {
  const f = indexFixture(t, core);
  const git = (...args) => assert.equal(require('node:child_process').spawnSync('git', args, { cwd: f.work, stdio: 'ignore' }).status, 0, args.join(' '));
  git('init', '-q');
  put(f, '.gitignore', 'notes/\nbuild/\n');
  const clean = put(f, 'docs/guide.md', '# tracked\n');
  const changed = put(f, 'docs/changed.md', '# tracked\n');
  git('add', '.');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Fixture');
  fs.writeFileSync(changed, '# changed by the script\n');
  const deep = put(f, 'docs/a/b/c/d/e/f/g/h/deep.md');
  const ignored = put(f, 'notes/x/y/notes.md');
  const inIgnored = put(f, 'notes/tools/out.md');
  const build = put(f, 'build/report.md');
  const dependency = put(f, 'notes/node_modules/pkg/readme.md');
  // The fixture's home folder holds the workspace; the folder above it is another folder that holds it.
  const homeDoc = path.join(os.homedir(), 'home-report.md');
  const above = path.dirname(os.homedir());
  assert.ok(f.work.startsWith(os.homedir() + path.sep), 'the fixture keeps its workspace in its home folder');
  const parentDoc = path.join(above, 'parent-report.md');
  for (const file of [homeDoc, parentDoc]) fs.writeFileSync(file, '# report');
  t.after(() => { for (const file of [homeDoc, parentDoc]) fs.rmSync(file, { force: true }); });
  for (const file of [clean, changed, deep, ignored, inIgnored, build, dependency, homeDoc, parentDoc]) stampDoc(file, 5);
  const bash = (id, command) => [call(id, 'Bash', { command }, 3), bashResult(id, 6)];
  f.claude(SESSION, f.work, [ask('Generate docs', 0), ...bash('a', './generate'), ...bash('b', 'cd notes/tools && ./more'),
    ...bash('d', `cd ${JSON.stringify(above)} && ./tidy`)]);
  caughtUp().close();
  const listing = core.listSessionDocs(SESSION);
  assert.ok(listing.ok, listing.reason);
  assert.deepEqual(listing.files.map((d) => d.file).sort(), [changed, deep, ignored, inIgnored].sort());
  assert.equal(listing.behind, false, 'the home folder and the folder above the workspace are left out, not cut short');
  // A command that ran only inside the ignored folder: git names the folder it is in, and that folder is walked.
  const inner = '0d0c0000-0000-4000-8000-00000000000a';
  f.claude(inner, f.work, [ask('More docs', 0), ...bash('e', 'cd notes/tools && ./more')]);
  caughtUp().close();
  assert.deepEqual(core.listSessionDocs(inner).files.map((d) => d.file), [inIgnored]);
  // From a workspace outside it, the home folder is still left out.
  const elsewhere = path.join(above, 'elsewhere');
  fs.mkdirSync(elsewhere, { recursive: true });
  t.after(() => fs.rmSync(elsewhere, { recursive: true, force: true }));
  const fromElsewhere = '0d0c0000-0000-4000-8000-00000000000b';
  f.claude(fromElsewhere, elsewhere, [ask('Tidy', 0), ...bash('f', 'cd ~ && ./tidy')]);
  caughtUp().close();
  const homeListing = core.listSessionDocs(fromElsewhere);
  assert.deepEqual(homeListing.files, []);
  assert.equal(homeListing.behind, false);
});

test('session docs: explicit shell write syntax works outside scan folders', { skip: skip || POSIX.skip }, (t) => {
  const f = indexFixture(t, core);
  const out = path.join(f.dir, 'outside');
  fs.mkdirSync(out);
  const names = ['redirect.md', 'append.md', 'both.md', 'tee.md', 'copy.md', 'move.md', 'install.md', 'sync.md',
    'secure.md', 'link.md', 'sed.md', 'curl.md', 'wget.md', 'python.md', 'node.md', 'heredoc.md', 'inline-heredoc.md'];
  for (const name of [...names, 'not-written.md']) {
    const file = path.join(out, name);
    fs.writeFileSync(file, '# synthetic');
    stampDoc(file, 5);
  }
  const command = [
    'D=~/outside',
    'echo hello > "$D"/redirect.md',
    'echo hello >> "$D"/append.md',
    'echo hello &> "$D"/both.md',
    'echo hello | tee -a "$D"/tee.md',
    'cp copy.md "$D"',
    'mv move.md "$D"/move.md',
    'install -m 644 input "$D"/install.md',
    'rsync -avP --exclude irrelevant sync.md "$D"/',
    'scp -P 1022 fixture:secure.md "$D"/',
    'ln -s input "$D"/link.md',
    "sed -i '' -e 's/a/b/' \"$D\"/sed.md",
    'curl --output="$D"/curl.md https://example.test/report',
    'wget -O "$D"/wget.md https://example.test/report',
    `/usr/bin/python3 -c "open('${out}/python.md', 'a').write('synthetic')"`,
    `node -e "require('fs').writeFileSync('${out}/node.md', 'synthetic')"`,
    "cat > \"$D\"/heredoc.md <<'END'",
    "echo literal text > \"$D\"/not-written.md",
    'END',
    "/usr/bin/python3 - <<'PYTHON'",
    `open('${out}/inline-heredoc.md', 'w').write('synthetic')`,
    'PYTHON',
    'echo "$(printf %s "$D")" > "$UNKNOWN"/not-written.md',
  ].join('\n');
  f.claude(SESSION, f.work, [ask('Generate docs', 0), call('sh', 'Bash', { command }, 3), bashResult('sh', 6)]);
  caughtUp().close();
  const listing = core.listSessionDocs(SESSION);
  assert.ok(listing.ok, listing.reason);
  assert.deepEqual(listing.files.map((d) => path.basename(d.file)).sort(), names.sort());
});

test('session docs: folder scan skips clean tracked files after a checkout', { skip: skip || POSIX.skip }, async (t) => {
  const f = indexFixture(t, core);
  const run = async (args) => {
    const child = require('node:child_process').spawn('git', args, { cwd: f.work, stdio: 'ignore' });
    assert.deepEqual(await require('node:events').once(child, 'exit'), [0, null], args.join(' '));
  };
  await run(['init']);
  const clean = put(f, 'README.md', '# checked out\n');
  const changed = put(f, 'changed.md', '# original\n');
  const explicit = put(f, 'explicit.md', '# copied\n');
  put(f, '.gitignore', 'ignored.md\n');
  await run(['add', '.']);
  await run(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Fixture']);
  fs.writeFileSync(changed, '# really changed\n');
  const untracked = put(f, 'generated.md');
  const ignored = put(f, 'ignored.md');
  for (const file of [clean, changed, explicit, untracked, ignored]) stampDoc(file, 5);
  f.claude(SESSION, f.work, [ask('Generate docs', 0), call('sh', 'Bash', { command: 'git checkout HEAD; ./generate; cp input explicit.md' }, 3), bashResult('sh', 6)]);
  caughtUp().close();
  const spawn = require('../dist/spawn');
  const status = t.mock.method(spawn, 'spawnToolSync');
  const listing = core.listSessionDocs(SESSION);
  assert.ok(listing.ok, listing.reason);
  assert.deepEqual(listing.files.map((d) => d.file).sort(), [changed, explicit, ignored, untracked].sort());
  assert.equal(listing.behind, false);
  assert.equal(status.mock.calls.filter(({ arguments: [tool, args] }) => tool === 'git' && args.includes('status')).length, 1);
});

test('session docs: Codex unified exec uses its last polled result', { skip: skip || POSIX.skip }, (t) => {
  const f = indexFixture(t, core);
  const generated = stampDoc(put(f, 'generated.md'), 18);
  const unrelated = stampDoc(put(f, 'unrelated.md'), 30);
  const otherWorkdir = path.join(f.dir, 'other-work');
  fs.mkdirSync(otherWorkdir);
  const otherDoc = path.join(otherWorkdir, 'other.md');
  fs.writeFileSync(otherDoc, '# report');
  stampDoc(otherDoc, 30);
  const records = [
    codexEvent(1, { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Generate a report' }] }),
    codexCall('sh', 2, 'exec_command', { cmd: './generate' }),
    codexOutput('sh', 4, 'Chunk ID: fixture\nProcess running with session ID 123\nOutput:\nStarting'),
    codexCall('poll', 7, 'write_stdin', { session_id: 123, chars: '' }),
    codexOutput('poll', 8, 'Chunk ID: fixture\nProcess running with session ID 123\nOutput:\nPending'),
    codexCall('finish', 12, 'write_stdin', { session_id: 123, chars: '' }),
    codexOutput('finish', 20, 'Chunk ID: fixture\nProcess exited with code 0\nFinal output:\nDone'),
    codexCall('other', 24, 'write_stdin', { session_id: 456, chars: '' }),
    codexOutput('other', 25, 'Process exited with code 0\nOutput:\nOther'),
    codexCall('second', 29, 'shell_command', { command: './generate', workdir: otherWorkdir }),
    codexOutput('second', 30, 'Process exited with code 0\nOutput:\nOther directory'),
  ];
  const transcript = f.rollout(SESSION, f.work, records.slice(0, 3));
  caughtUp().close();
  assert.ok(!core.listSessionDocs(SESSION).files.some(d => d.file === generated));
  fs.appendFileSync(transcript, f.lines(records.slice(3, 6)));
  assert.ok(!core.listSessionDocs(SESSION).files.some(d => d.file === generated), 'the final poll has no result yet');
  fs.appendFileSync(transcript, f.lines(records.slice(6)));
  const listing = core.listSessionDocs(SESSION);
  assert.equal(listing.files.find(d => d.file === generated)?.access, 'written');
  assert.equal(listing.files.find(d => d.file === otherDoc)?.access, 'written');
  assert.ok(!listing.files.some(d => d.file === unrelated));
});

test('session docs: budget exhaustion leaves the partial result marked behind', { skip: skip || POSIX.skip }, (t) => {
  const f = indexFixture(t, core);
  const at = Date.parse('2026-10-01T10:00:05Z');
  const named = put(f, 'named.md');
  fs.utimesSync(named, at / 1000, at / 1000);
  f.claude(SESSION, f.work, [ask('Generate docs', 0), call('sh', 'Bash', { command: 'echo done > named.md' }, 3), bashResult('sh', 6)]);
  for (let i = 0; i < 4200; i++) fs.writeFileSync(path.join(f.work, `unrelated-${i}.txt`), '');
  caughtUp().close();
  const listing = core.listSessionDocs(SESSION);
  assert.deepEqual(listing.files.map(d => d.file), [named]);
  assert.equal(listing.behind, true);
  assert.equal(listing.indexBehind, false, 'a scan limit does not keep the pane retrying index catch-up');
});

test('session docs: the latest command\'s folder is searched first, so a budget an older folder spends does not hide it', { skip: skip || POSIX.skip }, (t) => {
  const f = indexFixture(t, core);
  const recent = stampDoc(put(f, 'recent/report.md'), 15);
  fs.mkdirSync(path.join(f.work, 'old'));
  for (let i = 0; i < 4200; i++) fs.writeFileSync(path.join(f.work, 'old', `unrelated-${i}.txt`), '');
  f.claude(SESSION, f.work, [ask('Generate docs', 0), call('a', 'Bash', { command: 'cd old && ./generate' }, 3), bashResult('a', 6),
    call('b', 'Bash', { command: 'cd recent && ./generate' }, 12), bashResult('b', 18)]);
  caughtUp().close();
  const listing = core.listSessionDocs(SESSION);
  assert.deepEqual(listing.files.map(d => d.file), [recent]);
  assert.equal(listing.behind, true);
});

test('session docs: a folder git cannot read (an empty or a broken .git) is walked instead', { skip: skip || POSIX.skip }, (t) => {
  const f = indexFixture(t, core);
  fs.mkdirSync(path.join(f.work, '.git'));
  const generated = stampDoc(put(f, 'out/a/report.md'), 5);
  const broken = path.join(f.work, 'broken');
  fs.mkdirSync(path.join(broken, '.git'), { recursive: true });
  fs.writeFileSync(path.join(broken, '.git', 'HEAD'), 'not a ref\n');
  const inBroken = stampDoc(put(f, 'broken/notes/report.md'), 5);
  f.claude(SESSION, f.work, [ask('Generate docs', 0), call('sh', 'Bash', { command: './generate && cd broken && ./generate' }, 3), bashResult('sh', 6)]);
  caughtUp().close();
  const listing = core.listSessionDocs(SESSION);
  assert.deepEqual(listing.files.map(d => d.file).sort(), [generated, inBroken].sort());
  assert.equal(listing.behind, false);
});

test('session docs: a slow filesystem stops discovery before it reads a directory entry', { skip: skip || POSIX.skip }, (t) => {
  const f = indexFixture(t, core);
  const at = Date.parse('2026-10-01T10:00:05Z');
  const generated = put(f, 'generated.md');
  fs.utimesSync(generated, at / 1000, at / 1000);
  f.claude(SESSION, f.work, [ask('Generate docs', 0), call('sh', 'Bash', { command: './generate' }, 3), bashResult('sh', 6)]);
  caughtUp().close();
  const opendirSync = fs.opendirSync;
  let reads = 0;
  t.mock.method(fs, 'opendirSync', (dir, options) => {
    const handle = opendirSync(dir, options);
    if (dir === f.work) {
      const read = handle.readSync.bind(handle);
      handle.readSync = () => { reads++; return read(); };
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    }
    return handle;
  });
  const listing = core.listSessionDocs(SESSION);
  assert.deepEqual(listing.files, []);
  assert.equal(listing.behind, true);
  assert.equal(reads, 0);
});

test('session docs: citations and picker tokens are read in linear time, whatever the text holds', (t) => {
  // Quadratic matching took seconds on these; linear takes about a millisecond.
  let t0 = performance.now();
  assert.deepEqual(core.docsCitations('](<'.repeat(40000), '/w'), []);
  assert.ok(performance.now() - t0 < 1000, `citations took ${performance.now() - t0} ms`);
  t0 = performance.now();
  assert.deepEqual(core.docsPickerChoices(`${'<'.repeat(20)} `.repeat(20000), { cwd: '/w', isFile: () => false }), []);
  assert.ok(performance.now() - t0 < 1000, `picker took ${performance.now() - t0} ms`);
  // An angle-bracketed destination, which may hold a space, still reads.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-cite-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'b c.md'), '# x\n');
  assert.deepEqual(core.docsCitations('[a](<b c.md>)', dir).map((f) => path.basename(f)), ['b c.md']);
});
