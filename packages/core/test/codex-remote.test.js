// Codex agents on the shared Codex server (core src/codex-server.ts, delegated.ts): OAK finds the server the phone's
// remote control reaches (starting it, with remote control, when none runs), makes each Codex agent's thread there with
// every permission the embedded launch's flags give, and runs `codex --remote … resume <id>` in the herdr tab; it falls
// back to the embedded launch where no server runs or starts, or Codex does not trust the folder yet. Against a fake
// server and a fake herdr; synthetic data.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const core = require('../dist');
const { indexFixture } = require('./fixtures/index-fixture.cjs');
const { fakeHerdr, processInfo } = require('./fake-herdr');
const { fakeCodexServer } = require('./fake-codex-server');

const POSIX = process.platform === 'win32' && 'the shared server is not used on Windows';
const git = (cwd, ...args) => cp.execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' } }).toString().trim();
/** Codex's config.toml with these folders' trust levels. */
function trust(levels) {
  fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
  fs.writeFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), Object.entries(levels).map(([dir, level]) => `[projects.${JSON.stringify(dir)}]\ntrust_level = "${level}"\n`).join('\n'));
}
/** A fake herdr whose new pane (p5) starts Codex and shows its composer; it takes the brief and a session report. */
async function codexHerdr(t) {
  let infos = 0;
  return fakeHerdr(t, {
    'tab.create': () => ({ type: 'tab_created', tab: { tab_id: 't5', workspace_id: 'w2' }, root_pane: { pane_id: 'p5' } }),
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: infos++ < 1 ? processInfo.idle(pane_id)
      : { pane_id, shell_pid: 100, foreground_process_group_id: 300, foreground_processes: [{ pid: 300, name: 'codex', argv: ['codex'] }] } }),
    'agent.start': ({ args }) => ({ type: 'agent_started', agent: {}, argv: ['codex', ...args] }),
    'pane.read': () => ({ type: 'pane_read', read: { pane_id: 'p5', text: '› Ask Codex to do anything\n\n  ? for shortcuts', format: 'text', source: 'visible' } }),
    'agent.prompt': () => ({ type: 'agent_prompted', agent: {} }),
    'agent.send_keys': () => ({ type: 'ok' }),
    'pane.report_agent_session': () => ({ type: 'ok' }),
    'tab.close': () => ({ type: 'ok' }),
  });
}
const start = (f, herdr, o = {}) => core.startDelegatedAgent({ kind: 'codex', cwd: f.work, herdr: { socketPath: herdr.socketPath }, sleep: async () => {}, patience: 0.1, ...o });
/** The embedded launch's arguments OAK gave Codex before this change, for this start. */
const embedded = (o) => core.delegatedArgs('codex', o);

test('codex server: found through `codex app-server daemon version`, which starts nothing; none when it says none runs, when there is no codex, or on Windows', { skip: POSIX }, async (t) => {
  const codex = await fakeCodexServer(t);
  if (!codex) return;
  assert.equal(core.codexSharedServer(), codex.socketPath);
  assert.deepEqual(codex.ran(), [['app-server', 'daemon', 'version']], 'only asked');
  codex.setDown(true);
  assert.equal(core.codexSharedServer(), null, 'no server running');
  assert.equal(core.codexSharedServer('win32'), null, 'Windows keeps the embedded launch');
  assert.equal(codex.ran().length, 2, 'Windows does not even ask');
  process.env.CODEX_PATH = path.join(os.tmpdir(), 'no-such-codex');
  assert.equal(core.codexSharedServer(), null, 'no codex at all');
});

test('codex server: started with remote control (`codex remote-control start`) when none runs, its exit status aside; a running one is left alone; none where it does not start, where there is no codex, or on Windows', { skip: POSIX }, async (t) => {
  const codex = await fakeCodexServer(t);
  if (!codex) return;
  const version = ['app-server', 'daemon', 'version'], startCmd = ['remote-control', 'start'];
  assert.deepEqual(core.ensureCodexSharedServer(), { socket: codex.socketPath, started: false }, 'running: used as it is');
  assert.deepEqual(codex.ran(), [version], 'and not started again');
  codex.setDown(true, true);
  assert.deepEqual(core.ensureCodexSharedServer(), { socket: codex.socketPath, started: true }, 'none ran: started, though its start exits 1');
  assert.deepEqual(codex.ran().slice(1), [version, startCmd, version], 'asked, started, asked again');
  assert.equal(core.codexSharedServer(), codex.socketPath, 'it runs now');
  codex.setDown(true, false);
  assert.deepEqual(core.ensureCodexSharedServer(), { socket: null, started: false, error: 'Error: failed to install the daemon' }, 'did not start: its own last line says why');
  const ran = codex.ran().length;
  assert.deepEqual(core.ensureCodexSharedServer('win32'), { socket: null, started: false }, 'Windows keeps the embedded launch');
  assert.equal(codex.ran().length, ran, 'Windows does not even ask');
  process.env.CODEX_PATH = path.join(os.tmpdir(), 'no-such-codex');
  const none = core.ensureCodexSharedServer();
  assert.deepEqual([none.socket, none.started], [null, false], 'no codex at all');
  assert.match(none.error, /ENOENT/);
});

test('codex server: JSON-RPC over the control socket\'s WebSocket — initialize, initialized, then each call in order; an error answer rejects with its text', { skip: POSIX }, async (t) => {
  const codex = await fakeCodexServer(t, { 'thread/read': () => { throw new Error('thread not found'); } });
  if (!codex) return;
  codex.turn = { id: 'turn-1', status: 'completed' };
  const [list] = await core.codexServerCall(codex.socketPath, [{ method: 'thread/turns/list', params: { threadId: 'th-1', limit: 1 } }]);
  assert.deepEqual(list.data, [{ id: 'turn-1', status: 'completed' }]);
  assert.deepEqual(codex.methods(), ['initialize', 'initialized', 'thread/turns/list']);
  assert.equal(codex.calls('initialize')[0].clientInfo.name, 'oak_agent');
  await assert.rejects(core.codexServerCall(codex.socketPath, [{ method: 'thread/read', params: { threadId: 'x' } }]), /thread\/read: thread not found/);
  await assert.rejects(core.codexServerCall(path.join(os.tmpdir(), 'no-such-codex.sock'), [{ method: 'thread/read', params: {} }]), (e) => e.code === 'ENOENT');
  // A large answer arrives in a 64-bit-length frame, split across reads.
  const big = 'x'.repeat(200_000);
  const codex2 = await fakeCodexServer(t, { 'thread/read': () => ({ big }) });
  const [read] = await core.codexServerCall(codex2.socketPath, [{ method: 'thread/read', params: {} }]);
  assert.equal(read.big.length, big.length);
});

test('codex status: the shared server\'s state of each thread it has loaded — busy, idle, and the hand a busy one raised (an approval, a question); a thread not loaded, or in error, is absent; the list is read from the server\'s index, 100 ids at a time; none without a server or on Windows', { skip: POSIX }, async (t) => {
  const many = Array.from({ length: 103 }, (_, i) => `0199bbbb-0000-7000-8000-${String(i).padStart(12, '0')}`);
  const states = {
    [many[0]]: { type: 'idle' },
    [many[1]]: { type: 'active', activeFlags: [] },
    [many[2]]: { type: 'active', activeFlags: ['waitingOnApproval'] },
    [many[3]]: { type: 'active', activeFlags: ['waitingOnUserInput'] },
    [many[4]]: { type: 'active', activeFlags: ['waitingOnUserInput', 'waitingOnApproval'] },
    [many[5]]: { type: 'notLoaded' },
    [many[6]]: { type: 'systemError' },
  };
  const codex = await fakeCodexServer(t, {
    'thread/loaded/list': () => ({ data: many, nextCursor: null }),
    'thread/list': (p) => ({ data: p.includedThreadIds.map((id) => ({ id, status: states[id] ?? { type: 'idle' } })), nextCursor: null }),
  });
  if (!codex) return;
  const got = await core.codexThreadStatuses();
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => got.get(many[i])), [
    { status: 'idle', hand: null }, { status: 'busy', hand: null }, { status: 'busy', hand: 'permission' },
    { status: 'busy', hand: 'question' }, { status: 'busy', hand: 'permission' }]);
  assert.ok(!got.has(many[5]) && !got.has(many[6]), 'not loaded, or in error: nothing known');
  assert.equal(got.size, many.length - 2);
  const lists = codex.calls('thread/list');
  assert.deepEqual(lists.map((p) => [p.includedThreadIds.length, p.limit]), [[100, 100], [3, 3]], '100 ids at a time');
  assert.deepEqual(lists.flatMap((p) => p.includedThreadIds), many);
  assert.ok(!codex.methods().includes('thread/read'), 'nothing but the list is read');
  codex.setDown(true);
  assert.equal((await core.codexThreadStatuses()).size, 0, 'no server running');
  assert.equal((await core.codexThreadStatuses(null)).size, 0, 'none named (Windows)');
});

test('codex status: a server that refuses or does not answer leaves nothing known, without throwing', { skip: POSIX }, async (t) => {
  const codex = await fakeCodexServer(t, { 'thread/loaded/list': () => { throw new Error('busy'); } });
  if (!codex) return;
  assert.equal((await core.codexThreadStatuses()).size, 0);
  const silent = await fakeCodexServer(t, { 'thread/loaded/list': () => new Promise(() => {}) });
  if (!silent) return;
  const t0 = Date.now();
  assert.equal((await core.codexThreadStatuses(silent.socketPath, 200)).size, 0);
  assert.ok(Date.now() - t0 < 2000, 'bounded by its timeout');
});

test('codex server: one OAK starts runs with no pane, tab, OAK agent or session of the process that started it (a server started from an agent\'s pane made every session on it that pane\'s, and that agent\'s child); the herdr socket and the rest of the environment stay', { skip: POSIX }, async (t) => {
  const codex = await fakeCodexServer(t);
  if (!codex) return;
  const identity = { HERDR_PANE_ID: 'w1:p8', HERDR_TAB_ID: 'w1:t8', HERDR_WORKSPACE_ID: 'w1', HERDR_ENV: '1', OAK_DELEGATED: 'old-agent', OAK_TAB: 't@1',
    CODEX_THREAD_ID: '0199cccc-0000-7000-8000-000000000001', CLAUDE_OBSERVATORY_SESSION: 's-1', CLAUDECODE: '1' };
  const saved = Object.fromEntries([...Object.keys(identity), 'HERDR_SOCKET_PATH'].map((k) => [k, process.env[k]]));
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  Object.assign(process.env, identity, { HERDR_SOCKET_PATH: '/fixture/herdr.sock' });
  const clean = core.codexServerEnv();
  for (const k of Object.keys(identity)) assert.equal(clean[k], undefined, k);
  assert.equal(clean.HERDR_SOCKET_PATH, '/fixture/herdr.sock');
  assert.equal(clean.PATH, process.env.PATH);
  codex.setDown(true, true);
  assert.equal(core.ensureCodexSharedServer().started, true);
  const started = codex.ran().findIndex((a) => a.join(' ') === 'remote-control start');
  assert.ok(started >= 0, 'started');
  assert.deepEqual(codex.envs()[started], { HERDR_PANE_ID: null, HERDR_TAB_ID: null, HERDR_WORKSPACE_ID: null, HERDR_ENV: null, OAK_DELEGATED: null, OAK_TAB: null,
    CODEX_THREAD_ID: null, CLAUDE_OBSERVATORY_SESSION: null, CLAUDECODE: null, HERDR_SOCKET_PATH: '/fixture/herdr.sock' });
});

test('codex pane: the session a `codex … resume <id>` command line names; nothing else names one', () => {
  const id = '0199cdcd-0000-7000-8000-000000000067';
  assert.equal(core.codexResumeId(['codex', '--remote', 'unix:///x/control.sock', 'resume', id]), id);
  assert.equal(core.codexResumeId(['/home/u/.local/bin/codex', '-m', 'gpt', 'resume', id]), id);
  assert.equal(core.codexResumeId(['codex', 'resume', '--last']), null);
  assert.equal(core.codexResumeId(['codex', '-m', 'gpt']), null);
  assert.equal(core.codexResumeId(['claude', '--resume', id]), null);
  assert.equal(core.codexResumeId(['node', 'codex', 'resume', id]), null);
  assert.equal(core.codexResumeId([]), null);
});

test('codex pane: when a process started, from `ps`\'s elapsed time, in each form it prints; null where ps has no answer', (t) => {
  const spawn = require('../dist/spawn');
  const now = 10_000_000_000;
  let out = '';
  t.mock.method(spawn, 'spawnToolSync', () => ({ status: out ? 0 : 1, stdout: out }));
  for (const [etime, ms] of [['  00:07\n', 7_000], ['12:34', 754_000], ['01:02:03', 3_723_000], ['2-01:02:03', 176_523_000]]) {
    out = etime;
    assert.equal(core.processStartedMs(42, now), now - ms, etime);
  }
  out = '';
  assert.equal(core.processStartedMs(42, now), null);
});

test('codex pane: a live process\'s start, read from the real `ps`', { skip: process.platform === 'win32' && 'no ps' }, async (t) => {
  const t0 = Date.now();
  const child = cp.spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => child.kill('SIGKILL'));
  await new Promise((r) => setTimeout(r, 1500));
  const started = core.processStartedMs(child.pid);
  assert.ok(started !== null && Math.abs(started - t0) < 2500, `started ${started}, spawned ${t0}`);
});

test('codex pane: a Codex pane herdr does not know the session of — the id its `resume <id>` names; else the one thread the shared server has open that its window made (Codex\'s terminal app, in the process\'s folder, as it started, no subagent\'s) and no other pane holds; none where that is not one thread, no server runs, or the pane runs no Codex. OAK records the link and tells herdr, with the command that resumes it', { skip: POSIX }, async (t) => {
  indexFixture(t, core);
  const work = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oak-codex-pane-')));
  const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oak-codex-pane-other-')));
  t.after(() => { fs.rmSync(work, { recursive: true, force: true }); fs.rmSync(elsewhere, { recursive: true, force: true }); });
  const startedMs = 1_800_000_000_000, at = (s) => startedMs / 1000 + s;
  const procs = {};
  let panes = [];
  const herdr = await fakeHerdr(t, {
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: procs[pane_id] ?? processInfo.idle(pane_id) }),
    'pane.list': () => ({ type: 'pane_list', panes }),
    'pane.report_agent_session': () => ({ type: 'ok' }),
  });
  if (!herdr) return;
  const codexIn = (pane, argv, cwd = work) => { procs[pane] = { pane_id: pane, shell_pid: 100, foreground_process_group_id: 300, foreground_processes: [{ pid: 300, name: 'codex', argv, cwd }] }; };
  const id = (n) => `0199dddd-0000-7000-8000-${String(n).padStart(12, '0')}`;
  const thread = (n, over = {}) => ({ id: id(n), cwd: work, createdAt: at(2), originator: 'codex-tui', parentThreadId: null, attachedToThreadId: null, ...over });
  let threads = [];
  const codex = await fakeCodexServer(t, {
    'thread/loaded/list': () => ({ data: threads.map((x) => x.id), nextCursor: null }),
    'thread/list': (p) => ({ data: threads.filter((x) => p.includedThreadIds.includes(x.id)), nextCursor: null }),
  });
  if (!codex) return;
  const opts = { socketPath: herdr.socketPath, startedMs: (pid) => (pid === 300 ? startedMs : null) };
  const find = (pane) => core.codexPaneSession(pane, opts);

  // Resumed: its command line names the session; nothing else is asked.
  codexIn('w1:p1', ['codex', '--remote', 'unix:///x/control.sock', 'resume', id(1)]);
  assert.deepEqual(await find('w1:p1'), { session: id(1), resumeArgv: ['codex', '--remote', 'unix:///x/control.sock', 'resume', id(1)] });
  assert.equal(codex.calls('thread/list').length, 0);
  // New: the one thread its window made, among one made before it started, a subagent's, another app's and one elsewhere.
  codexIn('w1:p2', ['codex', '-m', 'gpt-6-astra']);
  threads = [thread(2), thread(3, { createdAt: at(-3600) }), thread(4, { parentThreadId: id(2), createdAt: at(3) }), thread(5, { originator: 'codex_mobile', createdAt: at(4) }),
    thread(6, { cwd: elsewhere, createdAt: at(1) })];
  assert.deepEqual(await find('w1:p2'), { session: id(2), resumeArgv: ['codex', '--remote', `unix://${codex.socketPath}`, 'resume', id(2)] });
  // Held by another pane: not this one's.
  panes = [{ pane_id: 'w1:p9', agent_session: { kind: 'id', value: id(2) } }];
  assert.equal(await find('w1:p2'), null);
  panes = [];
  // Two such threads: neither is named.
  threads.push(thread(7, { createdAt: at(20) }));
  assert.equal(await find('w1:p2'), null, 'two candidates');
  threads.pop();
  // Made well after the window started (a /new in it, or another window): not the one it started with.
  threads[0] = thread(2, { createdAt: at(600) });
  assert.equal(await find('w1:p2'), null, 'made later');
  threads[0] = thread(2);
  // No Codex in the pane, or no server for a new session: none; a resumed one is still read from its command line.
  assert.equal(await find('w1:p3'), null, 'a shell');
  codex.setDown(true);
  assert.equal(await find('w1:p2'), null, 'no server');
  assert.equal((await find('w1:p1'))?.session, id(1));
  codex.setDown(false);

  // Linked: the link the hooks read (remote), and herdr's report as a session start, with the command that resumes it.
  assert.equal(await core.linkCodexPane('w1:p2', opts), id(2));
  assert.deepEqual(herdr.calls('pane.report_agent_session').map((p) => [p.pane_id, p.agent_session_id, p.source, p.session_start_source, p.resume_argv]),
    [['w1:p2', id(2), 'herdr:codex', 'resume', ['codex', '--remote', `unix://${codex.socketPath}`, 'resume', id(2)]]]);
  const link = core.readHerdrPaneLink(id(2));
  assert.deepEqual([link.paneId, link.socketPath, link.remote, link.reported], ['w1:p2', herdr.socketPath, true, true]);
  assert.equal(await core.linkCodexPane('w1:p3', opts), null, 'nothing to link');
  assert.equal(herdr.calls('pane.report_agent_session').length, 1);
});

test('codex pane: `oak docs --pane` and the docs pane\'s focus opener find the session of a Codex pane herdr does not know and tell herdr, so the pane is an agent\'s; a shell pane is asked nothing and still has none', { skip: POSIX, timeout: 60_000 }, async (t) => {
  const f = indexFixture(t, core);
  const id = '0199ffff-0000-7000-8000-000000000001';
  const reported = {};
  const herdr = await fakeHerdr(t, {
    'pane.get': ({ pane_id }) => ({ type: 'pane_info', pane: { pane_id, tab_id: 'w1:t1', workspace_id: 'w1', terminal_id: `t-${pane_id}`, agent: pane_id === 'w1:p1' ? 'codex' : null,
      agent_session: reported[pane_id] ?? null, agent_status: 'idle', cwd: f.work, focused: true, revision: 1 } }),
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: pane_id === 'w1:p1'
      ? { pane_id, shell_pid: 100, foreground_process_group_id: 300, foreground_processes: [{ pid: 300, name: 'codex', argv: ['codex', '--remote', 'unix:///x/control.sock', 'resume', id], cwd: f.work }] }
      : processInfo.idle(pane_id) }),
    'pane.report_agent_session': (p) => { reported[p.pane_id] = { kind: 'id', value: p.agent_session_id, agent: 'codex' }; return { type: 'ok' }; },
    'pane.layout': () => ({ type: 'pane_layout', layout: { zoomed: false, panes: [{ pane_id: 'w1:p1', rect: { x: 0, y: 0, width: 200, height: 50 } }], splits: [] } }),
    'pane.current': () => ({ type: 'pane_current', pane: { pane_id: 'w1:p1' } }),
  });
  if (!herdr) return;
  const cli = path.resolve(__dirname, '../../cli/dist/index.js');
  const env = { ...process.env, HERDR_SOCKET_PATH: herdr.socketPath, HERDR_PLUGIN_STATE_DIR: path.join(f.dir, 'plugin-state'), OAK_DOCS_TRACE: '1' };
  for (const k of ['HERDR_PANE_ID', 'HERDR_PLUGIN_CONTEXT_JSON', 'CODEX_THREAD_ID', 'OAK_DELEGATED']) delete env[k];
  const oak = (args) => new Promise((resolve) => {
    const child = cp.spawn(process.execPath, [cli, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
  // The focus opener: an agent pane now (its session has no markdown yet), where it was "not an agent pane".
  const focus = await oak(['docs', '__open', '--reason', 'focus', '--pane', 'w1:p1']);
  assert.match(focus.stderr, /focus w1:p1: no markdown files/, focus.stderr);
  assert.deepEqual(herdr.calls('pane.report_agent_session').map((p) => [p.pane_id, p.agent_session_id]), [['w1:p1', id]]);
  // Known to herdr from then on: `oak docs --pane` names it, asking herdr nothing more of the pane's process.
  const asked = herdr.calls('pane.process_info').length;
  const listed = await oak(['docs', '--pane', 'w1:p1', '--json']);
  assert.equal(JSON.parse(listed.stdout).session, id, listed.stderr);
  assert.equal(herdr.calls('pane.process_info').length, asked);
  // `oak docs --pane` finds it too, for a pane herdr has forgotten.
  delete reported['w1:p1'];
  const again = await oak(['docs', '--pane', 'w1:p1', '--json']);
  assert.equal(JSON.parse(again.stdout).session, id, again.stderr);
  assert.equal(herdr.calls('pane.report_agent_session').length, 2);
  // A shell: no agent, nothing asked of its process.
  const shell = await oak(['docs', '--pane', 'w1:p3', '--json']);
  assert.equal(shell.status, 1);
  assert.match(shell.stderr, /pane w1:p3 has no agent session that herdr knows of/);
  const shellFocus = await oak(['docs', '__open', '--reason', 'focus', '--pane', 'w1:p3']);
  assert.match(shellFocus.stderr, /focus w1:p3: not an agent pane/, shellFocus.stderr);
  assert.ok(!herdr.calls('pane.process_info').some((p) => p.pane_id === 'w1:p3'));
});

test('codex remote hooks: a pane the shared server inherited from where it was started (HERDR_PANE_ID naming a pane its hooks are not in) is not the session\'s: its docs pane opens beside the pane OAK linked; a pane the hook is in still opens as before', { skip: POSIX }, async (t) => {
  const keys = ['HERDR_PANE_ID', 'HERDR_SOCKET_PATH', 'CODEX_THREAD_ID', 'OAK_TAB', 'OAK_NO_BACKGROUND', 'OAK_DELEGATED'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-remote-docs-'));
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } fs.rmSync(work, { recursive: true, force: true }); });
  // herdr's answer, as the pane check (herdr-context.ts, tested in herdr-context.test.js) reads it: the inherited pane is
  // gone (pane_not_found: stale); this process is in w1:p2. Stubbed, as the check's synchronous probe cannot reach a
  // herdr served from this process.
  t.mock.method(require('../dist/herdr-context'), 'herdrPaneContextSync', () => process.env.HERDR_PANE_ID === 'w1:p2'
    ? { nested: true, stale: false, paneId: 'w1:p2', socketPath: '/fixture/herdr.sock' } : { nested: false, stale: true });
  process.env.HERDR_SOCKET_PATH = '/fixture/herdr.sock';
  const spawn = require('../dist/spawn');
  const opened = [];
  t.mock.method(spawn, 'spawnTool', (file, args, options) => {
    if (args[1] === 'docs') opened.push({ pane: args[args.indexOf('--pane') + 1], socket: options?.env?.HERDR_SOCKET_PATH });
    return Object.assign(new (require('node:events').EventEmitter)(), { unref() {} });
  });
  const { setOakCliEntry } = require('../dist/cli-entry');
  setOakCliEntry('/fixture/oak/dist/cli.js');
  t.after(() => setOakCliEntry(undefined));
  const { handleCodexHookPayload } = require('../dist/codex');
  const patchDoc = (id, name) => {
    const file = path.join(work, name);
    fs.writeFileSync(file, 'before\n');
    const hook = (event) => handleCodexHookPayload({ session_id: id, cwd: work, hook_event_name: event, tool_use_id: `p-${name}`, tool_name: 'apply_patch', turn_id: 'turn',
      tool_input: { command: `*** Begin Patch\n*** Update File: ${file}\n@@\n-before\n+after\n*** End Patch` } });
    hook('PreToolUse');
    fs.writeFileSync(file, 'after\n');
    hook('PostToolUse');
  };
  const session = '01fake00-0000-7000-8000-0000000000f1';
  fs.mkdirSync(core.storeDir(session), { recursive: true });
  fs.writeFileSync(path.join(core.storeDir(session), 'herdr.json'), JSON.stringify({ paneId: 'w1:p5', socketPath: '/fixture/herdr-5.sock', at: 1000, reported: true, remote: true }));
  process.env.HERDR_PANE_ID = 'w1:p8';
  patchDoc(session, 'plan.md');
  assert.deepEqual(opened, [{ pane: 'w1:p5', socket: '/fixture/herdr-5.sock' }]);
  // Control: in the pane it names (this process is its shell), the hook opens there, as before.
  process.env.HERDR_PANE_ID = 'w1:p2';
  patchDoc('01fake00-0000-7000-8000-0000000000f2', 'notes.md');
  assert.deepEqual(opened.slice(1).map((o) => o.pane), ['w1:p2']);
});

test('codex trust: the folder\'s own entry decides; else its repository\'s main checkout, as Codex resolves a worktree or a subfolder; nothing else is trusted', { skip: POSIX }, (t) => {
  const f = indexFixture(t, core);
  const repo = path.join(f.dir, 'repo');
  fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
  git(repo, 'init', '-q');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  const tree = path.join(f.dir, 'repo-agent');
  git(repo, 'worktree', 'add', '-q', tree);
  const declined = path.join(repo, 'declined');
  fs.mkdirSync(declined);
  const other = path.join(f.dir, 'other');
  fs.mkdirSync(other);
  git(other, 'init', '-q');
  assert.equal(core.codexFolderTrusted(repo), false, 'no config at all');
  trust({ [repo]: 'trusted', [declined]: 'untrusted' });
  assert.equal(core.codexFolderTrusted(repo), true);
  assert.equal(core.codexFolderTrusted(path.join(repo, 'sub')), true, 'a subfolder of a trusted repository');
  assert.equal(core.codexFolderTrusted(tree), true, 'a worktree of a trusted repository (an agent\'s --worktree)');
  assert.equal(core.codexFolderTrusted(declined), false, 'the folder\'s own entry decides, though its repository is trusted');
  assert.equal(core.codexFolderTrusted(other), false, 'a repository Codex has no word on');
  assert.equal(core.codexFolderTrusted(f.dir), false, 'a folder outside any repository');
  fs.writeFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), '[projects\n');
  assert.equal(core.codexFolderTrusted(repo), false, 'an unreadable config trusts nothing');
});

test('codex remote start: the thread is made on the shared server with the model, effort, sandbox, writable folders (the output folder too) and OAK_DELEGATED for its shells; herdr runs `codex --remote … resume <id>` with the same flags but the roots, knows the session and how to resume it; the brief goes over as today, and then the session is linked', { skip: POSIX, timeout: 30_000 }, async (t) => {
  const f = indexFixture(t, core);
  const herdr = await codexHerdr(t);
  const codex = herdr && await fakeCodexServer(t);
  if (!codex) return;
  herdr.snapshot = {};
  trust({ [f.work]: 'trusted' });
  const before = fs.readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8');
  const brief = path.join(f.dir, 'cx1-brief.md');
  fs.writeFileSync(brief, '# Port the exporter\n\nDo it.\n');
  const out = path.join(f.dir, 'cx1-out'), extra = path.join(f.dir, 'shared');
  const logs = [];
  const o = { brief, name: 'cx1', out, model: 'gpt-x', effort: 'xhigh', sandbox: 'workspace-write', writableRoots: [extra], args: ['-a', 'never'], log: (l) => logs.push(l) };
  const rec = await start(f, herdr, o);
  const [threadStart] = codex.calls('thread/start');
  assert.deepEqual(threadStart, { cwd: f.work, sandbox: 'workspace-write', model: 'gpt-x', config: { model_reasoning_effort: 'xhigh',
    'sandbox_workspace_write.writable_roots': [extra, out], 'shell_environment_policy.set.OAK_DELEGATED': 'cx1' } });
  const thread = '01fake00-0000-7000-8000-000000000001';
  assert.deepEqual(codex.calls('thread/name/set'), [{ threadId: thread, name: 'cx1: Port the exporter' }], 'named as its tab, which also saves the thread to resume');
  // The TUI's flags win over the thread's on every turn (verified with Codex 0.174): the same model, effort, sandbox and
  // approval as the embedded launch's; the writable folders stay with the thread.
  const args = ['--remote', `unix://${codex.socketPath}`, '-c', 'model="gpt-x"', '-c', 'model_reasoning_effort="xhigh"', '-c', 'check_for_update_on_startup=false',
    '-s', 'workspace-write', '-a', 'never', 'resume', thread];
  assert.deepEqual(herdr.calls('agent.start')[0], { kind: 'codex', name: 'oak-cx1', pane_id: 'p5', args, timeout_ms: 90000 });
  assert.deepEqual(embedded({ ...o, cwd: f.work }).slice(0, 8), args.slice(2, 10), 'control: the embedded launch\'s flags, the same');
  assert.deepEqual(herdr.calls('tab.create')[0].env, { DISABLE_AUTO_UPDATE: 'true', OAK_DELEGATED: 'cx1' }, 'the tab is as before');
  const [report] = herdr.calls('pane.report_agent_session');
  assert.equal(typeof report.seq, 'number');
  assert.deepEqual({ ...report, seq: 0 }, { pane_id: 'p5', source: 'herdr:codex', agent: 'codex', agent_session_id: thread, seq: 0, session_start_source: 'resume',
    resume_argv: ['codex', ...args] }, 'herdr knows the session, and resumes it through the server after a restart');
  const link = core.readHerdrPaneLink(thread);
  assert.deepEqual([link.paneId, link.socketPath, link.remote, link.reported], ['p5', herdr.socketPath, true, true], 'the pane link the hooks in the server cannot write');
  const order = herdr.requests.map((r) => r.method).filter((m) => m !== 'pane.read' && m !== 'pane.process_info');
  assert.deepEqual(order, ['session.snapshot', 'tab.create', 'agent.start', 'pane.report_agent_session', 'agent.prompt', 'agent.send_keys']);
  assert.match(herdr.calls('agent.prompt')[0].text, /^# cx1: Port the exporter\n\nYour brief is /, 'the brief, typed at the composer as today');
  assert.deepEqual([rec.session, rec.codexServer, rec.pid], [thread, { socket: codex.socketPath, thread }, 300]);
  assert.equal(fs.readFileSync(path.join(core.delegatedDir(), 'cx1.session'), 'utf8'), thread, 'the delegation link the hooks in the server cannot write');
  assert.equal(core.readDelegated('cx1').session, thread);
  // What a shell of the agent's has (CODEX_THREAD_ID from Codex, OAK_DELEGATED from the thread's shell policy) finds it.
  assert.equal(core.findingSession({ OAK_DELEGATED: 'cx1' }), thread);
  assert.equal(core.findingSession({ CODEX_THREAD_ID: thread, OAK_DELEGATED: 'cx1' }), thread);
  assert.deepEqual(logs.filter((l) => /embedded|phone/.test(l)), [], 'no fallback');
  assert.equal(fs.readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8'), before, 'OAK wrote nothing to Codex\'s config');
});

test('codex remote start: a thread with no turn yet reads as starting, not waiting (`oak agent wait --until any` would return); its first turn reads as usual', { skip: POSIX, timeout: 30_000 }, async (t) => {
  const f = indexFixture(t, core);
  const codex = await fakeCodexServer(t);
  if (!codex) return;
  trust({ [f.work]: 'trusted' });
  const herdr = await fakeHerdr(t, {
    'tab.create': () => ({ type: 'tab_created', tab: { tab_id: 't6', workspace_id: 'w2' }, root_pane: { pane_id: 'p6' } }),
    'pane.process_info': ({ pane_id }) => ({ type: 'pane_process_info', process_info: { pane_id, shell_pid: 100, foreground_process_group_id: 100, foreground_processes: [{ pid: 100, name: 'zsh', argv: ['zsh'] }] } }),
    'agent.start': () => ({ type: 'agent_started', agent: {} }),
    'pane.read': () => ({ type: 'pane_read', read: { pane_id: 'p6', text: '› Ask Codex to do anything\n? for shortcuts', format: 'text', source: 'visible' } }),
    'agent.prompt': () => ({ type: 'agent_prompted', agent: {} }), 'agent.send_keys': () => ({ type: 'ok' }),
    'pane.report_agent_session': () => ({ type: 'ok' }),
  });
  if (!herdr) return;
  herdr.snapshot = {};
  const brief = path.join(f.dir, 'cx3-brief.md');
  fs.writeFileSync(brief, '# Wait\n');
  const rec = await core.startDelegatedAgent({ kind: 'codex', cwd: f.work, brief, name: 'cx3', herdr: { socketPath: herdr.socketPath }, sleep: async () => {}, patience: 0.05 });
  const thread = rec.codexServer.thread;
  assert.equal(core.readDelegated('cx3').session, thread, 'linked at once');
  const state = () => core.refreshDelegated({ native: () => new Map() }).find((r) => r.id === 'cx3').state;
  assert.equal(state(), 'starting', 'the brief went over, and no turn yet: starting, not waiting');
  // Control: the same rollout with a turn that ended reads waiting; one at work reads working.
  const rollout = codex.rollouts[thread];
  fs.appendFileSync(rollout, [{ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } }, { type: 'event_msg', payload: { type: 'user_message', message: 'Your brief is …' } }].map((r) => JSON.stringify({ timestamp: new Date().toISOString(), ...r }) + '\n').join(''));
  assert.equal(state(), 'working');
  fs.appendFileSync(rollout, JSON.stringify({ timestamp: new Date().toISOString(), type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } }) + '\n');
  assert.equal(state(), 'waiting');
});

test('codex remote start: falls back to the embedded launch, saying so once, where no shared server runs or starts, where the user\'s own config marks the folder untrusted (thread/start would trust it without asking), or where the server did not save the thread', { skip: POSIX, timeout: 30_000 }, async (t) => {
  const f = indexFixture(t, core);
  const codex = await fakeCodexServer(t);
  if (!codex) return;
  const cases = [
    ['no server', () => { codex.setDown(true); trust({ [f.work]: 'trusted' }); }, /the shared Codex server did not start \(codex remote-control start: Error: failed to install the daemon\)/],
    ['untrusted', () => { codex.setDown(false); trust({ [f.work]: 'untrusted' }); }, /Codex's config does not trust /],
    ['not saved', () => { codex.materialize = false; trust({ [f.work]: 'trusted' }); }, /the shared Codex server did not save the new thread/],
  ];
  for (const [name, setup, said] of cases) {
    const herdr = await codexHerdr(t);
    herdr.snapshot = {};
    setup();
    const brief = path.join(f.dir, `${name.replace(/ /g, '-')}-brief.md`);
    fs.writeFileSync(brief, `# ${name}\n`);
    const logs = [];
    const before = codex.calls('thread/start').length;
    const rec = await start(f, herdr, { brief, sandbox: 'workspace-write', log: (l) => logs.push(l) });
    assert.equal(logs.filter((l) => said.test(l)).length, 1, `${name}: one line says why (${JSON.stringify(logs)})`);
    assert.deepEqual(herdr.calls('agent.start')[0].args, embedded({ sandbox: 'workspace-write', out: rec.out, cwd: f.work }), `${name}: today's embedded launch, roots and all`);
    assert.deepEqual(herdr.calls('pane.report_agent_session'), [], `${name}: herdr's own hook reports the embedded session`);
    assert.equal(rec.codexServer, undefined);
    assert.equal(codex.calls('thread/start').length - before, name === 'not saved' ? 1 : 0, `${name}: thread/start ${name === 'not saved' ? 'tried' : 'never called'}`);
  }
});

test('codex remote start: where no shared server runs, OAK starts it with remote control, says so once, and makes the thread there', { skip: POSIX, timeout: 30_000 }, async (t) => {
  const f = indexFixture(t, core);
  const herdr = await codexHerdr(t);
  const codex = herdr && await fakeCodexServer(t);
  if (!codex) return;
  herdr.snapshot = {};
  trust({ [f.work]: 'trusted' });
  codex.setDown(true, true);
  const brief = path.join(f.dir, 'cx-up-brief.md');
  fs.writeFileSync(brief, '# Start it\n');
  const logs = [];
  const rec = await start(f, herdr, { brief, name: 'cxup', sandbox: 'workspace-write', log: (l) => logs.push(l) });
  assert.deepEqual(logs.filter((l) => /shared Codex server|embedded|phone/.test(l)), ['cxup: started the shared Codex server, with remote control']);
  assert.equal(codex.ran().filter((a) => a.join(' ') === 'remote-control start').length, 1, 'started once');
  assert.equal(codex.calls('thread/start').length, 1, 'the thread is made on it');
  assert.deepEqual(herdr.calls('agent.start')[0].args.slice(0, 2), ['--remote', `unix://${codex.socketPath}`], 'and the tab resumes it through the server');
  assert.equal(rec.codexServer.socket, codex.socketPath);
});

test('codex remote start: a folder Codex has no word on is trusted in its config first, saying so once, the user\'s lines kept; the thread is made with approval never, and the tab starts with -a never', { skip: POSIX, timeout: 30_000 }, async (t) => {
  const f = indexFixture(t, core);
  const codex = await fakeCodexServer(t);
  if (!codex) return;
  const config = path.join(process.env.CODEX_HOME, 'config.toml');
  fs.mkdirSync(process.env.CODEX_HOME, { recursive: true });
  fs.writeFileSync(config, '# mine\nmodel = "gpt-x"\n');
  const folders = [...new Set([f.work, fs.realpathSync(f.work)])];
  for (const [id, written] of [['tr1', true], ['tr2', false]]) {
    const herdr = await codexHerdr(t);
    herdr.snapshot = {};
    const brief = path.join(f.dir, `${id}-brief.md`);
    fs.writeFileSync(brief, '# Trust it\n');
    const logs = [];
    const rec = await start(f, herdr, { brief, name: id, sandbox: 'workspace-write', log: (l) => logs.push(l) });
    assert.equal(fs.readFileSync(config, 'utf8'), `# mine\nmodel = "gpt-x"\n${folders.map((d) => `\n[projects.${JSON.stringify(d)}]\ntrust_level = "trusted"\n`).join('')}`, `${id}: appended once, the user's lines kept byte for byte`);
    assert.deepEqual(logs.filter((l) => /trusted/.test(l)), written ? [`${id}: trusted ${f.work} in ${config}, so Codex starts there without its folder-trust prompt`] : [], `${id}: said where written`);
    assert.deepEqual([rec.trust, rec.approvalPolicy], [{ file: config, written }, 'never']);
    const [threadStart] = codex.calls('thread/start').slice(-1);
    assert.equal(threadStart.approvalPolicy, 'never', `${id}: the thread asks no one`);
    const args = herdr.calls('agent.start')[0].args;
    assert.deepEqual(args.slice(args.indexOf('-s'), args.indexOf('-s') + 4), ['-s', 'workspace-write', '-a', 'never'], `${id}: nor does its tab`);
  }
});

test('codex remote start: in an agent worktree of a trusted repository, the thread works in the worktree', { skip: POSIX, timeout: 30_000 }, async (t) => {
  const f = indexFixture(t, core);
  git(f.work, 'init', '-q');
  fs.writeFileSync(path.join(f.work, 'a.txt'), 'a\n');
  git(f.work, 'add', 'a.txt');
  git(f.work, 'commit', '-q', '-m', 'init');
  const herdr = await codexHerdr(t);
  const codex = herdr && await fakeCodexServer(t);
  if (!codex) return;
  herdr.snapshot = {};
  trust({ [f.work]: 'trusted' });
  const brief = path.join(f.dir, 'wt1-brief.md');
  fs.writeFileSync(brief, '# In a tree\n');
  const rec = await start(f, herdr, { brief, name: 'wt1', worktree: true });
  assert.ok(rec.worktree && rec.cwd === rec.worktree.path && rec.cwd !== f.work, 'a worktree was made');
  assert.equal(codex.calls('thread/start')[0].cwd, rec.cwd, 'the thread works there');
  assert.equal(herdr.calls('tab.create')[0].cwd, rec.cwd);
  assert.ok(herdr.calls('agent.start')[0].args.includes('--remote'));
});

test('codex remote close: the turn at work on the server is interrupted, then the tab closed; an idle thread, or a server that is gone, closes as before; one that cannot answer keeps the tab open', { skip: POSIX }, async (t) => {
  const f = indexFixture(t, core);
  const herdr = await fakeHerdr(t, { 'tab.close': () => ({ type: 'ok' }) });
  const codex = herdr && await fakeCodexServer(t);
  if (!codex) return;
  const rec = (id, over = {}) => {
    const now = Date.now();
    const r = { id, title: id, brief: path.join(f.dir, 'b.md'), cwd: f.work, out: f.dir, report: path.join(f.dir, `${id}.md`), kind: 'codex', agentType: null, model: null,
      effort: null, sandbox: null, machine: null, workspace: 'w1', tab: `t-${id}`, pane: `p-${id}`, herdrName: `oak-${id}`, pid: null, session: `th-${id}`, parent: null,
      startedMs: now, endedMs: null, closedMs: null, state: 'working', since: now, codexServer: { socket: codex.socketPath, thread: `th-${id}` }, ...over };
    core.writeDelegated(r);
    return r;
  };
  rec('c1');
  codex.turn = { id: 'turn-9', status: 'inProgress' };
  await core.closeDelegatedAgent('c1', { socketPath: herdr.socketPath });
  assert.deepEqual(codex.calls('thread/turns/list'), [{ threadId: 'th-c1', limit: 1 }]);
  assert.deepEqual(codex.calls('turn/interrupt'), [{ threadId: 'th-c1', turnId: 'turn-9' }]);
  assert.deepEqual(herdr.calls('tab.close'), [{ tab_id: 't-c1' }]);
  assert.equal(typeof core.readDelegated('c1').closedMs, 'number');
  rec('c2');
  codex.turn = { id: 'turn-8', status: 'completed' };
  await core.closeDelegatedAgent('c2', { socketPath: herdr.socketPath });
  assert.equal(codex.calls('turn/interrupt').length, 1, 'an ended turn is left alone');
  assert.equal(herdr.calls('tab.close').length, 2);
  rec('c3', { codexServer: { socket: path.join(f.dir, 'gone.sock'), thread: 'th-c3' } });
  await core.closeDelegatedAgent('c3', { socketPath: herdr.socketPath });
  assert.equal(herdr.calls('tab.close').length, 3, 'no server: no turn runs; the tab closes');
  rec('c4');
  const broken = await fakeCodexServer(t, { 'thread/turns/list': () => { throw new Error('busy'); } });
  core.writeDelegated({ ...core.readDelegated('c4'), codexServer: { socket: broken.socketPath, thread: 'th-c4' } });
  await assert.rejects(core.closeDelegatedAgent('c4', { socketPath: herdr.socketPath }), /could not stop its turn on the shared Codex server: .*busy/);
  assert.equal(herdr.calls('tab.close').length, 3, 'its tab stays open to retry');
  assert.equal(core.readDelegated('c4').closedMs, null);
  // An embedded agent (no codexServer) closes as before, asking no server.
  rec('c5', { codexServer: undefined });
  const asked = codex.requests.length;
  await core.closeDelegatedAgent('c5', { socketPath: herdr.socketPath });
  assert.equal(codex.requests.length, asked);
});

test('codex close: the commands its thread started are stopped (the server is asked first, then each process with the thread and the agent in its environment gets SIGTERM, SIGKILL if that is not enough); another thread\'s or agent\'s are left; an embedded agent\'s too, asking no server', { skip: process.platform !== 'linux' && 'reads /proc', timeout: 30_000 }, async (t) => {
  const f = indexFixture(t, core);
  const herdr = await fakeHerdr(t, { 'tab.close': () => ({ type: 'ok' }) });
  const codex = herdr && await fakeCodexServer(t);
  if (!codex) return;
  const rec = (id, over) => {
    const now = Date.now();
    core.writeDelegated({ id, title: id, brief: path.join(f.dir, 'b.md'), cwd: f.work, out: f.dir, report: path.join(f.dir, `${id}.md`), kind: 'codex', agentType: null, model: null,
      effort: null, sandbox: null, machine: null, workspace: 'w1', tab: `t-${id}`, pane: `p-${id}`, herdrName: `oak-${id}`, pid: null, session: null, parent: null,
      startedMs: now, endedMs: null, closedMs: null, state: 'working', since: now, ...over });
  };
  // A command of the thread: a process with Codex's and OAK's variables in its environment, ready once it says so.
  const procs = [];
  t.after(() => { for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* ended */ } } });
  const run = async (env, script = '') => {
    const p = cp.spawn(process.execPath, ['-e', `${script}; console.log('ready'); setInterval(() => {}, 1e6)`], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'ignore'] });
    procs.push(p);
    await new Promise((resolve, reject) => { p.stdout.once('data', resolve); p.once('exit', () => reject(new Error('it ended'))); });
    return p;
  };
  const ended = (p, ms = 5000) => new Promise((resolve) => {
    if (p.exitCode !== null || p.signalCode !== null) return resolve(p.signalCode ?? p.exitCode);
    const timer = setTimeout(() => resolve(null), ms);
    p.once('exit', (code, signal) => { clearTimeout(timer); resolve(signal ?? code); });
  });

  rec('k1', { session: 'th-k1', codexServer: { socket: codex.socketPath, thread: 'th-k1' } });
  const command = await run({ CODEX_THREAD_ID: 'th-k1', OAK_DELEGATED: 'k1' });
  const stubborn = await run({ CODEX_THREAD_ID: 'th-k1', OAK_DELEGATED: 'k1' }, "process.on('SIGTERM', () => {})");
  const otherAgent = await run({ CODEX_THREAD_ID: 'th-k1', OAK_DELEGATED: 'k9' });
  const otherThread = await run({ CODEX_THREAD_ID: 'th-k9', OAK_DELEGATED: 'k1' });
  assert.deepEqual(core.codexThreadProcesses('th-k1', 'k1').sort(), [command.pid, stubborn.pid].sort());
  await core.closeDelegatedAgent('k1', { socketPath: herdr.socketPath });
  assert.equal(await ended(command), 'SIGTERM');
  assert.equal(await ended(stubborn), 'SIGKILL', 'one that ignores SIGTERM is killed');
  assert.equal(await ended(otherAgent, 300), null, 'another agent\'s process is left');
  assert.equal(await ended(otherThread, 300), null, 'another thread\'s process is left');
  const clean = codex.requests.findIndex((r) => r.method === 'thread/backgroundTerminals/clean');
  assert.deepEqual(codex.requests[clean].params, { threadId: 'th-k1' });
  assert.deepEqual(codex.requests.slice(0, clean).filter((r) => r.method === 'initialize').pop().params.capabilities, { experimentalApi: true },
    'the method is experimental: the connection opts in');
  assert.ok(codex.methods().indexOf('thread/turns/list') < clean, 'after its turn was stopped');
  assert.deepEqual(herdr.calls('tab.close'), [{ tab_id: 't-k1' }]);
  assert.equal(typeof core.readDelegated('k1').closedMs, 'number');

  // A Codex without the method: its processes are stopped all the same.
  const older = await fakeCodexServer(t, { 'thread/backgroundTerminals/clean': () => { throw Object.assign(new Error('unknown method'), { code: -32601 }); } });
  rec('k2', { session: 'th-k2', codexServer: { socket: older.socketPath, thread: 'th-k2' } });
  const k2 = await run({ CODEX_THREAD_ID: 'th-k2', OAK_DELEGATED: 'k2' });
  await core.closeDelegatedAgent('k2', { socketPath: herdr.socketPath });
  assert.equal(older.calls('thread/backgroundTerminals/clean').length, 1);
  assert.equal(await ended(k2), 'SIGTERM');

  // An agent that closes itself: neither its own process nor the shell it runs under is counted; another one is.
  const sibling = await run({ CODEX_THREAD_ID: 'th-k4', OAK_DELEGATED: 'k4' });
  const script = "const c = require(process.argv[1]); console.log(JSON.stringify({ me: process.pid, shell: process.ppid, found: c.codexThreadProcesses('th-k4', 'k4') }))";
  const self = JSON.parse(cp.execFileSync('/bin/sh', ['-c', '"$0" -e "$1" "$2"; true', process.execPath, script, require.resolve('../dist')],
    { env: { PATH: process.env.PATH, CODEX_THREAD_ID: 'th-k4', OAK_DELEGATED: 'k4' }, encoding: 'utf8' }));
  assert.deepEqual(self.found, [sibling.pid]);

  // An embedded agent: its session is the thread, and no server is asked.
  rec('k3', { session: 'th-k3' });
  const k3 = await run({ CODEX_THREAD_ID: 'th-k3', OAK_DELEGATED: 'k3' });
  const asked = codex.requests.length;
  await core.closeDelegatedAgent('k3', { socketPath: herdr.socketPath });
  assert.equal(await ended(k3), 'SIGTERM');
  assert.equal(codex.requests.length, asked);
});

test('codex remote hooks: a hook in the server (no herdr pane in its env) keeps the pane link OAK recorded and still starts the tab sync from it; without such a link nothing starts', (t) => {
  const keys = ['HERDR_PANE_ID', 'HERDR_SOCKET_PATH', 'CODEX_THREAD_ID', 'OAK_TAB', 'OAK_NO_BACKGROUND', 'OAK_DELEGATED'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const spawn = require('../dist/spawn');
  const spawned = [];
  t.mock.method(spawn, 'spawnTool', (file, args) => { spawned.push(args); return Object.assign(new (require('node:events').EventEmitter)(), { unref() {} }); });
  t.mock.method(spawn, 'spawnToolSync', () => { throw new Error('no process may run: the pane check needs HERDR_PANE_ID'); });
  const { setOakCliEntry } = require('../dist/cli-entry');
  setOakCliEntry('/fixture/oak/dist/cli.js');
  t.after(() => setOakCliEntry(undefined));
  const { handleCodexHookPayload } = require('../dist/codex');
  const session = '01fake00-0000-7000-8000-0000000000aa';
  const stored = { paneId: 'w1:p5', socketPath: '/fixture/herdr.sock', at: 1000, reported: true, remote: true };
  fs.mkdirSync(core.storeDir(session), { recursive: true });
  fs.writeFileSync(path.join(core.storeDir(session), 'herdr.json'), JSON.stringify(stored));
  const hook = (id, event, extra = {}) => handleCodexHookPayload({ session_id: id, cwd: os.tmpdir(), hook_event_name: event, model: 'fixture-model', ...extra });
  hook(session, 'SessionStart', { source: 'startup' });
  hook(session, 'UserPromptSubmit', { turn_id: 'turn-1', prompt: 'Port the exporter' });
  assert.deepEqual(spawned, [['/fixture/oak/dist/cli.js', '__tab-sync', session]], 'the tab follows the session, by the link OAK recorded');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(core.storeDir(session), 'herdr.json'), 'utf8')), stored, 'the hook leaves the link as recorded');
  // Control: a session with an embedded link (written by a hook inside a pane) run outside herdr starts nothing.
  const other = '01fake00-0000-7000-8000-0000000000bb';
  fs.mkdirSync(core.storeDir(other), { recursive: true });
  fs.writeFileSync(path.join(core.storeDir(other), 'herdr.json'), JSON.stringify({ ...stored, remote: undefined }));
  hook(other, 'UserPromptSubmit', { turn_id: 'turn-1', prompt: 'x' });
  assert.equal(spawned.length, 1, 'outside herdr, without a remote link, as before');
});

test('codex remote hooks: a session on the shared server opens the session docs pane on its first markdown write, beside the pane OAK linked and on that pane\'s herdr socket; without such a link nothing opens', { skip: POSIX }, (t) => {
  const keys = ['HERDR_PANE_ID', 'HERDR_SOCKET_PATH', 'CODEX_THREAD_ID', 'OAK_TAB', 'OAK_NO_BACKGROUND', 'OAK_DELEGATED'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-remote-docs-'));
  t.after(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } fs.rmSync(work, { recursive: true, force: true }); });
  const spawn = require('../dist/spawn');
  const opened = [];
  t.mock.method(spawn, 'spawnTool', (file, args, options) => {
    if (args[1] === 'docs') opened.push({ args: args.slice(1), socket: options?.env?.HERDR_SOCKET_PATH });
    return Object.assign(new (require('node:events').EventEmitter)(), { unref() {} });
  });
  t.mock.method(spawn, 'spawnToolSync', () => { throw new Error('no process may run: the pane check needs HERDR_PANE_ID'); });
  const { setOakCliEntry } = require('../dist/cli-entry');
  setOakCliEntry('/fixture/oak/dist/cli.js');
  t.after(() => setOakCliEntry(undefined));
  const { handleCodexHookPayload } = require('../dist/codex');
  const link = (id, remote) => {
    fs.mkdirSync(core.storeDir(id), { recursive: true });
    fs.writeFileSync(path.join(core.storeDir(id), 'herdr.json'), JSON.stringify({ paneId: 'w1:p5', socketPath: '/fixture/herdr.sock', at: 1000, reported: true, ...(remote ? { remote: true } : {}) }));
  };
  const patchDoc = (id, name) => {
    const file = path.join(work, name);
    fs.writeFileSync(file, 'before\n');
    const hook = (event) => handleCodexHookPayload({ session_id: id, cwd: work, hook_event_name: event, tool_use_id: `p-${name}`, tool_name: 'apply_patch', turn_id: 'turn',
      tool_input: { command: `*** Begin Patch\n*** Update File: ${file}\n@@\n-before\n+after\n*** End Patch` } });
    hook('PreToolUse');
    fs.writeFileSync(file, 'after\n');
    hook('PostToolUse');
    return file;
  };
  const session = '01fake00-0000-7000-8000-0000000000dd';
  link(session, true);
  const plan = patchDoc(session, 'plan.md');
  assert.deepEqual(opened, [{ args: ['docs', '__open', '--reason', 'capture', '--pane', 'w1:p5', '--session', session, '--file', plan], socket: '/fixture/herdr.sock' }]);
  // Control: a link a hook wrote inside a pane, read by a hook outside herdr, opens nothing, as before.
  const other = '01fake00-0000-7000-8000-0000000000ee';
  link(other, false);
  patchDoc(other, 'notes.md');
  assert.equal(opened.length, 1);
});

test('codex remote resume: the terminal app resumes a Codex session through the shared server, started when none runs, else as before; Claude is unchanged', { skip: POSIX }, async (t) => {
  const f = indexFixture(t, core);
  const codex = await fakeCodexServer(t);
  if (!codex) return;
  const id = '01fake00-0000-7000-8000-0000000000cc';
  f.rollout(id, f.work, [{ type: 'event_msg', timestamp: '2026-10-01T10:00:01Z', payload: { type: 'user_message', message: 'Port the exporter' } }], { source: 'vscode', originator: 'oak_agent' });
  assert.deepEqual(core.nativeSessionCommand(id), { command: 'codex', args: ['--remote', `unix://${codex.socketPath}`, 'resume', id], cwd: f.work, remote: codex.socketPath });
  codex.setDown(true, true);
  assert.deepEqual(core.nativeSessionCommand(id), { command: 'codex', args: ['--remote', `unix://${codex.socketPath}`, 'resume', id], cwd: f.work, remote: codex.socketPath }, 'none ran: started');
  codex.setDown(true);
  assert.deepEqual(core.nativeSessionCommand(id), { command: 'codex', args: ['resume', id], cwd: f.work }, 'none starts: as before');
});

test('codex remote resume: the terminal app records the pane it runs in for a remote resume, and tells herdr the session and how to resume it', { skip: POSIX }, async (t) => {
  indexFixture(t, core);
  // herdr 0.9.5 takes a resume command only once it holds the pane, which it does when its screen detection has seen
  // Codex there (verified live: a report made as the TUI starts was refused with this text).
  let refusals = 2;
  const herdr = await fakeHerdr(t, { 'pane.report_agent_session': () => {
    if (refusals-- > 0) throw Object.assign(new Error('resume_argv requires the reporter to hold the pane; report its state with pane.report_agent first'), { code: 'invalid_request' });
    return { type: 'ok' };
  } });
  if (!herdr) return;
  const id = '01fake00-0000-7000-8000-0000000000dd';
  const waits = [];
  assert.equal(await core.recordCodexRemotePane(id, { paneId: 'w3:p1', socketPath: herdr.socketPath }, ['codex', '--remote', 'unix:///fixture.sock', 'resume', id], {}, async (ms) => { waits.push(ms); }), null);
  assert.deepEqual(waits, [500, 500], 'asked again until herdr held the pane');
  const link = core.readHerdrPaneLink(id);
  assert.deepEqual([link.paneId, link.socketPath, link.remote, link.reported], ['w3:p1', herdr.socketPath, true, true]);
  const report = { pane_id: 'w3:p1', source: 'herdr:codex', agent: 'codex', agent_session_id: id, seq: 'number', session_start_source: 'resume', resume_argv: ['codex', '--remote', 'unix:///fixture.sock', 'resume', id] };
  assert.deepEqual(herdr.calls('pane.report_agent_session').map((r) => ({ ...r, seq: typeof r.seq })), [report, report, report], 'sequenced as a session start: it replaces the session the pane held');
  // Any other refusal is not retried: it is said.
  const other = await fakeHerdr(t, { 'pane.report_agent_session': () => { throw Object.assign(new Error('pane not found'), { code: 'pane_not_found' }); } });
  const said = await core.recordCodexRemotePane(id, { paneId: 'w3:p9', socketPath: other.socketPath }, ['codex'], {}, async () => { throw new Error('no wait expected'); });
  assert.match(said, /pane not found/);
  assert.equal(core.readHerdrPaneLink(id).reported, undefined, 'not reported');
});

test('codex remote: a thread made through the server (session_meta source "vscode") is a root session, not an Auto-review thread', (t) => {
  const f = indexFixture(t, core);
  const id = '01fake00-0000-7000-8000-0000000000ee';
  f.rollout(id, f.work, [{ type: 'event_msg', timestamp: '2026-10-01T10:00:01Z', payload: { type: 'user_message', message: 'Port the exporter' } }], { source: 'vscode', originator: 'oak_agent' });
  const review = '01fake00-0000-7000-8000-0000000000ef';
  f.rollout(review, f.work, [{ type: 'event_msg', timestamp: '2026-10-01T10:00:01Z', payload: { type: 'user_message', message: 'Assess the request' } }], { source: { subagent: { other: 'guardian' } } });
  const sources = core.codexSessionSources();
  assert.equal(sources.find((s) => s.id === id)?.review, false);
  assert.equal(sources.find((s) => s.id === review)?.review, true, 'control: an Auto-review thread is told apart');
  if (!core.indexRuntime().ok) return;
  const ix = core.useIndex({ budgetMs: Infinity, inlineBytes: Infinity });
  try {
    const row = ix.db.prepare('SELECT parent_session, review FROM sessions WHERE session_id = ?').get(id);
    assert.deepEqual({ ...row }, { parent_session: '', review: 0 }, 'indexed as a root session');
  } finally { ix.close(); }
});

// Only the daemon listening on the configured socket is ours. Never print the values from its environment.
test('codex doctor: Linux warns about a shared server pane identity, and says when its environment is unreadable', () => {
  let environ = 'PATH=/fixture/bin\0HERDR_PANE_ID=private-pane-value\0SECRET=private-secret\0';
  const read = [];
  const options = { platform: 'linux', socket: '/fixture/control.sock', listPids: () => [11, 22, 33],
    readCmdline: pid => pid === 11 ? '/bin/codex\0app-server\0--listen\0unix:///other/control.sock\0'
      : pid === 22 ? '/bin/sh\0-c\0codex app-server --listen unix:///fixture/control.sock\0'
      : '/bin/codex\0app-server\0--listen\0unix:///fixture/control.sock\0',
    readEnviron: pid => { read.push(pid); return environ; } };
  const warning = core.diagnoseCodexServer(options);
  assert.equal(warning.id, 'codex-server-env'); assert.equal(warning.level, 'warn');
  assert.match(warning.detail, /HERDR_PANE_ID.*remote sessions/);
  assert.match(warning.fix, /active sessions.*outside herdr/);
  assert.doesNotMatch(JSON.stringify(warning), /private-pane-value|private-secret/);
  assert.deepEqual(read, [33]);
  environ = 'PATH=/fixture/bin\0';
  assert.equal(core.diagnoseCodexServer(options).level, 'ok');
  for (const missing of [null, '']) {
    environ = missing;
    const unknown = core.diagnoseCodexServer(options);
    assert.equal(unknown.level, 'warn'); assert.match(unknown.detail, /not inspected.*could not be read/);
  }
  assert.match(core.diagnoseCodexServer({ ...options, listPids: () => [] }).detail, /could not be identified/);
  assert.match(core.diagnoseCodexServer({ ...options, listPids: () => { throw Error('denied'); } }).detail, /not inspected/);
  assert.equal(core.diagnoseCodexServer({ socket: null, listPids: () => assert.fail('no server to inspect') }).level, 'ok');
});

test('codex doctor: finds the server Codex\'s daemon starts on its default socket with a bare unix:// listen', () => {
  // As `codex app-server daemon` starts it: `--listen unix://` names the default socket under CODEX_HOME.
  const socket = '/fixture/codex/app-server-control/app-server-control.sock';
  const daemon = '/fixture/codex/packages/app-server-daemon/current/bin/codex\0app-server\0daemon\0pid-update-loop\0';
  const server = '/fixture/codex/packages/app-server-daemon/current/bin/codex\0app-server\0--remote-control\0--listen\0unix://\0--managed-daemon\0';
  const linux = { platform: 'linux', socket, defaultSocket: socket, listPids: () => [4, 5],
    readCmdline: pid => pid === 4 ? daemon : server, readEnviron: () => 'PATH=/fixture/bin\0HERDR_PANE_ID=private-pane\0' };
  const found = core.diagnoseCodexServer(linux);
  assert.equal(found.level, 'warn'); assert.match(found.detail, /pid 5\) carries HERDR_PANE_ID/);
  assert.equal(core.diagnoseCodexServer({ ...linux, readEnviron: () => 'PATH=/fixture/bin\0' }).level, 'ok');
  // A bare listen is some other home's default socket when ours is not the default.
  assert.match(core.diagnoseCodexServer({ ...linux, defaultSocket: '/elsewhere/app-server-control.sock' }).detail, /could not be identified/);
  const mac = { platform: 'darwin', socket, defaultSocket: socket, run: (file, args) => args[0] === '-axo'
    ? { status: 0, stdout: '  4 /fixture/codex/bin/codex app-server daemon pid-update-loop\n  5 /fixture/codex/bin/codex app-server --remote-control --listen unix:// --managed-daemon\n' }
    : { status: 0, stdout: '/fixture/codex/bin/codex app-server PATH=/fixture/bin' } };
  assert.match(core.diagnoseCodexServer(mac).detail, /pid 5\) carries no HERDR_PANE_ID/);
});

test('codex doctor: macOS reads the matching server with ps and reports hidden or unavailable environments', () => {
  const calls = [];
  let environ = { status: 0, stdout: '/opt/bin/codex app-server PATH=/fixture/bin HERDR_PANE_ID=private-pane' };
  const options = { platform: 'darwin', socket: '/fixture home/control.sock', run: (file, args) => {
    calls.push([file, ...args]);
    return args[0] === '-axo' ? { status: 0, stdout: '  11 /bin/codex app-server --listen unix:///other/control.sock\n  22 /opt/bin/codex app-server --listen=unix:///fixture home/control.sock\n' } : environ;
  } };
  const warning = core.diagnoseCodexServer(options);
  assert.equal(warning.level, 'warn'); assert.match(warning.detail, /HERDR_PANE_ID/);
  assert.doesNotMatch(JSON.stringify(warning), /private-pane/);
  assert.deepEqual(calls, [['ps', '-axo', 'pid=,command='], ['ps', '-Eo', 'command=', '-p', '22']]);
  environ = { status: 0, stdout: '/opt/bin/codex app-server PATH=/fixture/bin' };
  assert.equal(core.diagnoseCodexServer(options).level, 'ok');
  for (const hidden of [{ status: 0, stdout: '/opt/bin/codex app-server' }, { status: 1, stdout: '' }]) {
    environ = hidden;
    assert.match(core.diagnoseCodexServer(options).detail, /not inspected.*could not be read/);
  }
  assert.match(core.diagnoseCodexServer({ ...options, run: () => ({ status: 1, stdout: '' }) }).detail, /not inspected.*ps/);
  assert.match(core.diagnoseCodexServer({ platform: 'freebsd', socket: '/fixture/sock' }).detail, /not supported/);
  assert.match(core.diagnoseCodexServer({ platform: 'win32' }).detail, /not applicable.*not inspected/);
});

test('codex doctor: reads the real Linux environment of a synthetic shared-server process', { skip: process.platform !== 'linux', timeout: 10000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-codex-env-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'app-server'), "process.stdout.write('ready'); setInterval(() => {}, 1000);\n");
  for (const leaked of [true, false]) {
    const env = { ...process.env };
    delete env.HERDR_PANE_ID;
    if (leaked) env.HERDR_PANE_ID = 'synthetic-pane';
    const child = cp.spawn(process.execPath, ['app-server', '--listen', 'unix:///fixture/control.sock'], {
      argv0: '/fixture/codex', cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const closed = require('node:events').once(child, 'close');
    t.after(() => { if (child.exitCode === null) child.kill(); });
    await require('node:events').once(child.stdout, 'data');
    try {
      const row = core.diagnoseCodexServer({ socket: '/fixture/control.sock', listPids: () => [child.pid] });
      assert.equal(row.level, leaked ? 'warn' : 'ok', row.detail);
      assert.match(row.detail, /HERDR_PANE_ID/);
      assert.doesNotMatch(JSON.stringify(row), /synthetic-pane/);
    } finally { child.kill(); await closed; }
  }
});
