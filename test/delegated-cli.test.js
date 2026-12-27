// `oak agent start --brief | list | wait | close` and `oak query delegated`, end to end through the built CLI: synthetic
// records, transcripts and rollouts, a fake herdr, and a saved machine reached through a fake ssh (no network, no real
// host). Includes the measured delay from a report written, or a turn ended, to the state `wait` and `list` show.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { fakeHerdr, processInfo } = require('../packages/core/test/fake-herdr');
const { fakeCodexServer } = require('../packages/core/test/fake-codex-server');

const root = path.resolve(__dirname, '..');
const cli = path.join(root, 'packages/cli/dist/index.js');
const core = require(path.join(root, 'packages/core/dist/index.js'));
const skipIndex = !core.indexRuntime().ok && `no node:sqlite with FTS5 in ${process.version}`;
const posix = process.platform === 'win32' && 'POSIX fake ssh and agent processes';

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oak-agents-')));
  t.after(() => (() => { try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch { /* a child's late write: never skip the stop hooks after this one */ } })());
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  // Claude Code's own status, as `claude agents --json --all` prints it, from a file the test writes.
  const nativeFile = path.join(home, 'claude-agents.json');
  fs.writeFileSync(nativeFile, '[]');
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\ncat "${nativeFile}"\n`, { mode: 0o755 });
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'),
    XDG_CONFIG_HOME: path.join(home, '.config'), CLAUDE_BIN: path.join(bin, 'claude'), HERDR_SOCKET_PATH: path.join(home, 'no-herdr.sock'), PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  for (const k of ['HERDR_PANE_ID', 'OAK_DELEGATED', 'CODEX_THREAD_ID', 'CLAUDE_OBSERVATORY_SESSION', 'OAK_AGENT_WAIT_MS', 'OAK_AGENT_FORWARD']) delete env[k];
  const store = path.join(env.CLAUDE_CONFIG_DIR, 'oak');
  const work = path.join(home, 'work', 'tree');
  fs.mkdirSync(work, { recursive: true });
  return { home, bin, env, store, work, nativeFile };
}

function run(f, args, opts = {}) {
  const r = cp.spawnSync(process.execPath, [cli, ...args], { cwd: f.home, env: { ...f.env, ...opts.env }, encoding: 'utf8', timeout: opts.timeout ?? 30000 });
  assert.equal(r.error, undefined);
  return r;
}

/** `run`, without blocking this process: the fake herdr answering the CLI lives here. */
function runAsync(f, args, opts = {}) {
  const child = cp.spawn(process.execPath, [cli, ...args], { cwd: f.home, env: { ...f.env, ...opts.env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeout ?? 60000);
  return new Promise((resolve) => child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); }));
}

/** A process whose command line names the agent's CLI: the pid OAK recorded for it. */
function liveAgent(t, kind) {
  const child = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', kind], { stdio: 'ignore' });
  t.after(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } });
  return child;
}

/** A record as `oak agent start` writes it (core delegated.ts), in this fixture's store. */
function record(f, over) {
  const out = path.join(f.home, 'work', `${over.id}-out`);
  fs.mkdirSync(out, { recursive: true });
  const now = Date.now();
  const rec = { title: 'Fix the parser', brief: path.join(f.home, 'work', `${over.id}-brief.md`), cwd: f.work, out, report: path.join(out, 'report.md'), kind: 'claude',
    agentType: null, model: null, effort: null, sandbox: null, machine: null, workspace: 'w1', tab: 't1', pane: 'p1', herdrName: `oak-${over.id}`, pid: null,
    session: null, parent: null, startedMs: now - 60_000, endedMs: null, closedMs: null, state: 'starting', since: now - 60_000, ...over };
  fs.mkdirSync(path.join(f.store, 'delegated'), { recursive: true });
  fs.writeFileSync(path.join(f.store, 'delegated', `${rec.id}.json`), JSON.stringify(rec));
  return rec;
}

/** A Claude transcript for `id`, working in the fixture's tree. */
function transcript(f, id, records) {
  const file = path.join(f.env.CLAUDE_CONFIG_DIR, 'projects', f.work.replace(/[^A-Za-z0-9]/g, '-'), `${id}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((r) => JSON.stringify({ cwd: f.work, sessionId: id, timestamp: new Date().toISOString(), ...r })).join('\n') + '\n');
  return file;
}
const pendingCall = { type: 'assistant', message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: {} }] } };
/** The call answered and the turn's last word said: the turn has ended. */
const endedTurn = [{ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'ok' }] } },
  { type: 'assistant', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'DONE' }] } }];

/** Run `oak agent wait …` in the background; resolves with its exit status, output and when it ended. */
function waitInBackground(f, args, env = {}) {
  const child = cp.spawn(process.execPath, [cli, 'agent', 'wait', ...args], { cwd: f.home, env: { ...f.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (d) => { stdout += d; });
  child.stderr.on('data', (d) => { stderr += d; });
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr, at: Date.now() })));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('oak agent list: one listing read and one locked merge per remote record per refresh', async (t) => {
  require('../packages/core/test/fixtures/index-fixture.cjs').indexFixture(t, core);
  const api = require('../packages/core/dist/index/api');
  const recs = Array.from({ length: 100 }, (_, i) => ({ id: `local-${i}`, kind: 'codex', machine: 'build-box', remoteId: `remote-${i}`,
    title: `Agent ${i}`, startedMs: i, state: 'working', since: 1, closedMs: null, session: null }));
  for (const rec of recs) core.writeDelegated(rec);
  const agents = recs.map((r, i) => ({ ...r, id: r.remoteId, state: 'blocked', since: 10, tokens: i + 1, cost: (i + 1) / 100, workers: [] }));
  let reads = 0, writes = 0, indexed = 0;
  const read = fs.readFileSync, rename = fs.renameSync;
  const dir = core.delegatedDir() + path.sep;
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (String(file).startsWith(dir) && String(file).endsWith('.json')) reads++;
    return read.call(this, file, ...args);
  });
  t.mock.method(fs, 'renameSync', function (from, to) {
    if (String(to).startsWith(dir)) writes++;
    return rename.call(this, from, to);
  });
  t.mock.method(api, 'indexedMachineDelegated', () => { indexed++; return { agents }; });
  const cli = require('./fixtures/delegated-refresh.cjs')(core);
  const rows = await cli.delegatedNow(false);
  assert.deepEqual(rows.map((r) => [r.id, r.state, r.since, r.tokens, r.cost]), [...recs].reverse().map((r, j) =>
    [r.id, 'blocked', 10, 100 - j, (100 - j) / 100]));
  assert.deepEqual({ reads, writes, indexed, ssh: cli.counts.ssh }, { reads: 200, writes: 100, indexed: 1, ssh: 0 });
});

test('oak agent list: SSH matching and machine grouping take linear work', async (t) => {
  const recs = Array.from({ length: 1000 }, (_, i) => ({ id: `local-${i}`, remoteId: `remote-${i}`, machine: 'build-box', state: 'working' }));
  const agents = recs.map((r, i) => ({ id: r.remoteId, state: 'blocked', since: i }));
  const matched = [];
  const cli = require('./fixtures/delegated-refresh.cjs')({
    isTerminalDelegated: core.isTerminalDelegated, refreshRemoteFromIndex: () => new Set(),
    applyRemoteDelegated: (rec, there, via) => matched.push([rec.id, there.since, via]),
  }, agents);
  await cli.refreshRemoteDelegated(recs);
  assert.deepEqual(matched, recs.map((r, i) => [r.id, i, 'ssh']));
  assert.ok(cli.counts.ids <= 2 * recs.length, `remote id reads: ${cli.counts.ids}`);
  assert.ok(cli.counts.grouped <= 2 * recs.length, `grouped record visits: ${cli.counts.grouped}`);
  assert.equal(cli.counts.ssh, 1);
});

test('oak agent list: every delegated agent with its state and since, kind, tab, and its session\'s workers; closed ones under --all', { skip: posix }, (t) => {
  const f = fixture(t);
  const agent = liveAgent(t, 'claude');
  record(f, { id: 'l1', pid: agent.pid, session: 's-l1', agentType: 'builder' });
  const main = transcript(f, 's-l1', [{ type: 'user', message: { role: 'user', content: 'brief' } }, pendingCall]);
  // One of its workers, still at it.
  const sub = path.join(path.dirname(main), 's-l1', 'subagents', 'agent-w7.jsonl');
  fs.mkdirSync(path.dirname(sub), { recursive: true });
  fs.writeFileSync(sub, JSON.stringify({ type: 'assistant', isSidechain: true, agentId: 'w7', timestamp: new Date().toISOString(),
    message: { id: 'mw', role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'tool_use', id: 'tw', name: 'Read', input: {} }] } }) + '\n');
  record(f, { id: 'l2', kind: 'codex', state: 'done', since: Date.now() - 1000, closedMs: Date.now() });
  const r = run(f, ['agent', 'list', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const rows = JSON.parse(r.stdout).agents;
  assert.deepEqual(rows.map((a) => [a.id, a.state, a.kind, a.tab, a.agentType]), [['l1', 'working', 'claude', 't1', 'builder']]);
  assert.equal(typeof rows[0].since, 'number');
  assert.deepEqual(rows[0].workers.map((w) => [w.id, w.parent, w.state]), [['w7', 'l1', 'working']], 'its worker, with its parent');
  const all = JSON.parse(run(f, ['agent', 'list', '--all', '--json']).stdout).agents;
  assert.deepEqual(all.map((a) => a.id).sort(), ['l1', 'l2']);
  const text = run(f, ['agent', 'list']);
  assert.match(text.stdout, /^l1  working since \d\d:\d\d:\d\d  Fix the parser\n    claude · this machine · tab l1: Fix the parser\n    └ worker /m, 'an exact time, not an age');
});

test('oak agent wait/list: a report written shows as done within seconds — watched, not polled', { skip: posix }, async (t) => {
  const f = fixture(t);
  const agent = liveAgent(t, 'claude');
  const rec = record(f, { id: 'w1', pid: agent.pid, session: 's-w1' });
  const head = [{ type: 'user', message: { role: 'user', content: 'brief' } }, pendingCall];
  transcript(f, 's-w1', head);
  // The poll fallback a minute away: only the watch can end this wait in time.
  const waiting = waitInBackground(f, ['w1', '--until', 'done', '--json'], { OAK_AGENT_WAIT_MS: '60000' });
  await sleep(2500);
  // A report written while its turn still runs is not done yet: the agent may still be writing it (2026-12-07).
  fs.writeFileSync(rec.report, '# Report\nDONE\n');
  assert.equal(JSON.parse(run(f, ['agent', 'list', '--json']).stdout).agents[0].state, 'working', 'a report part way is not done');
  const written = Date.now();
  transcript(f, 's-w1', [...head, ...endedTurn]);
  const listed = run(f, ['agent', 'list', '--json']);
  const listMs = Date.now() - written;
  assert.equal(JSON.parse(listed.stdout).agents[0].state, 'done', 'list derives it on the spot');
  const w = await waiting;
  const waitMs = w.at - written;
  assert.equal(w.code, 0, w.stderr);
  assert.deepEqual(JSON.parse(w.stdout).agents.map((a) => a.state), ['done']);
  t.diagnostic(`turn ended after the report → list says done: ${listMs} ms; → wait returned: ${waitMs} ms`);
  assert.ok(waitMs <= 5000, `wait saw the turn end ${waitMs} ms after it was written`);
});

test('oak agent wait --until any: a Codex turn ended (task_complete) shows as waiting within seconds; one stopped on a provider error as errored', { skip: posix }, async (t) => {
  const f = fixture(t);
  const agent = liveAgent(t, 'codex');
  const session = '0199bbbb-0000-7000-8000-0000000000a1';
  record(f, { id: 'x1', kind: 'codex', pid: agent.pid, session });
  const rollout = path.join(f.env.CODEX_HOME, 'sessions', '2026', '11', '03', `rollout-2026-11-03T14-00-00-${session}.jsonl`);
  fs.mkdirSync(path.dirname(rollout), { recursive: true });
  const ev = (payload) => JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload }) + '\n';
  fs.writeFileSync(rollout, JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id: session, cwd: f.work } }) + '\n' + ev({ type: 'task_started', turn_id: 'a' }));
  assert.equal(JSON.parse(run(f, ['agent', 'list', '--json']).stdout).agents[0].state, 'working');
  const waiting = waitInBackground(f, ['x1', '--until', 'any', '--json'], { OAK_AGENT_WAIT_MS: '60000' });
  await sleep(2500);
  const ended = Date.now();
  fs.appendFileSync(rollout, ev({ type: 'task_complete', turn_id: 'a', last_agent_message: 'halfway' }));
  const w = await waiting;
  const ms = w.at - ended;
  assert.equal(w.code, 0, w.stderr);
  assert.deepEqual(JSON.parse(w.stdout).agents.map((a) => a.state), ['waiting']);
  t.diagnostic(`turn ended → wait --until any returned: ${ms} ms`);
  assert.ok(ms <= 5000, `wait saw the turn end ${ms} ms after it was written`);
  // Sent again, and stopped on the provider's error: errored, with the text and the time, for `--until blocked` too.
  fs.appendFileSync(rollout, ev({ type: 'task_started', turn_id: 'b' }) + ev({ type: 'error', message: 'Selected model is at capacity. Please try a different model.' }));
  const b = run(f, ['agent', 'wait', 'x1', '--until', 'blocked', '--json', '--timeout', '20']);
  assert.equal(b.status, 0, b.stderr);
  const [row] = JSON.parse(b.stdout).agents;
  assert.deepEqual([row.state, row.error], ['errored', 'Selected model is at capacity. Please try a different model.']);
  assert.match(run(f, ['agent', 'list']).stdout, /x1  errored since \d\d:\d\d:\d\d .*\n.*\n    Selected model is at capacity/);
});

test('oak agent list / wait / multitask / views: a live Codex agent takes the shared server\'s word on its thread — blocked while it waits on an approval, though its rollout shows a turn at work; waiting once the server says idle', { skip: posix, timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  const agent = liveAgent(t, 'codex');
  const session = '0199bbbb-0000-7000-8000-0000000000a5';
  let status = { type: 'active', activeFlags: ['waitingOnApproval'] };
  const codex = await fakeCodexServer(t, {
    'thread/loaded/list': () => ({ data: [session], nextCursor: null }),
    'thread/list': (p) => ({ data: p.includedThreadIds.filter((id) => id === session).map((id) => ({ id, status })), nextCursor: null }),
  });
  if (!codex) return;
  const env = { CODEX_PATH: codex.binary };
  record(f, { id: 'x5', kind: 'codex', pid: agent.pid, session });
  const rollout = path.join(f.env.CODEX_HOME, 'sessions', '2026', '11', '03', `rollout-2026-11-03T14-00-00-${session}.jsonl`);
  fs.mkdirSync(path.dirname(rollout), { recursive: true });
  fs.writeFileSync(rollout, [{ type: 'session_meta', payload: { id: session, cwd: f.work } }, { type: 'event_msg', payload: { type: 'task_started', turn_id: 'a' } }]
    .map((r) => JSON.stringify({ timestamp: new Date().toISOString(), ...r })).join('\n') + '\n');
  const state = async (args) => {
    const r = await runAsync(f, args, { env });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  assert.equal((await state(['agent', 'list', '--json'])).agents[0].state, 'blocked', 'list: waiting on an approval');
  assert.deepEqual((await state(['agent', 'wait', 'x5', '--until', 'blocked', '--json', '--timeout', '20'])).agents.map((a) => a.state), ['blocked'], 'wait --until blocked returns on it');
  transcript(f, 's-lead', [{ type: 'user', message: { role: 'user', content: 'lead the work' } }]);
  assert.equal((await state(['multitask', '--json', '--session', 's-lead', '--root', f.work])).delegated.find((d) => d.id === 'x5')?.state, 'blocked', 'multitask');
  assert.equal((await state(['views', '--views', 'multitask', '--json', '--session', 's-lead', '--root', f.work])).multitask.delegated.find((d) => d.id === 'x5')?.state, 'blocked', 'multitask in a batch of views, as the TUI and the editors read it');
  status = { type: 'idle' };
  assert.equal((await state(['agent', 'list', '--json'])).agents[0].state, 'waiting', 'the server says idle');
  assert.ok(codex.calls('thread/list').length >= 4, 'each command asked the server');
});

test('oak agent wait: done for all, exit 1 when one is gone; 124 at the timeout; refuses an unknown id', { skip: posix }, (t) => {
  const f = fixture(t);
  record(f, { id: 'g1', session: 's-g1', pid: 2 ** 22 + 7 }); // a pid no process has
  const out = record(f, { id: 'd1', session: 's-d1' });
  fs.writeFileSync(out.report, 'done\n');
  const r = run(f, ['agent', 'wait', 'g1', 'd1', '--json']);
  assert.equal(r.status, 1, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).agents.map((a) => [a.id, a.state]).sort(), [['d1', 'done'], ['g1', 'gone']]);
  const agent = liveAgent(t, 'claude');
  record(f, { id: 's1', pid: agent.pid });
  const slow = run(f, ['agent', 'wait', 's1', '--timeout', '1', '--json']);
  assert.equal(slow.status, 124);
  assert.equal(JSON.parse(slow.stdout).reached, false);
  assert.equal(run(f, ['agent', 'wait', 'nope']).status, 1);
});

test('oak agent wait: every state has the documented exit for done, blocked and any', { skip: posix }, (t) => {
  const f = fixture(t);
  const agent = liveAgent(t, 'claude');
  for (const state of ['starting', 'working', 'waiting', 'blocked', 'errored', 'done', 'gone']) {
    const session = state === 'starting' ? null : `s-${state}`;
    const rec = record(f, { id: state, session, pid: state === 'gone' ? 2 ** 22 + 7 : agent.pid });
    if (session) transcript(f, session, [{ type: 'user', message: { role: 'user', content: 'brief' } },
      state === 'waiting' ? { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'paused' }] } }
        : state === 'errored' ? { type: 'assistant', isApiErrorMessage: true, message: { role: 'assistant', content: [{ type: 'text', text: 'API Error: overloaded' }] } }
          : state === 'done' ? endedTurn[1] : pendingCall]);
    if (state === 'done') fs.writeFileSync(rec.report, 'done\n');
    if (state === 'blocked') {
      fs.mkdirSync(path.join(f.store, session), { recursive: true });
      fs.writeFileSync(path.join(f.store, session, 'attention.json'), JSON.stringify({ kind: 'permission', message: 'Bash', ts: Date.now() }));
    }
    for (const until of ['done', 'blocked', 'any']) {
      const expected = state === 'done' ? 0 : state === 'gone' ? (until === 'done' ? 1 : 0)
        : until === 'any' && !['starting', 'working'].includes(state) ? 0
          : until === 'blocked' && ['blocked', 'errored'].includes(state) ? 0 : 124;
      const r = run(f, ['agent', 'wait', state, '--until', until, '--timeout', '0.1', '--json']);
      assert.equal(r.status, expected, `${state}/${until}: ${r.stderr} ${r.stdout}`);
      assert.equal(JSON.parse(r.stdout).agents[0].state, state, `${state}/${until}`);
    }
  }
});

test('oak agent close: closes the tab in herdr and keeps the row; `oak query delegated` lists the same rows', { skip: skipIndex || posix }, async (t) => {
  const f = fixture(t);
  const fake = await fakeHerdr(t, { 'tab.close': () => ({ type: 'ok' }) });
  if (!fake) return;
  fake.snapshot = { panes: [{ pane_id: 'p1', agent_session: null }] };
  f.env.HERDR_SOCKET_PATH = fake.socketPath;
  const agent = liveAgent(t, 'claude');
  record(f, { id: 'c1', pid: agent.pid, tab: 't5', pane: 'p1' });
  const q = await runAsync(f, ['query', 'delegated']);
  assert.equal(q.status, 0, q.stderr);
  assert.deepEqual(JSON.parse(q.stdout).rows.map((r) => [r.id, r.state, r.tab]), [['c1', 'starting', 't5']]);
  const r = await runAsync(f, ['agent', 'close', 'c1', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fake.calls('tab.close'), [{ tab_id: 't5' }]);
  assert.deepEqual(JSON.parse(r.stdout).closed.map((a) => [a.id, a.state, typeof a.closedMs]), [['c1', 'gone', 'number']]);
  assert.deepEqual(JSON.parse((await runAsync(f, ['agent', 'list', '--json'])).stdout).agents, []);
  const all = JSON.parse((await runAsync(f, ['query', 'delegated', '--all'])).stdout).rows;
  assert.deepEqual(all.map((x) => [x.id, x.state, typeof x.closed_ms]), [['c1', 'gone', 'number']], 'the query holds the row as list --all does');
});

/** A saved machine, `build-box`, reached through the fake ssh: its own home, this build as its oak, and a fake herdr
 *  server where its herdr's socket is. */
async function savedMachine(t, f, handlers) {
  const stub = fs.readFileSync(path.join(__dirname, 'fixtures/machine-exec-stub.sh'));
  for (const name of ['ssh', 'herdr']) fs.writeFileSync(path.join(f.bin, name), stub, { mode: 0o755 });
  const remote = path.join(f.home, 'remote-home');
  fs.mkdirSync(path.join(remote, '.local', 'bin'), { recursive: true });
  // Its claude: Claude Code's status there, which knows no session.
  fs.writeFileSync(path.join(remote, '.local', 'bin', 'claude'), '#!/bin/sh\necho "[]"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(remote, '.local', 'bin', 'oak'), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode: 0o755 });
  f.env.FAKE_REMOTE_HOME = remote;
  f.env.MACHINE_EXEC_LOG = path.join(f.home, 'machine-exec.log');
  const fake = await fakeHerdr(t, handlers);
  if (!fake) return null;
  fs.mkdirSync(path.join(remote, '.config', 'herdr'), { recursive: true });
  fs.symlinkSync(fake.socketPath, path.join(remote, '.config', 'herdr', 'herdr.sock'));
  const remoteEnv = { HOME: remote, PATH: `${path.join(remote, '.local', 'bin')}:/usr/bin:/bin` };
  const onRemote = (args) => runAsync({ home: remote, env: remoteEnv }, args);
  const sshCalls = () => (fs.existsSync(f.env.MACHINE_EXEC_LOG) ? fs.readFileSync(f.env.MACHINE_EXEC_LOG, 'utf8') : '').split(/^ssh\n/m).length - 1;
  return { remote, fake, onRemote, sshCalls };
}

test('oak agent across machines: start on a saved machine in its herdr, list and wait over ssh or from the synced index, close there', { skip: skipIndex || posix }, async (t) => {
  const f = fixture(t);
  const agent = liveAgent(t, 'codex');
  let reads = 0;
  const m = await savedMachine(t, f, {
    'tab.create': () => ({ type: 'tab_created', tab: { tab_id: 'rt1', workspace_id: 'rw1' }, root_pane: { pane_id: 'rp1' } }),
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: reads === 0 ? processInfo.idle(pane_id)
      : { pane_id, shell_pid: 100, foreground_process_group_id: agent.pid, foreground_processes: [{ pid: agent.pid, name: 'codex', argv: ['codex'] }] } }),
    'agent.start': () => ({ type: 'agent_started', agent: {}, argv: [] }),
    'pane.read': () => ({ type: 'pane_read', read: { text: reads++ < 2 ? 'Ask Codex to do anything' : 'Working (3s • esc to interrupt)' } }),
    'agent.prompt': () => ({ type: 'agent_prompted', agent: {} }),
    'agent.send_keys': () => ({ type: 'ok' }),
    'tab.close': () => ({ type: 'ok' }),
  });
  if (!m) return;
  m.fake.snapshot = { panes: [{ pane_id: 'rp1', agent_session: null }] };
  // The brief and the tree are that machine's.
  const tree = path.join(m.remote, 'work', 'tree');
  fs.mkdirSync(tree, { recursive: true });
  fs.writeFileSync(path.join(m.remote, 'work', 'rb1-brief.md'), '# Port the lexer\n');
  const started = await runAsync(f, ['agent', 'start', '--kind', 'codex', '--brief', path.join(m.remote, 'work', 'rb1-brief.md'), '--cwd', tree, '--name', 'rb1',
    '--model', 'gpt-x', '--machine', 'build-box', '--json'], { timeout: 60000 });
  assert.equal(started.status, 0, started.stderr);
  const here = JSON.parse(started.stdout);
  assert.deepEqual([here.id, here.remoteId, here.machine, here.title, here.tab, here.model], ['rb1', 'rb1', 'build-box', 'Port the lexer', 'rt1', 'gpt-x']);
  assert.equal(m.fake.calls('tab.create')[0].env.OAK_DELEGATED, 'rb1', 'the tab was made by that machine\'s herdr');
  assert.match(m.fake.calls('agent.prompt')[0].text, /Your brief is .*remote-home\/work\/rb1-brief\.md/);
  assert.equal((await m.onRemote(['agent', 'list', '--json'])).status, 0);
  // Over ssh: its own derivation there (working: no session yet is starting; its session linked, its rollout open).
  const session = '0199cccc-0000-7000-8000-0000000000b1';
  fs.writeFileSync(path.join(m.remote, '.claude', 'oak', 'delegated', 'rb1.session'), session);
  const rollout = path.join(m.remote, '.codex', 'sessions', '2026', '11', '03', `rollout-2026-11-03T14-00-00-${session}.jsonl`);
  fs.mkdirSync(path.dirname(rollout), { recursive: true });
  fs.writeFileSync(rollout, JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'task_started', turn_id: 'a' } }) + '\n');
  const before = m.sshCalls();
  const listed = JSON.parse((await runAsync(f, ['agent', 'list', '--json'])).stdout).agents;
  assert.deepEqual(listed.map((a) => [a.id, a.machine, a.state, a.session, a.remote.via]), [['rb1', 'build-box', 'working', session, 'ssh']]);
  assert.equal(m.sshCalls(), before + 1, 'one ssh read of that machine');
  // oak sync brought that machine's records here and reached it a minute ago: read from the index, no ssh.
  fs.appendFileSync(rollout, JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'task_complete', turn_id: 'a' } }) + '\n');
  fs.writeFileSync(path.join(m.remote, 'work', 'rb1-out', 'report.md'), 'DONE\n');
  // That machine's side of an oak sync run: its agents derived again, then its records published.
  const published = await m.onRemote(['__sync-inventory', '--json', '--publish', '--user', os.userInfo().username]);
  assert.equal(published.status, 0, published.stderr);
  const records = path.join(m.remote, '.claude', 'oak', 'records');
  const [host] = fs.readdirSync(records).filter((n) => /^[0-9a-f]{12}$/.test(n));
  fs.cpSync(path.join(records, host), path.join(f.store, 'records', host), { recursive: true });
  fs.mkdirSync(path.join(f.store, 'sync'), { recursive: true });
  fs.writeFileSync(path.join(f.store, 'sync', 'status.json'), JSON.stringify({ at: Date.now() - 60_000, durationMs: 1, status: 'ok', warnings: [],
    machines: [{ label: 'build-box', host, status: 'ok', pulled: { files: 1, bytes: 1 }, conflicts: 0, pending: { files: 0, bytes: 0 }, errors: [], lastOkAt: Date.now() - 60_000 }] }));
  const noSsh = m.sshCalls();
  const w = await runAsync(f, ['agent', 'wait', 'rb1', '--json', '--timeout', '20']);
  assert.equal(w.status, 0, w.stderr);
  assert.deepEqual(JSON.parse(w.stdout).agents.map((a) => [a.id, a.state, a.remote.via]), [['rb1', 'done', 'index']]);
  assert.equal(m.sshCalls(), noSsh, 'read from the synced records');
  // The editors' and the terminal app's views read it so too (multitask's `delegated`), with no ssh of their own: the row
  // here put back as it was before that read.
  const pointer = path.join(f.store, 'delegated', 'rb1.json');
  fs.writeFileSync(pointer, JSON.stringify({ ...JSON.parse(fs.readFileSync(pointer, 'utf8')), state: 'working', endedMs: null }));
  const mt = await runAsync(f, ['multitask', '--json', '--session', 's-none', '--root', f.work]);
  assert.equal(mt.status, 0, mt.stderr);
  assert.deepEqual(JSON.parse(mt.stdout).delegated.map((a) => [a.id, a.state, a.remote.via]), [['rb1', 'done', 'index']]);
  assert.equal(m.sshCalls(), noSsh);
  // Every machine sees every agent: the index here holds that machine's own row.
  const q = JSON.parse((await runAsync(f, ['query', 'sql', "SELECT machine_id, id, state FROM delegated WHERE machine_id != (SELECT machine_id FROM machines WHERE is_self = 1 LIMIT 1)"])).stdout);
  assert.deepEqual(q.rows.map((r) => [r.machine_id, r.id, r.state]), [[host, 'rb1', 'done']]);
  // Close: on that machine, by its OAK.
  const closed = await runAsync(f, ['agent', 'close', 'rb1', '--json']);
  assert.equal(closed.status, 0, closed.stderr);
  assert.deepEqual(m.fake.calls('tab.close'), [{ tab_id: 'rt1' }]);
  assert.equal(typeof JSON.parse(closed.stdout).closed[0].closedMs, 'number');
  assert.equal(typeof JSON.parse((await m.onRemote(['agent', 'list', '--all', '--json'])).stdout).agents[0].closedMs, 'number', 'closed there too');
});

async function commHerdr(t, f, kinds = ['claude', 'codex']) {
  const live = kinds.map(kind => liveAgent(t, kind));
  const fake = await fakeHerdr(t, {
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: { pane_id, shell_pid: 1,
      foreground_processes: [{ pid: live[Number(pane_id.slice(1)) || 0].pid, name: kinds[Number(pane_id.slice(1)) || 0] }] } }),
    'pane.read': () => ({ type: 'pane_read', read: { text: '? for shortcuts\nesc to interrupt' } }),
    'agent.prompt': () => ({ type: 'agent_prompted', agent: {} }),
    'agent.send_keys': () => ({ type: 'ok' }),
  });
  if (!fake) return null;
  fake.snapshot = { panes: kinds.map((kind, i) => ({ pane_id: `p${i}`, agent: kind, agent_session: null })) };
  f.env.HERDR_SOCKET_PATH = fake.socketPath;
  return { fake, live };
}

test('agent tell: both local kinds receive exact hostile text, Enter, and an attributed record', { skip: posix }, async t => {
  const f = fixture(t), h = await commHerdr(t, f);
  if (!h) return;
  for (const [i, kind] of ['claude', 'codex'].entries()) record(f, { id: kind, kind, pane: `p${i}`, pid: h.live[i].pid });
  const marker = path.join(f.home, 'executed');
  const text = `Extra scope: 'single' "double" $(touch ${marker}) \`touch ${marker}\`\nline two\tend`;
  const file = path.join(f.home, 'message.txt'); fs.writeFileSync(file, text);
  const r = await runAsync(f, ['agent', 'tell', 'claude', 'codex', '--file', file, '--json'], { env: { OAK_DELEGATED: 'teller' } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(h.fake.calls('agent.prompt').map(p => [p.target, p.text]), [['oak-claude', text], ['oak-codex', text]]);
  assert.deepEqual(h.fake.calls('agent.send_keys'), ['claude', 'codex'].map(id => ({ target: `oak-${id}`, keys: ['Enter'] })));
  assert.equal(fs.existsSync(marker), false);
  const rows = JSON.parse((await runAsync(f, ['agent', 'list', '--json'])).stdout).agents;
  for (const row of rows) {
    assert.equal(typeof row.lastMessageMs, 'number');
    assert.deepEqual(row.messages.map(m => [m.from, m.text, m.at]), [['teller', text, row.lastMessageMs]]);
  }
  assert.equal(JSON.parse(r.stdout).sent.length, 2);
});

test('agent tell: preflight rejects gone, closed, queued, missing, a done agent whose pane has closed or that runs on a saved machine, and control input without sending to anyone', { skip: posix }, async t => {
  const f = fixture(t), h = await commHerdr(t, f);
  if (!h) return;
  record(f, { id: 'live', pane: 'p0', pid: h.live[0].pid });
  record(f, { id: 'gone', state: 'gone' });
  record(f, { id: 'done', state: 'done', pane: 'p-closed' });
  record(f, { id: 'closed', closedMs: Date.now() });
  record(f, { id: 'queued', state: 'queued', pane: null });
  record(f, { id: 'remote-done', state: 'done', machine: 'build-box' });
  for (const [id, why] of [['gone', 'gone is gone; cannot tell it'], ['done', 'done is done, and its pane no longer exists; cannot tell it'], ['closed', 'closed is closed; cannot tell it'],
    ['queued', 'queued is queued; cannot tell it'], ['remote-done', 'remote-done is done; cannot tell it'], ['missing', 'no delegated agent "missing"']]) {
    const r = await runAsync(f, ['agent', 'tell', 'live', id, 'new scope']);
    assert.equal(r.status, 1, r.stdout); assert.ok(r.stderr.includes(why), `${id}: ${r.stderr}`);
  }
  for (const control of ['\0', '\r', '\x03', '\x1b[201~', '\x7f', '\x9b']) {
    const file = path.join(f.home, 'control.txt'); fs.writeFileSync(file, `scope${control}bad`);
    const r = await runAsync(f, ['agent', 'tell', 'live', '--file', file]);
    assert.equal(r.status, 1, r.stdout); assert.match(r.stderr, /control/i);
  }
  assert.deepEqual(h.fake.calls('agent.prompt'), []);
});

test('agent tell: a done agent whose CLI still runs in its tab takes more scope and works again; list and wait follow it, its old report does not end it, a new one does', { skip: posix }, async t => {
  const f = fixture(t), h = await commHerdr(t, f, ['claude']);
  if (!h) return;
  const rec = record(f, { id: 'rd', pane: 'p0', pid: h.live[0].pid, session: 's-rd' });
  const head = [{ type: 'user', message: { role: 'user', content: 'brief' } }, pendingCall, ...endedTurn];
  transcript(f, 's-rd', head);
  fs.writeFileSync(rec.report, '# Report\nDONE\n');
  const written = (Date.now() - 30_000) / 1000;
  fs.utimesSync(rec.report, written, written);
  const list = async () => JSON.parse((await runAsync(f, ['agent', 'list', '--json'])).stdout).agents.find(a => a.id === 'rd');
  assert.equal((await list()).state, 'done', 'control: its report made it done');
  const r = await runAsync(f, ['agent', 'tell', 'rd', 'More scope.']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'Sent to rd.\nrd was done: it works again, and only a report it writes from now on makes it done.\n');
  assert.deepEqual(h.fake.calls('agent.prompt').map(p => [p.target, p.text]), [['oak-rd', 'More scope.']]);
  // It takes the message up: a turn at work, with its old report still there.
  const more = [{ type: 'user', message: { role: 'user', content: 'More scope.' } },
    { type: 'assistant', message: { id: 'm3', role: 'assistant', content: [{ type: 'tool_use', id: 'tu3', name: 'Bash', input: {} }] } }];
  transcript(f, 's-rd', [...head, ...more]);
  const row = await list();
  assert.deepEqual([row.state, row.since, row.endedMs, row.reopens.length], ['working', row.lastMessageMs, null, 1], 'working since the tell');
  assert.equal(row.reopens[0].endedMs, Math.round(written * 1000), 'when it was first done is kept');
  // Its turn ends with no new report: `wait --until done` does not take the old report for the end.
  transcript(f, 's-rd', [...head, ...more, { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu3', content: 'ok' }] } },
    { type: 'assistant', message: { id: 'm4', role: 'assistant', content: [{ type: 'text', text: 'DONE' }] } }]);
  const w = await runAsync(f, ['agent', 'wait', 'rd', '--until', 'done', '--timeout', '2', '--json']);
  assert.equal(w.status, 124, w.stderr);
  assert.deepEqual(JSON.parse(w.stdout).agents.map(a => a.state), ['waiting']);
  fs.writeFileSync(rec.report, '# Report\nDONE, with the extra scope\n');
  const d = await runAsync(f, ['agent', 'wait', 'rd', '--until', 'done', '--timeout', '30', '--json']);
  assert.equal(d.status, 0, d.stderr);
  assert.deepEqual(JSON.parse(d.stdout).agents.map(a => [a.state, a.reopens.length]), [['done', 1]]);
});

test('agent tell: remote Claude and Codex use SSH, preserve hostile text and teller, preflight before local sends', { skip: posix }, async t => {
  const f = fixture(t);
  const agents = ['claude', 'codex'].map(kind => liveAgent(t, kind));
  const m = await savedMachine(t, f, {
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: { pane_id, shell_pid: 1,
      foreground_processes: [{ pid: agents[Number(pane_id.slice(1))].pid, name: ['claude', 'codex'][Number(pane_id.slice(1))] }] } }),
    'pane.read': () => ({ type: 'pane_read', read: { text: '? for shortcuts\nesc to interrupt' } }),
    'agent.prompt': () => ({ type: 'agent_prompted', agent: {} }), 'agent.send_keys': () => ({ type: 'ok' }),
  });
  if (!m) return;
  m.fake.snapshot = { panes: [0, 1].map(i => ({ pane_id: `p${i}`, agent_session: null })) };
  const remote = { ...f, home: m.remote, store: path.join(m.remote, '.claude', 'oak') };
  for (const [i, kind] of ['claude', 'codex'].entries()) {
    record(remote, { id: kind, kind, pane: `p${i}`, pid: agents[i].pid });
    record(f, { id: `r-${kind}`, kind, machine: 'build-box', remoteId: kind });
  }
  const marker = path.join(m.remote, 'executed');
  const text = `" ' $(touch ${marker}) \`touch ${marker}\`\n--machine evil --help\tend`;
  const r = await runAsync(f, ['agent', 'tell', 'r-claude', 'r-codex', text, '--json'], { env: { OAK_DELEGATED: 'local-teller' } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(m.fake.calls('agent.prompt').map(p => p.text), [text, text]);
  assert.equal(fs.existsSync(marker), false);
  for (const kind of ['claude', 'codex']) {
    const rec = JSON.parse(fs.readFileSync(path.join(remote.store, 'delegated', `${kind}.json`)));
    assert.deepEqual(rec.messages.map(x => [x.from, x.text]), [['local-teller', text]]);
  }
  assert.ok(m.sshCalls() >= 2);
  const h = await commHerdr(t, f); if (!h) return;
  record(f, { id: 'local', pane: 'p0', pid: h.live[0].pid });
  record(remote, { id: 'codex', kind: 'codex', state: 'gone' });
  const failed = await runAsync(f, ['agent', 'tell', 'local', 'r-codex', 'must not send']);
  assert.equal(failed.status, 1); assert.deepEqual(h.fake.calls('agent.prompt'), []);
  const long = 'more scope\n'.repeat(25000), file = path.join(f.home, 'long.txt');
  fs.writeFileSync(file, long);
  const large = await runAsync(f, ['agent', 'tell', 'r-claude', '--file', file, '--json']);
  assert.equal(large.status, 0, large.stderr); assert.equal(m.fake.calls('agent.prompt').at(-1).text, long);
});

async function queueFixture(t) {
  const f = fixture(t), agent = liveAgent(t, 'codex');
  const fake = await fakeHerdr(t, {
    'tab.create': () => ({ type: 'tab_created', tab: { tab_id: 'qt', workspace_id: 'qw' }, root_pane: { pane_id: 'qp' } }),
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: processInfo.idle(pane_id) }),
    'agent.start': () => ({ type: 'agent_started', agent: {}, argv: [] }),
    'pane.read': () => ({ type: 'pane_read', read: { text: '? for shortcuts\nesc to interrupt' } }),
    'agent.prompt': () => ({ type: 'agent_prompted', agent: {} }), 'agent.send_keys': () => ({ type: 'ok' }),
    'tab.close': () => ({ type: 'ok' }),
  });
  if (!fake) return null;
  fake.snapshot = { panes: [{ pane_id: 'p1', agent_session: null }, { pane_id: 'qp', agent_session: null }] };
  f.env.HERDR_SOCKET_PATH = fake.socketPath;
  f.env.OAK_AGENT_WAIT_MS = '200';
  const brief = path.join(f.home, 'q-brief.md'); fs.writeFileSync(brief, '# Queued work\n');
  const start = (name, after, extra = []) => runAsync(f, ['agent', 'start', '--kind', 'codex', '--brief', brief, '--cwd', f.work,
    '--name', name, '--after', ...after, '--json', ...extra]);
  t.after(async () => {
    // Cancel and let every explicitly requested background job leave before its fixture is removed.
    const dir = path.join(f.store, 'delegated');
    if (fs.existsSync(dir)) for (const n of fs.readdirSync(dir).filter(n => n.endsWith('.json'))) {
      const file = path.join(dir, n), rec = JSON.parse(fs.readFileSync(file));
      if (rec.state === 'queued') fs.writeFileSync(file, JSON.stringify({ ...rec, closedMs: Date.now(), state: 'gone' }));
    }
    await sleep(500);
  });
  return { f, fake, agent, start };
}
async function eventually(check, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return; await sleep(100); }
  assert.fail('condition did not become true');
}

test('agent tell / start: in a Codex thread\'s shell, an OAK_DELEGATED naming an agent that ended with another session (handed down by a shared server started from its pane) is neither the sender nor the parent: the thread is; the agent\'s own thread still is it', { skip: posix }, async t => {
  const q = await queueFixture(t); if (!q) return;
  const { f, agent } = q;
  const h = await commHerdr(t, f, ['claude']);
  if (!h) return;
  const old = '0199eeee-0000-7000-8000-0000000000a1', thread = '0199eeee-0000-7000-8000-0000000000a2';
  record(f, { id: 'old-agent', kind: 'codex', state: 'done', session: old });
  fs.writeFileSync(path.join(f.store, 'delegated', 'old-agent.session'), old);
  record(f, { id: 'claude', kind: 'claude', pane: 'p0', pid: h.live[0].pid });
  const inherited = { OAK_DELEGATED: 'old-agent', CODEX_THREAD_ID: thread };
  const told = await runAsync(f, ['agent', 'tell', 'claude', 'hello', '--json'], { env: { ...inherited, HERDR_SOCKET_PATH: h.fake.socketPath } });
  assert.equal(told.status, 0, told.stderr);
  const own = await runAsync(f, ['agent', 'tell', 'claude', 'again', '--json'], { env: { OAK_DELEGATED: 'old-agent', CODEX_THREAD_ID: old, HERDR_SOCKET_PATH: h.fake.socketPath } });
  assert.equal(own.status, 0, own.stderr);
  const row = JSON.parse((await runAsync(f, ['agent', 'list', '--all', '--json'], { env: { HERDR_SOCKET_PATH: h.fake.socketPath } })).stdout).agents.find((a) => a.id === 'claude');
  assert.deepEqual(row.messages.map((m) => [m.from, m.text]), [[thread, 'hello'], ['old-agent', 'again']]);
  record(f, { id: 'dep', kind: 'codex', pid: agent.pid });
  const queued = await runAsync(f, ['agent', 'start', '--kind', 'codex', '--brief', path.join(f.home, 'q-brief.md'), '--cwd', f.work, '--name', 'child', '--after', 'dep', '--json'], { env: inherited });
  assert.equal(queued.status, 0, queued.stderr);
  assert.equal(JSON.parse(queued.stdout).parent, thread);
  fs.writeFileSync(path.join(f.store, 'delegated', 'child.json'), JSON.stringify({ ...JSON.parse(fs.readFileSync(path.join(f.store, 'delegated', 'child.json'))), state: 'gone', closedMs: Date.now() }));
});

test('agent start --after: queued immediately, survives launcher exit, waits for every dependency then starts once', { skip: posix }, async t => {
  const q = await queueFixture(t); if (!q) return;
  const { f, fake, agent, start } = q;
  const a = record(f, { id: 'a', kind: 'codex', pid: agent.pid }), b = record(f, { id: 'b', kind: 'codex', pid: agent.pid });
  const r = await start('q', ['a', 'b']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).state, 'queued');
  assert.deepEqual(JSON.parse(r.stdout).after, ['a', 'b']);
  await sleep(700); assert.deepEqual(fake.calls('agent.start'), []);
  assert.match((await runAsync(f, ['agent', 'list'])).stdout, /q  queued.*waiting on a, b/s);
  fs.writeFileSync(a.report, 'done'); await sleep(700); assert.deepEqual(fake.calls('agent.start'), []);
  fs.writeFileSync(b.report, 'done');
  await eventually(() => fake.calls('agent.send_keys').length === 1);
  const rec = JSON.parse(fs.readFileSync(path.join(f.store, 'delegated', 'q.json')));
  assert.equal(rec.id, 'q'); assert.equal(fake.calls('tab.create')[0].env.OAK_DELEGATED, 'q');
  assert.equal(fake.calls('agent.start').length, 1);
});

/** A fake herdr whose new pane (tp) starts the CLI as `pid` and shows `screen()`, at work once the brief's Enter went;
 *  every request is recorded. */
async function startHerdr(t, f, kind, pid, screen) {
  let infos = 0, sent = false;
  const fake = await fakeHerdr(t, {
    'tab.create': () => ({ type: 'tab_created', tab: { tab_id: 'tt', workspace_id: 'tw' }, root_pane: { pane_id: 'tp' } }),
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: infos++ < 1 ? processInfo.idle(pane_id)
      : { pane_id, shell_pid: 100, foreground_process_group_id: pid, foreground_processes: [{ pid, name: kind, argv: [kind] }] } }),
    'agent.start': () => ({ type: 'agent_started', agent: {}, argv: [] }),
    'pane.read': () => ({ type: 'pane_read', read: { text: `${screen()}${sent ? '\n✻ Working… (esc to interrupt)' : ''}` } }),
    'agent.prompt': () => ({ type: 'agent_prompted', agent: {} }), 'agent.send_keys': () => { sent = true; return { type: 'ok' }; },
    'tab.close': () => ({ type: 'ok' }),
  });
  if (fake) { fake.snapshot = { panes: [{ pane_id: 'tp', agent: kind, agent_session: null }] }; f.env.HERDR_SOCKET_PATH = fake.socketPath; }
  return fake;
}

test('agent start: a Claude agent starts in auto mode whatever mode its flag or prefs ask for, saying so in one stderr line and in --json; its folder is trusted in Claude Code\'s config first, every other key kept (2026-12-18)', { skip: posix }, async t => {
  const f = fixture(t), agent = liveAgent(t, 'claude');
  const fake = await startHerdr(t, f, 'claude', agent.pid, () => ['─'.repeat(40), '❯ ', '─'.repeat(40), '  ⏵⏵ auto mode on (shift+tab to cycle)'].join('\n'));
  if (!fake) return;
  const config = path.join(f.env.CLAUDE_CONFIG_DIR, '.claude.json');
  fs.mkdirSync(f.env.CLAUDE_CONFIG_DIR, { recursive: true });
  const theirs = { numStartups: 9, oauthAccount: { emailAddress: 'someone@example.invalid' }, projects: { '/elsewhere': { hasTrustDialogAccepted: true } } };
  fs.writeFileSync(config, JSON.stringify(theirs, null, 2));
  // The mode the prefs ask for, then the flag's, which wins over them.
  fs.mkdirSync(path.join(f.store), { recursive: true });
  fs.writeFileSync(path.join(f.store, 'prefs.json'), JSON.stringify({ agents: { claude: { permissionMode: 'plan' } } }));
  for (const [id, flag, asked] of [['am1', [], 'plan'], ['am2', ['--permission-mode', 'acceptEdits'], 'acceptEdits']]) {
    const brief = path.join(f.home, `${id}-brief.md`); fs.writeFileSync(brief, '# Ask no one\n');
    const r = await runAsync(f, ['agent', 'start', '--kind', 'claude', '--brief', brief, '--cwd', f.work, '--name', id, ...flag, '--json']);
    assert.equal(r.status, 0, r.stderr);
    const note = `${id}: Claude Code starts in auto mode, not ${asked}: OAK starts every Claude agent in auto mode, so it never waits for a person`;
    assert.equal(r.stderr.split('\n').filter((l) => l.includes('starts in auto mode')).map((l) => l.replace(/\x1b\[[0-9;]*m/g, '')).join('\n'), note, `${id}: one line on stderr`);
    const rec = JSON.parse(r.stdout);
    assert.deepEqual([rec.state, rec.permissionMode, rec.permissionModeReplaced, rec.trust], ['starting', 'auto', asked, { file: config, written: id === 'am1' }], `${id}: and in --json`);
  }
  assert.deepEqual(fake.calls('agent.start').map((c) => c.args), [['--permission-mode', 'auto'], ['--permission-mode', 'auto']], 'the argv herdr starts Claude Code with');
  assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')), { ...theirs, projects: { ...theirs.projects, [f.work]: { hasTrustDialogAccepted: true } } }, 'the folder trusted, every other key kept');
  assert.equal(fs.existsSync(`${config}.lock`), false);
});

test('agent start: a Codex agent starts with approval never in its sandbox, saying so in --json; its folder is trusted in Codex\'s config first, the user\'s lines kept (2026-12-18)', { skip: posix }, async t => {
  const f = fixture(t), agent = liveAgent(t, 'codex');
  const fake = await startHerdr(t, f, 'codex', agent.pid, () => '› Ask Codex to do anything\n\n  ? for shortcuts');
  if (!fake) return;
  const config = path.join(f.env.CODEX_HOME, 'config.toml');
  fs.mkdirSync(f.env.CODEX_HOME, { recursive: true });
  fs.writeFileSync(config, '# mine\nmodel = "gpt-x"\n');
  const brief = path.join(f.home, 'ca1-brief.md'); fs.writeFileSync(brief, '# Ask no one\n');
  const r = await runAsync(f, ['agent', 'start', '--kind', 'codex', '--brief', brief, '--cwd', f.work, '--name', 'ca1', '--sandbox', 'workspace-write', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const rec = JSON.parse(r.stdout);
  assert.deepEqual([rec.state, rec.approvalPolicy, rec.trust], ['starting', 'never', { file: config, written: true }]);
  assert.match(r.stderr, new RegExp(`ca1: trusted ${f.work.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} in .*config\\.toml, so Codex starts there without its folder-trust prompt`));
  const args = fake.calls('agent.start')[0].args;
  assert.deepEqual(args.slice(0, 6), ['-c', 'check_for_update_on_startup=false', '-s', 'workspace-write', '-a', 'never'], 'the argv herdr starts Codex with');
  assert.equal(fs.readFileSync(config, 'utf8'), `# mine\nmodel = "gpt-x"\n\n[projects.${JSON.stringify(f.work)}]\ntrust_level = "trusted"\n`);
});

test('agent start: a folder-trust prompt that shows all the same ends the start loudly: exit 1 with the reason, no JSON, nothing typed, the tab closed, the row gone, saying why, and no job left waiting (2026-12-02, 2026-12-18)', { skip: posix }, async t => {
  const f = fixture(t), agent = liveAgent(t, 'codex');
  const trust = '  Trust this folder? Codex can read, edit, and run files here, subject to your permission settings.\n\n› 1. Trust and continue\n  2. Quit\n\n  enter continue · esc quit';
  const fake = await startHerdr(t, f, 'codex', agent.pid, () => trust);
  if (!fake) return;
  const brief = path.join(f.home, 'tr-brief.md'); fs.writeFileSync(brief, '# Trust first\n');
  const r = await runAsync(f, ['agent', 'start', '--kind', 'codex', '--brief', brief, '--cwd', f.work, '--name', 'tr', '--json']);
  const config = path.join(f.env.CODEX_HOME, 'config.toml');
  const reason = `Codex showed its folder-trust prompt for ${f.work}, although ${config} trusts that folder (OAK wrote that trust for this start), in herdr tab "tr: Trust first". OAK answers no prompt and leaves no agent waiting on a person: it closed the tab, and the agent did not start.`;
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '', 'no JSON: the start failed');
  assert.ok(r.stderr.includes(reason), r.stderr);
  assert.deepEqual([fake.calls('agent.prompt'), fake.calls('agent.send_keys'), fake.calls('pane.send_keys'), fake.calls('pane.send_text')], [[], [], [], []], 'nothing typed');
  assert.deepEqual(fake.calls('tab.close'), [{ tab_id: 'tt' }], 'no agent left at the prompt');
  const rec = JSON.parse(fs.readFileSync(path.join(f.store, 'delegated', 'tr.json')));
  assert.deepEqual([rec.state, rec.error], ['gone', reason]);
  await sleep(1500);
  assert.equal(fs.existsSync(path.join(f.store, 'delegated', 'tr.brief-lock')), false, 'no job waits for anyone');
  assert.equal(JSON.parse((await runAsync(f, ['agent', 'list', '--all', '--json'])).stdout).agents.find((a) => a.id === 'tr').state, 'gone');
});

test('agent start --after: failed dependency never starts; after-any accepts gone; unknown and cycles refused before queue', { skip: posix }, async t => {
  const q = await queueFixture(t); if (!q) return;
  const { f, fake, start } = q;
  record(f, { id: 'bad', state: 'gone' });
  const failed = await start('failed', ['bad']);
  assert.equal(failed.status, 0, failed.stderr);
  await eventually(() => JSON.parse(fs.readFileSync(path.join(f.store, 'delegated', 'failed.json'))).state === 'gone');
  const rec = JSON.parse(fs.readFileSync(path.join(f.store, 'delegated', 'failed.json')));
  assert.match(rec.error, /dependency.*bad.*gone/i); assert.equal(fake.calls('agent.start').length, 0);
  for (const [name, after, error] of [['unknown', ['missing'], /unknown|no delegated/], ['cycle', ['cycle'], /cycle/]]) {
    const r = await start(name, after); assert.equal(r.status, 1, r.stdout); assert.match(r.stderr, error);
    assert.equal(fs.existsSync(path.join(f.store, 'delegated', `${name}.json`)), false);
  }
  record(f, { id: 'loop-a', state: 'queued', after: ['loop-b'] }); record(f, { id: 'loop-b', state: 'queued', after: ['loop-a'] });
  const cyclic = await start('transitive', ['loop-a']); assert.equal(cyclic.status, 1); assert.match(cyclic.stderr, /cycle/);
  const any = await start('any', ['bad'], ['--after-any']); assert.equal(any.status, 0, any.stderr);
  await eventually(() => fake.calls('agent.send_keys').length === 1);
});

test('agent start --after: close cancels a queued agent, including after dependencies finish', { skip: posix }, async t => {
  const q = await queueFixture(t); if (!q) return;
  const { f, fake, agent, start } = q;
  const dep = record(f, { id: 'dep', kind: 'codex', pid: agent.pid });
  assert.equal((await start('cancel', ['dep'])).status, 0);
  const closed = await runAsync(f, ['agent', 'close', 'cancel', '--json']);
  assert.equal(closed.status, 0, closed.stderr); assert.equal(JSON.parse(closed.stdout).closed[0].state, 'gone');
  fs.writeFileSync(dep.report, 'done'); await sleep(1000);
  assert.deepEqual(fake.calls('tab.create'), []); assert.deepEqual(fake.calls('tab.close'), []);
});

test('agent start --after: a remote dependency finishes through its synced database records while SSH is down', { skip: skipIndex || posix }, async t => {
  const q = await queueFixture(t); if (!q) return;
  const { f, fake, start } = q;
  const m = await savedMachine(t, f, {}); if (!m) return;
  m.fake.snapshot = {};
  const remote = { ...f, home: m.remote, store: path.join(m.remote, '.claude', 'oak') };
  record(remote, { id: 'remote-dep', state: 'done', endedMs: Date.now(), pane: null });
  record(f, { id: 'remote-dep', machine: 'build-box', remoteId: 'remote-dep', state: 'working' });
  f.env.SSH_FAKE_EXIT = '255';
  assert.equal((await start('synced', ['remote-dep'])).status, 0);
  await sleep(500); assert.deepEqual(fake.calls('agent.start'), []);
  const published = await m.onRemote(['__sync-inventory', '--json', '--publish', '--user', os.userInfo().username]);
  assert.equal(published.status, 0, published.stderr);
  const records = path.join(remote.store, 'records');
  const [host] = fs.readdirSync(records).filter(n => /^[0-9a-f]{12}$/.test(n));
  fs.cpSync(path.join(records, host), path.join(f.store, 'records', host), { recursive: true });
  fs.mkdirSync(path.join(f.store, 'sync'), { recursive: true });
  fs.writeFileSync(path.join(f.store, 'sync', 'status.json'), JSON.stringify({ at: Date.now(), status: 'ok', machines: [
    { label: 'build-box', host, status: 'ok', lastOkAt: Date.now() },
  ] }));
  await eventually(() => fake.calls('agent.send_keys').length === 1);
  const dep = JSON.parse(fs.readFileSync(path.join(f.store, 'delegated', 'remote-dep.json')));
  assert.equal(dep.remote.via, 'index'); assert.equal(dep.state, 'done');
});

test('agent start --after: a queued remote start keeps its local id and launches on the saved machine', { skip: posix }, async t => {
  const f = fixture(t);
  const m = await savedMachine(t, f, {
    'tab.create': () => ({ type: 'tab_created', tab: { tab_id: 'rt', workspace_id: 'rw' }, root_pane: { pane_id: 'rp' } }),
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: processInfo.idle(pane_id) }),
    'agent.start': () => ({ type: 'agent_started', agent: {}, argv: [] }),
    'pane.read': () => ({ type: 'pane_read', read: { text: '? for shortcuts\nesc to interrupt' } }),
    'agent.prompt': () => ({ type: 'agent_prompted', agent: {} }), 'agent.send_keys': () => ({ type: 'ok' }),
  });
  if (!m) return;
  m.fake.snapshot = { panes: [{ pane_id: 'rp', agent_session: null }] };
  const brief = path.join(m.remote, 'remote-brief.md'); fs.writeFileSync(brief, '# Remote queued work');
  record(f, { id: 'done', state: 'done' });
  const r = await runAsync(f, ['agent', 'start', '--kind', 'codex', '--brief', brief, '--cwd', m.remote,
    '--name', 'remote-q', '--machine', 'build-box', '--after', 'done', '--json']);
  assert.equal(r.status, 0, r.stderr); assert.equal(JSON.parse(r.stdout).state, 'queued');
  await eventually(() => {
    const rec = JSON.parse(fs.readFileSync(path.join(f.store, 'delegated', 'remote-q.json')));
    return rec.remoteId === 'remote-q' && rec.state === 'starting';
  });
  assert.equal(m.fake.calls('agent.start').length, 1);
  assert.equal(m.fake.calls('tab.create')[0].env.OAK_DELEGATED, 'remote-q');
  assert.match(m.fake.calls('agent.prompt')[0].text, /Remote queued work/);
});

test('agent tell: native transcript ingestion shows the submitted text in Prompts and Feed for both kinds', { skip: posix }, async t => {
  for (const kind of ['claude', 'codex']) {
    const f = fixture(t), agent = liveAgent(t, kind);
    const session = kind === 'codex' ? '0199dddd-0000-7000-8000-0000000000c1' : 's-tell';
    const file = kind === 'claude' ? transcript(f, session, []) : path.join(f.env.CODEX_HOME, 'sessions', `rollout-${session}.jsonl`);
    if (kind === 'codex') {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify({ type: 'session_meta', timestamp: new Date().toISOString(), payload: { id: session, cwd: f.work } }) + '\n');
    }
    let pasted = '';
    const fake = await fakeHerdr(t, {
      'pane.process_info': () => ({ type: 'pane_process_info', process_info: { shell_pid: 1, foreground_processes: [{ pid: agent.pid, name: kind }] } }),
      'pane.read': () => ({ type: 'pane_read', read: { text: '? for shortcuts' } }),
      'agent.prompt': ({ text }) => { pasted = text; return { type: 'agent_prompted', agent: {} }; },
      'agent.send_keys': () => {
        const row = kind === 'claude' ? { type: 'user', sessionId: session, cwd: f.work, message: { role: 'user', content: pasted } }
          : { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: pasted }] } };
        fs.appendFileSync(file, JSON.stringify({ timestamp: new Date().toISOString(), ...row }) + '\n');
        return { type: 'ok' };
      },
    });
    if (!fake) return;
    fake.snapshot = { panes: [{ pane_id: 'p1', agent_session: { value: session } }] };
    f.env.HERDR_SOCKET_PATH = fake.socketPath;
    record(f, { id: kind, kind, session, pid: agent.pid });
    const text = 'Please also verify the copper parser';
    const r = await runAsync(f, ['agent', 'tell', kind, text]); assert.equal(r.status, 0, r.stderr);
    for (const verb of ['prompts', 'feed']) {
      const view = await runAsync(f, [verb, '--session', session, '--root', f.work, '--json']);
      assert.equal(view.status, 0, view.stderr); assert.ok(view.stdout.includes(text), `${kind} ${verb}: ${view.stdout}`);
    }
  }
});

/** A saved machine whose Codex shows its composer only `readyMs` after herdr starts it (MCP servers booting), reached
 *  through an ssh that, as a real client does, drops the connection when it is killed: the remote command it started runs
 *  on there. One fake Codex process in every pane; the screen says it is at work once a brief was sent. */
async function slowMachine(t, f, readyMs) {
  const agent = liveAgent(t, 'codex');
  const started = new Map();
  let tabs = 0, prompted = false;
  const m = await savedMachine(t, f, {
    'tab.create': () => { tabs++; return { type: 'tab_created', tab: { tab_id: `rt${tabs}`, workspace_id: 'rw1' }, root_pane: { pane_id: `rp${tabs}` } }; },
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: started.has(pane_id)
      ? { pane_id, shell_pid: 100, foreground_process_group_id: agent.pid, foreground_processes: [{ pid: agent.pid, name: 'codex', argv: ['codex'] }] } : processInfo.idle(pane_id) }),
    'agent.start': ({ pane_id }) => { started.set(pane_id, Date.now()); return { type: 'agent_started', agent: {}, argv: [] }; },
    'pane.read': ({ pane_id }) => ({ type: 'pane_read', read: { text: !started.has(pane_id) || Date.now() - started.get(pane_id) < readyMs ? 'Booting MCP server: example (3s)'
      : prompted ? 'Working (3s • esc to interrupt)' : 'Ask Codex to do anything' } }),
    'agent.prompt': () => { prompted = true; return { type: 'agent_prompted', agent: {} }; },
    'agent.send_keys': () => ({ type: 'ok' }),
    'tab.close': () => ({ type: 'ok' }),
  });
  if (!m) return null;
  m.fake.snapshot = { panes: [1, 2, 3].map((n) => ({ pane_id: `rp${n}`, agent_session: null })) };
  const sshd = path.join(f.home, 'sshd');
  fs.mkdirSync(sshd);
  fs.copyFileSync(path.join(f.bin, 'ssh'), path.join(sshd, 'ssh'));
  fs.chmodSync(path.join(sshd, 'ssh'), 0o755);
  f.env.EXEC_STUB = path.join(sshd, 'ssh');
  fs.writeFileSync(path.join(f.bin, 'ssh'), [
    '#!/bin/sh',
    '[ "$1" = -G ] && exec "$EXEC_STUB" "$@"',
    'out=$(mktemp "$MACHINE_EXEC_LOG.out.XXXXXX"); err=$(mktemp "$MACHINE_EXEC_LOG.err.XXXXXX")',
    '"$EXEC_STUB" "$@" >"$out" 2>"$err" </dev/null &',
    "trap 'exit 255' TERM INT",
    'wait $!; rc=$?',
    'cat "$out"; cat "$err" >&2; rm -f "$out" "$err"',
    'exit $rc', ''].join('\n'), { mode: 0o755 });
  const tree = path.join(m.remote, 'work', 'tree');
  fs.mkdirSync(tree, { recursive: true });
  return { ...m, tree };
}

test('agent start --machine: a start that outlasts its deadline keeps its row here, unconfirmed (exit 124); a retry starts nothing more there; agent list reads it from there (init-stuck finding 2)', { skip: skipIndex || posix, timeout: 90_000 }, async (t) => {
  const f = fixture(t);
  const m = await slowMachine(t, f, 8000);
  if (!m) return;
  const brief = path.join(m.remote, 'work', 'slow-brief.md');
  fs.writeFileSync(brief, '# Boot slowly\n');
  const args = ['agent', 'start', '--kind', 'codex', '--brief', brief, '--cwd', m.tree, '--machine', 'build-box', '--json'];
  // Its deadline (OAK_MACHINE_TIMEOUT_MS, 4 s here) passes while the composer there is still booting.
  const first = await runAsync(f, args, { env: { OAK_MACHINE_TIMEOUT_MS: '4000' } });
  assert.equal(first.status, 124, first.stderr);
  const here = JSON.parse(first.stdout);
  assert.deepEqual([here.id, here.remoteId, here.machine, here.state], ['slow', 'slow', 'build-box', 'starting']);
  assert.match(here.error, /^Its start on build-box did not answer within 4 s \(OAK_MACHINE_TIMEOUT_MS\), so it is not confirmed: it may still be starting there\./);
  assert.match(first.stderr, /slow: Its start on build-box did not answer within 4 s/);
  // The user's retry, at once: that machine is asked first (it has the agent, or has not confirmed it yet), and nothing
  // more is started there.
  const retry = await runAsync(f, args.slice(0, -1));
  assert.equal(retry.status, 1, retry.stdout);
  assert.match(retry.stderr, /slow was started on build-box from this brief already(, and that machine has not confirmed it yet)?: `oak agent list` follows it/);
  // The start there goes on, and sends its brief once the composer shows; agent list reads it from there.
  await eventually(() => m.fake.calls('agent.send_keys').length === 1, 30000);
  assert.equal(m.fake.calls('tab.create')[0].env.OAK_DELEGATED, 'slow', 'that machine was told the id this row has');
  const listed = JSON.parse((await runAsync(f, ['agent', 'list', '--json'])).stdout).agents;
  assert.deepEqual(listed.map((a) => [a.id, a.machine, a.remoteId, a.tab, a.remote?.via, a.error]), [['slow', 'build-box', 'slow', 'rt1', 'ssh', undefined]]);
  // A retry once the list has shown it is refused too; another --name is another agent.
  const again = await runAsync(f, args.slice(0, -1));
  assert.equal(again.status, 1, again.stdout);
  assert.match(again.stderr, /slow was started on build-box from this brief already: `oak agent list` follows it \(another --name starts another agent\)/);
  assert.deepEqual([m.fake.calls('tab.create').length, m.fake.calls('agent.prompt').length], [1, 1], 'one agent, one brief');
  assert.match(m.fake.calls('agent.prompt')[0].text, /^# slow: /);
  await sleep(1500); // the start there ends after its brief
});

test('agent start --after --machine: a queued start that outlasts its deadline stays starting, unconfirmed, not gone, and agent list reads it from there (init-stuck finding 2)', { skip: skipIndex || posix, timeout: 90_000 }, async (t) => {
  const f = fixture(t);
  const m = await slowMachine(t, f, 8000);
  if (!m) return;
  const brief = path.join(m.remote, 'work', 'queued-brief.md');
  fs.writeFileSync(brief, '# Boot slowly, later\n');
  record(f, { id: 'dep', state: 'done' });
  const r = await runAsync(f, ['agent', 'start', '--kind', 'codex', '--brief', brief, '--cwd', m.tree, '--name', 'rq', '--machine', 'build-box', '--after', 'dep', '--json'],
    { env: { OAK_MACHINE_TIMEOUT_MS: '4000', OAK_AGENT_WAIT_MS: '200' } });
  assert.equal(r.status, 0, r.stderr);
  const file = path.join(f.store, 'delegated', 'rq.json');
  const states = new Set();
  await eventually(() => { const rec = JSON.parse(fs.readFileSync(file)); states.add(rec.state); return rec.state !== 'queued'; }, 30000);
  const rec = JSON.parse(fs.readFileSync(file));
  assert.deepEqual([rec.state, rec.remoteId, rec.launch], ['starting', 'rq', undefined], `states seen: ${[...states]}`);
  assert.match(rec.error, /^Its start on build-box did not answer within 4 s .*not confirmed/);
  await eventually(() => m.fake.calls('agent.send_keys').length === 1, 30000);
  const listed = JSON.parse((await runAsync(f, ['agent', 'list', '--json'])).stdout).agents.find((a) => a.id === 'rq');
  assert.deepEqual([listed.state, listed.tab, listed.remote?.via, listed.error], ['starting', 'rt1', 'ssh', undefined]);
  assert.equal(m.fake.calls('tab.create').length, 1);
  await sleep(1500);
});

test('agent list: a start there that never recorded its agent, past its deadline, is gone, saying so; close takes it off the list; the same start then goes ahead', { skip: skipIndex || posix, timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  const m = await slowMachine(t, f, 0);
  if (!m) return;
  const brief = path.join(m.remote, 'work', 'lost-brief.md');
  fs.writeFileSync(brief, '# Never recorded\n');
  // Its start over ssh was stopped at its deadline 700 s ago; that machine never wrote a row (it failed before its tab).
  const at = Date.now() - 700_000;
  record(f, { id: 'lost', kind: 'codex', machine: 'build-box', remoteId: 'lost', brief, cwd: m.tree, workspace: null, tab: null, pane: null, herdrName: 'oak-lost',
    state: 'starting', startedMs: at, since: at, error: 'Its start on build-box did not answer within 600 s (OAK_MACHINE_TIMEOUT_MS), so it is not confirmed' });
  const listed = JSON.parse((await runAsync(f, ['agent', 'list', '--json'])).stdout).agents;
  assert.deepEqual(listed.map((a) => [a.id, a.state, a.error]), [['lost', 'gone', 'build-box has no agent lost: its start there did not record one']]);
  const before = m.sshCalls();
  const closed = await runAsync(f, ['agent', 'close', 'lost', '--json']);
  assert.equal(closed.status, 0, closed.stderr);
  assert.equal(typeof JSON.parse(closed.stdout).closed[0].closedMs, 'number');
  assert.equal(m.sshCalls(), before, 'no tab there to close');
  assert.deepEqual(JSON.parse((await runAsync(f, ['agent', 'list', '--json'])).stdout).agents, []);
  const again = await runAsync(f, ['agent', 'start', '--kind', 'codex', '--brief', brief, '--cwd', m.tree, '--machine', 'build-box', '--json']);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual([JSON.parse(again.stdout).id, m.fake.calls('tab.create').length], ['lost-2', 1]);
});

test('agent start: started from another machine (forwarded), a taken --name is refused, not renamed', { skip: posix }, async (t) => {
  const f = fixture(t);
  record(f, { id: 'taken' });
  const brief = path.join(f.home, 'taken-brief.md');
  fs.writeFileSync(brief, '# Taken\n');
  const r = await runAsync(f, ['agent', 'start', '--kind', 'codex', '--brief', brief, '--cwd', f.work, '--name', 'taken', '--json'], { env: { OAK_FORWARDED: '1' } });
  assert.equal(r.status, 1, r.stdout);
  assert.match(r.stderr, /agent start: the id taken is taken on this machine/);
  assert.deepEqual(fs.readdirSync(path.join(f.store, 'delegated')).filter((n) => n.endsWith('.json')), ['taken.json']);
});

test('agent start --machine: an id that machine used before, for an agent started there itself, is no reason to refuse the start', { skip: skipIndex || posix, timeout: 60_000 }, async (t) => {
  const f = fixture(t);
  const agent = liveAgent(t, 'codex');
  const started = new Set(), prompted = new Set();
  let tabs = 0;
  const m = await savedMachine(t, f, {
    'tab.create': () => { tabs++; return { type: 'tab_created', tab: { tab_id: `rt${tabs}`, workspace_id: 'rw1' }, root_pane: { pane_id: `rp${tabs}` } }; },
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: started.has(pane_id)
      ? { pane_id, shell_pid: 100, foreground_process_group_id: agent.pid, foreground_processes: [{ pid: agent.pid, name: 'codex', argv: ['codex'] }] } : processInfo.idle(pane_id) }),
    'agent.start': ({ pane_id }) => { started.add(pane_id); return { type: 'agent_started', agent: {}, argv: [] }; },
    // One agent at a time: the Nth brief goes to the Nth tab's pane.
    'pane.read': ({ pane_id }) => ({ type: 'pane_read', read: { text: prompted.has(pane_id) ? 'Working (3s • esc to interrupt)' : 'Ask Codex to do anything' } }),
    'agent.prompt': () => { prompted.add(`rp${prompted.size + 1}`); return { type: 'agent_prompted', agent: {} }; },
    'agent.send_keys': () => ({ type: 'ok' }),
    'tab.close': () => ({ type: 'ok' }),
  });
  if (!m) return;
  m.fake.snapshot = { panes: [1, 2, 3].map((n) => ({ pane_id: `rp${n}`, agent_session: null })) };
  const tree = path.join(m.remote, 'work', 'tree');
  fs.mkdirSync(tree, { recursive: true });
  const brief = path.join(m.remote, 'work', 'slow-brief.md');
  fs.writeFileSync(brief, '# Boot quickly\n');
  // An agent started on that machine itself from a brief of the same name: its id there is `slow`.
  const there = await m.onRemote(['agent', 'start', '--kind', 'codex', '--brief', brief, '--cwd', tree, '--json']);
  assert.equal(there.status, 0, there.stderr);
  assert.equal(JSON.parse(there.stdout).id, 'slow');
  // Started from here, which has no `slow` of its own.
  const r = await runAsync(f, ['agent', 'start', '--kind', 'codex', '--brief', brief, '--cwd', tree, '--machine', 'build-box', '--json']);
  assert.equal(r.status, 0, r.stderr);
  const here = JSON.parse(r.stdout);
  assert.equal(here.machine, 'build-box');
  assert.deepEqual([here.id, here.remoteId], ['slow-2', 'slow-2'], 'the row names the agent started from here, under an id free on both machines');
  assert.equal(m.fake.calls('tab.create').length, 2, 'two agents there');
  // A queued start keeps the id it was given here, and is told one free there.
  assert.equal((await m.onRemote(['agent', 'start', '--kind', 'codex', '--brief', brief, '--cwd', tree, '--name', 'later', '--json'])).status, 0);
  record(f, { id: 'dep', state: 'done' });
  const q = await runAsync(f, ['agent', 'start', '--kind', 'codex', '--brief', brief, '--cwd', tree, '--name', 'later', '--machine', 'build-box', '--after', 'dep', '--json'],
    { env: { OAK_AGENT_WAIT_MS: '200' } });
  assert.equal(q.status, 0, q.stderr);
  const file = path.join(f.store, 'delegated', 'later.json');
  await eventually(() => JSON.parse(fs.readFileSync(file)).state !== 'queued', 30000);
  const later = JSON.parse(fs.readFileSync(file));
  assert.deepEqual([later.state === 'gone', later.remoteId], [false, 'later-2'], later.error);
  assert.equal(m.fake.calls('tab.create').length, 4, 'four agents there');
});
