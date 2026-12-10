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

test('session docs: the markdown files a session wrote, newest first, from edits and successful edit actions only', { skip }, (t) => {
  const f = indexFixture(t, core);
  const plan = put(f, 'docs/plan.md');
  const notes = put(f, 'docs/notes.markdown');
  const readOnly = put(f, 'docs/read-only.md');
  const failed = put(f, 'docs/failed.md');
  const fromAction = put(f, 'docs/from-transcript.md');
  put(f, 'src/code.ts', 'x');
  // Captured edits (what the capture hook records, a subagent's included: they sit under the parent session).
  f.store(SESSION, f.work, [
    ['docs/plan.md', null, '# plan', 1_000],
    ['src/code.ts', null, 'x', 5_000],
    ['docs/notes.markdown', null, '# notes', 2_000],
    ['docs/plan.md', '# plan', '# plan 2', 3_000], // the same file again: listed once, at its newest write
  ]);
  // The transcript: a Write capture did not record, a Read, and a failed Write.
  f.claude(SESSION, f.work, [
    ask('Write the docs'),
    call('w1', 'Write', { file_path: fromAction, content: '# t' }, 10), result('w1', false, 11),
    call('r1', 'Read', { file_path: readOnly }, 12), result('r1', false, 13),
    call('w2', 'Write', { file_path: failed, content: '# f' }, 14), result('w2', true, 15),
  ]);
  const ix = caughtUp();
  try {
    const docs = core.sessionDocsFrom(ix.db, SESSION);
    const ts = Object.fromEntries(docs.map((d) => [d.file, d.ts]));
    assert.deepEqual(docs.map((d) => d.file).sort(), [fromAction, notes, plan].sort());
    assert.equal(ts[plan], 3_000, 'a file written twice carries its newest write');
    // Newest first: the transcript's write (2026) is newer than the store's (1970 + seconds).
    assert.deepEqual(docs.map((d) => d.file), [fromAction, plan, notes]);
    assert.ok(!docs.some((d) => d.file === readOnly), 'a file only read is not listed');
    assert.ok(!docs.some((d) => d.file === failed), 'a failed write is not listed');
  } finally { ix.close(); }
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
  assert.deepEqual(core.resolveDocsLink(url.replace('file://', 'file://localhost'), { cwd: '/', home }), { ok: true, file });
  assert.deepEqual(core.resolveDocsLink(url.replace('file://', `file://${os.hostname()}`), { cwd: '/', home }), { ok: true, file });
  const away = core.resolveDocsLink(url.replace('file://', 'file://elsewhere.invalid'), { cwd: '/', home });
  assert.equal(away.ok, false);
  assert.match(away.error, /another machine/);
});

test('session docs: the picker offers the paths on screen that resolve, bottom first, then the session\'s files', (t) => {
  const { home, cwd } = tree(t);
  const screen = [
    'Wrote docs/plan.md and src/app.ts:7',
    'see "my notes.md"? no: only whole tokens',
    'missing: docs/gone.md, folder dir.md',
    'Updated `b.md`.',
    'docs/pl', // clipped at the edge: offered only if it resolves
  ].join('\n');
  const extra = [path.join(cwd, 'docs/plan.md'), path.join(home, 'todo.md')];
  assert.deepEqual(core.docsPickerChoices(screen, { cwd, home, files: extra }), [
    { file: path.join(cwd, 'b.md') },
    { file: path.join(cwd, 'docs/plan.md') },
    { file: path.join(cwd, 'src/app.ts'), line: 7 },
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

test('session docs: `oak docs __open` runs from its own bundle, which holds neither the terminal app nor the full CLI', () => {
  const dist = path.resolve(__dirname, '../../cli/dist');
  const modules = [...fs.readFileSync(path.join(dist, 'docs-open.js'), 'utf8').matchAll(/^\/\/ (\S+\.js)$/gm)].map(([, m]) => m);
  assert.ok(modules.includes('../core/dist/session-docs.js'), 'control: the module comments are read');
  assert.ok(!modules.some((m) => m.startsWith('../tui/')), 'no terminal app');
  assert.ok(!modules.includes('../core/dist/index.js'), 'core module by module, not its index');
  // The launcher sends the command there: a bad reason is refused by the opener's own usage line.
  const r = require('node:child_process').spawnSync(process.execPath, [path.join(dist, 'index.js'), 'docs', '__open', '--reason', 'nope'], { encoding: 'utf8', timeout: 15000 });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^oak: --reason focus\|capture\|demand\|link\|click$/m);
});
