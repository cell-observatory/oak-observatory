// Delegated agents (core src/delegated.ts): the state OAK derives from a session's own files, the start from a brief in a
// herdr tab (against a fake herdr), close, and the index's `delegated` rows. Synthetic transcripts, rollouts and machines.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const core = require('../dist');
const { indexFixture, assertKilled } = require('./fixtures/index-fixture.cjs');
const { fakeHerdr, processInfo } = require('./fake-herdr');

const skipIndex = !core.indexRuntime().ok && `no node:sqlite with FTS5 in ${process.version}`;

/** A process whose command line names the agent's CLI, as the pid OAK records for it. */
function liveAgent(t, kind) {
  const child = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', kind], { stdio: 'ignore' });
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } });
  return child;
}

/** A record as `oak agent start` writes it, for a local agent working in `cwd`. */
function record(f, over = {}) {
  const out = path.join(f.dir, 'out');
  fs.mkdirSync(out, { recursive: true });
  const now = Date.now();
  const rec = { id: 'a1', title: 'Fix the parser', brief: path.join(f.dir, 'a1-brief.md'), cwd: f.work, out, report: path.join(out, 'report.md'), kind: 'claude',
    agentType: 'builder', model: null, effort: null, sandbox: null, machine: null, workspace: 'w1', tab: 't1', pane: 'p1', herdrName: 'oak-a1', pid: null,
    session: null, parent: null, startedMs: now - 60_000, endedMs: null, closedMs: null, state: 'starting', since: now - 60_000, ...over };
  core.writeDelegated(rec);
  return rec;
}
const stateOf = (id, opts) => core.refreshDelegated(opts).find((r) => r.id === id);
const tool = (id) => ({ type: 'assistant', timestamp: new Date().toISOString(), message: { id: `m-${id}`, role: 'assistant', content: [{ type: 'tool_use', id, name: 'Bash', input: {} }] } });
const said = (n) => ({ type: 'assistant', timestamp: new Date().toISOString(), message: { id: `m-${n}`, role: 'assistant', content: [{ type: 'text', text: 'finished' }] } });
const result = (id) => ({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });

test('delegated: indexed remote matching takes linear work across agents and machines', (t) => {
  indexFixture(t, core);
  const api = require('../dist/index/api');
  t.mock.method(fs, 'renameSync', () => {});
  t.mock.method(fs, 'writeFileSync', () => {});
  for (const machines of [1, 100]) {
    let ids = 0, visits = 0;
    const recs = Array.from({ length: 1000 }, (_, i) => ({ id: `local-${i}`, remoteId: `remote-${i}`, kind: 'codex',
      get machine() { visits++; return `machine-${i % machines}`; }, startedMs: 1, state: 'working', since: 1, closedMs: null }));
    const groups = new Map(Array.from({ length: machines }, (_, m) => [`machine-${m}`, []]));
    recs.forEach((r, i) => groups.get(r.machine).push({ get id() { ids++; return `remote-${i}`; }, state: 'blocked', since: i,
      tokens: i, cost: i / 100, workers: [{ id: `worker-${i}`, parent: `remote-${i}` }] }));
    t.mock.method(api, 'indexedMachineDelegated', (label) => ({ agents: groups.get(label) }));
    visits = 0;
    assert.equal(core.refreshRemoteFromIndex(recs, 1000).size, machines);
    assert.deepEqual(recs.map((r) => [r.state, r.since, r.remote.tokens, r.remote.workers[0].parent]),
      recs.map((r, i) => ['blocked', i, i, r.id]));
    assert.ok(ids <= 2 * recs.length, `remote id reads (${machines} machines): ${ids}`);
    assert.ok(visits <= 8 * recs.length, `local machine reads (${machines} machines): ${visits}`);
  }
});

test('delegated: derivation — done outranks gone outranks blocked; starting until a session; working, waiting by the turn', () => {
  const rec = { state: 'starting', since: 1000, startedMs: 1000 };
  const e = { session: null, report: null, hand: null, turn: null, native: null, alive: null, lastActiveMs: null };
  assert.deepEqual(core.deriveDelegatedState(rec, e, 5000), { state: 'starting', since: 1000 });
  assert.deepEqual(core.deriveDelegatedState(rec, { ...e, session: 's' }, 5000), { state: 'working', since: 5000 }, 'a session with no turn ended works');
  assert.deepEqual(core.deriveDelegatedState({ ...rec, state: 'working', since: 4000 }, { ...e, session: 's', turn: 'open' }, 5000).since, 4000, 'since holds while the state does');
  assert.deepEqual(core.deriveDelegatedState(rec, { ...e, session: 's', turn: 'ended', lastActiveMs: 3000 }, 5000), { state: 'waiting', since: 3000 }, 'waiting since the last write');
  assert.equal(core.deriveDelegatedState(rec, { ...e, session: 's', turn: 'ended', native: 'busy' }, 5000).state, 'working', "Claude Code's busy outranks a tail");
  assert.equal(core.deriveDelegatedState(rec, { ...e, session: 's', turn: 'open', hand: { kind: 'idle-done', ts: 4500 } }, 5000).state, 'waiting', 'the Stop hook ended the turn');
  assert.deepEqual(core.deriveDelegatedState(rec, { ...e, session: 's', hand: { kind: 'permission', ts: 4200 } }, 5000), { state: 'blocked', since: 4200 });
  assert.equal(core.deriveDelegatedState(rec, { ...e, session: 's', hand: { kind: 'question', ts: 1 }, alive: false }, 5000).state, 'gone');
  assert.deepEqual(core.deriveDelegatedState(rec, { ...e, alive: false, report: { mtimeMs: 4800, size: 9 } }, 5000), { state: 'done', since: 4800 }, 'the report written is done, ended or not');
  assert.equal(core.deriveDelegatedState(rec, { ...e, report: { mtimeMs: 500, size: 9 } }, 5000).state, 'starting', 'a report from before it started is not its own');
  // A report still being written is not done while its turn runs (2026-12-07: two agents read done mid-report).
  const report = { mtimeMs: 4800, size: 9 };
  assert.equal(core.deriveDelegatedState(rec, { ...e, session: 's', report, turn: 'open' }, 5000).state, 'working', 'a turn still open keeps it working');
  assert.equal(core.deriveDelegatedState(rec, { ...e, session: 's', report, turn: 'ended', native: 'busy' }, 5000).state, 'working', "Claude Code's busy keeps it working");
  assert.equal(core.deriveDelegatedState(rec, { ...e, session: 's', report, hand: { kind: 'permission', ts: 4900 }, turn: 'open' }, 5000).state, 'blocked', 'a prompt part way is blocked, not done');
  assert.deepEqual(core.deriveDelegatedState(rec, { ...e, session: 's', report, turn: 'ended' }, 5000), { state: 'done', since: 4800 }, 'the turn ended: done');
  assert.equal(core.deriveDelegatedState(rec, { ...e, session: 's', report, turn: 'open', hand: { kind: 'idle-done', ts: 4900 } }, 5000).state, 'done', 'the Stop hook ended the turn');
  assert.equal(core.deriveDelegatedState(rec, { ...e, session: 's', report, turn: 'open', native: 'idle' }, 5000).state, 'done', "Claude Code's idle ended it");
  assert.equal(core.deriveDelegatedState(rec, { ...e, session: 's', report }, 5000).state, 'done', 'no word on the turn: the report is all there is');
  assert.equal(core.deriveDelegatedState(rec, { ...e, report: { mtimeMs: 4800.8633, size: 9 } }, 5000).since, 4801, 'a whole millisecond, as every other time');
  assert.equal(core.deriveDelegatedState(rec, { ...e, report: { mtimeMs: 4800, size: 0 } }, 5000).state, 'starting', 'an empty report is not written yet');
  assert.deepEqual(core.deriveDelegatedState({ ...rec, state: 'done', since: 2000 }, { ...e, alive: false }, 5000), { state: 'done', since: 2000 }, 'done is final');
  assert.deepEqual(core.deriveDelegatedState(rec, { ...e, session: 's', turn: 'open', turnError: { message: 'at capacity', ts: 4100 } }, 5000), { state: 'errored', since: 4100, error: 'at capacity' });
  assert.equal(core.deriveDelegatedState(rec, { ...e, session: 's', hand: { kind: 'input', ts: 1 }, turnError: { message: 'x', ts: 2 } }, 5000).state, 'blocked', 'a hand outranks the error');
});

test('delegated: derivation after a tell reopened a done agent — a report from before the reopen is not the end, one written since is; since is never before the reopen', () => {
  const rec = { state: 'working', since: 3000, startedMs: 1000, reopens: [{ at: 3000, endedMs: 2000 }] };
  const e = { session: 's', report: null, hand: null, turn: null, native: null, alive: null, lastActiveMs: null };
  const old = { mtimeMs: 2000, size: 9 };
  assert.equal(core.delegatedWorkFrom(rec), 3000, 'its work begins at the reopen');
  assert.equal(core.delegatedWorkFrom({ startedMs: 1000 }), 1000, 'never reopened: at its start');
  assert.deepEqual(core.deriveDelegatedState(rec, { ...e, report: old, turn: 'ended', lastActiveMs: 2500 }, 5000), { state: 'waiting', since: 3000 }, 'its old report ends nothing');
  assert.deepEqual(core.deriveDelegatedState(rec, { ...e, report: old, alive: false }, 5000), { state: 'gone', since: 5000 }, 'ended with no new report: gone');
  assert.deepEqual(core.deriveDelegatedState(rec, { ...e, report: { mtimeMs: 4000, size: 9 }, turn: 'ended' }, 5000), { state: 'done', since: 4000 }, 'a report since: done');
  assert.deepEqual(core.deriveDelegatedState({ ...rec, reopens: [{ at: 1500, endedMs: 1200 }, { at: 3000, endedMs: 2000 }] }, { ...e, report: old, turn: 'ended' }, 5000).state, 'waiting', 'the last reopen counts');
});

test('delegated: a Claude agent through every state, from its own transcript, hands, process and report', (t) => {
  const f = indexFixture(t, core);
  const agent = liveAgent(t, 'claude');
  record(f, { pid: agent.pid });
  const native = () => new Map();
  assert.equal(stateOf('a1', { native }).state, 'starting', 'no session linked yet');
  // The agent's first hook links its session: the tab's shell exported OAK_DELEGATED.
  core.linkDelegated('s-claude-1', { OAK_DELEGATED: 'a1' });
  core.linkDelegated('s-nested', { OAK_DELEGATED: 'a1' });
  assert.equal(core.readDelegated('a1').session, 's-claude-1', 'the first session wins; a nested one finds it taken');
  f.claude('s-claude-1', f.work, [{ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'brief' } }, tool('c1')]);
  const working = stateOf('a1', { native });
  assert.equal(working.state, 'working', 'a tool call in progress');
  const raised = Date.now() - 1000;
  core.writeAttention('s-claude-1', { kind: 'permission', message: 'Bash', ts: raised });
  const blocked = stateOf('a1', { native });
  assert.equal(blocked.state, 'blocked');
  // The hand's own time: measured against the clock after the read, a Windows runner's read outlasted the 50 ms allowed.
  assert.equal(blocked.since, raised, 'since the hand went up');
  core.clearAttention('s-claude-1');
  f.claude('s-claude-1', f.work, [tool('c1'), result('c1'), said(2)]);
  assert.equal(stateOf('a1', { native }).state, 'waiting', 'the turn ended with no report');
  assert.equal(stateOf('a1', { native: () => new Map([['s-claude-1', { status: 'busy', pid: agent.pid }]]) }).state, 'working', "claude agents --json says busy");
  fs.writeFileSync(core.readDelegated('a1').report, 'DONE\n');
  const done = stateOf('a1', { native });
  assert.equal(done.state, 'done');
  assert.equal(done.endedMs, done.since);
  assert.equal(core.readDelegated('a1').state, 'done', 'written back to its record');
});

test('delegated: a hook killed while writing its session link leaves the next hook able to link', (t) => {
  const f = indexFixture(t, core);
  record(f);
  const prefix = path.join(core.delegatedDir(), 'a1.session');
  const killed = cp.spawnSync(process.execPath, ['-e', `
    const fs = require('fs');
    const write = fs.writeFileSync;
    fs.writeFileSync = function (p, data, opts) {
      if (String(p).startsWith(${JSON.stringify(prefix)})) {
        fs.openSync(p, opts?.flag || 'w', 0o600);
        process.kill(process.pid, 'SIGKILL');
      }
      return write.call(fs, p, data, opts);
    };
    require(${JSON.stringify(path.resolve(__dirname, '../dist/delegated-link'))}).linkDelegated('s-first', { OAK_DELEGATED: 'a1' });
  `]);
  assertKilled(killed);
  core.linkDelegated('s-retried', { OAK_DELEGATED: 'a1' });
  core.linkDelegated('s-nested', { OAK_DELEGATED: 'a1' });
  assert.equal(core.readDelegated('a1').session, 's-retried', 'a complete link wins and nested agents cannot replace it');
});

test('delegated: a record writer killed before rename leaves the previous record readable', (t) => {
  const f = indexFixture(t, core);
  const rec = record(f);
  const killed = cp.spawnSync(process.execPath, ['-e', `
    const fs = require('fs');
    fs.renameSync = () => process.kill(process.pid, 'SIGKILL');
    require(${JSON.stringify(path.resolve(__dirname, '../dist/delegated'))}).writeDelegated(${JSON.stringify({ ...rec, state: 'done' })});
  `]);
  assertKilled(killed);
  assert.equal(core.readDelegated('a1').state, 'starting');
  assert.deepEqual(core.listDelegatedRecords().map((r) => r.id), ['a1'], 'an orphan temporary record is ignored');
});

test('delegated: a Codex agent by its rollout; one whose process ended without a report is gone', async (t) => {
  const f = indexFixture(t, core);
  const agent = liveAgent(t, 'codex');
  record(f, { id: 'c1', kind: 'codex', pid: agent.pid, session: '0199aaaa-0000-7000-8000-000000000001' });
  const ev = (type) => ({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type, turn_id: 'turn-1' } });
  const file = f.rollout('0199aaaa-0000-7000-8000-000000000001', f.work, [ev('task_started')]);
  assert.equal(stateOf('c1').state, 'working', 'task_started with no completion');
  fs.appendFileSync(file, JSON.stringify(ev('task_complete')) + '\n');
  assert.equal(stateOf('c1').state, 'waiting', 'task_complete');
  const exited = new Promise(resolve => agent.once('exit', resolve));
  agent.kill('SIGKILL');
  await exited;
  const gone = stateOf('c1');
  assert.equal(gone.state, 'gone', 'its process ended and no report');
  fs.writeFileSync(path.join(f.dir, 'out', 'report.md'), 'late\n');
  assert.equal(stateOf('c1').state, 'gone', 'gone is final');
});

test('delegated: a Codex agent the shared server has loaded takes the server\'s word — busy is working, idle is waiting, a hand it raised is blocked — over its rollout and over a hook\'s hand; without it, the rollout as before', (t) => {
  const f = indexFixture(t, core);
  const agent = liveAgent(t, 'codex');
  const id = '0199aaaa-0000-7000-8000-0000000000c5';
  record(f, { id: 'c5', kind: 'codex', pid: agent.pid, session: id });
  const ev = (type) => ({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type, turn_id: 'turn-1' } });
  f.rollout(id, f.work, [ev('task_started')]);
  const codex = (status, hand = null) => ({ codex: new Map([[id, { status, hand }]]) });
  assert.equal(stateOf('c5').state, 'working', 'no server word: the open turn in the rollout');
  assert.equal(stateOf('c5', codex('idle')).state, 'waiting', 'the server says idle: the turn is over, whatever the rollout\'s tail shows');
  assert.equal(stateOf('c5', codex('busy', 'permission')).state, 'blocked', 'waiting on an approval');
  assert.equal(stateOf('c5', codex('busy', 'question')).state, 'blocked', 'waiting on an answer');
  assert.equal(stateOf('c5', codex('busy')).state, 'working');
  core.writeAttention(id, { kind: 'permission', message: 'Bash', ts: Date.now() - 60_000 });
  assert.equal(stateOf('c5').state, 'blocked', 'without the server: the hook\'s hand');
  assert.equal(stateOf('c5', codex('busy')).state, 'working', 'the server says no hand is up: the hook\'s is stale');
  assert.equal(stateOf('c5', { codex: new Map() }).state, 'blocked', 'a thread the server has not loaded: the hook\'s hand still');
});

test('delegated: the agent a process runs for — OAK_DELEGATED, except in a Codex thread\'s shell where that agent has ended (done, gone or closed) with another session: a shared server started from its pane hands its id to every thread', (t) => {
  const f = indexFixture(t, core);
  const mine = '0199eeee-0000-7000-8000-000000000001', other = '0199eeee-0000-7000-8000-000000000002';
  const env = (id, thread) => ({ OAK_DELEGATED: id, ...(thread ? { CODEX_THREAD_ID: thread } : {}) });
  const linked = (id, session) => fs.writeFileSync(path.join(core.delegatedDir(), `${id}.session`), session);
  record(f, { id: 'ended', kind: 'codex', state: 'done', session: mine });
  linked('ended', mine);
  assert.equal(core.delegatedFromEnv(env('ended', other)), undefined, 'ended, in another thread\'s shell');
  assert.equal(core.delegatedFromEnv(env('ended', mine)), 'ended', 'its own thread');
  assert.equal(core.delegatedFromEnv(env('ended')), 'ended', 'no thread: a Claude agent\'s or a shell of its own');
  record(f, { id: 'live', kind: 'codex', state: 'working', session: mine });
  linked('live', mine);
  assert.equal(core.delegatedFromEnv(env('live', other)), 'live', 'live: a thread of its own (a subagent) is still its');
  record(f, { id: 'closed', kind: 'codex', state: 'waiting', session: mine, closedMs: Date.now() });
  linked('closed', mine);
  assert.equal(core.delegatedFromEnv(env('closed', other)), undefined, 'its tab closed');
  record(f, { id: 'unlinked', kind: 'codex', state: 'starting' });
  assert.equal(core.delegatedFromEnv(env('unlinked', other)), 'unlinked', 'not linked yet: its first session links it');
  linked('no-record', mine);
  assert.equal(core.delegatedFromEnv(env('no-record', other)), undefined, 'a link with no agent here');
  assert.equal(core.delegatedFromEnv({}), undefined);
});

test('delegated: a zombie agent is gone on macOS before its parent reaps it', (t) => {
  const f = indexFixture(t, core);
  record(f, { kind: 'codex', pid: 424242, state: 'waiting' });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(pid, 424242); assert.equal(signal, 0);
  });
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (String(file).startsWith('/proc/')) throw Object.assign(new Error('no /proc on macOS'), { code: 'ENOENT' });
    return read(file, ...args);
  });
  let stat = 'S';
  t.mock.method(require('../dist/spawn'), 'spawnToolSync', (command, args) => {
    assert.equal(command, 'ps'); assert.deepEqual(args, ['-o', 'stat=', '-p', '424242']);
    return { status: 0, stdout: `  ${stat}\n` };
  });
  assert.equal(core.agentAlive(424242, 'codex'), true, 'a running process without /proc is alive');
  stat = 'Z';
  assert.equal(stateOf('a1').state, 'gone', 'signal 0 reaches a zombie, but it cannot work or write its report');
});

test('delegated: a Codex turn that stopped on a provider error is errored, with its text and time, until the prompt is sent again', (t) => {
  const f = indexFixture(t, core);
  const agent = liveAgent(t, 'codex');
  const id = '0199aaaa-0000-7000-8000-0000000000e1';
  record(f, { id: 'e1', kind: 'codex', pid: agent.pid, session: id });
  const at = (ms) => new Date(ms).toISOString();
  const ev = (payload, ms = Date.now()) => ({ timestamp: at(ms), type: 'event_msg', payload });
  const errAt = Date.now() - 5000;
  const file = f.rollout(id, f.work, [ev({ type: 'task_started', turn_id: 't1' }, errAt - 9000), ev({ type: 'agent_message', message: 'reading the brief' }, errAt - 8000),
    ev({ type: 'error', message: 'Selected model is at capacity. Please try a different model.' }, errAt)]);
  const errored = stateOf('e1');
  assert.deepEqual([errored.state, errored.error, errored.since], ['errored', 'Selected model is at capacity. Please try a different model.', errAt],
    'stopped on the error, not working (no task_complete followed) and not waiting');
  fs.appendFileSync(file, JSON.stringify(ev({ type: 'task_complete', turn_id: 't1', last_agent_message: null }, errAt + 100)) + '\n');
  assert.equal(stateOf('e1').state, 'errored', 'nor waiting once the turn is closed');
  fs.appendFileSync(file, JSON.stringify(ev({ type: 'task_started', turn_id: 't2' })) + '\n');
  const resent = stateOf('e1');
  assert.equal(resent.state, 'working', 'sent again');
  assert.equal(resent.error, undefined, 'and the error is no longer said');
});

test('delegated: a Claude turn that ended on an API error is errored until a person writes again', (t) => {
  const f = indexFixture(t, core);
  const agent = liveAgent(t, 'claude');
  record(f, { id: 'e2', pid: agent.pid, session: 's-e2' });
  const ts = Date.now() - 3000;
  const file = f.claude('s-e2', f.work, [{ type: 'user', timestamp: new Date(ts - 1000).toISOString(), message: { role: 'user', content: 'brief' } },
    { type: 'assistant', isApiErrorMessage: true, timestamp: new Date(ts).toISOString(), message: { id: 'm-err', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'API Error: 529 Overloaded' }] } }]);
  const e = stateOf('e2', { native: () => new Map() });
  assert.deepEqual([e.state, e.error, e.since], ['errored', 'API Error: 529 Overloaded', ts]);
  fs.appendFileSync(file, JSON.stringify({ type: 'user', cwd: f.work, sessionId: 's-e2', timestamp: new Date().toISOString(), message: { role: 'user', content: 'try again' } }) + '\n');
  const resent = stateOf('e2', { native: () => new Map([['s-e2', { status: 'busy', pid: agent.pid }]]) });
  assert.deepEqual([resent.state, resent.error], ['working', undefined], 'sent again: no longer errored');
});

test('delegated: a pane herdr no longer has ends its agent; a closed tab does too, done with its report', (t) => {
  const f = indexFixture(t, core);
  record(f, { id: 'p1', session: 's-p1' });
  const herdr = new Map([['local', core.paneEvidence({ panes: [{ pane_id: 'other', agent_session: null }] })]]);
  assert.equal(stateOf('p1', { herdr }).state, 'gone');
  record(f, { id: 'p2', pane: 'p2', session: 's-p2' });
  fs.writeFileSync(path.join(f.dir, 'out', 'report.md'), 'report\n');
  const rec = core.readDelegated('p2');
  core.writeDelegated({ ...rec, closedMs: Date.now() });
  assert.equal(stateOf('p2').state, 'done');
});

// The tests that drive the brief's job (deliverDelegatedBrief) end in 30 s: one whose exit check regressed looped for good,
// and the run would have waited out the CI job's six hours instead of failing (review 2026-12-03).
test('delegated: start — every Claude agent in auto mode, whatever mode was asked; its folder trusted in Claude Code\'s config first, the rest of that file kept; herdr\'s timeout checked against the pane; a folder-trust prompt that shows all the same ends the start loudly: nothing typed, the tab closed, the row gone, saying why', { timeout: 30_000 }, async (t) => {
  const f = indexFixture(t, core);
  const brief = path.join(f.dir, 'fix1-brief.md');
  fs.writeFileSync(brief, '# Fix the parser\n\nDo it.\n');
  // Claude Code's config, with its login and another folder's entry (synthetic).
  const config = path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json');
  const theirs = { numStartups: 3, oauthAccount: { emailAddress: 'someone@example.invalid' }, projects: { '/elsewhere': { hasTrustDialogAccepted: true, lastCost: 1 } } };
  fs.writeFileSync(config, JSON.stringify(theirs));
  let infos = 0, reads = 0;
  const screens = ['$ ', 'Quick safety check: Is this a project you created or one you trust? (Like your own code)\n❯ 1. Yes, I trust this folder'];
  const fake = await fakeHerdr(t, {
    'tab.create': () => ({ type: 'tab_created', tab: { tab_id: 't9', workspace_id: 'w2', label: 'x', number: 3, focused: false, pane_count: 1, agent_status: 'unknown' }, root_pane: { pane_id: 'p9' } }),
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: infos++ < 1 ? processInfo.idle(pane_id) : { pane_id, shell_pid: 100, foreground_process_group_id: 300, foreground_processes: [{ pid: 300, name: 'claude', argv: ['claude', '--agent', 'builder'] }] } }),
    // herdr's own start gave up while the agent was in fact starting.
    'agent.start': () => { throw Object.assign(new Error('timed out waiting for the agent'), { code: 'timeout' }); },
    'pane.read': () => ({ type: 'pane_read', read: { pane_id: 'p9', text: screens[Math.min(reads++, screens.length - 1)], revision: reads, format: 'text', source: 'visible', tab_id: 't9', truncated: false, workspace_id: 'w2' } }),
    'pane.send_keys': () => ({ type: 'ok' }),
    'agent.prompt': () => ({ type: 'agent_prompted', agent: {} }),
    'agent.send_keys': () => ({ type: 'ok' }),
    'tab.close': () => ({ type: 'ok' }),
  });
  if (!fake) return;
  fake.snapshot = {};
  const logs = [];
  const reason = `Claude Code showed its folder-trust prompt for ${f.work}, although ${config} trusts that folder (OAK wrote that trust for this start), in herdr tab "fix1: Fix the parser". OAK answers no prompt and leaves no agent waiting on a person: it closed the tab, and the agent did not start.`;
  await assert.rejects(core.startDelegatedAgent({ kind: 'claude', brief, cwd: f.work, name: 'fix1', out: path.join(f.dir, 'fix1-out'), agentType: 'builder', permissionMode: 'acceptEdits',
    herdr: { socketPath: fake.socketPath }, sleep: async () => {}, patience: 0.1, log: (l) => logs.push(l), handOff: () => assert.fail('nothing waits on a person') }),
  (e) => e.message === reason);
  const create = fake.calls('tab.create')[0];
  assert.deepEqual([create.label, create.focus, create.env, create.cwd], ['fix1: Fix the parser', false, { DISABLE_AUTO_UPDATE: 'true', OAK_DELEGATED: 'fix1' }, f.work]);
  assert.deepEqual(fake.calls('agent.start')[0].args, ['--agent', 'builder', '--permission-mode', 'auto'], 'auto mode, not the acceptEdits asked for');
  assert.ok(logs.some((l) => /claude runs in the pane/.test(l)), 'the timeout was checked, not believed');
  assert.deepEqual(logs.filter((l) => /auto mode|trusted/.test(l)), [`fix1: trusted ${f.work} in ${config}, so Claude Code starts there without its folder-trust prompt`,
    'fix1: Claude Code starts in auto mode, not acceptEdits: OAK starts every Claude agent in auto mode, so it never waits for a person'], 'each said once');
  const after = JSON.parse(fs.readFileSync(config, 'utf8'));
  assert.deepEqual(after, { ...theirs, projects: { ...theirs.projects, [f.work]: { hasTrustDialogAccepted: true } } }, 'the folder trusted; every other key as it was');
  assert.deepEqual(typed(fake), [], 'OAK never answers the folder-trust prompt');
  assert.deepEqual(fake.calls('tab.close'), [{ tab_id: 't9' }], 'and leaves no agent at it');
  const stored = core.readDelegated('fix1');
  assert.deepEqual([stored.state, stored.error, stored.pane, stored.permissionMode, stored.permissionModeReplaced, stored.trust],
    ['gone', reason, 'p9', 'auto', 'acceptEdits', { file: config, written: true }], 'the row gone, saying why');
  assert.equal(stateOf('fix1', { native: noNative }).state, 'gone', 'and so it stays');
});

/** A fake herdr whose new pane starts `kind`, then shows `screen()`, and answers `pane.process_info` with `info(n, pane)`
 *  after the first answer (the idle shell); every key, prompt and close is recorded. */
async function trustHerdr(t, kind, screen, info, extra = {}) {
  let infos = 0;
  return fakeHerdr(t, {
    'tab.create': () => ({ type: 'tab_created', tab: { tab_id: 't7', workspace_id: 'w2' }, root_pane: { pane_id: 'p7' } }),
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: infos++ < 1 ? processInfo.idle(pane_id) : info(infos - 1, pane_id) }),
    'agent.start': () => ({ type: 'agent_started', agent: {}, argv: [kind] }),
    'pane.read': () => ({ type: 'pane_read', read: { pane_id: 'p7', text: screen(), format: 'text', source: 'visible' } }),
    'pane.send_keys': () => ({ type: 'ok' }), 'agent.prompt': () => ({ type: 'agent_prompted', agent: {} }), 'agent.send_keys': () => ({ type: 'ok' }),
    'tab.close': () => ({ type: 'ok' }),
    ...extra,
  });
}
/** The pane's foreground: the CLI `kind`, as pid `pid`. */
const cliIn = (kind, pid = 300) => (_n, pane_id) => ({ pane_id, shell_pid: 100, foreground_process_group_id: pid, foreground_processes: [{ pid, name: kind, argv: [kind] }] });
/** Everything typed into the pane or its composer. */
const typed = (fake) => ['pane.send_keys', 'pane.send_text', 'agent.prompt', 'agent.send_keys'].flatMap((m) => fake.calls(m).map((p) => [m, p]));
const noNative = () => new Map();
/** Codex's folder-trust prompt as 0.164 and 0.166 word it (synthetic text), and its empty composer. */
const CODEX_TRUST = {
  '0.164': 'You are in /w/tree\n\nDo you trust the contents of this directory? Working with untrusted contents comes with higher risk of prompt injection.\n\n› 1. Yes, continue\n  2. No, quit',
  '0.166': '  Folder access\n  /w/tree\n\n  Trust this folder? Codex can read, edit, and run files here, subject to your permission settings. Folder settings can run code\n  automatically, even without a model request.\n  Continue only if you trust these files. Your trust decision will be saved.\n\n› 1. Trust and continue\n  2. Quit\n\n  enter continue · esc quit',
};
const codexComposer = '› Ask Codex to do anything\n\n  ? for shortcuts';

test('delegated: start — Codex\'s folder-trust prompt, in 0.164\'s and 0.166\'s words, ends the start loudly: nothing typed, the tab closed, the row gone, saying why; its folder was trusted in Codex\'s config first (2026-12-18)', { timeout: 30_000 }, async (t) => {
  const f = indexFixture(t, core);
  const config = path.join(process.env.CODEX_HOME, 'config.toml');
  for (const [id, words, written] of [['tri1', '0.164', true], ['tri2', '0.166', false]]) {
    const brief = path.join(f.dir, `${id}-brief.md`);
    fs.writeFileSync(brief, '# Triage the widgets\n');
    const agent = liveAgent(t, 'codex');
    const fake = await trustHerdr(t, 'codex', () => CODEX_TRUST[words], cliIn('codex', agent.pid));
    if (!fake) return;
    fake.snapshot = {};
    const reason = `Codex showed its folder-trust prompt for ${f.work}, although ${config} trusts that folder${written ? ' (OAK wrote that trust for this start)' : ''}, in herdr tab "${id}: Triage the widgets". OAK answers no prompt and leaves no agent waiting on a person: it closed the tab, and the agent did not start.`;
    await assert.rejects(core.startDelegatedAgent({ kind: 'codex', brief, cwd: f.work, name: id, out: path.join(f.dir, `${id}-out`), herdr: { socketPath: fake.socketPath },
      sleep: async () => {}, patience: 0.1, handOff: () => assert.fail('nothing waits on a person') }), (e) => e.message === reason, words);
    assert.deepEqual(typed(fake), [], `${words}: no key, text or brief`);
    assert.deepEqual(fake.calls('tab.close'), [{ tab_id: 't7' }], `${words}: the tab closed`);
    assert.deepEqual(fake.calls('agent.start')[0].args.slice(0, 4), ['-c', 'check_for_update_on_startup=false', '-a', 'never'], `${words}: approval never`);
    const stored = core.readDelegated(id);
    assert.deepEqual([stored.state, stored.error, stored.approvalPolicy, stored.trust], ['gone', reason, 'never', { file: config, written }]);
    assert.equal(stateOf(id, { native: noNative }).state, 'gone');
  }
  const forms = [...new Set([f.work, fs.realpathSync(f.work)])];
  assert.equal(fs.readFileSync(config, 'utf8'), forms.map((d) => `\n[projects.${JSON.stringify(d)}]\ntrust_level = "trusted"\n`).join(''), 'its table, written once');
});

test('delegated: a brief whose waiting job was killed is still sent by the next job; a live job keeps its lock (review 2026-12-03)', { timeout: 30_000 }, async (t) => {
  const f = indexFixture(t, core);
  record(f, { state: 'blocked', herdrName: 'oak-a1', pane: 'p1' });
  const lock = path.join(core.delegatedDir(), 'a1.brief-lock');
  // No herdr answers here: a job that gets past the lock asks herdr for the pane once a second, and gives up after 20.
  const looks = async () => { let n = 0; await core.deliverDelegatedBrief('a1', { herdr: { socketPath: path.join(f.dir, 'no-herdr.sock') }, sleep: async () => { n++; } }); return n; };
  const dead = cp.spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  fs.writeFileSync(lock, dead.stdout);
  assert.ok(await looks() > 0, 'the job that took the lock is gone: this one waits in its place');
  assert.equal(fs.existsSync(lock), false, 'and lets it go when it ends');
  const live = liveAgent(t, 'brief-job');
  fs.writeFileSync(lock, String(live.pid));
  assert.equal(await looks(), 0, 'a running job keeps it');
  assert.equal(fs.readFileSync(lock, 'utf8'), String(live.pid));
});

test('delegated: start — herdr refuses the brief while Codex shows a prompt (its folder-trust prompt, or another): no Enter, and the start ends loudly, the tab closed, the row gone, saying why (2026-12-02, 2026-12-18)', { timeout: 30_000 }, async (t) => {
  // 2026-12-02: OAK took a screen for Codex 0.166's composer, herdr refused the brief ("agent … is blocked and requires
  // interactive input"), the start failed on that, and the row stayed "starting" with no brief once the folder was trusted.
  const f = indexFixture(t, core);
  const config = path.join(process.env.CODEX_HOME, 'config.toml');
  for (const [id, after] of [['held1', CODEX_TRUST['0.166']], ['held2', '  Review hooks before they run\n\n› 1. Continue\n  2. Quit']]) {
    const brief = path.join(f.dir, `${id}-brief.md`);
    fs.writeFileSync(brief, '# Port the widgets\n');
    const agent = liveAgent(t, 'codex');
    let screen = codexComposer;
    const fake = await trustHerdr(t, 'codex', () => screen, cliIn('codex', agent.pid), {
      'agent.prompt': () => {
        screen = after;
        throw Object.assign(new Error(`agent oak-${id} is blocked and requires interactive input`), { code: 'agent_blocked' });
      },
    });
    if (!fake) return;
    fake.snapshot = {};
    const reason = id === 'held1'
      ? `Codex showed its folder-trust prompt for ${f.work}, although ${config} trusts that folder (OAK wrote that trust for this start), in herdr tab "held1: Port the widgets". OAK answers no prompt and leaves no agent waiting on a person: it closed the tab, and the agent did not start.`
      : 'herdr refused the brief, because Codex shows a prompt that asks a person in herdr tab "held2: Port the widgets". OAK answers no prompt and leaves no agent waiting on a person: it closed the tab, and the agent did not start.';
    await assert.rejects(core.startDelegatedAgent({ kind: 'codex', brief, cwd: f.work, name: id, out: path.join(f.dir, `${id}-out`), herdr: { socketPath: fake.socketPath },
      sleep: async () => {}, patience: 0.1, handOff: () => assert.fail('nothing waits on a person') }), (e) => e.message === reason);
    assert.deepEqual(fake.calls('agent.send_keys'), [], 'no Enter: it would have gone to the prompt');
    assert.equal(fake.calls('agent.prompt').length, 1, 'the refused brief');
    assert.deepEqual(fake.calls('tab.close'), [{ tab_id: 't7' }]);
    assert.deepEqual([core.readDelegated(id).state, core.readDelegated(id).error, stateOf(id, { native: noNative }).state], ['gone', reason, 'gone']);
  }
});

test('delegated: start — the pid recorded is the job the shell started, not a process of the shell that names the CLI, so a row still starting is not gone (2026-12-02)', { skip: process.platform === 'win32' && 'POSIX process groups' }, async (t) => {
  // 2026-12-02: OAK recorded a pid that was not Claude Code's (herdr named Claude Code's process group, another pid); it
  // ended within seconds, and every refresh, `oak query delegated` included, called the row gone while Claude Code
  // still ran. Here a process of the shell's own names the CLI as the shell starts it, as a shell hook that records the
  // command does (synthetic: what that process was is not known).
  const f = indexFixture(t, core);
  const brief = path.join(f.dir, 'pid2-brief.md');
  fs.writeFileSync(brief, '# Wait for the folder\n');
  const agent = liveAgent(t, 'claude');
  const hook = cp.spawn(process.execPath, ['-e', '', 'history', 'start', '--', 'claude'], { stdio: 'ignore' });
  await new Promise((r) => hook.once('exit', r));
  const shellHook = (_n, pane_id) => ({ pane_id, shell_pid: 100, foreground_process_group_id: 100,
    foreground_processes: [{ pid: 100, name: 'zsh', argv: ['zsh'] }, { pid: hook.pid, name: 'hook', argv: ['hook', 'history', 'start', '--', 'claude'] }] });
  // The shell holds the terminal for two looks; then Claude Code, at its composer.
  let reads = 0;
  const fake = await trustHerdr(t, 'claude', () => reads++ < 1 ? '$ claude' : '> \n? for shortcuts',
    (n, pane) => (n < 2 ? shellHook : cliIn('claude', agent.pid))(n, pane));
  if (!fake) return;
  fake.snapshot = {};
  const rec = await core.startDelegatedAgent({ kind: 'claude', brief, cwd: f.work, name: 'pid2', out: path.join(f.dir, 'pid2-out'), herdr: { socketPath: fake.socketPath },
    sleep: async () => {}, patience: 0.1, handOff: () => {} });
  assert.deepEqual([rec.state, rec.pid], ['starting', agent.pid], 'the CLI\'s pid, not the hook\'s');
  // No herdr evidence, as `oak query delegated` refreshes: the pid alone says whether it runs.
  assert.equal(stateOf('pid2', { native: noNative }).state, 'starting', 'still starting, not gone');
});

test('delegated: a row waiting on its folder-trust prompt keeps its reason through refreshes, and drops it once it leaves', (t) => {
  const f = indexFixture(t, core);
  const why = 'Waiting for you: answer Claude Code\'s folder-trust prompt in herdr tab "w1: Fix the parser". OAK never answers it.';
  record(f, { id: 'w1', state: 'blocked', error: why });
  assert.deepEqual([stateOf('w1', { native: noNative }).state, core.readDelegated('w1').error], ['blocked', why]);
  // The user answered: Claude Code's session linked.
  core.writeDelegated({ ...core.readDelegated('w1'), session: 's-w1' });
  assert.notEqual(stateOf('w1', { native: noNative }).state, 'blocked');
  assert.equal(core.readDelegated('w1').error, undefined, 'the reason went with the wait');
});

/** Claude Code's composer as 2.1.329 drew it with auto mode on (synthetic text): framed by two rules, the agent's name on
 *  the upper one, a status line below, a permission mode's line at the bottom, and no "? for shortcuts" footer. */
const ruledComposer = (prompt = '❯ Try "write a test"') => [' ▐▛███▜▌   Claude Code v9.9.9', '▝▜█████▛▘  Model · Plan', '', '', `${' '.repeat(60)}0 tokens`,
  `${'─'.repeat(56)} builder`, prompt, '─'.repeat(64), '  12:00 · Jan 1 | repo | ~/w/tree', '  ⏵⏵ auto mode on (shift+tab to cycle)'].join('\n');

test('delegated: start — Claude Code\'s composer framed by rules, with no "? for shortcuts" footer, takes the brief; `oak agent tell` reaches it too', async (t) => {
  const f = indexFixture(t, core);
  const brief = path.join(f.dir, 'cmp1-brief.md');
  fs.writeFileSync(brief, '# Read the composer\n');
  const agent = liveAgent(t, 'claude');
  let screen = ruledComposer();
  const fake = await trustHerdr(t, 'claude', () => screen, cliIn('claude', agent.pid));
  if (!fake) return;
  fake.snapshot = {};
  const logs = [];
  const rec = await core.startDelegatedAgent({ kind: 'claude', brief, cwd: f.work, name: 'cmp1', out: path.join(f.dir, 'cmp1-out'), herdr: { socketPath: fake.socketPath },
    sleep: async () => {}, patience: 0.1, log: (l) => logs.push(l) });
  assert.deepEqual(typed(fake), [['agent.prompt', { target: 'oak-cmp1', text: core.delegatedPrompt(rec) }], ['agent.send_keys', { target: 'oak-cmp1', keys: ['Enter'] }]], 'the brief, then Enter');
  assert.deepEqual([rec.state, rec.error, rec.pid], ['starting', undefined, agent.pid]);
  fake.snapshot = { panes: [{ pane_id: 'p7', agent: 'claude', agent_session: null }] };
  const opts = { socketPath: fake.socketPath };
  assert.deepEqual((await core.checkDelegatedTell(['cmp1'], opts)).map((r) => r.id), ['cmp1'], 'its composer takes a message');
  // An empty composer shows its prompt alone; a numbered choice between rules is a menu, not the composer.
  screen = ruledComposer('❯');
  assert.deepEqual((await core.checkDelegatedTell(['cmp1'], opts)).map((r) => r.id), ['cmp1']);
  screen = ruledComposer('❯ 1. Yes, use this key');
  await assert.rejects(core.checkDelegatedTell(['cmp1'], opts), /cmp1: claude's composer is not available/);
});

test('delegated: start — where auto mode is unavailable (Claude Code 2.1.352 then shows "manual mode on"), its tab is closed, its session link dropped, and Claude Code starts again in a new tab in dontAsk, saying so once; the brief goes to that one (2026-12-18)', { timeout: 30_000 }, async (t) => {
  const f = indexFixture(t, core);
  const brief = path.join(f.dir, 'fb1-brief.md');
  fs.writeFileSync(brief, '# Fall back\n');
  const agent = liveAgent(t, 'claude');
  // The footers Claude Code 2.1.352 drew in a herdr pane (measured, with auto mode disabled by settings).
  const footer = (line) => ruledComposer('❯ ').replace('  ⏵⏵ auto mode on (shift+tab to cycle)', line);
  const screens = { p1: footer('  ⏸ manual mode on · ? for shortcuts · ← for agents'), p2: footer('  ⏵⏵ don\'t ask on (shift+tab to cycle) · ← for agents') };
  let tabs = 0;
  const looks = {};
  const fake = await fakeHerdr(t, {
    'tab.create': () => { tabs++; return { type: 'tab_created', tab: { tab_id: `t${tabs}`, workspace_id: 'w2' }, root_pane: { pane_id: `p${tabs}` } }; },
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: (looks[pane_id] = (looks[pane_id] ?? 0) + 1) < 2 ? processInfo.idle(pane_id) : cliIn('claude', agent.pid)(0, pane_id) }),
    // The first Claude Code's hooks link its session as it starts.
    'agent.start': ({ pane_id }) => { if (pane_id === 'p1') core.linkDelegated('s-manual', { OAK_DELEGATED: 'fb1' }); return { type: 'agent_started', agent: {}, argv: [] }; },
    'pane.read': ({ pane_id }) => ({ type: 'pane_read', read: { pane_id, text: screens[pane_id], format: 'text', source: 'visible' } }),
    'tab.close': () => ({ type: 'ok' }), 'agent.prompt': () => ({ type: 'agent_prompted', agent: {} }), 'agent.send_keys': () => ({ type: 'ok' }),
  });
  if (!fake) return;
  fake.snapshot = {};
  const logs = [];
  const rec = await core.startDelegatedAgent({ kind: 'claude', brief, cwd: f.work, name: 'fb1', out: path.join(f.dir, 'fb1-out'), permissionMode: 'bypassPermissions',
    herdr: { socketPath: fake.socketPath }, sleep: async () => {}, patience: 0.1, log: (l) => logs.push(l) });
  assert.deepEqual(fake.calls('agent.start').map((c) => [c.pane_id, c.name, c.args]), [['p1', 'oak-fb1', ['--permission-mode', 'auto']], ['p2', 'oak-fb1', ['--permission-mode', 'dontAsk']]]);
  const order = fake.requests.map((r) => r.method).filter((m) => m !== 'pane.read' && m !== 'pane.process_info');
  assert.deepEqual(order, ['session.snapshot', 'tab.create', 'agent.start', 'tab.close', 'tab.create', 'agent.start', 'agent.prompt', 'agent.send_keys'], 'nothing typed into the first; the brief to the second');
  assert.deepEqual(fake.calls('tab.close'), [{ tab_id: 't1' }]);
  assert.deepEqual(logs.filter((l) => /auto mode/.test(l)), ['fb1: Claude Code starts in auto mode, not bypassPermissions: OAK starts every Claude agent in auto mode, so it never waits for a person',
    'fb1: auto mode is unavailable here (Claude Code started with "manual mode on", which asks a person), so OAK starts it again in dontAsk, which denies what it would ask about']);
  assert.deepEqual([rec.state, rec.tab, rec.pane, rec.permissionMode, rec.permissionModeReplaced, rec.session], ['starting', 't2', 'p2', 'dontAsk', 'bypassPermissions', null]);
  assert.equal(core.readDelegated('fb1').session, null, 'the first session\'s link is gone: the second one links');
  core.linkDelegated('s-dontask', { OAK_DELEGATED: 'fb1' });
  assert.equal(core.readDelegated('fb1').session, 's-dontask');
  // Control: with auto mode on, nothing falls back.
  screens.p1 = ruledComposer('❯ ');
  tabs = 0;
  const before = fake.calls('agent.start').length;
  const brief2 = path.join(f.dir, 'fb2-brief.md');
  fs.writeFileSync(brief2, '# Stay in auto\n');
  const kept = await core.startDelegatedAgent({ kind: 'claude', brief: brief2, cwd: f.work, name: 'fb2', out: path.join(f.dir, 'fb2-out'), herdr: { socketPath: fake.socketPath }, sleep: async () => {}, patience: 0.1 });
  assert.deepEqual([fake.calls('agent.start').length - before, kept.permissionMode, kept.permissionModeReplaced], [1, 'auto', undefined]);
  // Where dontAsk asks a person as well (not seen: a managed setting might do it), the start ends: no third tab, no brief.
  screens.p1 = footer('  ⏸ manual mode on · ? for shortcuts · ← for agents'); screens.p2 = screens.p1;
  tabs = 0;
  const counts = () => ['tab.create', 'agent.prompt', 'tab.close'].map((m) => fake.calls(m).length);
  const [creates, prompts, closes] = counts();
  const brief3 = path.join(f.dir, 'fb3-brief.md');
  fs.writeFileSync(brief3, '# Ask no one\n');
  const reason = 'Claude Code started with "manual mode on", which asks a person, in dontAsk as well as in auto mode in herdr tab "fb3: Ask no one". OAK answers no prompt and leaves no agent waiting on a person: it closed the tab, and the agent did not start.';
  await assert.rejects(core.startDelegatedAgent({ kind: 'claude', brief: brief3, cwd: f.work, name: 'fb3', out: path.join(f.dir, 'fb3-out'), herdr: { socketPath: fake.socketPath }, sleep: async () => {}, patience: 0.1 }),
    (e) => e.message === reason);
  assert.deepEqual(counts(), [creates + 2, prompts, closes + 2], 'two tabs, both closed; no brief');
  assert.deepEqual([core.readDelegated('fb3').state, core.readDelegated('fb3').error], ['gone', reason]);
});

/** `claude agents --json` answering `rows`, from a stub: no real Claude Code runs. */
function claudeAgents(t, f, rows = []) {
  const bin = path.join(f.dir, 'claude-agents-stub');
  fs.writeFileSync(bin, `#!/bin/sh\necho '${JSON.stringify(rows)}'\n`, { mode: 0o755 });
  const old = process.env.CLAUDE_BIN;
  process.env.CLAUDE_BIN = bin;
  t.after(() => { if (old === undefined) delete process.env.CLAUDE_BIN; else process.env.CLAUDE_BIN = old; });
}

test('delegated: tell — a working Claude agent takes a message while a hand OAK saw still shows; a prompt on its screen, herdr\'s block or a trust prompt refuses, saying why (2026-12-02)', { skip: process.platform === 'win32' && 'a POSIX stub for claude agents' }, async (t) => {
  // Claude Code 2.1.334 at work, as `oak agent tell` refused it (synthetic text): the spinner without "esc to interrupt",
  // the composer between its rules, the hint in the footer. Its question had been answered, but the permission hand the
  // question raised stays up until the agent's next tool call starts, so OAK still called the row blocked.
  const f = indexFixture(t, core);
  claudeAgents(t, f);
  const agent = liveAgent(t, 'claude');
  record(f, { id: 'wk1', session: 's-wk1', pane: 'p7', herdrName: 'oak-wk1', pid: agent.pid, state: 'working' });
  core.writeAttention('s-wk1', { kind: 'permission', message: 'AskUserQuestion', ts: Date.now() - 60_000 });
  const working = ['✽ Cultivating… (6m 50s · ↓ 33.5k tokens · thinking with xhigh effort)', '  ⎿  Tip: a tip', `${' '.repeat(60)}164649 tokens`,
    `${'─'.repeat(56)} builder ─`, '❯ ', '─'.repeat(64), '  12:00 · Jan 1 | repo | ~/w/tree', '  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt'].join('\n');
  // A permission prompt where the composer was: a numbered choice, the spinner's hint still in view.
  const permission = ['✻ Working… (3s · esc to interrupt)', '╭──────────────────────────────╮', '│ Bash command                 │', '│   make build                 │',
    '│ Do you want to proceed?      │', '│ ❯ 1. Yes                     │', '│   2. No                      │', '╰──────────────────────────────╯'].join('\n');
  let screen = working;
  const fake = await fakeHerdr(t, {
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: cliIn('claude', agent.pid)(0, pane_id) }),
    'pane.read': () => ({ type: 'pane_read', read: { pane_id: 'p7', text: screen, format: 'text', source: 'visible' } }),
    'agent.prompt': () => ({ type: 'agent_prompted', agent: {} }), 'agent.send_keys': () => ({ type: 'ok' }),
  });
  if (!fake) return;
  const pane = (agent_status) => ({ panes: [{ pane_id: 'p7', agent: 'claude', agent_status, agent_session: null }] });
  fake.snapshot = pane('working');
  const opts = { socketPath: fake.socketPath };
  assert.equal(stateOf('wk1').state, 'blocked', 'control: OAK still reads the hand the answered question raised');
  const told = await core.tellDelegatedAgent('wk1', 'More scope.', 'tester', opts);
  assert.deepEqual(typed(fake), [['agent.prompt', { target: 'oak-wk1', text: 'More scope.' }], ['agent.send_keys', { target: 'oak-wk1', keys: ['Enter'] }]], 'into the composer; Claude Code queues it');
  assert.deepEqual(told.messages.map((m) => m.text), ['More scope.']);
  // Where the text would answer a prompt or be lost, it is refused, and the refusal says what holds the screen.
  screen = permission;
  await assert.rejects(core.checkDelegatedTell(['wk1'], opts), /^Error: wk1: claude's composer is not available: no composer on its screen \(a permission prompt, a question or a menu holds it\); open its herdr tab$/);
  screen = working;
  fake.snapshot = pane('blocked');
  await assert.rejects(core.checkDelegatedTell(['wk1'], opts), /^Error: wk1: claude's composer is not available: herdr reports it waiting on a prompt \(a permission or a question\); open its herdr tab$/);
  fake.snapshot = pane('working');
  screen = 'Quick safety check: Is this a project you created or one you trust? (Like your own code)\n❯ 1. Yes, I trust this folder\n  2. No, exit';
  await assert.rejects(core.checkDelegatedTell(['wk1'], opts), /^Error: wk1: claude's composer is not available: its folder-trust prompt is up, which OAK does not answer; open its herdr tab$/);
  assert.equal(typed(fake).length, 2, 'nothing more typed');
});

test('delegated: tell — the brief sent by hand to a row that waited at its folder-trust prompt ends the wait (review 2026-12-03)', { skip: process.platform === 'win32' && 'a POSIX stub for claude agents' }, async (t) => {
  // The row's own reason says how: `oak agent tell <id> --file <out>/brief-prompt.md`, once the prompt is answered.
  const f = indexFixture(t, core);
  claudeAgents(t, f);
  const agent = liveAgent(t, 'claude');
  const reason = 'Waiting for you: answer Claude Code\'s folder-trust prompt in herdr tab "bt1: Fix the parser". OAK never answers it, and sends the brief once you have.';
  record(f, { id: 'bt1', session: null, pane: 'p8', herdrName: 'oak-bt1', pid: agent.pid, state: 'blocked', error: reason });
  const composer = [`${'─'.repeat(56)} builder ─`, '❯ ', '─'.repeat(64), '  ? for shortcuts'].join('\n');
  const fake = await fakeHerdr(t, {
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: cliIn('claude', agent.pid)(0, pane_id) }),
    'pane.read': () => ({ type: 'pane_read', read: { pane_id: 'p8', text: composer, format: 'text', source: 'visible' } }),
    'agent.prompt': () => ({ type: 'agent_prompted', agent: {} }), 'agent.send_keys': () => ({ type: 'ok' }),
  });
  if (!fake) return;
  fake.snapshot = { panes: [{ pane_id: 'p8', agent: 'claude', agent_status: 'idle', agent_session: null }] };
  assert.deepEqual([stateOf('bt1').state, core.readDelegated('bt1').error], ['blocked', reason], 'control: the row waits on the user');
  const told = await core.tellDelegatedAgent('bt1', 'The brief.', 'tester', { socketPath: fake.socketPath });
  assert.deepEqual(typed(fake), [['agent.prompt', { target: 'oak-bt1', text: 'The brief.' }], ['agent.send_keys', { target: 'oak-bt1', keys: ['Enter'] }]]);
  assert.deepEqual([told.state, told.error], ['starting', undefined], 'the wait is over');
  assert.deepEqual([core.readDelegated('bt1').state, core.readDelegated('bt1').error], ['starting', undefined], 'and so it is recorded');
});

test('delegated: tell — a done agent whose CLI still runs in its pane takes more scope and works again from the tell; its report from before no longer ends it, one written since does; a refresh that read before the tell cannot put it back to done', { skip: process.platform === 'win32' && 'a POSIX stub for claude agents' }, async (t) => {
  const f = indexFixture(t, core);
  claudeAgents(t, f);
  const agent = liveAgent(t, 'claude');
  const brief = { type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'brief' } };
  f.claude('s-rd1', f.work, [brief, said(1)]);
  const rec = record(f, { id: 'rd1', session: 's-rd1', pane: 'p9', herdrName: 'oak-rd1', pid: agent.pid, state: 'working' });
  fs.writeFileSync(rec.report, 'First report.\n');
  const written = (Date.now() - 30_000) / 1000;
  fs.utimesSync(rec.report, written, written);
  const done = stateOf('rd1');
  assert.deepEqual([done.state, done.endedMs], ['done', Math.round(written * 1000)], 'control: its report made it done');
  const stale = core.readDelegated('rd1');
  const composer = [`${'─'.repeat(56)} builder ─`, '❯ ', '─'.repeat(64), '  ? for shortcuts'].join('\n');
  const fake = await fakeHerdr(t, {
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: cliIn('claude', agent.pid)(0, pane_id) }),
    'pane.read': () => ({ type: 'pane_read', read: { pane_id: 'p9', text: composer, format: 'text', source: 'visible' } }),
    'agent.prompt': () => ({ type: 'agent_prompted', agent: {} }), 'agent.send_keys': () => ({ type: 'ok' }),
  });
  if (!fake) return;
  fake.snapshot = { panes: [{ pane_id: 'p9', agent: 'claude', agent_status: 'idle', agent_session: null }] };
  const before = Date.now();
  const told = await core.tellDelegatedAgent('rd1', 'More scope.', 'tester', { socketPath: fake.socketPath });
  assert.deepEqual(typed(fake), [['agent.prompt', { target: 'oak-rd1', text: 'More scope.' }], ['agent.send_keys', { target: 'oak-rd1', keys: ['Enter'] }]], 'into its composer, as for a working agent');
  const at = told.lastMessageMs;
  assert.ok(at >= before);
  assert.deepEqual([told.state, told.since, told.endedMs, told.reopens], ['working', at, null, [{ at, endedMs: done.endedMs }]], 'working from the tell; when it was first done is kept');
  assert.deepEqual(core.readDelegated('rd1').reopens, told.reopens, 'and so it is recorded');
  // A refresh that read the record before the tell, writing it back after: the reopen stands, and the message too.
  core.writeDelegated(stale);
  const kept = core.readDelegated('rd1');
  assert.deepEqual([kept.state, kept.since, kept.endedMs, kept.reopens, kept.messages.map((m) => m.text)], ['working', at, null, told.reopens, ['More scope.']]);
  // It takes the message up: a turn at work, its old report still there.
  const more = { type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'More scope.' } };
  f.claude('s-rd1', f.work, [brief, said(1), more, tool('c2')]);
  assert.equal(stateOf('rd1').state, 'working');
  // Its turn ends with no new report: waiting, not done, and since no earlier than the tell.
  f.claude('s-rd1', f.work, [brief, said(1), more, tool('c2'), result('c2'), said(3)]);
  const waiting = stateOf('rd1');
  assert.equal(waiting.state, 'waiting', 'the report from before the tell is not the end of this work');
  assert.ok(waiting.since >= at, `since ${waiting.since} is not before the tell at ${at}`);
  assert.equal(core.listDelegated({ native: noNative }).find((r) => r.id === 'rd1').state, 'waiting', 'the list follows it');
  // A report written since ends it again, as before; its history keeps when it was first done.
  await new Promise((r) => setTimeout(r, 50));
  fs.writeFileSync(rec.report, 'Second report.\n');
  const again = stateOf('rd1');
  assert.equal(again.state, 'done');
  assert.ok(again.since > at);
  assert.equal(again.endedMs, again.since);
  assert.deepEqual(core.readDelegated('rd1').reopens, [{ at, endedMs: done.endedMs }]);
});

test('delegated: tell — gone, closed, queued and a saved machine\'s done agents are refused as before; a done agent whose pane or CLI has ended is refused, saying so; nothing typed, nothing reopened', { skip: process.platform === 'win32' && 'a POSIX stub for claude agents' }, async (t) => {
  const f = indexFixture(t, core);
  claudeAgents(t, f);
  const fake = await fakeHerdr(t, {
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: processInfo.idle(pane_id) }),
    'pane.read': () => ({ type: 'pane_read', read: { pane_id: 'p9', text: '? for shortcuts', format: 'text', source: 'visible' } }),
    'agent.prompt': () => ({ type: 'agent_prompted', agent: {} }), 'agent.send_keys': () => ({ type: 'ok' }),
  });
  if (!fake) return;
  fake.snapshot = { panes: [{ pane_id: 'p9', agent: 'claude', agent_status: 'idle', agent_session: null }] };
  const cases = [
    [{ id: 'gn', state: 'gone', pane: 'p9' }, 'gn is gone; cannot tell it'],
    [{ id: 'cl', state: 'done', pane: 'p9', closedMs: Date.now() }, 'cl is closed; cannot tell it'],
    [{ id: 'qd', state: 'queued', pane: null }, 'qd is queued; cannot tell it'],
    [{ id: 'rm', state: 'done', machine: 'build-box' }, 'rm is done; cannot tell it'],
    [{ id: 'np', state: 'done', pane: 'p-closed' }, 'np is done, and its pane no longer exists; cannot tell it'],
    [{ id: 'sh', state: 'done', pane: 'p9' }, 'sh is done, and claude no longer runs in its pane; cannot tell it'],
  ];
  for (const [over] of cases) record(f, over);
  for (const [over, why] of cases) {
    await assert.rejects(core.tellDelegatedAgent(over.id, 'More scope.', 'tester', { socketPath: fake.socketPath }), (e) => e.message === why, `${over.id}: ${why}`);
    const after = core.readDelegated(over.id);
    assert.deepEqual([after.state, after.reopens, after.messages], [over.state, undefined, undefined], `${over.id} unchanged`);
  }
  assert.deepEqual(typed(fake), []);
});

test('delegated: start — a composer that shows before herdr names the agent still gets the brief, once herdr does (2026-11-20)', async (t) => {
  // Claude Code 2.1.329 drew its composer before herdr's hooks made the agent an active named agent, and the start
  // failed on the brief with "agent oak-… is not an active named agent".
  const f = indexFixture(t, core);
  const brief = path.join(f.dir, 'reg1-brief.md');
  fs.writeFileSync(brief, '# Wait for the name\n');
  const agent = liveAgent(t, 'claude');
  let asked = 0;
  const fake = await trustHerdr(t, 'claude', () => ruledComposer(), cliIn('claude', agent.pid), {
    'agent.prompt': () => {
      if (asked++ < 2) throw Object.assign(new Error('agent oak-reg1 is not an active named agent'), { code: 'agent_not_found' });
      return { type: 'agent_prompted', agent: {} };
    },
  });
  if (!fake) return;
  fake.snapshot = {};
  const rec = await core.startDelegatedAgent({ kind: 'claude', brief, cwd: f.work, name: 'reg1', out: path.join(f.dir, 'reg1-out'), herdr: { socketPath: fake.socketPath },
    sleep: async () => {}, patience: 0.1 });
  assert.equal(asked, 3, 'asked again until herdr named the agent');
  assert.deepEqual(fake.calls('agent.send_keys'), [{ target: 'oak-reg1', keys: ['Enter'] }], 'one Enter, after the brief went in');
  assert.equal(rec.state, 'starting');
});

test('delegated: start — a composer that never appears from a CLI that has ended leaves the row gone with the pid herdr showed once the CLI ran', async (t) => {
  const f = indexFixture(t, core);
  const brief = path.join(f.dir, 'pid1-brief.md');
  fs.writeFileSync(brief, '# Wait for the composer\n');
  // A pid that has ended: the CLI herdr showed is gone by the end of the wait.
  const ended = Number(cp.spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);
  // herdr answers agent.start before the CLI is in the pane's foreground (launch_pending): the shell still shows once.
  const fake = await trustHerdr(t, 'claude', () => ruledComposer('❯ 1. Dark mode'), (n, pane) => n < 2 ? processInfo.idle(pane) : cliIn('claude', ended)(n, pane));
  if (!fake) return;
  fake.snapshot = {};
  await assert.rejects(core.startDelegatedAgent({ kind: 'claude', brief, cwd: f.work, name: 'pid1', out: path.join(f.dir, 'pid1-out'), herdr: { socketPath: fake.socketPath },
    sleep: async () => {}, patience: 0.1, handOff: () => assert.fail('an ended CLI is not handed on') }), /^Error: claude's composer never appeared\. The tab stays open in herdr \(pane p7\)\.$/);
  assert.deepEqual(typed(fake), [], 'a menu is not the composer: nothing typed');
  const stored = core.readDelegated('pid1');
  assert.deepEqual([stored.state, stored.pid], ['gone', ended], 'the pid the pane showed');
});

test('delegated: start — a CLI still running with no composer when the wait ends stays starting, saying so; the job it leaves sends the brief once, when the composer shows (init-stuck finding 3)', { timeout: 30_000 }, async (t) => {
  // Codex booting slow MCP servers, or a slow first `claude` run, showed nothing for two minutes: the row was gone,
  // final, and the brief was never sent once the composer came up.
  const f = indexFixture(t, core);
  const brief = path.join(f.dir, 'slow1-brief.md');
  fs.writeFileSync(brief, '# Boot slowly\n');
  const agent = liveAgent(t, 'codex');
  let screen = 'Booting MCP server: example (12s)';
  const fake = await trustHerdr(t, 'codex', () => screen, cliIn('codex', agent.pid));
  if (!fake) return;
  fake.snapshot = {};
  const logs = [], handed = [];
  const rec = await core.startDelegatedAgent({ kind: 'codex', brief, cwd: f.work, name: 'slow1', out: path.join(f.dir, 'slow1-out'), herdr: { socketPath: fake.socketPath },
    sleep: async () => {}, patience: 0.02, log: (l) => logs.push(l), handOff: (id) => { handed.push(id); } });
  const reason = 'Codex is still starting: its composer has not appeared yet. OAK sends the brief once it does.';
  assert.deepEqual([rec.state, rec.error, rec.pid, rec.pane], ['starting', reason, agent.pid, 'p7'], 'not gone: starting, saying why');
  assert.deepEqual([core.readDelegated('slow1').state, core.readDelegated('slow1').error], ['starting', reason], 'and so recorded');
  assert.deepEqual(handed, ['slow1'], 'its brief handed to the job');
  assert.deepEqual(logs.filter((l) => /still starting/.test(l)), [`slow1: ${reason}`]);
  assert.deepEqual(typed(fake), [], 'nothing typed yet');
  assert.equal(stateOf('slow1', { native: noNative }).state, 'starting', 'a refresh keeps it starting');
  // The job: still booting at its first look, then the composer; the brief goes once.
  const steps = [() => { screen = codexComposer; }];
  const sent = await core.deliverDelegatedBrief('slow1', { herdr: { socketPath: fake.socketPath }, sleep: async () => { steps.shift()?.(); } });
  assert.deepEqual(fake.calls('agent.prompt').map((p) => p.target), ['oak-slow1'], 'the brief, once');
  assert.match(fake.calls('agent.prompt')[0].text, /^# slow1: Boot slowly\n\nYour brief is .*slow1-brief\.md\./);
  assert.deepEqual(fake.calls('agent.send_keys'), [{ target: 'oak-slow1', keys: ['Enter'] }]);
  assert.deepEqual([sent.state, sent.error], ['starting', undefined], 'the wait is over');
  assert.deepEqual([core.readDelegated('slow1').state, core.readDelegated('slow1').error], ['starting', undefined]);
});

test('delegated: the job of a still-starting row ends it, its tab closed, at a folder-trust prompt, at a Claude Code that started in a mode that asks a person, and where herdr refuses the brief; nothing typed (2026-12-18)', { timeout: 30_000 }, async (t) => {
  const f = indexFixture(t, core);
  const manual = ['─'.repeat(64), '❯ ', '─'.repeat(64), '  ⏸ manual mode on · ? for shortcuts · ← for agents'].join('\n');
  const cases = [
    ['sj1', 'codex', CODEX_TRUST['0.166'], 'Codex showed its folder-trust prompt for WORK in herdr tab "sj1: Boot slowly". OAK answers no prompt and leaves no agent waiting on a person: it closed the tab, and the agent did not start.'],
    ['sj2', 'claude', manual, 'Claude Code started with "manual mode on", which asks a person, because auto mode is unavailable here in herdr tab "sj2: Boot slowly". OAK answers no prompt and leaves no agent waiting on a person: it closed the tab, and the agent did not start.'],
    ['sj3', 'codex', codexComposer, 'herdr refused the brief, because Codex shows a prompt that asks a person in herdr tab "sj3: Boot slowly". OAK answers no prompt and leaves no agent waiting on a person: it closed the tab, and the agent did not start.'],
  ];
  for (const [id, kind, screen, why] of cases) {
    const agent = liveAgent(t, kind);
    record(f, { id, kind, title: 'Boot slowly', pane: 'p7', tab: 't7', herdrName: `oak-${id}`, pid: agent.pid, state: 'starting', permissionMode: kind === 'claude' ? 'auto' : undefined,
      error: `${kind} is still starting: its composer has not appeared yet. OAK sends the brief once it does.` });
    const fake = await trustHerdr(t, kind, () => screen, cliIn(kind, agent.pid), {
      'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: cliIn(kind, agent.pid)(0, pane_id) }),
      'agent.prompt': () => { throw Object.assign(new Error(`agent oak-${id} is blocked and requires interactive input`), { code: 'agent_blocked' }); },
    });
    if (!fake) return;
    const ended = await core.deliverDelegatedBrief(id, { herdr: { socketPath: fake.socketPath }, sleep: async () => {} });
    const reason = why.replace('WORK', f.work);
    assert.deepEqual([ended.state, ended.error], ['gone', reason], id);
    assert.deepEqual([core.readDelegated(id).state, core.readDelegated(id).error], ['gone', reason]);
    assert.deepEqual(fake.calls('tab.close'), [{ tab_id: 't7' }], `${id}: its tab closed`);
    assert.deepEqual(typed(fake).filter(([m]) => m !== 'agent.prompt'), [], `${id}: no key`);
    assert.equal(fs.existsSync(path.join(core.delegatedDir(), `${id}.brief-lock`)), false, `${id}: the job let its lock go`);
  }
});

test('delegated: a still-starting row whose CLI ends before its composer shows is gone, saying so; one that moves on drops its reason', { skip: process.platform === 'win32' && 'POSIX agent processes' }, async (t) => {
  const f = indexFixture(t, core);
  const reason = 'Codex is still starting: its composer has not appeared yet. OAK sends the brief once it does.';
  const agent = liveAgent(t, 'codex');
  record(f, { id: 'ss1', kind: 'codex', pane: 'p1', herdrName: 'oak-ss1', pid: agent.pid, state: 'starting', error: reason });
  const fake = await fakeHerdr(t, { 'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: processInfo.idle(pane_id) }) });
  if (!fake) return;
  const ended = await core.deliverDelegatedBrief('ss1', { herdr: { socketPath: fake.socketPath }, sleep: async () => {} });
  assert.deepEqual([ended.state, ended.error], ['gone', 'codex ended before its composer appeared; OAK sent it no brief']);
  assert.deepEqual(typed(fake), []);
  // A refresh that moves a still-starting row on (its process ended) drops the reason, which no longer holds.
  record(f, { id: 'ss2', kind: 'codex', pane: 'p1', herdrName: 'oak-ss2', pid: agent.pid, state: 'starting', error: reason });
  agent.kill('SIGKILL');
  await new Promise((r) => agent.once('exit', r));
  const moved = stateOf('ss2', { native: noNative });
  assert.deepEqual([moved.state, moved.error], ['gone', undefined]);
});

test('delegated: start — an agent that never started leaves its row gone with why, and the tab for a look', async (t) => {
  const f = indexFixture(t, core);
  const brief = path.join(f.dir, 'b.md');
  fs.writeFileSync(brief, 'no heading\n');
  const fake = await fakeHerdr(t, {
    'tab.create': () => ({ type: 'tab_created', tab: { tab_id: 't1', workspace_id: 'w1' }, root_pane: { pane_id: 'p1' } }),
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: processInfo.idle(pane_id) }),
    'agent.start': () => { throw Object.assign(new Error('codex: command not found'), { code: 'launch_failed' }); },
  });
  if (!fake) return;
  fake.snapshot = {};
  await assert.rejects(core.startDelegatedAgent({ kind: 'codex', brief, cwd: f.work, herdr: { socketPath: fake.socketPath }, sleep: async () => {}, patience: 0.1 }),
    /codex did not start: codex: command not found\. The tab stays open in herdr \(pane p1\)/);
  const rec = core.readDelegated('b');
  assert.deepEqual([rec.title, rec.state, rec.error], ['b', 'gone', 'codex did not start: codex: command not found']);
});

test('delegated: Codex starts with its model, effort and sandbox, approval never unless its own args set a policy, and may write its output folder outside the tree', () => {
  assert.deepEqual(core.delegatedArgs('codex', { model: 'gpt-x', effort: 'xhigh', sandbox: 'workspace-write', cwd: '/w/tree', out: '/w/tree-out', args: ['-a', 'on-request'] }),
    ['-c', 'model="gpt-x"', '-c', 'model_reasoning_effort="xhigh"', '-c', 'check_for_update_on_startup=false', '-s', 'workspace-write',
      '-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([path.resolve('/w/tree-out')])}`, '-a', 'on-request'], 'the caller\'s own policy, and none added');
  assert.deepEqual(core.delegatedArgs('codex', { sandbox: 'workspace-write', cwd: '/w/tree', out: '/w/tree/out' }), ['-c', 'check_for_update_on_startup=false', '-s', 'workspace-write', '-a', 'never', '-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([path.resolve('/w/tree/out')])}`]);
  assert.deepEqual(core.delegatedArgs('codex', {}), ['-c', 'check_for_update_on_startup=false', '-a', 'never']);
  // Each way Codex 0.179's own args set the policy (`codex --help`); the rest add approval never.
  for (const args of [['-a', 'never'], ['--ask-for-approval', 'on-request'], ['--ask-for-approval=never'], ['-c', 'approval_policy="on-request"'], ['--config', 'approval_policy="never"'],
    ['--config=approval_policy="never"'], ['--dangerously-bypass-approvals-and-sandbox'], ['--approve-for-me']]) {
    assert.equal(core.codexArgsSetApproval(args), true, args.join(' '));
    assert.ok(!core.delegatedArgs('codex', { args }).slice(0, -args.length).includes('never'), `${args.join(' ')}: nothing added`);
  }
  for (const args of [[], ['-c', 'model="x"'], ['approval_policy="on-request"'], ['--search']]) {
    assert.equal(core.codexArgsSetApproval(args), false, args.join(' '));
    assert.deepEqual(core.delegatedArgs('codex', { args }).slice(0, 4), ['-c', 'check_for_update_on_startup=false', '-a', 'never'], `${args.join(' ')}: approval never`);
  }
  assert.deepEqual(core.parsePrefs({ agents: { codex: { model: 'gpt-x', sandbox: 7, args: ['-a', 'never'] }, claude: { agentType: 'builder' } } }).agents,
    { codex: { model: 'gpt-x', args: ['-a', 'never'] }, claude: { agentType: 'builder' } }, 'a bad field is dropped, never the rest');
});

test('delegated: every Claude agent starts in auto mode, whatever mode its flag, prefs or extra args ask for (dontAsk where auto mode is unavailable); the mode it replaces is named', () => {
  // The modes Claude Code 2.1.352 takes (`claude --help`), and the old name of manual.
  for (const mode of [null, 'auto', 'default', 'manual', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk']) {
    assert.deepEqual(core.delegatedArgs('claude', { permissionMode: mode, agentType: 'builder', model: 'opus' }), ['--agent', 'builder', '--permission-mode', 'auto', '--model', 'opus'], String(mode));
    assert.deepEqual(core.delegatedArgs('claude', { permissionMode: mode, fallback: true }), ['--permission-mode', 'dontAsk'], `${mode}: the fallback`);
    assert.equal(core.replacedClaudeMode({ permissionMode: mode }), mode === null || mode === 'auto' ? null : mode);
  }
  // A mode in the extra args (prefs `agents.claude.args`) is replaced too; the other args stay, in order.
  const args = ['--verbose', '--permission-mode', 'plan', '--permission-mode=acceptEdits', '--dangerously-skip-permissions', '--add-dir', '/x'];
  assert.deepEqual(core.delegatedArgs('claude', { args }), ['--permission-mode', 'auto', '--verbose', '--add-dir', '/x']);
  assert.equal(core.replacedClaudeMode({ permissionMode: 'auto', args }), 'plan, acceptEdits, bypassPermissions');
  assert.equal(core.replacedClaudeMode({ permissionMode: 'plan', args: ['--permission-mode', 'plan'] }), 'plan', 'each named once');
  assert.equal(core.claudeModeNote('a1', 'plan'), 'a1: Claude Code starts in auto mode, not plan: OAK starts every Claude agent in auto mode, so it never waits for a person');
});

test('delegated: close — the tab closed in herdr, the row kept, closed and gone without its report', async (t) => {
  const f = indexFixture(t, core);
  record(f, { id: 'x1', session: 's-x1', tab: 't4' });
  const fake = await fakeHerdr(t, { 'tab.close': () => ({ type: 'ok' }) });
  if (!fake) return;
  const rec = await core.closeDelegatedAgent('x1', { socketPath: fake.socketPath });
  assert.deepEqual(fake.calls('tab.close'), [{ tab_id: 't4' }]);
  assert.equal(rec.state, 'gone');
  assert.equal(typeof core.readDelegated('x1').closedMs, 'number');
  assert.equal(core.listDelegated({ native: () => new Map() }).length, 0, 'closed rows leave the list…');
  assert.equal(core.listDelegated({ all: true, native: () => new Map() }).length, 1, '…and stay under all');
});

test('delegated: close — an agent a tell reopened is gone when closed before it writes its report again, done when it has; when it was first done stays in its record', async (t) => {
  const f = indexFixture(t, core);
  const fake = await fakeHerdr(t, { 'tab.close': () => ({ type: 'ok' }) });
  if (!fake) return;
  const now = Date.now(), reopens = [{ at: now - 10_000, endedMs: now - 20_000 }];
  for (const [id, mtime] of [['ro1', now - 20_000], ['ro2', now - 5_000]]) {
    const out = path.join(f.dir, `${id}-out`);
    fs.mkdirSync(out, { recursive: true });
    const rec = record(f, { id, out, report: path.join(out, 'report.md'), session: `s-${id}`, tab: `t-${id}`, state: 'working', since: now - 10_000, reopens });
    fs.writeFileSync(rec.report, 'Report.\n');
    fs.utimesSync(rec.report, mtime / 1000, mtime / 1000);
  }
  const unfinished = await core.closeDelegatedAgent('ro1', { socketPath: fake.socketPath });
  assert.deepEqual([unfinished.state, unfinished.reopens], ['gone', reopens], 'its report from before the reopen is not the end of this work');
  const finished = await core.closeDelegatedAgent('ro2', { socketPath: fake.socketPath });
  assert.deepEqual([finished.state, finished.since, finished.reopens], ['done', now - 5_000, reopens], 'the report written since is');
  assert.deepEqual(fake.calls('tab.close'), [{ tab_id: 't-ro1' }, { tab_id: 't-ro2' }]);
});

test('delegated: the index mirrors the records, publishes them in the record log, and `oak query delegated` lists them with their workers', { skip: skipIndex }, (t) => {
  const f = indexFixture(t, core);
  record(f, { id: 'q1', session: 's-q1', state: 'working' });
  record(f, { id: 'q2', kind: 'codex', state: 'done', closedMs: Date.now() });
  const parent = f.claude('s-q1', f.work, [{ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: 'go' } },
    { type: 'assistant', timestamp: new Date().toISOString(), message: { id: 'm1', role: 'assistant', model: 'claude-opus-4-8', content: [{ type: 'tool_use', id: 'tu1', name: 'Agent', input: { description: 'map the parser', subagent_type: 'Explore' } }], usage: { input_tokens: 100, output_tokens: 20 } } }]);
  const sub = path.join(path.dirname(parent), 's-q1', 'subagents', 'agent-w1.jsonl');
  fs.mkdirSync(path.dirname(sub), { recursive: true });
  fs.writeFileSync(sub, JSON.stringify({ type: 'user', isSidechain: true, agentId: 'w1', timestamp: new Date().toISOString(), message: { role: 'user', content: 'map the parser' } }) + '\n');
  const a = core.queryIndex('delegated', {}, { budgetMs: Infinity });
  assert.equal(a.error, undefined, JSON.stringify(a.error));
  assert.deepEqual(a.rows.map((r) => [r.id, r.kind, r.state, r.parent]), [['q1', 'claude', 'working', null], ['w1', 'worker', null, 'q1']]);
  assert.equal(a.rows[0].tokens, 120, "its session's tokens");
  const all = core.queryIndex('delegated', { all: true, workers: false });
  assert.deepEqual(all.rows.map((r) => r.id).sort(), ['q1', 'q2'], 'all takes the closed one');
  // A record changed is read again; one removed leaves.
  core.writeDelegated({ ...core.readDelegated('q1'), state: 'waiting' });
  fs.rmSync(path.join(core.delegatedDir(), 'q2.json'));
  assert.deepEqual(core.queryIndex('delegated', { all: true, workers: false }).rows.map((r) => [r.id, r.state]), [['q1', 'waiting']]);
  // Every machine's index hears of it: this machine's record log carries the rows.
  const host = core.machineHostTag();
  const log = core.segments(host).map((s) => fs.readFileSync(s.file, 'utf8')).join('');
  assert.match(log, /"t":"delegated","r":\{"id":"q1"/);
  assert.match(log, /"t":"delegated","d":\{"id":"q2"\}/);
  assert.doesNotMatch(log, /"stamp"/, "the record's file stamp stays here");
});

test('delegated: watch roots — the records, the report\'s folder, the transcript\'s folder and the session\'s store, for live local agents only', (t) => {
  const f = indexFixture(t, core);
  const rec = record(f, { session: 's-w1' });
  f.claude('s-w1', f.work, [said(1)]);
  const roots = core.delegatedWatchRoots([rec, { ...rec, id: 'r', machine: 'box' }, { ...rec, id: 'd', state: 'done' }]);
  assert.deepEqual(roots.map((r) => [r.kind, r.dir]), [['store', core.delegatedDir()], ['store', path.dirname(rec.report)], ['store', core.storeDir('s-w1')], ['activity', core.projectDir(f.work)]]);
  const report = roots[1];
  assert.equal(report.relevant('report.md', report.dir), true);
  assert.equal(report.relevant('notes.md', report.dir), false);
});

test('queued agents: multiple sessionless agents stay visible in Workers and the database without a migration', { skip: skipIndex }, async t => {
  const f = indexFixture(t, core);
  record(f, { id: 'dep', state: 'done' });
  for (const id of ['first', 'second']) record(f, { id, state: 'queued', after: ['dep'], pane: null, tab: null });
  const fleet = await core.readWorkerFleet(f.work, null, { snapshot: { panes: [], agents: [], tabs: [] }, native: new Map(), alive: () => false });
  assert.deepEqual(fleet.workers.filter(w => w.state === 'queued').map(w => [w.title, w.after, w.active]), [
    ['Fix the parser', ['dep'], true], ['Fix the parser', ['dep'], true],
  ]);
  const query = core.queryIndex('delegated', { all: true, workers: false }, { budgetMs: Infinity });
  assert.equal(query.rows.filter(r => r.state === 'queued').length, 2);
});

test('agent tell record: stale refreshes preserve messages and closed rows', t => {
  const f = indexFixture(t, core), stale = record(f);
  const message = { id: 'message1', at: Date.now(), from: 'test-teller', text: 'extra scope' };
  core.writeDelegated({ ...stale, messages: [message], lastMessageMs: message.at, closedMs: message.at, state: 'gone' });
  core.writeDelegated({ ...stale, state: 'working' });
  const rec = core.readDelegated(stale.id);
  assert.deepEqual(rec.messages, [message]); assert.equal(rec.lastMessageMs, message.at);
  assert.equal(rec.state, 'gone'); assert.equal(rec.closedMs, message.at);
});

test('agent close record: closure time advances and a stale writer cannot replace closed done with gone', async t => {
  const f = indexFixture(t, core);
  record(f, { id: 'closing', state: 'working', since: Date.now() - 60000 });
  const fake = await fakeHerdr(t, { 'tab.close': () => ({ type: 'ok' }) }); if (!fake) return;
  const before = Date.now();
  const closed = await core.closeDelegatedAgent('closing', { socketPath: fake.socketPath });
  assert.ok(closed.since >= before, 'gone begins when the tab closes, not when working began');
  const stale = record(f, { id: 'finished', state: 'working' });
  core.writeDelegated({ ...stale, state: 'done', closedMs: before, endedMs: before, since: before });
  core.writeDelegated(stale);
  assert.equal(core.readDelegated('finished').state, 'done');
});

test('delegated: Claude Code\'s folder trust is written under Claude Code\'s own lock (`<file>.lock`, made with mkdir): a save Claude Code holds that lock for is waited out and kept, and so is the trust; a lock left behind is taken over (2026-12-18)', { skip: process.platform === 'win32' && 'a POSIX lock holder' }, async (t) => {
  const f = indexFixture(t, core);
  const { trustClaudeFolder } = require('../dist/claude-trust');
  const file = path.join(f.dir, '.claude.json');
  assert.equal(trustClaudeFolder(['/w/tree'], file), null, 'no config yet (Claude Code\'s first run): nothing written');
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(file, JSON.stringify({ numStartups: 1, projects: { '/w/tree': { lastCost: 2 } } }), { mode: 0o600 });
  // A save as Claude Code makes one (traced): the lock, a read, the write of what it read some time later, the lock let go.
  const holder = cp.spawn(process.execPath, ['-e', `
    const fs = require('fs'), file = ${JSON.stringify(file)};
    fs.mkdirSync(file + '.lock');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    process.stdout.write('locked\\n');
    setTimeout(() => {
      config.numStartups = 2;
      fs.writeFileSync(file + '.tmp.save', JSON.stringify(config, null, 2), { mode: 0o600 });
      fs.renameSync(file + '.tmp.save', file);
      fs.rmdirSync(file + '.lock');
    }, 500);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => holder.kill('SIGKILL'));
  await new Promise((r) => holder.stdout.once('data', r));
  const started = Date.now();
  assert.equal(trustClaudeFolder(['/w/tree', '/real/tree'], file), file);
  assert.ok(Date.now() - started >= 300, 'it waited for Claude Code\'s save');
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(after, { numStartups: 2, projects: { '/w/tree': { lastCost: 2, hasTrustDialogAccepted: true }, '/real/tree': { hasTrustDialogAccepted: true } } }, 'its save and the trust, both');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the file keeps its mode');
  assert.equal(trustClaudeFolder(['/w/tree'], file), null, 'trusted already: nothing written');
  // A lock older than Claude Code's own stale time (10 s) was left behind by a save that died: taken over.
  fs.mkdirSync(`${file}.lock`);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(`${file}.lock`, old, old);
  assert.equal(trustClaudeFolder(['/w/other'], file), file);
  assert.equal(fs.existsSync(`${file}.lock`), false, 'and let go');
  // A config that is not JSON is left as it is, and the start fails saying so.
  fs.writeFileSync(file, '{ not json');
  assert.throws(() => trustClaudeFolder(['/w/tree'], file));
  assert.equal(fs.readFileSync(file, 'utf8'), '{ not json');
  assert.deepEqual(fs.readdirSync(f.dir).filter((n) => n.startsWith('.claude.json.')), [], 'no lock or temporary file left');
});
