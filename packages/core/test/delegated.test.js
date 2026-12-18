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
test('delegated: start — a tab labelled from the brief, its shell told not to update, herdr\'s timeout checked against the pane, no key sent to the folder-trust prompt; the start returns, and the brief goes over once the user answered it', { timeout: 30_000 }, async (t) => {
  const f = indexFixture(t, core);
  const brief = path.join(f.dir, 'fix1-brief.md');
  fs.writeFileSync(brief, '# Fix the parser\n\nDo it.\n');
  let infos = 0, reads = 0;
  const screens = ['$ ', 'Quick safety check: Is this a project you created or one you trust? (Like your own code)\n❯ 1. Yes, I trust this folder', '> \n? for shortcuts'];
  const fake = await fakeHerdr(t, {
    'tab.create': () => ({ type: 'tab_created', tab: { tab_id: 't9', workspace_id: 'w2', label: 'x', number: 3, focused: false, pane_count: 1, agent_status: 'unknown' }, root_pane: { pane_id: 'p9' } }),
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: infos++ < 1 ? processInfo.idle(pane_id) : { pane_id, shell_pid: 100, foreground_process_group_id: 300, foreground_processes: [{ pid: 300, name: 'claude', argv: ['claude', '--agent', 'builder'] }] } }),
    // herdr's own start gave up while the agent was in fact starting.
    'agent.start': () => { throw Object.assign(new Error('timed out waiting for the agent'), { code: 'timeout' }); },
    'pane.read': () => ({ type: 'pane_read', read: { pane_id: 'p9', text: screens[Math.min(reads++, screens.length - 1)], revision: reads, format: 'text', source: 'visible', tab_id: 't9', truncated: false, workspace_id: 'w2' } }),
    'pane.send_keys': () => ({ type: 'ok' }),
    'agent.prompt': () => ({ type: 'agent_prompted', agent: {} }),
    'agent.send_keys': () => ({ type: 'ok' }),
  });
  if (!fake) return;
  fake.snapshot = {};
  const logs = [], handed = [];
  const rec = await core.startDelegatedAgent({ kind: 'claude', brief, cwd: f.work, name: 'fix1', out: path.join(f.dir, 'fix1-out'), agentType: 'builder', permissionMode: 'auto',
    herdr: { socketPath: fake.socketPath }, sleep: async () => {}, patience: 0.1, log: (l) => logs.push(l), handOff: (id) => { handed.push(id); } });
  const create = fake.calls('tab.create')[0];
  assert.deepEqual([create.label, create.focus, create.env, create.cwd], ['fix1: Fix the parser', false, { DISABLE_AUTO_UPDATE: 'true', OAK_DELEGATED: 'fix1' }, f.work]);
  assert.deepEqual(fake.calls('agent.start')[0].args, ['--agent', 'builder', '--permission-mode', 'auto']);
  assert.ok(logs.some((l) => /claude runs in the pane/.test(l)), 'the timeout was checked, not believed');
  assert.deepEqual(typed(fake), [], 'OAK never answers the folder-trust prompt');
  assert.deepEqual(logs.filter((l) => /trust/.test(l)), ['fix1: waiting for you — answer Claude Code\'s folder-trust prompt in herdr tab "fix1: Fix the parser"; OAK never answers it, and sends the brief once you have'], 'said once');
  const reason = 'Waiting for you: answer Claude Code\'s folder-trust prompt in herdr tab "fix1: Fix the parser". OAK never answers it, and sends the brief once you have.';
  assert.deepEqual([rec.id, rec.title, rec.tab, rec.workspace, rec.pane, rec.pid, rec.state, rec.error, rec.agentType], ['fix1', 'Fix the parser', 't9', 'w2', 'p9', 300, 'blocked', reason, 'builder'], 'the row waits on the user, saying for what');
  assert.deepEqual(handed, ['fix1'], 'and the wait for them goes on apart from the start');
  // The wait the start handed off: the user answered, and the composer shows.
  const sent = await core.deliverDelegatedBrief('fix1', { herdr: { socketPath: fake.socketPath }, sleep: async () => {} });
  const prompt = fake.calls('agent.prompt')[0];
  assert.equal(prompt.target, 'oak-fix1');
  assert.match(prompt.text, /^# fix1: Fix the parser\n\nYour brief is .*fix1-brief\.md\. .*write .*fix1-out\/report\.md and end your last message with DONE\.$/s);
  assert.deepEqual(fake.calls('agent.send_keys'), [{ target: 'oak-fix1', keys: ['Enter'] }], 'Enter follows the prompt');
  const order = fake.requests.map((r) => r.method).filter((m) => m !== 'pane.read' && m !== 'pane.process_info');
  assert.deepEqual(order, ['session.snapshot', 'tab.create', 'agent.start', 'agent.prompt', 'agent.send_keys']);
  assert.deepEqual([sent.state, sent.error, sent.pid], ['starting', undefined, 300]);
  const stored = core.readDelegated('fix1');
  assert.deepEqual([stored.pane, stored.state, stored.error], ['p9', 'starting', undefined], 'recorded, the wait over');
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

test('delegated: start — Claude Code exits at its folder-trust prompt ("No, exit"): nothing typed, before or after, and the row gone with why', { timeout: 30_000 }, async (t) => {
  const f = indexFixture(t, core);
  const brief = path.join(f.dir, 'dec1-brief.md');
  fs.writeFileSync(brief, '# Decline the folder\n');
  // Claude Code through its third look at the pane, then the shell again; the prompt it drew stays on the screen.
  const fake = await trustHerdr(t, 'claude', () => 'Is this a project you created or one you trust? (Like your own code)\n  1. Yes, I trust this folder\n❯ 2. No, exit\n$ ',
    (n, pane) => n < 3 ? cliIn('claude')(n, pane) : processInfo.idle(pane));
  if (!fake) return;
  fake.snapshot = {};
  const logs = [];
  const rec = await core.startDelegatedAgent({ kind: 'claude', brief, cwd: f.work, name: 'dec1', out: path.join(f.dir, 'dec1-out'), herdr: { socketPath: fake.socketPath },
    sleep: async () => {}, patience: 0.1, log: (l) => logs.push(l), handOff: () => {} });
  assert.equal(rec.state, 'blocked');
  const after = await core.deliverDelegatedBrief('dec1', { herdr: { socketPath: fake.socketPath }, sleep: async () => {} });
  assert.deepEqual(typed(fake), [], 'no key, text or brief into the prompt or the shell after it');
  assert.deepEqual(fake.calls('tab.close'), [], 'the tab is left for a look');
  const why = 'claude exited at the prompt it waited at (declined, or the CLI ended); OAK sent it no keys and no brief';
  assert.deepEqual([after.state, after.error, typeof after.endedMs], ['gone', why, 'number']);
  assert.deepEqual([core.readDelegated('dec1').state, core.readDelegated('dec1').error], ['gone', why]);
  assert.equal(logs.filter((l) => /waiting for you/.test(l)).length, 1);
});

test('delegated: start — Codex\'s folder-trust prompt, in 0.164\'s and 0.166\'s words: nothing typed, the start returns with the row waiting on the user, and the brief goes over exactly once after they answer, however late (2026-12-02)', { timeout: 30_000 }, async (t) => {
  // 2026-12-02: OAK did not know Codex 0.166's words, and once a wait at a prompt passed two minutes the brief was never
  // sent: the user trusted the folder, and Codex sat at an empty composer.
  const f = indexFixture(t, core);
  for (const [id, words] of [['tri1', '0.164'], ['tri2', '0.166']]) {
    const brief = path.join(f.dir, `${id}-brief.md`);
    fs.writeFileSync(brief, '# Triage the widgets\n');
    const agent = liveAgent(t, 'codex');
    // The user answers at the waiting job's third look at the pane.
    let screen = CODEX_TRUST[words], looks = 0, waiting = false;
    const fake = await trustHerdr(t, 'codex', () => { if (waiting && ++looks === 3) screen = codexComposer; return screen; }, cliIn('codex', agent.pid));
    if (!fake) return;
    fake.snapshot = {};
    const logs = [], handed = [];
    const rec = await core.startDelegatedAgent({ kind: 'codex', brief, cwd: f.work, name: id, out: path.join(f.dir, `${id}-out`), herdr: { socketPath: fake.socketPath },
      sleep: async () => {}, patience: 0.1, log: (l) => logs.push(l), handOff: (h) => { handed.push(h); } });
    const reason = `Waiting for you: answer Codex's folder-trust prompt in herdr tab "${id}: Triage the widgets". OAK never answers it, and sends the brief once you have.`;
    assert.deepEqual(typed(fake), [], `${words}: no key, text or brief`);
    assert.deepEqual(fake.calls('tab.close'), [], 'the tab stays open');
    assert.deepEqual([rec.state, rec.error, rec.endedMs, rec.pid, handed], ['blocked', reason, null, agent.pid, [id]], `${words}: the row waits on the user; the wait goes on apart from the start`);
    assert.deepEqual(logs.filter((l) => /trust/.test(l)), [`${id}: waiting for you — answer Codex's folder-trust prompt in herdr tab "${id}: Triage the widgets"; OAK never answers it, and sends the brief once you have`]);
    // A refresh keeps it waiting on the user: Codex links no session before its first prompt.
    assert.deepEqual([stateOf(id, { native: noNative }).state, core.readDelegated(id).error], ['blocked', reason]);
    const opts = { socketPath: fake.socketPath };
    fake.snapshot = { panes: [{ pane_id: 'p7', agent: 'codex', agent_session: null }] };
    await assert.rejects(core.checkDelegatedTell([id], opts), new RegExp(`^Error: ${id}: codex's composer is not available: its folder-trust prompt is up`));
    // The handed-off wait, started twice at once: nothing while the prompt is up, then the brief, once.
    waiting = true;
    const [first, second] = await Promise.all([0, 1].map(() => core.deliverDelegatedBrief(id, { herdr: opts, sleep: async () => {} })));
    assert.ok(looks >= 3, 'it looked while the prompt was up');
    assert.deepEqual(typed(fake), [['agent.prompt', { target: `oak-${id}`, text: core.delegatedPrompt(rec) }], ['agent.send_keys', { target: `oak-${id}`, keys: ['Enter'] }]], `${words}: the brief once, then Enter`);
    assert.deepEqual([first.state, second.state], ['starting', 'blocked'], 'the second found the first waiting, and left');
    assert.deepEqual([stateOf(id, { native: noNative }).state, core.readDelegated(id).error], ['starting', undefined], 'the wait is over');
    assert.equal(fs.existsSync(path.join(core.delegatedDir(), `${id}.brief-lock`)), false);
  }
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

test('delegated: start — herdr refuses the brief while Codex shows its folder-trust prompt: no Enter, the row waits on the user, not "starting", and the brief goes over once they answer (2026-12-02)', { timeout: 30_000 }, async (t) => {
  // 2026-12-02: OAK took a screen for Codex 0.166's composer, herdr refused the brief ("agent … is blocked and requires
  // interactive input"), the start failed on that, and the row stayed "starting" with no brief once the folder was trusted.
  const f = indexFixture(t, core);
  const brief = path.join(f.dir, 'held1-brief.md');
  fs.writeFileSync(brief, '# Port the widgets\n');
  const agent = liveAgent(t, 'codex');
  let screen = codexComposer, prompts = 0;
  const fake = await trustHerdr(t, 'codex', () => screen, cliIn('codex', agent.pid), {
    'agent.prompt': () => {
      if (prompts++ > 0) return { type: 'agent_prompted', agent: {} };
      screen = CODEX_TRUST['0.166'];
      throw Object.assign(new Error('agent oak-held1 is blocked and requires interactive input'), { code: 'agent_blocked' });
    },
  });
  if (!fake) return;
  fake.snapshot = {};
  const handed = [];
  const rec = await core.startDelegatedAgent({ kind: 'codex', brief, cwd: f.work, name: 'held1', out: path.join(f.dir, 'held1-out'), herdr: { socketPath: fake.socketPath },
    sleep: async () => {}, patience: 0.1, handOff: (h) => { handed.push(h); } });
  assert.deepEqual(fake.calls('agent.send_keys'), [], 'no Enter: it would have gone to the prompt');
  assert.equal(fake.calls('agent.prompt').length, 1, 'the refused brief');
  const reason = 'Waiting for you: answer Codex\'s folder-trust prompt in herdr tab "held1: Port the widgets". OAK never answers it, and sends the brief once you have.';
  assert.deepEqual([rec.state, rec.error, handed], ['blocked', reason, ['held1']]);
  assert.deepEqual([core.readDelegated('held1').state, stateOf('held1', { native: noNative }).state], ['blocked', 'blocked']);
  // The user trusted the folder.
  screen = codexComposer;
  const sent = await core.deliverDelegatedBrief('held1', { herdr: { socketPath: fake.socketPath }, sleep: async () => {} });
  assert.deepEqual(fake.calls('agent.prompt').slice(1), [{ target: 'oak-held1', text: core.delegatedPrompt(rec) }]);
  assert.deepEqual(fake.calls('agent.send_keys'), [{ target: 'oak-held1', keys: ['Enter'] }]);
  assert.deepEqual([sent.state, sent.error], ['starting', undefined]);
});

test('delegated: start — the pid recorded is the job the shell started, not a process of the shell that names the CLI, so a row at its folder-trust prompt is not gone (2026-12-02)', { skip: process.platform === 'win32' && 'POSIX process groups' }, async (t) => {
  // 2026-12-02: OAK recorded a pid that was not Claude Code's (herdr named Claude Code's process group, another pid); it
  // ended within seconds, and every refresh, `oak query delegated` included, called the row gone while Claude Code
  // waited at its folder-trust prompt. Here a process of the shell's own names the CLI as the shell starts it, as a
  // shell hook that records the command does (synthetic: what that process was is not known).
  const f = indexFixture(t, core);
  const brief = path.join(f.dir, 'pid2-brief.md');
  fs.writeFileSync(brief, '# Wait for the folder\n');
  const agent = liveAgent(t, 'claude');
  const hook = cp.spawn(process.execPath, ['-e', '', 'history', 'start', '--', 'claude'], { stdio: 'ignore' });
  await new Promise((r) => hook.once('exit', r));
  const shellHook = (_n, pane_id) => ({ pane_id, shell_pid: 100, foreground_process_group_id: 100,
    foreground_processes: [{ pid: 100, name: 'zsh', argv: ['zsh'] }, { pid: hook.pid, name: 'hook', argv: ['hook', 'history', 'start', '--', 'claude'] }] });
  // The shell holds the terminal for two looks; then Claude Code, at its folder-trust prompt.
  let reads = 0;
  const fake = await trustHerdr(t, 'claude', () => reads++ < 1 ? '$ claude' : 'Quick safety check: Is this a project you created or one you trust? (Like your own code)\n❯ 1. Yes, I trust this folder\n  2. No, exit',
    (n, pane) => (n < 2 ? shellHook : cliIn('claude', agent.pid))(n, pane));
  if (!fake) return;
  fake.snapshot = {};
  const rec = await core.startDelegatedAgent({ kind: 'claude', brief, cwd: f.work, name: 'pid2', out: path.join(f.dir, 'pid2-out'), herdr: { socketPath: fake.socketPath },
    sleep: async () => {}, patience: 0.1, handOff: () => {} });
  assert.deepEqual([rec.state, rec.pid], ['blocked', agent.pid], 'the CLI\'s pid, not the hook\'s');
  // No herdr evidence, as `oak query delegated` refreshes: the pid alone says whether it runs.
  assert.equal(stateOf('pid2', { native: noNative }).state, 'blocked', 'still waiting on the user');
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
  await assert.rejects(core.checkDelegatedTell(['wk1'], opts), /^Error: wk1: claude's composer is not available: its folder-trust prompt is up, which is yours to answer; open its herdr tab$/);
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

test('delegated: start — a CLI still running with no composer when the wait ends stays starting, saying so; the job it leaves sends the brief once, when the composer shows, and waits on a folder-trust prompt shown first (init-stuck finding 3)', { timeout: 30_000 }, async (t) => {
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
  // The job: its folder-trust prompt shows first (the row then waits on the user), then the composer; the brief goes once.
  const seen = [];
  const steps = [() => { screen = CODEX_TRUST['0.166']; }, () => { seen.push([core.readDelegated('slow1').state, core.readDelegated('slow1').error]); screen = codexComposer; }];
  const sent = await core.deliverDelegatedBrief('slow1', { herdr: { socketPath: fake.socketPath }, sleep: async () => { steps.shift()?.(); } });
  assert.deepEqual(seen, [['blocked', 'Waiting for you: answer Codex\'s folder-trust prompt in herdr tab "slow1: Boot slowly". OAK never answers it, and sends the brief once you have.']]);
  assert.deepEqual(fake.calls('agent.prompt').map((p) => p.target), ['oak-slow1'], 'the brief, once');
  assert.match(fake.calls('agent.prompt')[0].text, /^# slow1: Boot slowly\n\nYour brief is .*slow1-brief\.md\./);
  assert.deepEqual(fake.calls('agent.send_keys'), [{ target: 'oak-slow1', keys: ['Enter'] }]);
  assert.deepEqual([sent.state, sent.error], ['starting', undefined], 'the wait is over');
  assert.deepEqual([core.readDelegated('slow1').state, core.readDelegated('slow1').error], ['starting', undefined]);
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

test('delegated: Codex starts with its model, effort and sandbox, and may write its output folder outside the tree', () => {
  assert.deepEqual(core.delegatedArgs('codex', { model: 'gpt-x', effort: 'xhigh', sandbox: 'workspace-write', cwd: '/w/tree', out: '/w/tree-out', args: ['-a', 'never'] }),
    ['-c', 'model="gpt-x"', '-c', 'model_reasoning_effort="xhigh"', '-c', 'check_for_update_on_startup=false', '-s', 'workspace-write',
      '-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([path.resolve('/w/tree-out')])}`, '-a', 'never']);
  assert.deepEqual(core.delegatedArgs('codex', { sandbox: 'workspace-write', cwd: '/w/tree', out: '/w/tree/out' }), ['-c', 'check_for_update_on_startup=false', '-s', 'workspace-write', '-c', `sandbox_workspace_write.writable_roots=${JSON.stringify([path.resolve('/w/tree/out')])}`]);
  assert.deepEqual(core.parsePrefs({ agents: { codex: { model: 'gpt-x', sandbox: 7, args: ['-a', 'never'] }, claude: { agentType: 'builder' } } }).agents,
    { codex: { model: 'gpt-x', args: ['-a', 'never'] }, claude: { agentType: 'builder' } }, 'a bad field is dropped, never the rest');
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
