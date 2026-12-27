// Edits another machine's record log brought here, for a session oak sync pulled: this machine's index keeps them as that
// machine's log says when this machine's own records of the session go (its store here cleaned, its copy archived), and
// through the schema 14 migration; schema 15 repairs an index a pre-release's 14 left wrong (0.13.0 release review, round 2).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const CORE = path.join(__dirname, '../dist');
const core = require(CORE);
const skip = !core.indexRuntime().ok && `no node:sqlite with FTS5 in ${process.version}`;
function machines(t, names) {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oak-v14-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const out = {};
  for (const name of names) {
    const home = path.join(base, name); fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    const m = { home, work: path.join(home, 'work'),
      use() { Object.assign(process.env, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex') }); core.clearRootMemo(); core.clearFsCache(); core.resetIndexRuntime(); return m; },
      get host() { m.use(); return core.machineHostTag(); },
      transcript(id, cwd, ran) { m.use(); const f = path.join(core.projectDir(cwd), `${id}.jsonl`); fs.mkdirSync(path.dirname(f), { recursive: true }); if (ran) fs.mkdirSync(path.join(home, '.claude', 'session-env', id), { recursive: true });
        fs.writeFileSync(f, JSON.stringify({ cwd, sessionId: id, type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'work' } }) + '\n'); return f; },
      catchUp() { m.use(); const ix = core.useIndex({ budgetMs: Infinity, inlineBytes: Infinity }); assert.ok(ix.ok, ix.reason); const c = ix.catchUp; ix.close(); assert.equal(c.caughtUp, true, JSON.stringify(c)); return c; },
      db(fn) { m.use(); const o = core.openIndex(); assert.ok(o.ok, o.reason); try { return fn(o.db); } finally { o.close(); } },
      records: () => path.join(home, '.claude', 'oak', 'records') };
    out[name] = m;
  }
  out.carry = (from, to) => { from.use(); require(CORE + '/index/records').sealRecords(from.host); const dst = path.join(to.records(), from.host); fs.rmSync(dst, { recursive: true, force: true }); fs.cpSync(path.join(from.records(), from.host), dst, { recursive: true }); };
  return out;
}
const edits = (m, id) => m.db((db) => db.prepare('SELECT id, file, status, cleared_ms IS NOT NULL AS c, synced_ms IS NOT NULL AS s FROM edits WHERE session_id = ? ORDER BY id').all(id).map((r) => `${r.id}:${path.basename(r.file)}:${r.status}:${r.c ? 'CLEARED' : 'live'}:${r.s ? 'synced' : 'here'}`));
const sess = (m, id) => m.db((db) => ({ ...db.prepare('SELECT origin, archived_ms IS NOT NULL AS arch, archived_reason FROM sessions WHERE session_id = ?').get(id) }));
const store = (m, id, eds) => { m.use(); core.ensureStore(id); for (const [f, ts] of eds) core.appendLog(id, { ts, tool: 'Edit', file: path.join(m.work, f), beforeBlob: core.writeBlob(id, Buffer.from('a\n')), afterBlob: core.writeBlob(id, Buffer.from('b\n' + f)), status: 'pending' }); };
function pull(b, a, id) { // as oak sync: a's transcript copied to b with a manifest line naming a as its origin
  a.use(); const src = path.join(core.projectDir(a.work), `${id}.jsonl`); const rel = path.basename(path.dirname(src));
  b.use(); const dst = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', rel, `${id}.jsonl`); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst);
  const st = fs.statSync(src); fs.utimesSync(dst, st.atime, st.mtime); const d = fs.statSync(dst);
  fs.mkdirSync(core.syncDir(), { recursive: true });
  fs.appendFileSync(path.join(core.syncDir(), 'manifest.jsonl'), JSON.stringify({ family: 'transcripts', name: `${rel}/${id}.jsonl`, size: d.size, mtime: Math.floor(d.mtimeMs), origin: a.host }) + '\n');
  return dst;
}
const v13 = (m) => m.db((db) => db.exec('PRAGMA user_version = 13'));

test('synced edits: a pulled session\'s edits from its machine\'s record log stay pending through V14', { skip }, (t) => {
  const { a, b, carry } = machines(t, ['a', 'b']);
  a.transcript('s1', a.work, true); store(a, 's1', [['one.ts', 1000], ['two.ts', 2000]]); a.catchUp();
  pull(b, a, 's1'); b.catchUp(); carry(a, b); b.catchUp();
 v13(b); b.catchUp();
  assert.ok(edits(b, 's1').length === 2 && edits(b, 's1').every((x) => x.includes('live')));
});
test('synced edits: a pulled session resumed here whose store here went keeps what its machine\'s log brought, through V14 too', { skip }, (t) => {
  const { a, b, carry } = machines(t, ['a', 'b']);
  a.transcript('s2', a.work, true); store(a, 's2', [['one.ts', 1000]]); a.catchUp();
  pull(b, a, 's2'); store(b, 's2', [['here.ts', 5000]]); b.catchUp(); carry(a, b); b.catchUp();

  b.use(); fs.rmSync(core.storeDir('s2'), { recursive: true }); b.catchUp();
  store(a, 's2', [['three.ts', 9000], ['four.ts', 9500]]); a.catchUp(); carry(a, b); b.catchUp();
  const was = edits(b, 's2');
  b.catchUp(); assert.deepEqual(edits(b, 's2'), was, 'control: a further catch-up changes nothing');
  v13(b); b.catchUp();
  assert.deepEqual(edits(b, 's2'), was);
});
test('synced edits: a pulled copy archived by retention, then pulled again, keeps its machine\'s edits pending', { skip }, (t) => {
  const { a, b, carry } = machines(t, ['a', 'b']);
  a.transcript('s3', a.work, true); store(a, 's3', [['one.ts', 1000]]); a.catchUp();
  a.use(); const src = path.join(core.projectDir(a.work), 's3.jsonl'); const old = new Date(Date.now() - 40 * 86400e3); 
  fs.writeFileSync(src, JSON.stringify({ cwd: a.work, sessionId: 's3', type: 'user', timestamp: old.toISOString(), message: { role: 'user', content: 'work' } }) + '\n'); fs.utimesSync(src, old, old);
  const dst = pull(b, a, 's3'); b.catchUp(); carry(a, b); b.catchUp();
  fs.rmSync(dst); b.catchUp();
  pull(b, a, 's3'); b.catchUp();
  assert.ok(edits(b, 's3').every((x) => x.includes('live')));
});
test('synced edits: an index a pre-release migrated to 14, with those edits marked cleared, reads their machine\'s log again (V15)', { skip }, (t) => {
  const { a, b, carry } = machines(t, ['a', 'b']);
  a.transcript('s4', a.work, true); store(a, 's4', [['one.ts', 1000], ['two.ts', 2000]]); a.catchUp();
  pull(b, a, 's4'); b.catchUp(); carry(a, b); b.catchUp();
  const live = edits(b, 's4');
  assert.ok(live.length === 2 && live.every((x) => x.includes('live')), `control: pending from its machine's log: ${live}`);
  // What the pre-release's V14 left: the edits marked cleared, at schema 14.
  b.db((db) => db.exec("UPDATE edits SET cleared_ms = 1 WHERE session_id = 's4'; PRAGMA user_version = 14"));
  assert.ok(edits(b, 's4').every((x) => x.includes('CLEARED')), 'control: marked cleared');
  b.catchUp();
  assert.deepEqual(edits(b, 's4'), live, 'V15 gives them back as their machine\'s log says');
  b.catchUp();
  assert.deepEqual(edits(b, 's4'), live, 'and they stay');
});
// A pulled session resumed here numbers this machine's edits from 1 under its machine's id, as that machine numbers its
// own. Whichever this index reads first, once the store here is gone every edit is there once: that machine's as its log
// says, at their ids, and this machine's cleared, below them; and a read of that machine's log from its start (its base,
// or V15) never puts one over another (0.13.0 release review, round 3).
// Review units by id, file and whose: once the store here is gone, that machine's units hold their ids, as its edits do.
const units = (m, id) => m.db((db) => db.prepare('SELECT rep_id, file, synced_ms IS NOT NULL AS s FROM units WHERE session_id = ? ORDER BY rep_id').all(id).map((r) => `${r.rep_id}:${path.basename(r.file)}:${r.s ? 'synced' : 'here'}`));
const once = (m, id, want) => {
  const got = edits(m, id);
  assert.deepEqual(got.map((x) => x.split(':')[1]).sort(), [...want].sort(), `each edit once: ${got}`);
  return got;
};
test('synced edits: resumed here before its machine\'s records arrive, then the store here cleaned: every edit once, through a base and V15', { skip }, (t) => {
  const { a, b, carry } = machines(t, ['a', 'b']);
  a.transcript('s5', a.work, true); store(a, 's5', [['one.ts', 1000], ['two.ts', 2000]]); a.catchUp();
  pull(b, a, 's5'); store(b, 's5', [['here.ts', 5000]]); b.catchUp(); carry(a, b); b.catchUp();
  assert.deepEqual(edits(b, 's5'), ['1:here.ts:pending:live:here'], 'control: its machine\'s records wait while the store is here');
  b.use(); fs.rmSync(core.storeDir('s5'), { recursive: true }); b.catchUp(); b.catchUp();
  const want = ['-1:here.ts:pending:CLEARED:here', '1:one.ts:pending:live:synced', '2:two.ts:pending:live:synced'];
  assert.deepEqual(once(b, 's5', ['here.ts', 'one.ts', 'two.ts']), want, 'the records that waited are read, and this machine\'s edit stays');
  assert.deepEqual(units(b, 's5'), ['1:one.ts:synced', '2:two.ts:synced'], 'and its review units take their ids from this store\'s');
  a.db((db) => db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('records_compact', '1')").run()); a.catchUp();
  carry(a, b); b.catchUp();
  assert.deepEqual(edits(b, 's5'), want, 'its machine\'s log read again from a base');
  b.db((db) => db.exec('PRAGMA user_version = 14')); b.catchUp();
  assert.deepEqual(edits(b, 's5'), want, 'and again by V15');
});
test('synced edits: its machine\'s records read before it is resumed here, then the store here cleaned: every edit once, through V15', { skip }, (t) => {
  const { a, b, carry } = machines(t, ['a', 'b']);
  a.transcript('s6', a.work, true); store(a, 's6', [['one.ts', 1000], ['two.ts', 2000], ['three.ts', 2500]]); a.catchUp();
  pull(b, a, 's6'); carry(a, b); b.catchUp();
  store(b, 's6', [['here.ts', 5000]]); b.catchUp();
  assert.deepEqual(edits(b, 's6'), ['1:here.ts:pending:live:here', '2:two.ts:pending:live:synced', '3:three.ts:pending:live:synced'],
    'the store here takes id 1, and its machine\'s other edits stay pending');
  b.use(); fs.rmSync(core.storeDir('s6'), { recursive: true }); b.catchUp(); b.catchUp();
  const want = ['-1:here.ts:pending:CLEARED:here', '1:one.ts:pending:live:synced', '2:two.ts:pending:live:synced', '3:three.ts:pending:live:synced'];
  assert.deepEqual(once(b, 's6', ['here.ts', 'one.ts', 'two.ts', 'three.ts']), want);
  assert.deepEqual(units(b, 's6'), ['1:one.ts:synced', '2:two.ts:synced', '3:three.ts:synced'], 'and its review units take their ids from this store\'s');
  b.db((db) => db.exec('PRAGMA user_version = 14')); b.catchUp();
  assert.deepEqual(edits(b, 's6'), want, 'V15');
});
