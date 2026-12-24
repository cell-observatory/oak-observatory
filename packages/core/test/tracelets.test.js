// Tracelets (0.13.0): OAK's folders renamed (claude-observatory → oak, -index, -move) with a link left at each old name,
// the `traceletsDir` preference beside `storeDir`, a repository's `.claude/oak/prefs.json`, and the tracelet view
// (core.traceletView, `oak tracelet --session`). Every fixture is synthetic and lives in a private temp root.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const core = require('../dist');
const { indexFixture } = require('./fixtures/index-fixture.cjs');
const { gitDir } = require('../../../test/fixtures/git.cjs');

const CLI = path.resolve(__dirname, '../../cli/dist/index.js');
const DIST = path.resolve(__dirname, '../dist/index.js');
const POSIX = process.platform !== 'win32';
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;

/** A folder of OAK's as an OAK before 0.13.0 left it: prefs.json and one session with one edit. */
function oldFolder(cfg, prefs = { editor: 'synthetic-editor' }) {
  const old = path.join(cfg, 'claude-observatory');
  fs.mkdirSync(path.join(old, 's-old', 'blobs'), { recursive: true });
  fs.writeFileSync(path.join(old, 'prefs.json'), JSON.stringify(prefs));
  fs.writeFileSync(path.join(old, 's-old', 'blobs', 'a'.repeat(64)), 'after\n');
  fs.writeFileSync(path.join(old, 's-old', 'log.jsonl'), JSON.stringify({ id: 1, ts: 1000, tool: 'Edit', file: '/w/a.txt', beforeBlob: null, afterBlob: 'a'.repeat(64), status: 'pending' }) + '\n');
  return old;
}

function cli(args, env = {}) {
  const r = cp.spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env: { ...process.env, OAK_NO_BACKGROUND: '1', ...env }, timeout: 60_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('tracelets folder: an OAK before 0.13.0\'s folder is renamed to oak/, and a link left at the old name reads the same files', (t) => {
  indexFixture(t, core);
  const cfg = process.env.CLAUDE_CONFIG_DIR;
  const old = oldFolder(cfg);
  assert.equal(core.readPrefs().editor, 'synthetic-editor', 'the settings are read where they went');
  const next = path.join(cfg, 'oak');
  assert.equal(core.rootDir(), next);
  assert.ok(fs.lstatSync(next).isDirectory() && !fs.lstatSync(next).isSymbolicLink(), 'the folder itself moved');
  assert.ok(fs.lstatSync(old).isSymbolicLink(), 'a link is left at the old name');
  assert.equal(fs.realpathSync(old), fs.realpathSync(next));
  assert.equal(core.readLog('s-old').length, 1, 'the session is read at its new place');
  // An older OAK still running writes through the old name, and this one reads it.
  fs.appendFileSync(path.join(old, 's-old', 'log.jsonl'), JSON.stringify({ id: 2, ts: 2000, tool: 'Edit', file: '/w/b.txt', beforeBlob: null, afterBlob: 'a'.repeat(64), status: 'pending' }) + '\n');
  core.clearFsCache();
  assert.equal(core.readLog('s-old').length, 2);
  assert.deepEqual(fs.readdirSync(cfg).filter((n) => n.includes('.link-')), [], 'no link is left beside it');
  assert.deepEqual(core.strandedOakFolders(), [], 'nothing for the doctor to name');
});

test('tracelets folder: processes that start at once each find the folder whole, and one rename leaves one folder and one link', { skip: !POSIX && 'a rename race on Windows needs the junction checks of the Windows runner' }, async (t) => {
  indexFixture(t, core);
  const cfg = process.env.CLAUDE_CONFIG_DIR;
  oldFolder(cfg);
  for (let i = 2; i <= 40; i++) fs.cpSync(path.join(cfg, 'claude-observatory', 's-old'), path.join(cfg, 'claude-observatory', `s-${i}`), { recursive: true });
  const go = path.join(cfg, '..', 'go');
  // Each waits for the same moment, then resolves the folder, reads the settings and lists the sessions there.
  const script = `
    const fs = require('fs');
    while (!fs.existsSync(${JSON.stringify(go)})) {}
    const core = require(${JSON.stringify(DIST)});
    const dir = core.rootDir();
    const ids = fs.readdirSync(dir).filter((n) => n.startsWith('s-')).length;
    process.stdout.write(JSON.stringify({ dir, editor: core.readPrefs().editor, ids, edits: core.readLog('s-7').length }));`;
  const kids = Array.from({ length: 12 }, () => cp.spawn(process.execPath, ['-e', script], { env: process.env }));
  const outs = kids.map((k) => new Promise((resolve) => {
    let out = '';
    k.stdout.on('data', (d) => (out += d));
    k.on('close', (code) => resolve({ code, out }));
  }));
  await new Promise((r) => setTimeout(r, 300));
  fs.writeFileSync(go, '');
  const results = await Promise.all(outs);
  for (const r of results) {
    assert.equal(r.code, 0, r.out);
    const v = JSON.parse(r.out);
    assert.equal(v.dir, path.join(cfg, 'oak'), 'every process uses the new folder');
    assert.equal(v.editor, 'synthetic-editor', 'and reads its settings');
    assert.equal(v.ids, 40, 'and every session, none half moved');
    assert.equal(v.edits, 1);
  }
  assert.ok(!fs.lstatSync(path.join(cfg, 'oak')).isSymbolicLink());
  assert.ok(fs.lstatSync(path.join(cfg, 'claude-observatory')).isSymbolicLink());
  assert.deepEqual(fs.readdirSync(cfg).sort(), ['claude-observatory', 'claude-observatory-move', 'oak', 'oak-move'].filter((n) => fs.existsSync(path.join(cfg, n))).sort(), 'no temporary link is left');
});

test('tracelets folder: an open SQLite database (WAL) and an open log keep working across the rename', { skip: !POSIX && 'Windows does not rename a folder with files open in it' }, (t) => {
  indexFixture(t, core);
  const cfg = process.env.CLAUDE_CONFIG_DIR;
  const old = oldFolder(cfg);
  const oldIndex = path.join(cfg, 'claude-observatory-index');
  fs.mkdirSync(oldIndex);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(oldIndex, 'index-v1-synthetic.sqlite'));
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE t (n INTEGER); INSERT INTO t VALUES (1);');
  const fd = fs.openSync(path.join(old, 's-old', 'log.jsonl'), 'a');
  // The rename happens while both are open.
  assert.equal(core.indexDir(), path.join(cfg, 'oak-index'));
  assert.equal(core.rootDir(), path.join(cfg, 'oak'));
  db.exec('INSERT INTO t VALUES (2);');
  fs.writeSync(fd, JSON.stringify({ id: 2, ts: 2000, tool: 'Edit', file: '/w/b.txt', beforeBlob: null, afterBlob: 'a'.repeat(64), status: 'pending' }) + '\n');
  fs.closeSync(fd);
  db.close();
  const reopened = new DatabaseSync(path.join(cfg, 'oak-index', 'index-v1-synthetic.sqlite'));
  assert.deepEqual(reopened.prepare('SELECT n FROM t ORDER BY n').all().map((r) => r.n), [1, 2], 'both rows, at the new name');
  assert.equal(reopened.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  reopened.close();
  core.clearFsCache();
  assert.equal(core.readLog('s-old').length, 2, 'the append landed in the renamed folder');
});

test('tracelets folder: a folder that cannot be renamed stays where it is and is used there, and a later start renames it', { skip: (!POSIX || isRoot) && 'needs a folder this user cannot write (POSIX, not root): Windows\'s open-files case fails the rename the same way' }, (t) => {
  indexFixture(t, core);
  const cfg = process.env.CLAUDE_CONFIG_DIR;
  const old = oldFolder(cfg);
  const ask = () => JSON.parse(cp.execFileSync(process.execPath, ['-e', `const c = require(${JSON.stringify(DIST)}); process.stdout.write(JSON.stringify({ dir: c.rootDir(), editor: c.readPrefs().editor, edits: c.readLog('s-old').length }))`], { encoding: 'utf8', env: process.env }));
  fs.chmodSync(cfg, 0o555);
  try {
    const v = ask();
    assert.deepEqual(v, { dir: old, editor: 'synthetic-editor', edits: 1 }, 'the old folder is used where it is');
    assert.ok(fs.lstatSync(old).isDirectory() && !fs.existsSync(path.join(cfg, 'oak')), 'nothing moved, nothing half moved');
  } finally {
    fs.chmodSync(cfg, 0o755);
  }
  assert.equal(ask().dir, path.join(cfg, 'oak'), 'the next start renames it');
  assert.ok(fs.lstatSync(old).isSymbolicLink());
});

test('tracelets folder: while a move of the tracelets folder holds its lock, the folder is not renamed under it', (t) => {
  indexFixture(t, core);
  const cfg = process.env.CLAUDE_CONFIG_DIR;
  const old = oldFolder(cfg);
  fs.mkdirSync(path.join(cfg, 'claude-observatory-move'));
  fs.writeFileSync(path.join(cfg, 'claude-observatory-move', 'lock'), `${process.pid}:synthetic:${Date.now()}`);
  assert.equal(core.rootDir(), old, 'the move renames the folder itself; this process uses it where it is');
  assert.ok(fs.lstatSync(old).isDirectory() && !fs.lstatSync(old).isSymbolicLink() && !fs.existsSync(path.join(cfg, 'oak')));
  assert.ok(fs.existsSync(path.join(cfg, 'oak-move', 'lock')), 'the lock is read under the move folder\'s new name');
});

test('tracelets folder: a tracelets folder moved elsewhere keeps its place and name; only the default folder, with prefs.json, is renamed', (t) => {
  const f = indexFixture(t, core);
  const cfg = process.env.CLAUDE_CONFIG_DIR;
  const moved = path.join(f.dir, 'elsewhere', 'claude-observatory');
  fs.mkdirSync(path.join(moved, 's-moved'), { recursive: true });
  fs.writeFileSync(path.join(moved, 's-moved', 'log.jsonl'), JSON.stringify({ id: 1, ts: 1, tool: 'Edit', file: '/w/a', beforeBlob: null, afterBlob: null, status: 'pending' }) + '\n');
  fs.mkdirSync(path.join(cfg, 'claude-observatory'));
  fs.writeFileSync(path.join(cfg, 'claude-observatory', 'prefs.json'), JSON.stringify({ storeDir: moved }));
  assert.equal(core.rootDir(), moved, 'the moved folder, by its own name');
  assert.ok(fs.existsSync(path.join(cfg, 'oak', 'prefs.json')), 'the default folder, with prefs.json, was renamed');
  assert.ok(fs.lstatSync(moved).isDirectory() && !fs.lstatSync(moved).isSymbolicLink(), 'the moved one was not');
  assert.equal(core.readLog('s-moved').length, 1);
});

test('tracelets folder: with a real folder at both names nothing is merged, the new one is used, and `oak doctor` names the old one', (t) => {
  indexFixture(t, core);
  const cfg = process.env.CLAUDE_CONFIG_DIR;
  oldFolder(cfg, { editor: 'old-editor' });
  fs.mkdirSync(path.join(cfg, 'oak'));
  fs.writeFileSync(path.join(cfg, 'oak', 'prefs.json'), JSON.stringify({ editor: 'new-editor' }));
  assert.equal(core.readPrefs().editor, 'new-editor');
  assert.equal(core.readLog('s-old').length, 0, 'the old folder\'s session is not read, nor merged');
  assert.ok(fs.existsSync(path.join(cfg, 'claude-observatory', 's-old', 'log.jsonl')), 'and stays where it is');
  assert.deepEqual(core.strandedOakFolders().map((s) => [s.kind, s.path]), [['data', path.join(cfg, 'claude-observatory')]]);
  const r = cli(['doctor', '--json']);
  const checks = JSON.parse(r.out).checks ?? JSON.parse(r.out);
  const named = (Array.isArray(checks) ? checks : []).find((c) => c.id === 'old-folder-data');
  assert.ok(named, r.out.slice(0, 2000));
  assert.equal(named.level, 'warn');
  assert.ok(named.detail.includes(path.join(cfg, 'claude-observatory')), named.detail);
});

test('tracelets folder: a person\'s own link at the old name is used as it is, and nothing is renamed', { skip: !POSIX && 'a symlink needs a privilege on Windows' }, (t) => {
  const f = indexFixture(t, core);
  const cfg = process.env.CLAUDE_CONFIG_DIR;
  const real = path.join(f.dir, 'disk', 'obs');
  fs.mkdirSync(real, { recursive: true });
  fs.writeFileSync(path.join(real, 'prefs.json'), JSON.stringify({ editor: 'linked' }));
  fs.symlinkSync(real, path.join(cfg, 'claude-observatory'));
  assert.equal(core.readPrefs().editor, 'linked');
  assert.equal(core.rootDir(), path.join(cfg, 'claude-observatory'));
  assert.equal(fs.existsSync(path.join(cfg, 'oak')), false);
});

test('local index: the default folder keeps its index file across the rename', (t) => {
  indexFixture(t, core);
  const cfg = process.env.CLAUDE_CONFIG_DIR;
  oldFolder(cfg);
  // The key an OAK before 0.13.0 gave the default folder (sha256 of its path), which names its index file.
  const before = crypto.createHash('sha256').update(path.resolve(cfg, 'claude-observatory')).digest('hex').slice(0, 16);
  assert.equal(core.rootDir(), path.join(cfg, 'oak'));
  assert.equal(core.storeKey(), before);
  assert.equal(core.indexFile(), path.join(cfg, 'oak-index', `index-v${core.INDEX_FORMAT}-${before}.sqlite`));
  assert.notEqual(core.storeKey(path.join(cfg, 'elsewhere')), before, 'another folder has its own');
});

test('preferences: traceletsDir and storeDir are written together, and storeDir decides where an older OAK left them disagreeing', (t) => {
  const f = indexFixture(t, core);
  const file = core.prefsPath();
  const a = path.join(f.dir, 'a'), b = path.join(f.dir, 'b');
  core.writePrefs({ ...core.readPrefs(), traceletsDir: a });
  let raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(raw.traceletsDir, a);
  assert.equal(raw.storeDir, a, 'the name OAK before 0.13.0 reads, beside it');
  // An OAK before 0.13.0 moves the folder: it rewrites storeDir and keeps traceletsDir as it found it.
  fs.writeFileSync(file, JSON.stringify({ ...raw, storeDir: b }));
  core.clearRootMemo(); // read once a turn (store.ts rootDir), and this is the same turn
  assert.equal(core.readPrefs().traceletsDir, b);
  assert.equal(core.rootDir(), b);
  // …or puts it back at the default, removing storeDir.
  fs.writeFileSync(file, JSON.stringify({ traceletsDir: a }));
  core.clearRootMemo();
  assert.equal(core.readPrefs().traceletsDir, undefined);
  assert.equal(core.rootDir(), core.oakFolder('data'));
  // A save of another setting writes the place under both names again, as it was read.
  fs.writeFileSync(file, JSON.stringify({ storeDir: b }));
  core.writePrefs({ ...core.readPrefs(), editor: 'x' });
  raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([raw.traceletsDir, raw.storeDir, raw.editor], [b, b, 'x']);
  // A caller that knows only storeDir (a front-end not yet renamed) still sets it, under both names.
  core.writePrefs({ ...core.readPrefs(), storeDir: a });
  raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([raw.traceletsDir, raw.storeDir], [a, a]);
  const { storeDir, traceletsDir, ...rest } = core.readPrefs();
  core.writePrefs(rest);
  raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([raw.traceletsDir, raw.storeDir], [undefined, undefined], 'and clearing it clears both');
});

test('preferences: `oak tracelet --move` records the place under both names', (t) => {
  const f = indexFixture(t, core);
  const dest = path.join(f.dir, 'moved-tracelets');
  const r = cli(['tracelet', '--move', dest]);
  assert.equal(r.code, 0, r.err);
  const raw = JSON.parse(fs.readFileSync(core.prefsPath(), 'utf8'));
  assert.deepEqual([raw.traceletsDir, raw.storeDir], [dest, dest]);
  assert.equal(JSON.parse(cli(['tracelet', '--json']).out).dir, dest);
  const back = cli(['tracelet', '--default']);
  assert.equal(back.code, 0, back.err);
  const after = JSON.parse(fs.readFileSync(core.prefsPath(), 'utf8'));
  assert.deepEqual([after.traceletsDir, after.storeDir], [undefined, undefined]);
});

test('repository settings: .claude/oak/prefs.json is read first, .claude/claude-observatory/prefs.json while it is the only one, and a write goes to the one read', (t) => {
  const f = indexFixture(t, core);
  const repo = path.join(f.dir, 'repo');
  gitDir(path.join(repo, '.git'));
  const old = path.join(repo, '.claude', 'claude-observatory', 'prefs.json');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, JSON.stringify({ agents: { claude: { model: 'old-model' } } }));
  assert.equal(core.projectPrefsPath(repo), old);
  assert.equal(core.delegatedDefaults('claude', repo).model, 'old-model');
  // A write with only the old file there goes to it: nothing moved, no second file to disagree.
  core.applyAgentSetup(core.agentSetupPlan({ project: repo, defaults: { claude: { effort: 'high' } } }));
  assert.equal(fs.existsSync(path.join(repo, '.claude', 'oak')), false, 'no new file made beside it');
  assert.deepEqual(JSON.parse(fs.readFileSync(old, 'utf8')).agents.claude, { model: 'old-model', effort: 'high' }, 'the setting kept, the new one added');
  // Once the new file is there, it is the one.
  const next = path.join(repo, '.claude', 'oak', 'prefs.json');
  fs.mkdirSync(path.dirname(next), { recursive: true });
  fs.writeFileSync(next, JSON.stringify({ agents: { claude: { model: 'new-model' } } }));
  assert.equal(core.projectPrefsPath(repo), next);
  assert.equal(core.delegatedDefaults('claude', repo).model, 'new-model');
});

test('agent setup: a manifest written before 0.13.0, naming prefs.json at its old place, is still read', (t) => {
  indexFixture(t, core);
  const cfg = process.env.CLAUDE_CONFIG_DIR;
  oldFolder(cfg, { agents: { claude: { model: 'm1' } } });
  const manifest = path.join(cfg, 'oak-agent-setup.json');
  fs.writeFileSync(manifest, JSON.stringify({ version: 1, entries: [{ path: path.join(cfg, 'claude-observatory', 'prefs.json'), part: 'claude.model', value: '"m1"', before: null, created: false }] }));
  const plan = core.agentSetupPlan({ defaults: { claude: { model: 'm1' } } });
  const item = plan.items.find((i) => i.part === 'claude.model');
  assert.equal(item.path, core.prefsPath());
  assert.equal(item.state, 'current', 'its entry is the one OAK wrote, at the folder\'s new name');
  core.applyAgentSetup(core.agentSetupPlan({ remove: true }));
  assert.equal(core.readPrefs().agents, undefined, 'and its removal takes the setting out');
});

test('sync: the local index is never read under either name', (t) => {
  indexFixture(t, core);
  const cfg = process.env.CLAUDE_CONFIG_DIR;
  const refuse = core.neverRead();
  for (const n of ['oak-index', 'claude-observatory-index']) assert.equal(refuse(path.join(cfg, n, 'index-v1-x.sqlite')), true, n);
});

/** A synthetic session in OAK's folder with every kind of record the view reads. */
function seedTracelet(id, edits = 3) {
  const dir = core.storeDir(id);
  core.ensureStore(id);
  const statuses = ['pending', 'kept', 'undone'];
  for (let i = 1; i <= edits; i++) {
    const before = core.writeBlob(id, Buffer.from(`v${i - 1}\n`));
    const after = core.writeBlob(id, Buffer.from(`v${i}\n`));
    core.appendLog(id, { ts: 1_000_000 + i * 1000, tool: i % 2 ? 'Edit' : 'Write', file: `/w/f${i % 7}.txt`, beforeBlob: before, afterBlob: after, status: statuses[i % 3] });
  }
  fs.appendFileSync(path.join(dir, 'log.jsonl'), JSON.stringify({ op: 'skip', file: '/w/big.bin', reason: 'synthetic skip', ts: 1_000_500 }) + '\n');
  fs.writeFileSync(path.join(dir, 'capture-events.jsonl'), [
    { ts: 1_000_100, kind: 'turn_start', payload: { promptId: 'p1', prompt: 'a long prompt\nover two lines' } },
    { ts: 1_000_200, kind: 'compact', payload: { phase: 'pre' } },
  ].map((e) => JSON.stringify(e)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'attention-log.jsonl'), [
    { ev: 'up', kind: 'permission', t: 1_000_300 },
    { ev: 'down', kind: 'permission', since: 1_000_300, t: 1_005_300 },
  ].map((e) => JSON.stringify(e)).join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'attention.json'), JSON.stringify({ kind: 'idle-done', message: 'turn finished', ts: 1_006_000 }));
  fs.mkdirSync(path.join(dir, 'capture-skips'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'capture-skips', 'x.json'), JSON.stringify({ op: 'skip', file: '/w/busy.txt', reason: 'log busy', ts: 1_000_400 }));
  fs.writeFileSync(path.join(dir, 'ignore-sweep.json'), JSON.stringify({ stamp: 's', dirs: ['/w'] }));
  fs.mkdirSync(path.join(dir, 'staging'), { recursive: true });
  const staged = core.writeBlob(id, Buffer.from('in flight\n'));
  fs.writeFileSync(path.join(dir, 'staging', 'k.json'), JSON.stringify({ file: '/w/inflight.txt', tool: 'Edit', beforeBlob: staged, ts: 9_000_000 }));
  return dir;
}

test('tracelet view: every section, in time order, labelled by source, from one core call', (t) => {
  indexFixture(t, core);
  const dir = seedTracelet('s-view');
  const v = core.traceletView('s-view', { cwd: process.env.HOME });
  assert.equal(v.dir, dir);
  assert.deepEqual(Object.keys(v.sections).sort(), ['activity', 'edits', 'logs', 'sync', 'versions']);
  assert.deepEqual(v.sections.edits.entries.map((e) => [e.id, e.tool, e.status]), [[1, 'Edit', 'kept'], [2, 'Write', 'undone'], [3, 'Edit', 'pending']]);
  assert.deepEqual(v.sections.edits.entries.map((e) => e.file), ['/w/f1.txt', '/w/f2.txt', '/w/f3.txt']);
  const logs = v.sections.logs.entries;
  assert.deepEqual(logs.map((e) => e.source), ['capture-events.jsonl', 'capture-events.jsonl', 'attention-log.jsonl', 'capture-skips', 'log.jsonl', 'attention-log.jsonl', 'attention.json', 'ignore-sweep.json']);
  assert.ok(logs.every((e, i) => i === 0 || logs[i - 1].ts <= e.ts), 'in time order');
  assert.equal(logs[0].text, 'turn_start promptId=p1', 'a long or multi-line value is left to the activity section, not cut');
  assert.equal(logs.find((e) => e.kind === 'hand-down').text, 'permission after 5 s');
  assert.equal(v.sections.logs.total, 8);
  const versions = v.sections.versions.entries;
  assert.equal(versions.length, 5, 'four versions the edits name, and one in staging');
  assert.deepEqual(versions.at(-1), { ts: 9_000_000, file: '/w/inflight.txt', hash: versions.at(-1).hash, size: 10, edit: null, staging: true });
  assert.deepEqual(versions[0], { ts: 1_001_000, file: '/w/f1.txt', hash: versions[0].hash, size: 3, edit: 1 });
  assert.deepEqual(v.sections.sync, { copy: null, generation: v.sections.sync.generation, generationMarked: false, lastSyncMs: null });
  assert.match(v.sections.sync.generation, /^[0-9a-f]{16}$/);
  // No transcript here: the activity section is the Feed's own rows for that case, the captured edits.
  assert.deepEqual(v.sections.activity.entries.map((e) => [e.kind, e.editId]), [['action', 1], ['action', 2], ['action', 3]]);
  assert.match(v.sections.activity.note, /no transcript/);
});

test('tracelet view: --limit keeps the newest entries, oldest first, and says how many it left out; --section asks for one', (t) => {
  indexFixture(t, core);
  seedTracelet('s-lim', 30);
  const v = core.traceletView('s-lim', { limit: 5, sections: ['edits', 'versions', 'logs'] });
  assert.deepEqual(Object.keys(v.sections).sort(), ['edits', 'logs', 'versions']);
  assert.deepEqual(v.sections.edits.entries.map((e) => e.id), [26, 27, 28, 29, 30]);
  assert.deepEqual([v.sections.edits.total, v.sections.edits.truncated], [30, 25]);
  assert.equal(v.sections.versions.entries.length, 5);
  assert.equal(v.sections.versions.total, 32, 'v0…v30 and the staged one');
  assert.equal(v.sections.versions.entries.at(-1).staging, true);
  assert.deepEqual([v.sections.logs.entries.length, v.sections.logs.total, v.sections.logs.truncated], [5, 8, 3]);
});

test('tracelet view: a copy oak sync fetched from another machine is shown as it is held here, and says whose it is', (t) => {
  indexFixture(t, core);
  const host = 'abcdef012345';
  const copy = path.join(core.rootDir(), 'sync', 'replicas', host, 's-copy');
  fs.mkdirSync(path.join(copy, 'blobs'), { recursive: true });
  fs.writeFileSync(path.join(copy, 'blobs', 'b'.repeat(64)), 'remote\n');
  fs.writeFileSync(path.join(copy, 'log.jsonl'), JSON.stringify({ id: 4, ts: 4000, tool: 'Edit', file: '/remote/w/x.txt', beforeBlob: null, afterBlob: 'b'.repeat(64), status: 'kept' }) + '\n');
  fs.writeFileSync(path.join(copy, 'sync-generation'), '0123456789abcdef\n');
  fs.writeFileSync(path.join(copy, 'capture-events.jsonl'), JSON.stringify({ ts: 3900, kind: 'compact', payload: { phase: 'post' } }) + '\n');
  const v = core.traceletView('s-copy');
  assert.equal(v.dir, copy);
  assert.deepEqual(v.sections.sync.copy, { machine: host, host });
  assert.deepEqual([v.sections.sync.generation, v.sections.sync.generationMarked], ['0123456789abcdef', true]);
  assert.ok(v.sections.sync.lastSyncMs > 0);
  assert.deepEqual(v.sections.edits.entries.map((e) => [e.id, e.file, e.status]), [[4, '/remote/w/x.txt', 'kept']]);
  assert.deepEqual(v.sections.versions.entries.map((e) => [e.size, e.edit]), [[7, 4]]);
  assert.deepEqual(v.sections.logs.entries.map((e) => e.source), ['capture-events.jsonl']);
  // The CLI marks the JSON as the copy's, as every view of a copy is marked.
  const r = cli(['tracelet', '--session', 's-copy', '--json']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out).source, { kind: 'replica', machine: host, host });
});

test('tracelet view: cheap enough to refresh every few seconds on a session of a few thousand edits', (t) => {
  const f = indexFixture(t, core);
  const id = 's-perf';
  // Its conversation: an ask, then 3,000 edits, each a tool call and its result.
  const at = (i) => new Date(Date.UTC(2026, 9, 1, 10) + i * 1000).toISOString();
  const turns = [{ type: 'user', timestamp: at(0), message: { role: 'user', content: 'synthetic ask' } }];
  for (let i = 1; i <= 3000; i++) {
    turns.push({ type: 'assistant', timestamp: at(i), message: { id: `m${i}`, role: 'assistant', model: 'synthetic', content: [{ type: 'tool_use', id: `tu${i}`, name: 'Edit', input: { file_path: path.join(f.work, `f${i % 200}.ts`), old_string: 'a', new_string: 'b' } }], usage: { input_tokens: 1, output_tokens: 1 } } });
    turns.push({ type: 'user', timestamp: at(i), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu${i}`, content: 'ok' }] } });
  }
  f.claude(id, f.work, turns);
  core.ensureStore(id);
  const dir = core.storeDir(id);
  const lines = [];
  for (let i = 1; i <= 3000; i++) {
    const sha = crypto.createHash('sha256').update(String(i)).digest('hex');
    fs.writeFileSync(path.join(dir, 'blobs', sha), `content ${i}\n`);
    lines.push(JSON.stringify({ id: i, ts: 1_000_000 + i, tool: 'Edit', file: `/w/f${i % 200}.ts`, beforeBlob: null, afterBlob: sha, status: 'pending' }));
  }
  fs.writeFileSync(path.join(dir, 'log.jsonl'), lines.join('\n') + '\n');
  fs.writeFileSync(path.join(dir, 'capture-events.jsonl'), Array.from({ length: 3000 }, (_, i) => JSON.stringify({ ts: 1_000_000 + i, kind: 'compact', payload: { phase: 'pre' } })).join('\n') + '\n');
  const time = () => {
    const t0 = process.hrtime.bigint();
    const v = core.traceletView(id, { cwd: f.work });
    return { ms: Number(process.hrtime.bigint() - t0) / 1e6, v };
  };
  const cold = time();
  const warm = [time(), time(), time()].map((x) => x.ms).sort((a, b) => a - b)[1];
  assert.equal(cold.v.sections.edits.total, 3000);
  assert.equal(cold.v.sections.edits.entries.length, core.TRACELET_LIMIT);
  assert.equal(cold.v.sections.activity.entries.length, core.TRACELET_LIMIT, 'the conversation\'s newest rows');
  assert.ok(cold.v.sections.activity.total > 3000, String(cold.v.sections.activity.total));
  // A fresh process pays the cold read on every refresh (`oak tracelet --session … --json`): measured in one.
  const proc = cp.spawnSync(process.execPath, ['-e', `const c = require(${JSON.stringify(DIST)}); const t0 = process.hrtime.bigint(); c.traceletView(${JSON.stringify(id)}, { cwd: ${JSON.stringify(f.work)} }); process.stdout.write(String(Number(process.hrtime.bigint() - t0) / 1e6))`], { encoding: 'utf8', env: process.env, timeout: 60000 });
  // A child that failed before it printed its time would read as 0 ms: its exit and its output are checked first.
  assert.equal(proc.error, undefined, String(proc.error));
  assert.equal(proc.status, 0, `the fresh process failed: ${proc.stderr}`);
  assert.match(proc.stdout, /^\d+(\.\d+)?$/, `the fresh process printed no time: ${JSON.stringify(proc.stdout)}`);
  const fresh = Number(proc.stdout);
  t.diagnostic(`traceletView over 3,000 edits, a 6,001-line transcript and 3,000 log lines: ${cold.ms.toFixed(1)} ms cold in this process, ${warm.toFixed(1)} ms warm, ${fresh.toFixed(1)} ms in a fresh process`);
  assert.ok(fresh < 1500, `a fresh process took ${fresh} ms`);
  assert.ok(warm < 500, `a warm call took ${warm} ms`);
});

test('CLI: `oak tracelet` replaces `oak store`, which stays as an alias `oak help` no longer lists', (t) => {
  indexFixture(t, core);
  const a = cli(['tracelet', '--json']), b = cli(['store', '--json']);
  assert.equal(a.code, 0, a.err);
  assert.deepEqual(JSON.parse(a.out), JSON.parse(b.out));
  assert.deepEqual(JSON.parse(a.out), { dir: core.oakFolder('data'), moved: false, default: core.oakFolder('data') });
  const human = cli(['tracelet']);
  assert.match(human.out, /the tracelets folder/);
  assert.match(human.out, /oak tracelet --move <dir>/);
  const help = cli(['help']).out;
  assert.match(help, /\n {2}tracelet \[--move <dir> \| --default\] \[--json\]/);
  assert.match(help, /\n {2}tracelet --session <id> \[--section <name>\] \[--limit <n>\] \[--json\]/);
  assert.doesNotMatch(help, /\n {2}store \[/, 'the alias is not listed');
  assert.match(help, /--purge-tracelets/);
  assert.doesNotMatch(help, /--purge-store/);
});

test('CLI: `oak tracelet --session` prints readable sections, and refuses a section or limit it does not know', (t) => {
  indexFixture(t, core);
  seedTracelet('s-cli');
  const r = cli(['tracelet', '--session', 's-cli']);
  assert.equal(r.code, 0, r.err);
  for (const h of ['activity', 'edits', 'logs', 'versions', 'sync']) assert.match(r.out, new RegExp(`^${h}\\b`, 'm'), h);
  assert.match(r.out, /capture-events\.jsonl\s+turn_start promptId=p1/);
  assert.match(r.out, /#3\s+Edit\s+pending \/w\/f3\.txt/);
  assert.match(r.out, /\(staging\)/);
  assert.match(r.out, /this machine’s own/);
  const one = JSON.parse(cli(['tracelet', '--session', 's-cli', '--section', 'edits', '--limit', '2', '--json']).out);
  assert.deepEqual(Object.keys(one.sections), ['edits']);
  assert.deepEqual(one.sections.edits.entries.map((e) => e.id), [2, 3]);
  const bad = cli(['tracelet', '--session', 's-cli', '--section', 'blobs']);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /no section "blobs" — the sections are activity, edits, logs, versions, sync/);
  const zero = cli(['tracelet', '--session', 's-cli', '--limit', '0']);
  assert.equal(zero.code, 1);
  assert.match(zero.err, /--limit takes a whole number/);
  const none = cli(['tracelet', '--session', 'no-such-session']);
  assert.equal(none.code, 1);
  assert.match(none.err, /no session no-such-session on this machine: no tracelet/);
});

test('CLI: `oak uninstall --all --purge-tracelets` purges the tracelets, `--purge-store` still does, and the old names are named', { skip: !POSIX && 'the link left at the old name is a junction on Windows, which this checks on POSIX' }, (t) => {
  indexFixture(t, core);
  const cfg = process.env.CLAUDE_CONFIG_DIR;
  oldFolder(cfg);
  assert.equal(core.rootDir(), path.join(cfg, 'oak'), 'renamed, with a link left');
  const r = cli(['uninstall', '--all', '--purge-tracelets']);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /purged the tracelets \(1 session\(s\)\)/);
  assert.equal(fs.existsSync(path.join(cfg, 'oak', 's-old')), false);
  assert.match(r.out, new RegExp(`Old names: .*delete ${path.join(cfg, 'claude-observatory').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.doesNotMatch(r.out, /• Tracelets: /, 'purged, so not a step left');
  seedTracelet('s-again');
  const alias = cli(['uninstall', '--all', '--purge-store']);
  assert.match(alias.out, /purged the tracelets \(1 session\(s\)\)/);
  const alone = cli(['uninstall', '--purge-tracelets']);
  assert.match(alone.out, /`--purge-tracelets` takes effect with `--all`: nothing was purged/);
});
