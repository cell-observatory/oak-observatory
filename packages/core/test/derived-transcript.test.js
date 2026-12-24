const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { gitDir: makeGitDir } = require('../../../test/fixtures/git.cjs');
const os = require('node:os');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const v8 = require('node:v8');
const zlib = require('node:zlib');
const dist = process.env.OAK_DERIVE_TEST_DIST || path.resolve(__dirname, '../dist');
const core = require(dist);
let cache;
try { cache = require(path.join(dist, 'derived-transcript.js')); }
catch { cache = { clearTranscriptFactsMemory() {}, withoutTranscriptFactsCache: f => f() }; }
const worker = path.join(__dirname, 'fixtures/derive-worker.cjs');

function fixture(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-derive-'));
  const previous = { ...process.env };
  process.env.CLAUDE_CONFIG_DIR = path.join(base, 'claude');
  process.env.CODEX_HOME = path.join(base, 'codex');
  const cwd = path.join(base, 'workspace'), session = 'facts-session';
  fs.mkdirSync(cwd, { recursive: true });
  makeGitDir(path.join(cwd, '.git'));
  fs.mkdirSync(core.projectDir(cwd), { recursive: true });
  core.ensureStore(session); fs.writeFileSync(core.logPath(session), '');
  const file = path.join(core.projectDir(cwd), session + '.jsonl');
  const cacheDir = path.join(core.rootDir(), 'changemap-cache', session);
  const row = (ts, role, content, extra = {}) => ({ cwd, timestamp: new Date(1800000000000 + ts).toISOString(), message: { role, content }, ...extra });
  const call = (ts, id, name = 'Edit', input = { file_path: path.join(cwd, 'demo') }) => row(ts, 'assistant', [{ type: 'tool_use', id, name, input }]);
  const result = (ts, id, content = 'ok', is_error = false) => row(ts, 'user', [{ type: 'tool_result', tool_use_id: id, content, is_error }]);
  const jsonl = rows => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
  const factsFiles = () => fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).filter(n => n.startsWith('transcript-facts-') && n.endsWith('.json')).map(n => path.join(cacheDir, n)) : [];
  const facts = () => ({ actions: core.parseTranscriptActions(file), names: core.taskNamings(file), snaps: core.taskSnaps(file), insights: core.transcriptInsights(cwd, session) });
  const full = () => cache.withoutTranscriptFactsCache(facts);
  // Restore in place: since Node 24.23 a replaced process.env object no longer reaches child processes.
  t.after(() => {
    cache.clearTranscriptFactsMemory();
    for (const k of Object.keys(process.env)) if (!(k in previous)) delete process.env[k];
    Object.assign(process.env, previous);
    fs.rmSync(base, { recursive: true, force: true });
  });
  return { base, cwd, session, file, cacheDir, row, call, result, jsonl, factsFiles, facts, full };
}
function child(f, args = [f.file], env = {}) {
  const out = path.join(f.base, `out-${crypto.randomBytes(4).toString('hex')}`), err = out + '.err';
  const fd = fs.openSync(out, 'w'), ef = fs.openSync(err, 'w');
  let r;
  try { r = cp.spawnSync(process.execPath, [worker, ...args], { env: { ...process.env, ...env }, stdio: ['ignore', fd, ef] }); }
  finally { fs.closeSync(fd); fs.closeSync(ef); }
  assert.equal(r.status, 0, String(r.error || fs.readFileSync(err, 'utf8')));
  return JSON.parse(fs.readFileSync(out, 'utf8'));
}
function countReads(file, fn) {
  const open = fs.openSync, close = fs.closeSync, read = fs.readSync, readFile = fs.readFileSync;
  const fds = new Set(); let bytes = 0;
  fs.openSync = function (p, ...args) { const fd = open.call(this, p, ...args); if (String(p) === file) fds.add(fd); return fd; };
  fs.closeSync = function (fd) { fds.delete(fd); return close.call(this, fd); };
  fs.readSync = function (fd, ...args) { const n = read.call(this, fd, ...args); if (fds.has(fd)) bytes += n; return n; };
  fs.readFileSync = function (p, ...args) { if (String(p) === file) bytes += fs.statSync(file).size; return readFile.call(this, p, ...args); };
  try { return { value: fn(), get bytes() { return bytes; } }; }
  finally { fs.openSync = open; fs.closeSync = close; fs.readSync = read; fs.readFileSync = readFile; }
}
function largePrefix(f) {
  fs.writeFileSync(f.file, f.jsonl([f.row(0, 'user', 'start'), f.row(1, 'assistant', [{ type: 'thinking', thinking: 'reasoning crosses the cursor' }]), f.call(2, 'delayed')]));
  fs.appendFileSync(f.file, f.jsonl(Array.from({ length: 80 }, () => ({ ignored: 'x'.repeat(65536) }))));
}

test('derived facts: subagent and process consumers resume across a fresh-process append', t => {
  const f = fixture(t); largePrefix(f);
  const dir = path.join(core.projectDir(f.cwd), f.session, 'subagents'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent-child.jsonl'), f.jsonl([{ ...f.call(3, 'child-read', 'Read', { file_path: 'demo' }), isSidechain: true }]));
  fs.appendFileSync(f.file, f.jsonl([
    f.call(3, 'spawn', 'Agent', { description: 'Complete description', subagent_type: 'Explore' }),
    f.call(4, 'shell', 'Bash', { command: 'printf ready', run_in_background: true }),
  ]));
  const args = ['dependents', f.file, f.cwd, f.session], env = { OAK_DERIVE_FIXED_NOW: '1801000000000' };
  child(f, args, env);
  const added = f.jsonl([
    { ...f.result(5, 'spawn'), toolUseResult: { agentId: 'child', status: 'completed', totalTokens: 17 } },
    { ...f.result(6, 'shell'), toolUseResult: { backgroundTaskId: 'background' } },
    { timestamp: new Date(1800000000007).toISOString(), content: '<task-notification><task-id>background</task-id><status>completed</status><summary>exit code 3</summary></task-notification>' },
  ]);
  fs.appendFileSync(f.file, added);
  const after = child(f, args, env);
  t.diagnostic(JSON.stringify({ historyBytes: fs.statSync(f.file).size - Buffer.byteLength(added), appendedBytes: Buffer.byteLength(added), readBytes: after.bytes }));
  assert.ok(after.bytes <= Buffer.byteLength(added) + 1024, `dependent parsers read ${after.bytes} bytes`);
  assert.equal(after.subagents[0].description, 'Complete description');
  assert.equal(after.subagents[0].tokens, 17);
  assert.equal(after.processes[0].exitCode, 3);
  const warm = child(f, args, env);
  assert.ok(warm.bytes <= 512, `warm dependent parsers read ${warm.bytes} bytes`);
  const { bytes, ...payload } = after, { bytes: ignored, ...uncached } = child(f, args, { ...env, OAK_DERIVE_NO_CACHE: '1' });
  assert.deepEqual(payload, uncached);
});

test('derived facts: subagent todos and vitals resume without historical body reads', t => {
  const f = fixture(t), dir = path.join(core.projectDir(f.cwd), f.session, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  const sub = path.join(dir, 'agent-child.jsonl');
  fs.writeFileSync(f.file, f.jsonl([f.row(0, 'user', 'start')]));
  fs.writeFileSync(sub, f.jsonl([
    { ...f.call(1, 'todos', 'TodoWrite', { todos: [{ content: 'First task', status: 'in_progress' }] }), isSidechain: true },
    ...Array.from({ length: 80 }, () => ({ ignored: 'x'.repeat(65536) })),
  ]));
  const args = ['dependents', sub, f.cwd, f.session], env = { OAK_DERIVE_FIXED_NOW: '1801000000000' };
  child(f, args, env);
  const added = f.jsonl([{ ...f.call(5, 'next-todos', 'TodoWrite', { todos: [{ content: 'Complete 猫😀 task', status: 'in_progress' }] }), isSidechain: true },
    { timestamp: new Date(1800000000006).toISOString(), isSidechain: true, effort: 'high', message: { role: 'assistant', model: 'claude-opus-4-8', usage: { input_tokens: 3, output_tokens: 5, cache_creation_input_tokens: 7, cache_read_input_tokens: 1000 }, content: [] } }]);
  fs.appendFileSync(sub, added);
  const value = child(f, args, env), digest = value.digests[0];
  t.diagnostic(JSON.stringify({ subagentHistoryBytes: fs.statSync(sub).size - Buffer.byteLength(added), appendedBytes: Buffer.byteLength(added), readBytesIncludingPhaseTail: value.bytes }));
  assert.ok(value.bytes <= Buffer.byteLength(added) + 65536 + 1024, 'only appended facts, guards and the bounded live-phase tail');
  assert.equal(digest.currentTask, 'Complete 猫😀 task');
  assert.equal(digest.tokens, 15);
  assert.equal(digest.tokensCacheRead, 1000);
  assert.equal(digest.model, 'Opus 4.8');
  assert.equal(digest.effort, 'high');
});

test('derived facts: fleet and subagents share one enumeration per batch and refresh membership', t => {
  const f = fixture(t); fs.writeFileSync(f.file, f.jsonl([f.row(0, 'user', 'start')]));
  const dir = path.join(core.projectDir(f.cwd), f.session, 'subagents'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent-first.jsonl'), f.jsonl([{ ...f.call(1, 'read', 'Read'), isSidechain: true }]));
  const original = fs.readdirSync, counts = new Map();
  fs.readdirSync = function (p, ...args) {
    // The live phase reader also scans child activity; it is outside the membership inventory.
    if (!new Error().stack.includes('newestChildActivityMs')) counts.set(String(p), (counts.get(String(p)) || 0) + 1);
    return original.call(this, p, ...args);
  };
  try {
    core.withDerivedInventory(() => {
      for (let i = 0; i < 3; i++) { core.listSiblings(f.cwd, f.session); core.listRepoSiblings(f.cwd, f.session); core.parseSubagents(f.cwd, f.session); core.subagentDigests(f.cwd, f.session); }
      fs.writeFileSync(path.join(dir, 'agent-next.jsonl'), f.jsonl([{ ...f.call(2, 'next', 'Read'), isSidechain: true }]));
      assert.equal(core.parseSubagents(f.cwd, f.session).length, 1, 'membership is fixed within the batch');
    });
  } finally { fs.readdirSync = original; }
  assert.equal(counts.get(dir), 1, 'one subagent enumeration');
  assert.equal(counts.get(core.projectDir(f.cwd)), 1, 'one project enumeration');
  assert.equal(core.withDerivedInventory(() => core.parseSubagents(f.cwd, f.session)).length, 2);
});

test('derived facts: subagent digests invalidate on parent results and metadata-only updates', t => {
  const f = fixture(t), dir = path.join(core.projectDir(f.cwd), f.session, 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(f.file, f.jsonl([f.call(1, 'spawn', 'Agent', { description: 'Full spawn description' })]));
  fs.writeFileSync(path.join(dir, 'agent-child.jsonl'), f.jsonl([{ ...f.call(2, 'child-read', 'Read'), isSidechain: true }]));
  const meta = path.join(dir, 'agent-child.meta.json');
  fs.writeFileSync(meta, JSON.stringify({ agentType: 'Explore', description: 'Sidecar description' }));
  assert.equal(core.subagentDigests(f.cwd, f.session)[0].description, 'Sidecar description');
  fs.appendFileSync(f.file, f.jsonl([{ ...f.result(3, 'spawn'), toolUseResult: { agentId: 'child', status: 'completed', totalTokens: 29 } }]));
  const completed = core.subagentDigests(f.cwd, f.session)[0];
  assert.equal(completed.description, 'Full spawn description');
  assert.equal(completed.tokens, 29);
  fs.writeFileSync(meta, JSON.stringify({ agentType: 'Reviewer', description: 'Sidecar description' }));
  assert.equal(core.subagentDigests(f.cwd, f.session)[0].agentType, 'Reviewer');
});

test('derived facts: deferred process ends and kills preserve full-replay precedence after every append', t => {
  const f = fixture(t), args = ['dependents', f.file, f.cwd, f.session], env = { OAK_DERIVE_FIXED_NOW: '1801000000000' };
  const done = (ts, id, tool, code) => ({ timestamp: new Date(1800000000000 + ts).toISOString(), content:
    `<task-notification><task-id>${id}</task-id><tool-use-id>${tool}</tool-use-id><status>completed</status><summary>exit code ${code}</summary></task-notification>` });
  const rows = [
    f.call(1, 'a', 'Bash', { command: 'printf a', run_in_background: true }),
    done(2, 'background-a', 'a', 1),
    f.call(3, 'b', 'Bash', { command: 'printf b', run_in_background: true }),
    { ...f.result(4, 'b'), toolUseResult: { backgroundTaskId: 'background-b' } },
    f.call(5, 'stop', 'TaskStop', { task_id: 'background-b' }),
    { ...f.result(6, 'a'), toolUseResult: { backgroundTaskId: 'background-a' } },
    done(7, 'background-a', 'a', 2), done(8, 'background-b', 'b', 0), done(9, 'background-a', 'a', 9),
  ];
  fs.writeFileSync(f.file, '');
  for (const [i, row] of rows.entries()) {
    fs.appendFileSync(f.file, f.jsonl([row]));
    const incremental = child(f, args, env).processes;
    const replay = child(f, args, { ...env, OAK_DERIVE_NO_CACHE: '1' }).processes;
    assert.deepEqual(incremental, replay, `record ${i}`);
    if (process.env.OAK_DERIVE_REFERENCE_DIST) assert.deepEqual(incremental,
      child(f, args, { ...env, OAK_DERIVE_TEST_DIST: process.env.OAK_DERIVE_REFERENCE_DIST }).processes, `reference record ${i}`);
  }
  const final = child(f, args, env).processes;
  assert.equal(final.find(p => p.id === 'background-a').exitCode, 2);
  assert.equal(final.find(p => p.id === 'background-b').status, 'completed');
});

test('derived facts: fresh-process hit reads guards, and append reads only new bytes', t => {
  const f = fixture(t); largePrefix(f); f.facts();
  const warm = child(f);
  assert.ok(warm.bytes <= 512, `warm read ${warm.bytes} historical bytes`);
  const added = f.jsonl([f.result(3, 'delayed', 'failure', true), f.call(4, 'next')]);
  fs.appendFileSync(f.file, added);
  const appended = child(f);
  t.diagnostic(JSON.stringify({ historyBytes: fs.statSync(f.file).size - Buffer.byteLength(added), warmBytes: warm.bytes, appendedBytes: Buffer.byteLength(added), readBytes: appended.bytes }));
  assert.ok(appended.bytes <= Buffer.byteLength(added) + 1024);
  assert.equal(appended.actions[0].isError, true);
  assert.equal(appended.actions[1].reasoning, 'reasoning crosses the cursor');
  cache.clearTranscriptFactsMemory(); assert.deepEqual(f.facts(), f.full());
});

test('derived facts: a path whose stat names another device than its open file\'s still saves and reuses its facts (Windows, Node 22.16)', t => {
  // libuv 1.49–1.50 (Node 22.16.0, 24.0–24.1) on Windows 11 24H2 and Server 2025 reads a path's st_dev from a misordered
  // FILE_STAT_BASIC_INFORMATION and an open file's from its volume serial, so fs.statSync and fs.fstatSync never agree on dev.
  const f = fixture(t); largePrefix(f);
  const statSync = fs.statSync;
  fs.statSync = function (...args) { const st = statSync.apply(this, args); if (st) st.dev = typeof st.dev === 'bigint' ? st.dev + 1n : st.dev + 1; return st; };
  try {
    f.facts();
    assert.equal(f.factsFiles().length, 1, 'the first read saved its facts');
    const warm = countReads(f.file, f.facts);
    assert.equal(warm.bytes, 0, 'a second read in the same process reuses the facts it remembered');
    cache.clearTranscriptFactsMemory();
    const fresh = countReads(f.file, f.facts);
    assert.ok(fresh.bytes <= 512, `a read with nothing remembered loaded the saved facts, and read ${fresh.bytes} bytes`);
    assert.deepEqual(fresh.value, f.full());
  } finally { fs.statSync = statSync; }
});

test('derived facts: delayed task results, renames, deletion and todos cross the cursor', t => {
  const f = fixture(t);
  fs.writeFileSync(f.file, f.jsonl([f.row(0, 'user', 'plan'), f.call(1, 'create', 'TaskCreate', { subject: 'first', description: 'whole description' }),
    f.call(2, 'todos', 'TodoWrite', { todos: [{ content: 'todo', status: 'in_progress' }] })]));
  f.facts(); cache.clearTranscriptFactsMemory();
  fs.appendFileSync(f.file, f.jsonl([f.row(3, 'user', 'next ask'), f.result(4, 'create', [{ type: 'text', text: 'Task #9 created' }]),
    f.call(5, 'rename', 'TaskUpdate', { taskId: '9', subject: 'renamed', status: 'in_progress' }),
    f.call(6, 'delete', 'TaskUpdate', { taskId: '9', status: 'deleted' }),
    { type: 'ai-title', aiTitle: 'New title' }]));
  const value = f.facts(); assert.deepEqual(value, f.full());
  assert.deepEqual(value.names.map(n => n.subject), ['first', 'renamed']);
  assert.deepEqual(value.snaps.at(-1).todos, []);
  assert.equal(value.insights.title, 'New title');
  assert.equal(value.insights.todos[0].content, 'todo');
});

test('derived facts: split UTF-8, malformed lines and valid unterminated tails count once', t => {
  const f = fixture(t);
  const prefix = f.jsonl([f.row(0, 'user', 'start')]);
  const tail = Buffer.from(f.jsonl([f.call(1, 'utf', 'TaskCreate', { subject: '猫😀 full text' })]));
  const split = tail.indexOf(Buffer.from('😀')) + 2;
  fs.writeFileSync(f.file, Buffer.concat([Buffer.from(prefix), tail.subarray(0, split)]));
  assert.equal(f.facts().actions.length, 0);
  cache.clearTranscriptFactsMemory(); fs.appendFileSync(f.file, tail.subarray(split, tail.length - 1));
  assert.equal(f.facts().actions.length, 1);
  cache.clearTranscriptFactsMemory(); assert.deepEqual(f.facts(), f.full());
  fs.appendFileSync(f.file, '\nnull\n[]\n{broken}\n' + f.jsonl([f.result(2, 'utf', 'Task #3 created')]));
  const value = f.facts(); assert.equal(value.actions.length, 1);
  assert.equal(value.names[0].subject, '猫😀 full text'); assert.deepEqual(value, f.full());
});

test('derived facts: replacement, truncation and same-size rewrite reset persisted facts', t => {
  const f = fixture(t);
  for (const mode of ['replacement', 'truncation', 'same-size']) {
    fs.writeFileSync(f.file, f.jsonl([f.call(1, 'old'), { ignored: 'x'.repeat(1024) }])); f.facts();
    const st = fs.statSync(f.file); cache.clearTranscriptFactsMemory();
    const text = f.jsonl([f.call(1, 'new'), { ignored: 'x'.repeat(mode === 'truncation' ? 0 : 1024) }]);
    if (mode === 'replacement') { fs.writeFileSync(f.file + '.next', text); fs.renameSync(f.file + '.next', f.file); }
    else fs.writeFileSync(f.file, text);
    if (mode === 'same-size') fs.utimesSync(f.file, st.atime, st.mtime);
    assert.deepEqual(f.facts(), f.full(), mode); assert.equal(f.facts().actions[0].toolUseId, 'new');
  }
});

test('derived facts: prefix and cursor guards reject a rewritten prefix followed by append', t => {
  const f = fixture(t);
  for (const edge of [false, true]) {
    // A relative path keeps `old` inside the last guard window (the 128 bytes before the cursor) whatever
    // the root's length. An absolute one moved it out on Windows, where the root is longer and escaped.
    fs.writeFileSync(f.file, f.jsonl([{ ignored: 'x'.repeat(1024) }, f.call(1, 'old', 'Edit', { file_path: 'demo' })])); f.facts(); cache.clearTranscriptFactsMemory();
    const body = fs.readFileSync(f.file); const needle = edge ? Buffer.from('old') : Buffer.from('xxxxx');
    const offset = body.indexOf(needle); const fd = fs.openSync(f.file, 'r+');
    fs.writeSync(fd, Buffer.from(edge ? 'new' : 'yyyyy'), 0, needle.length, offset); fs.closeSync(fd);
    fs.appendFileSync(f.file, f.jsonl([f.call(2, 'append')]));
    const r = countReads(f.file, f.facts);
    assert.ok(r.bytes > fs.statSync(f.file).size, 'invalid guard causes historical replay');
    assert.deepEqual(r.value, f.full());
  }
});

test('derived facts: main and sidechain policies have separate canonical-path caches', t => {
  const f = fixture(t); fs.writeFileSync(f.file, f.jsonl([f.call(0, 'main'), { ...f.call(1, 'side'), isSidechain: true }]));
  assert.equal(core.parseTranscriptActions(f.file).length, 1);
  assert.equal(core.parseTranscriptActions(f.file, { includeSidechain: true }).length, 2);
  assert.equal(f.factsFiles().length, 2);
  fs.symlinkSync(f.file, path.join(f.base, 'alias.jsonl'));
  cache.clearTranscriptFactsMemory();
  assert.deepEqual(core.parseTranscriptActions(path.join(f.base, 'alias.jsonl')), core.parseTranscriptActions(f.file));
  assert.equal(f.factsFiles().length, 2);
});

test('derived facts: malformed, incompatible and structurally invalid caches rebuild', t => {
  const f = fixture(t); largePrefix(f); f.facts();
  assert.equal(f.factsFiles().length, 1);
  const file = f.factsFiles()[0];
  for (const mode of ['torn', 'checksum', 'version', 'shape', 'prose-index']) {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (mode === 'torn') fs.writeFileSync(file, '{');
    else if (mode === 'checksum') fs.writeFileSync(file, JSON.stringify({ ...j, sha256: 'wrong' }));
    else {
      const c = v8.deserialize(zlib.inflateRawSync(Buffer.from(j.data, 'base64')));
      if (mode === 'version') c.version = -1;
      else if (mode === 'prose-index') c.facts.actions.proseIndex = [{ ts: 1, kind: 'text', offset: -1, length: 20 }];
      else c.facts.tasks.state = [];
      const data = zlib.deflateRawSync(v8.serialize(c));
      fs.writeFileSync(file, JSON.stringify({ data: data.toString('base64'), sha256: crypto.createHash('sha256').update(data).digest('hex') }));
    }
    cache.clearTranscriptFactsMemory(); const r = countReads(f.file, f.facts);
    assert.ok(r.bytes >= fs.statSync(f.file).size, mode); assert.deepEqual(r.value, f.full());
  }
});

test('derived facts: concurrent atomic writers publish a complete private cache', async t => {
  const f = fixture(t); largePrefix(f);
  const run = i => new Promise((resolve, reject) => {
    const fd = fs.openSync(path.join(f.base, `writer-${i}`), 'w');
    const proc = cp.spawn(process.execPath, [worker, f.file], { stdio: ['ignore', fd, fd], env: process.env });
    proc.on('error', reject); proc.on('exit', code => { fs.closeSync(fd); code === 0 ? resolve() : reject(new Error(`writer exit ${code}`)); });
  });
  await Promise.all([run(1), run(2), run(3)]);
  assert.equal(f.factsFiles().length, 1); assert.ok(child(f).bytes <= 512);
  if (process.platform !== 'win32') { // no POSIX modes on Windows
    assert.equal(fs.statSync(f.cacheDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(f.factsFiles()[0]).mode & 0o777, 0o600);
  }
  assert.equal(fs.readdirSync(f.cacheDir).some(n => n.endsWith('.tmp')), false);
});

test('derived facts: deleted stores are not resurrected, including a drop during publication', t => {
  const f = fixture(t); fs.writeFileSync(f.file, f.jsonl([f.call(0, 'first')])); f.facts();
  fs.rmSync(core.storeDir(f.session), { recursive: true }); fs.rmSync(f.cacheDir, { recursive: true });
  cache.clearTranscriptFactsMemory(); fs.appendFileSync(f.file, f.jsonl([f.call(1, 'next')])); f.facts();
  core.cachedChangeMap(f.cwd, f.session, { root: f.cwd, prompts: true });
  // (A sibling's summary is saved without a store too, and not once the session is deleted: `sibling payloads` below.)
  core.sessionPrompts(f.cwd, f.session);
  assert.equal(fs.existsSync(f.cacheDir), false);
  core.ensureStore(f.session); fs.writeFileSync(core.logPath(f.session), ''); cache.clearTranscriptFactsMemory();
  const rename = fs.renameSync;
  fs.renameSync = function (from, to) {
    if (String(to).includes('transcript-facts-')) {
      fs.rmSync(core.storeDir(f.session), { recursive: true, force: true });
      fs.rmSync(f.cacheDir, { recursive: true, force: true });
    }
    return rename.call(this, from, to);
  };
  try { f.facts(); } finally { fs.renameSync = rename; }
  assert.equal(fs.existsSync(f.cacheDir), false);
});

test('derived facts: new and removed subagents recompute overlapping edit authors', t => {
  const f = fixture(t), target = path.join(f.cwd, 'demo');
  const blob = core.writeBlob(f.session, Buffer.from('text'));
  for (const [i, ts] of [[1, 10], [2, 20], [3, 30]]) core.appendLog(f.session, { id: i, file: target, tool: 'Edit', ts: 1800000000000 + ts, beforeBlob: blob, afterBlob: blob, status: 'pending' });
  fs.writeFileSync(f.file, f.jsonl([f.row(1, 'assistant', [{ type: 'text', text: 'main reason' }]), f.call(10, 'main-a'), f.call(30, 'main-b')]));
  assert.equal(core.reasoningByEdit(f.cwd, f.session).get(2), 'main reason');
  assert.deepEqual(core.parseActions(f.cwd, f.session).map(a => a.editId), [1, 2]);
  const dir = path.join(core.projectDir(f.cwd), f.session, 'subagents'); fs.mkdirSync(dir, { recursive: true });
  const sub = path.join(dir, 'agent-child.jsonl');
  fs.writeFileSync(sub, f.jsonl([{ ...f.row(19, 'assistant', [{ type: 'text', text: 'child reason' }]), isSidechain: true }, { ...f.call(20, 'child'), isSidechain: true }]));
  assert.equal(core.reasoningByEdit(f.cwd, f.session).get(2), 'child reason');
  assert.deepEqual(core.parseActions(f.cwd, f.session).map(a => a.editId), [undefined, undefined]);
  fs.unlinkSync(sub);
  assert.equal(core.reasoningByEdit(f.cwd, f.session).get(2), 'main reason');
  assert.deepEqual(core.parseActions(f.cwd, f.session).map(a => a.editId), [1, 2]);
  assert.ok(core.parseTranscriptActions(f.file).every(a => a.editId === undefined));
});

test('derived facts: one project inventory per view batch, refreshed for the next batch', t => {
  const f = fixture(t); fs.writeFileSync(f.file, f.jsonl([f.row(0, 'user', 'start')]));
  const readdir = fs.readdirSync; let reads = 0;
  fs.readdirSync = function (p, ...args) { if (String(p) === core.projectDir(f.cwd)) reads++; return readdir.call(this, p, ...args); };
  try {
    core.withDerivedInventory(() => {
      for (let i = 0; i < 5; i++) core.siblingOverviewCached(f.cwd, 'sibling-' + i, { root: f.cwd });
      core.cachedChangeMap(f.cwd, f.session, { root: f.cwd });
    });
  } finally { fs.readdirSync = readdir; }
  assert.equal(reads, 1);
  fs.writeFileSync(path.join(core.projectDir(f.cwd), 'new-sibling.jsonl'), f.jsonl([f.row(1, 'user', 'new')]));
  assert.equal(core.withDerivedInventory(() => core.cachedChangeMap(f.cwd, f.session, { root: f.cwd })).summary.fleet, 1);
});

// Exercise the actual public CLI payloads, not a parallel projection that could hide a field change.
test('derived facts: CLI runs every synchronous view in the inventory scope', t => {
  const f = fixture(t), cli = path.join(f.base, 'oak.cjs');
  fs.writeFileSync(f.file, f.jsonl([f.row(0, 'user', 'start')]));
  require('esbuild').buildSync({ entryPoints: [process.env.OAK_DERIVE_CLI_SOURCE || path.resolve(__dirname, '../../cli/src/index.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: cli, external: ['node-pty', '@oak-observatory/core', '@oak-observatory/tui'] });
  const value = child(f, ['cli', cli, 'views', '--views', 'sessions,processes', '--session', f.session, '--root', f.cwd], { OAK_DERIVE_REQUIRE_INVENTORY: '1' });
  assert.equal(value.__problems, undefined);
  assert.equal(value.sessions.sessions[0].id, f.session);
  assert.equal(value.processes.session, f.session);
});

// The JetBrains Overview polls the CLI's DEFAULT batch (`views --json` with no --views). This gate
// compared five of those eight, and one of the three blind spots — `observations` — rides a consumer
// the derive pass rewrote: a mutation of its payload kept the gate green. Read
// the list out of the CLI source so the gate and the batch it guards cannot drift apart.
const DEFAULT_VIEWS = /const DEFAULT = '([^']+)'/.exec(
  fs.readFileSync(path.resolve(__dirname, '../../cli/src/index.ts'), 'utf8'))[1];

test('derived facts: cached and uncached CLI payloads deeply equal for every fixture and benchmark copy', t => {
  const f = fixture(t), cli = path.join(f.base, 'oak.cjs');
  require('esbuild').buildSync({ entryPoints: [path.resolve(__dirname, '../../cli/src/index.ts')], bundle: true, platform: 'node', format: 'cjs', outfile: cli, external: ['node-pty', '@oak-observatory/core', '@oak-observatory/tui'] });
  const resetDerived = () => {
    fs.rmSync(f.cacheDir, { recursive: true, force: true });
    fs.rmSync(path.join(core.rootDir(), 'session-meta'), { recursive: true, force: true });
  };
  const inputs = [];
  function walk(dir) { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory() && e.name !== 'subagents') walk(p); else if (e.isFile() && e.name.endsWith('.jsonl')) inputs.push(p); } }
  walk(__dirname);
  if (process.env.OAK_DERIVE_BENCHMARK) inputs.push(process.env.OAK_DERIVE_BENCHMARK);
  for (const source of inputs) {
    // Ensure repo-scoped multitask actually includes this copied session. Keep every source record.
    fs.writeFileSync(f.file, JSON.stringify({ cwd: f.cwd }) + '\n');
    const src = fs.openSync(source, 'r'), dest = fs.openSync(f.file, 'a'), chunk = Buffer.alloc(65536);
    try {
      let n; while ((n = fs.readSync(src, chunk, 0, chunk.length, null))) fs.writeSync(dest, chunk, 0, n);
      fs.writeSync(dest, '\n' + JSON.stringify({ cwd: f.cwd }) + '\n'); // the copied fixture resumes in this workspace
    }
    finally { fs.closeSync(src); fs.closeSync(dest); }
    const subs = path.join(core.projectDir(f.cwd), f.session, 'subagents');
    fs.rmSync(path.dirname(subs), { recursive: true, force: true });
    const sourceSubs = source === process.env.OAK_DERIVE_BENCHMARK && process.env.OAK_DERIVE_BENCHMARK_SUBAGENTS
      ? process.env.OAK_DERIVE_BENCHMARK_SUBAGENTS : path.join(source.slice(0, -6), 'subagents');
    if (fs.existsSync(sourceSubs)) fs.cpSync(sourceSubs, subs, { recursive: true, preserveTimestamps: true });
    cache.clearTranscriptFactsMemory();
    resetDerived();
    // Discard unrelated persisted asks/usage by using the same freshly copied bytes for both runs.
    const args = ['cli', cli, 'views', '--views', DEFAULT_VIEWS, '--json', '--session', f.session, '--root', f.cwd];
    const env = { OAK_DERIVE_FIXED_NOW: '1801000000000', OAK_DERIVE_CWD: f.cwd };
    const uncached = child(f, args, { ...env, OAK_DERIVE_NO_CACHE: '1' });
    assert.equal(uncached.__problems, undefined, path.basename(source));
    assert.deepEqual(Object.keys(uncached).filter(k => k !== 'bytes').sort(), DEFAULT_VIEWS.split(',').sort(),
      'every view JetBrains asks for is in the comparison');
    assert.ok(uncached.multitask.agents.some(a => a.session === f.session), 'multitask must exercise the selected session');
    if (fs.existsSync(sourceSubs)) {
      assert.ok(uncached.multitask.agents.find(a => a.session === f.session).subagents.length > 0, 'subagent payload must be nonempty');
      assert.ok(uncached.sessions.sessions.some(s => s.id === f.session), 'sessions must include the parent');
    }
    resetDerived();
    const cold = child(f, args, env), warm = child(f, args, env);
    if (!process.env.OAK_DERIVE_REFERENCE_DIST) t.diagnostic('reference-dist arm NOT run: set OAK_DERIVE_REFERENCE_DIST=<path to a built core dist of the base commit> to compare against the original implementation; only cached-vs-uncached equality was verified');
    if (process.env.OAK_DERIVE_REFERENCE_DIST) {
      resetDerived();
      const original = child(f, args, { ...env, OAK_DERIVE_TEST_DIST: process.env.OAK_DERIVE_REFERENCE_DIST });
      assert.deepEqual(cold, original, `original parser ${path.basename(source)}`);
    }
    assert.deepEqual(cold, uncached, `cold ${path.basename(source)}`);
    assert.deepEqual(warm, uncached, `warm ${path.basename(source)}`);
    t.diagnostic(`Deep equality: ${path.basename(source)} (${fs.statSync(source).size} bytes), the CLI DEFAULT view batch, subagents=${fs.existsSync(sourceSubs)}`);
  }
  assert.ok(inputs.length >= 3);
});

test('derived facts: prompt projection persists and invalidates after results and malformed payloads', t => {
  const f = fixture(t); largePrefix(f);
  const original = core.sessionPrompts(f.cwd, f.session);
  const warm = child(f, ['prompts', f.file, f.cwd, f.session]);
  assert.equal(warm.bytes, 0, 'finished prompt projection needs no transcript body');
  assert.deepEqual(warm.prompts, original);
  const slot = fs.readdirSync(f.cacheDir).find(n => /^prompts-.*\.json$/.test(n));
  assert.ok(slot);
  const file = path.join(f.cacheDir, slot), j = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...j, value: [null] }));
  assert.deepEqual(core.sessionPrompts(f.cwd, f.session), original, 'malformed projection is recomputed');
  fs.appendFileSync(f.file, f.jsonl([f.result(5, 'delayed', 'failed', true)]));
  const next = child(f, ['prompts', f.file, f.cwd, f.session]);
  assert.equal(next.prompts[0].errors, 1);
  assert.ok(next.bytes < 2048, 'append advances the shared facts even after the outer projection expires');
});

test('derived facts: missing and non-file sources remain empty', t => {
  const f = fixture(t);
  assert.deepEqual(core.parseTranscriptActions(f.file), []);
  assert.deepEqual(core.taskSnaps(f.cwd), []);
  assert.deepEqual(core.parseTranscriptActions(f.cwd), []);
});

test('derived facts: benchmark cursor reads only a 2 KB append and guards', { skip: !process.env.OAK_DERIVE_BENCHMARK && 'set OAK_DERIVE_BENCHMARK=<a large local transcript> — cursor read amplification NOT verified' }, t => {
  const f = fixture(t); fs.copyFileSync(process.env.OAK_DERIVE_BENCHMARK, f.file);
  const initial = f.facts().actions.length;
  const row = f.result(1, 'benchmark-unmatched', '');
  row.message.content[0].content = 'x'.repeat(2048 - Buffer.byteLength(f.jsonl([row])));
  const append = f.jsonl([row]); assert.equal(Buffer.byteLength(append), 2048);
  fs.appendFileSync(f.file, append);
  const after = child(f);
  t.diagnostic(JSON.stringify({ sourceBytes: fs.statSync(f.file).size - 2048, appendedBytes: 2048, readBytes: after.bytes }));
  assert.equal(after.actions.length, initial);
  // 2048 appended + two stamps of GUARD_WINDOWS x GUARD_BYTES (verify, then re-stamp). The guards
  // are a CONSTANT, whatever the transcript's size, which is the property this budget protects.
  assert.ok(after.bytes <= 2048 + 2 * 512, `cursor fetched ${after.bytes} bytes`);
});

test('derived facts: benchmark subagent and process parsers read only the 2 KB append and guards', {
  skip: !process.env.OAK_DERIVE_BENCHMARK && 'set OAK_DERIVE_BENCHMARK=<a large local transcript> — cursor read amplification NOT verified',
}, t => {
  const f = fixture(t); fs.copyFileSync(process.env.OAK_DERIVE_BENCHMARK, f.file);
  const dir = path.join(core.projectDir(f.cwd), f.session, 'subagents'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent-child.jsonl'), f.jsonl([{ ...f.call(0, 'child-read', 'Read'), isSidechain: true }]));
  const args = ['dependents', f.file, f.cwd, f.session], env = { OAK_DERIVE_FIXED_NOW: '1801000000000' };
  child(f, args, env);
  const row = f.result(1, 'benchmark-unmatched', '');
  row.message.content[0].content = 'x'.repeat(2048 - Buffer.byteLength(f.jsonl([row])));
  fs.appendFileSync(f.file, f.jsonl([row]));
  const after = child(f, args, env);
  t.diagnostic(JSON.stringify({ sourceBytes: fs.statSync(f.file).size - 2048, appendedBytes: 2048, dependentReadBytes: after.bytes }));
  assert.ok(after.bytes <= 4096, `dependent parsers fetched ${after.bytes} bytes`);
});

test('derived facts: benchmark parent facts stay warm through its subagent inventory', {
  skip: (!process.env.OAK_DERIVE_BENCHMARK || !process.env.OAK_DERIVE_BENCHMARK_SUBAGENTS)
    && 'set OAK_DERIVE_BENCHMARK=<a large local transcript> and OAK_DERIVE_BENCHMARK_SUBAGENTS=<its subagents dir> — parent cache retention NOT verified',
}, t => {
  const f = fixture(t); fs.copyFileSync(process.env.OAK_DERIVE_BENCHMARK, f.file);
  fs.cpSync(process.env.OAK_DERIVE_BENCHMARK_SUBAGENTS, path.join(core.projectDir(f.cwd), f.session, 'subagents'), { recursive: true, preserveTimestamps: true });
  f.facts();
  const mainSlot = f.factsFiles()[0];
  core.parseSubagents(f.cwd, f.session);
  cache.clearTranscriptFactsMemory();
  const read = fs.readFileSync; let loads = 0;
  fs.readFileSync = function (p, ...args) { if (String(p) === mainSlot) loads++; return read.call(this, p, ...args); };
  try {
    core.withDerivedInventory(() => { core.parseSubagents(f.cwd, f.session); core.sessionProcesses(f.cwd, f.session); });
  } finally { fs.readFileSync = read; }
  t.diagnostic(JSON.stringify({ parentCacheLoads: loads }));
  assert.equal(loads, 1, 'child facts must not evict the parent before attribution and process projection reuse it');
});

// The benchmark above needs a private transcript, so no gate ran it. The same
// property on synthetic data: a parent and its children sized to overflow the 32 MiB this memory once had
// and to fit the memory it has now. At 32 MiB the children evict the parent mid-batch and its cache is
// decoded again for the process projection.
test('derived facts: a large parent stays warm through its subagent inventory (synthetic)', t => {
  const f = fixture(t);
  const turns = (n, prefix, sidechain) => Array.from({ length: n }, (_, i) => ({
    ...f.row(i, 'assistant', [{ type: 'text', text: `${prefix} ${i} ` + 'reasoning '.repeat(200) },
      { type: 'tool_use', id: `${prefix}-${i}`, name: 'Edit', input: { file_path: path.join(f.cwd, 'demo') } }]),
    ...(sidechain ? { isSidechain: true } : {}) }));
  fs.writeFileSync(f.file, f.jsonl(turns(2900, 'main', false))); // ~24 MiB of facts in memory
  const dir = path.join(core.projectDir(f.cwd), f.session, 'subagents'); fs.mkdirSync(dir, { recursive: true });
  for (let c = 0; c < 8; c++) fs.writeFileSync(path.join(dir, `agent-child${c}.jsonl`), f.jsonl(turns(250, `child${c}`, true))); // ~2 MiB each
  f.facts();
  const mainSlot = f.factsFiles()[0];
  core.parseSubagents(f.cwd, f.session);
  cache.clearTranscriptFactsMemory();
  const read = fs.readFileSync; let loads = 0;
  fs.readFileSync = function (p, ...args) { if (String(p) === mainSlot) loads++; return read.call(this, p, ...args); };
  try {
    core.withDerivedInventory(() => { core.parseSubagents(f.cwd, f.session); core.sessionProcesses(f.cwd, f.session); });
  } finally { fs.readFileSync = read; }
  assert.equal(loads, 1, 'child facts must not evict the parent before attribution and process projection reuse it');
});

// A long-lived host (the terminal app's worker, VS Code) folds several large sibling transcripts in turn. At 64 MiB
// three of ~24 MiB each evicted one another on every pass, so each pass re-read all of them; the memory now holds
// them together (2026-12-07).
test('derived facts: three large transcripts stay warm together in one process (synthetic)', t => {
  const f = fixture(t);
  const turns = (n, prefix) => Array.from({ length: n }, (_, i) =>
    f.row(i, 'assistant', [{ type: 'text', text: `${prefix} ${i} ` + 'reasoning '.repeat(200) },
      { type: 'tool_use', id: `${prefix}-${i}`, name: 'Edit', input: { file_path: path.join(f.cwd, 'demo') } }]));
  const files = ['big-a', 'big-b', 'big-c'].map((id) => {
    const file = path.join(core.projectDir(f.cwd), `${id}.jsonl`);
    fs.writeFileSync(file, f.jsonl(turns(2900, id))); // ~24 MiB of facts in memory each
    return file;
  });
  cache.clearTranscriptFactsMemory();
  const pass = () => {
    const open = fs.openSync, read = fs.readSync, readFile = fs.readFileSync;
    const fds = new Set(); let bytes = 0;
    fs.openSync = function (p, ...args) { const fd = open.call(this, p, ...args); if (files.includes(String(p))) fds.add(fd); return fd; };
    fs.readSync = function (fd, ...args) { const n = read.call(this, fd, ...args); if (fds.has(fd)) bytes += n; return n; };
    fs.readFileSync = function (p, ...args) { const out = readFile.call(this, p, ...args); if (files.includes(String(p))) bytes += out.length; return out; };
    try { for (const file of files) cache.transcriptFacts(file); } finally { fs.openSync = open; fs.readSync = read; fs.readFileSync = readFile; }
    return bytes;
  };
  const cold = pass();
  assert.ok(cold >= 3 * fs.statSync(files[0]).size, `the first pass folds every transcript (read ${cold} bytes)`); // positive control
  const warm = pass();
  assert.ok(warm < 1024 * 1024, `the second pass reads ${warm} bytes: the facts were evicted and folded again`);
});

test('derived facts: persisted relative edit paths resolve in the consuming process', t => {
  const f = fixture(t);
  core.appendLog(f.session, { id: 1, file: path.join(f.cwd, 'relative.ts'), tool: 'Edit', ts: 1800000000001, beforeBlob: null, afterBlob: null, status: 'pending' });
  fs.writeFileSync(f.file, f.jsonl([f.row(0, 'assistant', [{ type: 'text', text: 'relative reasoning' }]), f.call(1, 'relative', 'Edit', { file_path: 'relative.ts' })]));
  core.parseTranscriptActions(f.file); // persisted from a different working directory
  const next = child(f, ['reasoning', f.file, f.cwd, f.session], { OAK_DERIVE_CWD: f.cwd });
  assert.deepEqual(next.reasoning, [[1, 'relative reasoning']]);
});

// The schema version is part of the cache FILE NAME, so the
// generation a bump supersedes is addressed by nothing — it used to survive every `oak clean`
// forever, one dead file per transcript per bump (hundreds of files on a real store).
test('derived facts: a schema bump leaves no stale generation behind after a prune', t => {
  const f = fixture(t);
  fs.writeFileSync(f.file, f.jsonl([f.call(0, 'read-one', 'Read', { file_path: 'a.ts' })]));
  f.facts();
  const live = f.factsFiles().map(p => path.basename(p));
  assert.equal(live.length, 1, 'positive control: the real reader wrote exactly one facts payload');
  const version = Number(/^transcript-facts-v(\d+)-/.exec(live[0])[1]);
  assert.equal(version, cache.TRANSCRIPT_FACTS_VERSION, 'the name carries the live schema');
  // Two earlier generations of the same transcript, named the way those builds named them — plus a
  // PRE-VERSIONING name, which carries no v<N> at all and matched no sweep until this release.
  const older = [`transcript-facts-${'a'.repeat(64)}.json`,
    ...[version - 1, version - 2].map((v, i) => `transcript-facts-v${v}-${String(i).repeat(64)}.json`)];
  for (const name of older) fs.writeFileSync(path.join(f.cacheDir, name), JSON.stringify({ sha256: 'unreadable', data: '' }));
  // A publication in flight must survive the sweep: it is the live name plus a .tmp suffix.
  const inFlight = path.join(f.cacheDir, `${live[0]}.${process.pid}.deadbeef.tmp`);
  fs.writeFileSync(inFlight, 'partial');
  assert.equal(f.factsFiles().length, 4);
  const pruned = core.pruneStaleMaps(f.session);
  assert.equal(pruned.removed, older.length, 'every superseded generation is reclaimed');
  assert.ok(pruned.bytes > 0);
  assert.deepEqual(f.factsFiles().map(p => path.basename(p)), live, 'and only the live generation is left');
  assert.equal(fs.readFileSync(inFlight, 'utf8'), 'partial', 'a publication in flight is not swept');
  fs.rmSync(inFlight);
  assert.equal(core.pruneStaleMaps(f.session).removed, 0, 'a second sweep finds nothing');
  assert.deepEqual(f.facts().actions.map(a => a.target), ['a.ts'], 'the surviving cache still answers');
});

// Editing a fold and rebuilding was a silent no-op on any session whose
// facts were already cached: the cursor sits at EOF, so the persisted answer came back and the new
// code never ran. The folds' own source text is part of the cache key, so it cannot happen again.
test('derived facts: an edited fold cannot be served from the cache the old fold wrote', t => {
  const f = fixture(t);
  fs.writeFileSync(f.file, f.jsonl([
    f.call(0, 'shell', 'Bash', { command: 'printf ready' }),
    f.call(1, 'read-one', 'Read', { file_path: 'a.ts' }),
  ]));
  const warm = child(f);
  assert.deepEqual(warm.actions.map(a => a.tool).sort(), ['Bash', 'Read'], 'both calls are cached');
  const before = f.factsFiles();
  assert.equal(before.length, 1);

  // A contributor-shaped edit to a fold, in a COPY of the built dist: Bash calls stop being recorded.
  const edited = path.join(f.base, 'dist-edited');
  fs.cpSync(dist, edited, { recursive: true });
  const actions = path.join(edited, 'actions.js');
  const source = fs.readFileSync(actions, 'utf8');
  const marker = 'function foldActionFacts(state, o, includeSidechain, offset, length) {';
  assert.ok(source.includes(marker), 'positive control: the fold is where the key hashes it from');
  fs.writeFileSync(actions, source.replace(marker, `${marker}\n    if (o?.message?.content?.[0]?.name === 'Bash') return;`));

  // The copy lives outside the workspace, so bare requires ('diff', 'smol-toml') need NODE_PATH.
  const modules = path.resolve(__dirname, '../../../node_modules');
  const after = child(f, [f.file], { OAK_DERIVE_TEST_DIST: edited, NODE_PATH: modules });
  assert.deepEqual(after.actions.map(a => a.tool), ['Read'], 'the edited fold runs, against the very same transcript');
  const files = f.factsFiles();
  assert.equal(files.length, 2, 'it keyed its own cache instead of overwriting the other build');
  assert.deepEqual(child(f).actions.map(a => a.tool).sort(), ['Bash', 'Read'], 'and the unedited build is unaffected');
  t.diagnostic(JSON.stringify({ before: before.map(p => path.basename(p)), after: files.map(p => path.basename(p)) }));
});

// Two guards proved only that the first and last 128 bytes survived: a same-size
// rewrite of the INTERIOR plus an append passed as a pure append and republished obsolete facts.
test('derived facts: an interior rewrite under an append is detected, not folded onto', t => {
  const f = fixture(t);
  const pad = n => ({ ignored: 'p'.repeat(n) });
  const body = f.jsonl([pad(200), f.call(1, 'one', 'Read', { file_path: 'old-path' }), pad(200)]);
  fs.writeFileSync(f.file, body);
  assert.deepEqual(f.facts().actions.map(a => a.target), ['old-path']);
  cache.clearTranscriptFactsMemory(); // the persisted cache is the thing under test
  fs.writeFileSync(f.file, body.replaceAll('old-path', 'new-path') + f.jsonl([f.call(2, 'two', 'Read', { file_path: 'appended' })]));
  const cached = f.facts().actions.map(a => a.target);
  t.diagnostic(JSON.stringify({ cached, uncached: f.full().actions.map(a => a.target) }));
  assert.deepEqual(cached, ['new-path', 'appended'], 'the rewritten region is reparsed');
  assert.deepEqual(cached, f.full().actions.map(a => a.target), 'cached and uncached agree');
});

test('derived facts: prose stores byte locations and the feed reads only its selected lines', t => {
  const f = fixture(t);
  const prose = require(path.join(dist, 'actions.js'));
  const text = 'Complete 猫😀 reply '.repeat(500);
  const thought = 'Private plan '.repeat(2000);
  const rows = Array.from({ length: 30 }, (_, i) => f.row(i, 'assistant', [
    { type: 'thinking', thinking: thought }, { type: 'text', text: '  ' + text + '  ' },
    { type: 'text', text: 'final block' },
  ]));
  fs.writeFileSync(f.file, f.jsonl(rows));
  f.facts();
  const saved = v8.deserialize(zlib.inflateRawSync(Buffer.from(JSON.parse(fs.readFileSync(f.factsFiles()[0])).data, 'base64')));
  assert.ok(saved.facts.actions.prose === undefined, 'the shared facts retain no prose bodies');
  const index = saved.facts.actions.proseIndex;
  assert.equal(index.length, 60);
  assert.deepEqual(Object.keys(index[0]).sort(), ['kind', 'length', 'offset', 'ts']);
  assert.equal(index[0].length, Buffer.byteLength(JSON.stringify(rows[0])));
  const picked = index.slice(-2);
  const read = countReads(f.file, () => prose.readTranscriptProse(f.file, picked));
  assert.equal(read.bytes, picked[0].length, 'thinking and text share one line read, with no historical reads');
  assert.deepEqual(read.value.map(p => p.text), [thought.trim(), text.trim() + '\nfinal block']);
  const feed = core.liveFeed(f.cwd, f.session, { kind: 'session', id: '' }, { limit: 1 });
  assert.equal(feed.entries.length, 1);
  assert.equal(feed.entries[0].reasoning, read.value[1].text);
  assert.equal(feed.truncated, 59);
});

test('derived facts: prose offsets survive partial UTF-8 lines, appends and replacement', t => {
  const f = fixture(t);
  const prose = () => core.liveFeed(f.cwd, f.session, { kind: 'session', id: '' }).entries.filter(e => e.kind === 'reasoning').map(e => e.reasoning);
  const first = f.jsonl([f.row(1, 'assistant', [{ type: 'text', text: '猫😀 first' }])]);
  const second = JSON.stringify(f.row(2, 'assistant', [{ type: 'thinking', thinking: 'Second thought' }]));
  fs.writeFileSync(f.file, first + second);
  assert.deepEqual(prose(), ['猫😀 first', 'Second thought']);
  fs.appendFileSync(f.file, '\n'); cache.clearTranscriptFactsMemory();
  assert.deepEqual(prose(), ['猫😀 first', 'Second thought']);
  fs.writeFileSync(f.file, f.jsonl([f.row(3, 'assistant', [{ type: 'text', text: 'Replacement' }])]));
  assert.deepEqual(prose(), ['Replacement']);
});

// A sibling that never captured an edit has no store log. Its summary is saved on disk all the same (a fresh
// process otherwise re-read its whole transcript), never for a session the user deleted. In a long-lived host
// the transcript-facts memo beneath it holds about two big transcripts, so a fleet of them evicts each other.
function noLogSibling(f) {
  const id = 'sibling-nolog', file = path.join(core.projectDir(f.cwd), id + '.jsonl');
  const todo = (ts, content) => f.row(ts, 'assistant', [{ type: 'tool_use', id: 'todo-' + ts, name: 'TodoWrite', input: { todos: [{ content, status: 'in_progress', activeForm: content }] } }]);
  const rows = [f.row(0, 'user', 'look around'), todo(1, 'first task'), f.call(2, 'read-1', 'Read', { file_path: path.join(f.cwd, 'demo') }), f.result(3, 'read-1'),
    f.call(4, 'bash-1', 'Bash', { command: 'ls' }), f.result(5, 'bash-1'), f.row(6, 'assistant', [{ type: 'text', text: 'done looking' }])];
  fs.writeFileSync(file, f.jsonl(rows));
  // Claude Code's own trace that it ran the session here, so the fleet lists a session with no store.
  fs.mkdirSync(path.join(process.env.CLAUDE_CONFIG_DIR, 'session-env', id), { recursive: true });
  const opts = { root: f.cwd };
  const evict = () => { cache.clearTranscriptFactsMemory(); core.clearFsCache(); };
  // The summaries saved for it on disk (`changemap-cache/<id>/<key>.json`), and their removal.
  const dir = path.join(core.rootDir(), 'changemap-cache', id);
  const saved = () => (fs.existsSync(dir) ? fs.readdirSync(dir).filter(n => /^[0-9a-f]{16}\.json$/.test(n)).map(n => path.join(dir, n)) : []);
  const unsave = () => { for (const p of saved()) fs.rmSync(p); };
  // Built from the transcript alone: no memory and no saved copy.
  const fresh = () => { core.clearSiblingMemory?.(); evict(); unsave(); return JSON.stringify(core.siblingOverview(f.cwd, id, opts)); };
  const warm = () => { evict(); return JSON.stringify(core.siblingOverview(f.cwd, id, opts)); };
  // A fresh process: nothing in this one's memory, so an answer comes from the disk or from the transcript.
  const cold = () => { core.clearSiblingMemory?.(); evict(); return countReads(file, () => JSON.stringify(core.siblingOverview(f.cwd, id, opts))); };
  return { id, file, rows, todo, opts, evict, fresh, warm, dir, saved, unsave, cold };
}

test('sibling payloads: an unchanged sibling with no store log is not re-read by a long-lived host', t => {
  const f = fixture(t), s = noLogSibling(f);
  t.after(() => core.clearSiblingMemory?.());
  assert.equal(fs.existsSync(core.logPath(s.id)), false, 'premise: the sibling has no store log');
  const first = JSON.stringify(core.siblingOverview(f.cwd, s.id, s.opts));
  // POSITIVE CONTROL: with every memo evicted and no disk copy, a build reads the whole transcript.
  core.clearSiblingMemory?.(); s.evict(); s.unsave();
  assert.ok(countReads(s.file, () => core.siblingOverview(f.cwd, s.id, s.opts)).bytes >= fs.statSync(s.file).size, 'a cold build reads the transcript');
  // The facts memo is evicted (what a fleet of big siblings does to it), the transcript is unchanged, and the disk
  // copy is taken away, so only this process's memory can answer.
  s.evict(); s.unsave();
  const again = countReads(s.file, () => core.siblingOverview(f.cwd, s.id, s.opts));
  assert.equal(again.bytes, 0, 'an unchanged sibling is served without reading its transcript');
  assert.equal(JSON.stringify(again.value), first, 'and the answer is the one it built');
});

test('sibling payloads: append, rewrite, truncation and a first capture each rebuild to the fresh answer', t => {
  const f = fixture(t), s = noLogSibling(f);
  t.after(() => core.clearSiblingMemory?.());
  const start = s.warm();
  assert.equal(s.warm(), start);
  const check = (label) => { const w = s.warm(); assert.equal(w, s.fresh(), label); return w; };
  // Append: a new to-do list must show.
  fs.appendFileSync(s.file, f.jsonl([s.todo(7, 'appended task')]));
  const appended = check('after an append');
  assert.notEqual(appended, start, 'positive control: the append changed the payload');
  assert.match(appended, /appended task/);
  // Rewrite in place at the SAME size, with a new mtime: the old to-do must not survive.
  const text = fs.readFileSync(s.file, 'utf8'), swapped = text.replace('appended task', 'rewritten tsk');
  assert.equal(swapped.length, text.length);
  fs.writeFileSync(s.file, swapped); const later = new Date(Date.now() + 5000); fs.utimesSync(s.file, later, later);
  const rewritten = check('after a same-size rewrite');
  assert.match(rewritten, /rewritten tsk/); assert.doesNotMatch(rewritten, /appended task/);
  // Compaction-style truncation to the first lines.
  fs.writeFileSync(s.file, f.jsonl(s.rows.slice(0, 2)));
  const truncated = check('after a truncation');
  assert.doesNotMatch(truncated, /rewritten tsk/);
  // The first captured edit gives the sibling a store log, which the stamp covers.
  core.ensureStore(s.id);
  core.appendLog(s.id, { tool: 'Edit', file: path.join(f.cwd, 'demo'), before: null, after: null, added: 1, removed: 0, status: 'pending', ts: 1800000000009 });
  const captured = check('after its first capture');
  assert.equal(JSON.parse(captured).map.summary.units, 1);
});

test('sibling payloads: a sibling crossing the fold line in a long-lived host reads as it does in a fresh process', t => {
  const f = fixture(t), s = noLogSibling(f);
  t.after(() => core.clearSiblingMemory?.());
  fs.writeFileSync(f.file, f.jsonl([f.row(0, 'user', 'viewing')]));
  const row = () => core.overviewChangeMap(f.cwd, f.session, { root: f.cwd }).agents.find(a => a.session === s.id);
  assert.deepEqual([row().folded, row().loaded], [false, true], 'positive control: a recent sibling is built');
  const now = Date.now, later = now() + 8 * 86400000; // the clock moves; the transcript does not
  Date.now = () => later;
  try {
    assert.deepEqual([row().folded, row().loaded], [true, false], 'folded and unbuilt, as a fresh CLI reports it');
  } finally { Date.now = now; }
});

test('sibling payloads: a session with no store log splits no units and so scans no ask boundaries', t => {
  const f = fixture(t), s = noLogSibling(f);
  s.evict();
  const none = countReads(s.file, () => [core.reviewUnits(s.id, 'pending'), [...core.cancelledMemberIds(s.id, 'pending')]]);
  assert.deepEqual(none.value, [[], []]);
  assert.equal(none.bytes, 0, 'no log: the transcript is not read for the split');
  // POSITIVE CONTROL: once it has a log, the split needs the asks and reads them from the transcript.
  core.ensureStore(s.id);
  core.appendLog(s.id, { tool: 'Edit', file: path.join(f.cwd, 'demo'), before: null, after: null, added: 1, removed: 0, status: 'pending', ts: 1800000000009 });
  s.evict();
  const some = countReads(s.file, () => core.reviewUnits(s.id, 'pending'));
  assert.equal(some.value.length, 1);
  assert.ok(some.bytes > 0, 'with a log, the ask boundaries are read');
});

test('sibling payloads: a fresh process reuses the saved summary of a sibling with no store log', t => {
  const f = fixture(t), s = noLogSibling(f);
  t.after(() => core.clearSiblingMemory?.());
  assert.equal(fs.existsSync(core.logPath(s.id)), false, 'premise: the sibling has no store log');
  const built = s.cold();
  assert.ok(built.bytes >= fs.statSync(s.file).size, 'the first build reads the transcript');
  assert.equal(s.saved().length, 1, 'its summary is saved without a store log');
  if (process.platform !== 'win32') assert.equal(fs.statSync(s.saved()[0]).mode & 0o777, 0o600, 'private, like every file in the store');
  const again = s.cold();
  assert.equal(again.bytes, 0, 'a fresh process reads none of the unchanged transcript');
  assert.equal(again.value, built.value, 'and answers what was built');
  // POSITIVE CONTROL: the saved copy is what answered. Without it, a fresh process reads the whole transcript.
  s.unsave();
  assert.ok(s.cold().bytes >= fs.statSync(s.file).size);
});

test('sibling payloads: a changed transcript rebuilds the saved summary, append, rewrite, truncation and a first capture', t => {
  const f = fixture(t), s = noLogSibling(f);
  t.after(() => core.clearSiblingMemory?.());
  const start = s.cold().value;
  assert.equal(s.cold().bytes, 0, 'control: the saved copy answers while nothing changed');
  // Each state: a fresh process must rebuild (read the transcript) and answer what a build with nothing saved answers.
  const check = (label) => {
    const c = s.cold();
    assert.ok(c.bytes > 0, `${label}: the stale copy is not served`);
    assert.equal(c.value, s.fresh(), label);
    assert.equal(s.cold().bytes, 0, `${label}: and the rebuilt copy is saved`);
    return c.value;
  };
  fs.appendFileSync(s.file, f.jsonl([s.todo(7, 'appended task')]));
  const appended = check('after an append');
  assert.notEqual(appended, start, 'positive control: the append changed the summary');
  assert.match(appended, /appended task/);
  const text = fs.readFileSync(s.file, 'utf8'), swapped = text.replace('appended task', 'rewritten tsk');
  assert.equal(swapped.length, text.length);
  fs.writeFileSync(s.file, swapped); const later = new Date(Date.now() + 5000); fs.utimesSync(s.file, later, later);
  const rewritten = check('after a same-size rewrite');
  assert.match(rewritten, /rewritten tsk/); assert.doesNotMatch(rewritten, /appended task/);
  fs.writeFileSync(s.file, f.jsonl(s.rows.slice(0, 2)));
  assert.doesNotMatch(check('after a truncation'), /rewritten tsk/);
  core.ensureStore(s.id);
  core.appendLog(s.id, { tool: 'Edit', file: path.join(f.cwd, 'demo'), before: null, after: null, added: 1, removed: 0, status: 'pending', ts: 1800000000009 });
  assert.equal(JSON.parse(check('after its first capture')).map.summary.units, 1);
});

test('sibling payloads: `oak sessions --delete` removes the saved summary, and no later read writes it back', t => {
  const f = fixture(t), s = noLogSibling(f);
  t.after(() => core.clearSiblingMemory?.());
  fs.writeFileSync(f.file, f.jsonl([f.row(0, 'user', 'viewing')]));
  const overview = () => core.overviewChangeMap(f.cwd, f.session, { root: f.cwd });
  assert.ok(overview().agents.some(a => a.session === s.id), 'control: the Overview builds the sibling');
  assert.equal(s.saved().length, 1, 'control: and saves its summary');
  assert.ok(core.sessionMeta(f.cwd).sessions.some(x => x.id === s.id), 'control: the session listing lists it');
  core.deleteSession(s.id);
  assert.equal(fs.existsSync(s.dir), false, 'the delete removed the saved summary');
  // Every read that builds a sibling, from a fresh process and from this one: none publishes its summary, not even for
  // a moment.
  const rename = fs.renameSync, published = [];
  fs.renameSync = function (from, to) { if (String(to).startsWith(s.dir + path.sep)) published.push(String(to)); return rename.call(this, from, to); };
  try {
    for (const fresh of [true, false]) {
      if (fresh) { core.clearSiblingMemory?.(); s.evict(); }
      overview();
      core.crossAgentTaskLog(f.cwd);
      core.siblingOverview(f.cwd, s.id, s.opts);
      assert.equal(fs.existsSync(s.dir), false, `no read writes a deleted session's summary back (${fresh ? 'fresh' : 'same'} process)`);
    }
  } finally { fs.renameSync = rename; }
  assert.deepEqual(published, []);
  assert.ok(!core.sessionMeta(f.cwd).sessions.some(x => x.id === s.id), 'the listing leaves it out');
  // POSITIVE CONTROL: put back in the pickers, it is saved again (and the spy above sees such a publish).
  core.unhideSession(s.id);
  core.clearSiblingMemory?.();
  fs.renameSync = function (from, to) { if (String(to).startsWith(s.dir + path.sep)) published.push(String(to)); return rename.call(this, from, to); };
  try { core.siblingOverview(f.cwd, s.id, s.opts); } finally { fs.renameSync = rename; }
  assert.equal(s.saved().length, 1);
  assert.deepEqual(published, s.saved());
});

test('sibling payloads: a delete racing the write wins', t => {
  const f = fixture(t), s = noLogSibling(f);
  t.after(() => core.clearSiblingMemory?.());
  // The delete lands after the write checked the session and before its folder is made: it hides the session and
  // removes a folder that is not there yet, and the write then makes the folder and publishes into it.
  const mkdir = fs.mkdirSync;
  let raced = false;
  fs.mkdirSync = function (p, ...args) {
    if (!raced && String(p) === s.dir) { raced = true; core.deleteSession(s.id); }
    return mkdir.call(this, p, ...args);
  };
  try { core.siblingOverview(f.cwd, s.id, s.opts); } finally { fs.mkdirSync = mkdir; }
  assert.ok(raced, 'control: the delete ran inside the write');
  assert.equal(fs.existsSync(s.dir), false, 'the write took back what it published, and its folder');
});

test('sibling payloads: the cleanups that drop a session remove its saved summary; `oak clean` takes an earlier version\'s', t => {
  const f = fixture(t), s = noLogSibling(f);
  t.after(() => core.clearSiblingMemory?.());
  s.cold();
  const [live] = s.saved();
  assert.ok(live, 'control: saved');
  // `oak clean` visits the cache folder of a session with no store folder, and takes payloads of an earlier
  // MAP_CACHE_VERSION (unreachable: the version is in the key) while it keeps the live one.
  assert.ok(core.cachedMapSessionIds().includes(s.id));
  const old = path.join(s.dir, '0123456789abcdef.json');
  fs.writeFileSync(old, fs.readFileSync(live, 'utf8').replace(/^\{"stamp":"\d+\|/, '{"stamp":"1|'));
  assert.deepEqual(s.saved().sort(), [old, live].sort(), 'control: an earlier version\'s payload is there');
  core.pruneSupersededCaches(s.id);
  assert.deepEqual(s.saved(), [live]);
  // removeSession: what `oak clean --drop`, `--completed`, `--older-than` and `--all`, the empty-stub pruner,
  // `oak demo --clean` and `oak uninstall --purge-store` run for each session they drop.
  core.removeSession(s.id);
  assert.equal(fs.existsSync(s.dir), false);
});

test('sibling payloads: oak sync does not carry a saved summary', t => {
  const f = fixture(t), s = noLogSibling(f);
  t.after(() => core.clearSiblingMemory?.());
  s.cold();
  const [saved] = s.saved();
  assert.ok(saved, 'control: saved');
  // POSITIVE CONTROL: the inventory does list the one file of that folder oak sync carries (review comments an
  // earlier build kept there), and the session's transcript.
  fs.writeFileSync(path.join(s.dir, 'comments.json'), JSON.stringify({ version: 1, comments: [] }));
  const listed = Object.values(core.syncInventory({ user: core.localUserName() }).families).flat().map(e => e.name);
  assert.ok(listed.includes(`changemap-cache/${s.id}/comments.json`), 'control: the cache folder\'s comments are listed');
  assert.ok(listed.some(n => n.endsWith(`${s.id}.jsonl`)), 'control: the transcript is listed');
  assert.deepEqual(listed.filter(n => n.startsWith('changemap-cache/')), [`changemap-cache/${s.id}/comments.json`], 'nothing else of the cache folder');
  assert.ok(!listed.some(n => n.endsWith(path.basename(saved))), 'the saved summary is not carried');
});
