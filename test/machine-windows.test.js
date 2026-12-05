/* A saved Windows machine whose SSH login shell is cmd.exe, Windows OpenSSH's default: `oak machine add`, the
 * `--machine` verbs, the usage reads, sync and `oak update` reach its OAK through the Node bootstrap
 * (core machine-shell.ts). The fake ssh (fixtures/machine-exec-stub.sh with fixtures/cmd-login.sh) answers each command
 * as cmd.exe does; its OAK is npm's global install under %APPDATA%\npm, which runs this build, or with a `fake-oak`
 * file in its home a stand-in that logs its argv and echoes what it was given. No network. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const { decodeRemoteCommand } = require('./fixtures/remote-command.cjs');

const root = path.resolve(__dirname, '..');
const cli = path.join(root, 'packages/cli/dist/index.js');
const core = require(path.join(root, 'packages/core/dist'));
const pin = JSON.parse(fs.readFileSync(path.join(root, 'herdr.lock'))).version;
const POSIX = { skip: process.platform === 'win32' && 'POSIX fake ssh; the Windows host is emulated on Linux and macOS' };
const HOSTILE = ['a b', 'q"uote', "sq'uote", 'amp&er|pipe<gt>', 'pct%PATH%x', 'caret^x', 'bang!x', '', 'é😀中文', 'trail\\', 'back\\"slash', 'nl1\nnl2', '$HOME`tick', '(paren);semi,comma'];
const TARGET = 'builder@build-box.example';

const FAKE_OAK = `const fs = require('fs'), os = require('os'), path = require('path'), crypto = require('crypto');
const home = os.homedir(), argv = process.argv.slice(2);
const read = (name, fallback) => { try { return fs.readFileSync(path.join(home, name), 'utf8'); } catch { return fallback; } };
if (!fs.existsSync(path.join(home, 'fake-oak'))) require(${JSON.stringify(cli)});
else {
  fs.appendFileSync(path.join(home, 'oak-calls'), JSON.stringify(argv) + '\\n');
  if (argv[0] === '--version') process.stdout.write('oak 9.9.9\\n');
  else if (argv[0] === '__review-protocol') process.stdout.write(read('review-level', '2'));
  else if (argv[0] === '__update-protocol') process.stdout.write(read('update-level', '2'));
  else if (argv[0] === 'init') {}
  else if (argv[0] === 'update') process.stdout.write(argv.includes('--json') ? JSON.stringify({ upToDate: true, target: '9.9.9', surfaces: [], components: [] }) : 'updating\\n');
  else if (argv[0] === '__sync-key') process.stdout.write(JSON.stringify({ syncKey: 1, key: null }));
  else {
    const stdin = argv[0] === 'locate' || argv.includes('--stdin') ? fs.readFileSync(0) : Buffer.alloc(0);
    process.stdout.write(JSON.stringify({ argv, env: { OAK_FORWARDED: process.env.OAK_FORWARDED ?? null, OAK_FORWARDED_MACHINE: process.env.OAK_FORWARDED_MACHINE ?? null, CLAUDE_OBSERVATORY_NO_UPDATE_CHECK: process.env.CLAUDE_OBSERVATORY_NO_UPDATE_CHECK ?? null },
      stdin: { len: stdin.length, sha: crypto.createHash('sha256').update(stdin).digest('hex') } }));
    const exit = argv.find((a) => a.startsWith('--exit='));
    process.exit(exit ? Number(exit.slice('--exit='.length)) : 0);
  }
}
`;

function windows(t, { record = true, fake = true, oak = true } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-win-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  const stub = fs.readFileSync(path.join(__dirname, 'fixtures/machine-exec-stub.sh'));
  for (const name of ['ssh', 'herdr']) fs.writeFileSync(path.join(bin, name), stub, { mode: 0o755 });
  const remote = path.join(home, 'remote-home');
  const npm = path.join(remote, 'AppData', 'Roaming', 'npm');
  fs.mkdirSync(npm, { recursive: true });
  if (oak) {
    const pkg = path.join(npm, 'node_modules', 'oak-observatory');
    fs.mkdirSync(path.join(pkg, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: 'oak-observatory', bin: { oak: 'dist/index.js' } }));
    fs.writeFileSync(path.join(pkg, 'dist', 'index.js'), FAKE_OAK);
    fs.writeFileSync(path.join(npm, 'oak.cmd'), '@ECHO off\r\n');
  }
  if (fake) fs.writeFileSync(path.join(remote, 'fake-oak'), '');
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, 'claude'), CODEX_HOME: path.join(home, 'codex'),
    XDG_CONFIG_HOME: path.join(home, 'config'), PATH: bin + path.delimiter + process.env.PATH, FAKE_REMOTE_HOME: remote,
    MACHINE_EXEC_LOG: path.join(home, 'machine-exec.log'), CMD_LOGIN: path.join(__dirname, 'fixtures/cmd-login.sh'),
    NODE_DIR: path.dirname(process.execPath), PROBE_LOG: path.join(home, 'probes') };
  delete env.HERDR_PANE_ID;
  const run = (args, { input, extra = {} } = {}) => {
    const r = cp.spawnSync(process.execPath, [cli, ...args], { cwd: home, env: { ...env, ...extra }, encoding: 'utf8', timeout: 60000, input, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    assert.equal(r.error, undefined);
    return r;
  };
  const inStore = (code) => cp.execFileSync(process.execPath, ['-e', `const core = require(${JSON.stringify(path.join(root, 'packages/core/dist'))}); ${code}`], { env, encoding: 'utf8' });
  if (record) inStore(`core.recordMachinePlatform(${JSON.stringify(TARGET)}, 'windows')`);
  const platform = (target = TARGET) => inStore(`process.stdout.write(core.machinePlatform(${JSON.stringify(target)}))`);
  const sshCalls = () => {
    const log = fs.existsSync(env.MACHINE_EXEC_LOG) ? fs.readFileSync(env.MACHINE_EXEC_LOG, 'utf8') : '';
    return log.split(/^ssh\n/m).slice(1).map((s) => s.slice(0, s.indexOf('\n.\n')).split('\n').map(decodeRemoteCommand)).filter((a) => a[0] !== '-G');
  };
  const sent = () => sshCalls().map((a) => a.at(-1));
  const oakCalls = () => (fs.existsSync(path.join(remote, 'oak-calls')) ? fs.readFileSync(path.join(remote, 'oak-calls'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
  const probes = () => (fs.existsSync(env.PROBE_LOG) ? fs.readFileSync(env.PROBE_LOG, 'utf8').trim().split('\n').length : 0);
  return { home, remote, npm, env, run, platform, sshCalls, sent, oakCalls, probes, inStore };
}
const BOOT = core.windowsOakCommand();
const PROBE = core.windowsProbeCommand();

test('machine windows: add on a cmd.exe login saves the machine, records it, and initializes OAK through the bootstrap', POSIX, t => {
  const w = windows(t, { record: false });
  const r = w.run(['machine', 'add', 'win', TARGET], { extra: { MACHINE_EXEC_MACHINES: '[]', FAKE_WIN_HERDR: `herdr ${pin}` } });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, new RegExp(`${TARGET} is a Windows host \\(AMD64\\)`));
  assert.ok(r.stdout.includes(`${TARGET} already runs herdr ${pin}`), r.stdout);
  assert.match(r.stdout, /machine win → /);
  assert.match(r.stdout, /oak on builder@build-box\.example \(oak 9\.9\.9\) \+ capture hooks/);
  assert.deepEqual(w.oakCalls(), [['init', '--no-codex'], ['init', '--codex'], ['--version']]);
  assert.equal(w.platform(), 'windows');
  // The uname probe (refused by cmd), the PowerShell probe, then only the bootstrap: no scp, no POSIX script, no rc edit.
  assert.deepEqual(w.sent(), ['sh -s', PROBE, BOOT, BOOT, BOOT]);
  assert.ok(w.sshCalls()[1].includes('-n'), 'the probe reads no stdin');
  assert.match(fs.readFileSync(w.env.MACHINE_EXEC_LOG, 'utf8'), /^herdr machine add builder@build-box\.example --label win$/m);
  assert.ok(!fs.existsSync(path.join(w.remote, '.local')), 'nothing copied');
});

test('machine windows: add names a missing Node, OAK or herdr on the Windows host, and installs nothing there', POSIX, t => {
  const noNode = windows(t, { record: false });
  let r = noNode.run(['machine', 'add', 'win', TARGET], { extra: { MACHINE_EXEC_MACHINES: '[]', FAKE_WIN_HERDR: `herdr ${pin}`, FAKE_WIN_NODE: '' } });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /oak not installed on builder@build-box\.example: needs Node\.js 24 or newer on its SSH login PATH \(found none\)/);
  assert.deepEqual(noNode.oakCalls(), []);
  assert.deepEqual(noNode.sent(), ['sh -s', PROBE]);

  const noOak = windows(t, { record: false, oak: false });
  r = noOak.run(['machine', 'add', 'win', TARGET], { extra: { MACHINE_EXEC_MACHINES: '[]', FAKE_WIN_HERDR: `herdr ${pin}` } });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /oak not installed on builder@build-box\.example: install OAK there with install\.ps1.*then re-run `oak machine add <label> builder@build-box\.example`/);
  assert.deepEqual(noOak.sent(), ['sh -s', PROBE, BOOT]);

  for (const herdr of ['', 'herdr 0.0.1']) {
    const old = windows(t, { record: false });
    r = old.run(['machine', 'add', 'win', TARGET], { extra: { MACHINE_EXEC_MACHINES: '[]', FAKE_WIN_HERDR: herdr } });
    assert.equal(r.status, 1, r.stderr + r.stdout);
    assert.ok(r.stderr.includes(`install herdr ${pin} or newer on ${TARGET} using the Windows installer`), r.stderr);
    assert.doesNotMatch(fs.readFileSync(old.env.MACHINE_EXEC_LOG, 'utf8'), /herdr machine add/);
  }
});

test('machine windows: add asks for oak doctor --fix on a host whose herdr is off its PATH, before herdr connects (2026-12-05)', POSIX, t => {
  // herdr looks for herdr.exe on a Windows host on PATH (or as a running server) only, and its ssh connection keeps the
  // environment it logged in with: a save tried first failed again after the host's PATH was fixed.
  const off = windows(t, { record: false });
  let r = off.run(['machine', 'add', 'win', TARGET], { extra: { MACHINE_EXEC_MACHINES: '[]', FAKE_WIN_HERDR: `herdr ${pin}`, FAKE_WIN_HERDR_ON_PATH: '0' } });
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.ok(r.stderr.includes(`herdr on ${TARGET} is not on its PATH, where herdr looks for it when it saves the machine — run \`oak doctor --fix\` on ${TARGET}, which adds herdr's folder to the user PATH, then re-run \`oak machine add win ${TARGET}\``), r.stderr);
  assert.doesNotMatch(fs.readFileSync(off.env.MACHINE_EXEC_LOG, 'utf8'), /herdr machine add/, 'herdr never connects');
  assert.deepEqual(off.oakCalls(), []);
  assert.equal(off.platform(), 'posix', 'nothing recorded');

  // Already saved: herdr keeps the path it found then, so a re-run goes on.
  const saved = windows(t, { record: false });
  r = saved.run(['machine', 'add', 'build-box', TARGET], { extra: { FAKE_WIN_HERDR: `herdr ${pin}`, FAKE_WIN_HERDR_ON_PATH: '0' } });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /machine build-box → builder@build-box\.example already saved in herdr/);

  // On PATH, herdr's own failure is passed on without saying OAK installed anything there.
  const on = windows(t, { record: false });
  r = on.run(['machine', 'add', 'win', TARGET], { extra: { MACHINE_EXEC_MACHINES: '[]', FAKE_WIN_HERDR: `herdr ${pin}`, HERDR_ADD_FAIL: 'error: machine was not saved' } });
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.match(r.stderr, /error: machine was not saved/);
  assert.ok(r.stderr.includes('`herdr machine add` failed (exit 1) — re-run once the reason above is fixed'), r.stderr);
  assert.doesNotMatch(r.stderr, /not on its PATH|the remote binary is installed/);
});

test('machine windows: a --machine verb answers byte for byte, with hostile arguments, its environment and exit status', POSIX, t => {
  const w = windows(t);
  const r = w.run(['keep', ...HOSTILE, '--machine', 'build-box']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.deepEqual(JSON.parse(r.stdout), { argv: ['keep', ...HOSTILE], env: { OAK_FORWARDED: '1', OAK_FORWARDED_MACHINE: 'build-box', CLAUDE_OBSERVATORY_NO_UPDATE_CHECK: '1' },
    stdin: { len: 0, sha: crypto.createHash('sha256').update('').digest('hex') } });
  assert.deepEqual(w.sent(), [BOOT]);
  for (const code of [1, 42, 255]) {
    const e = w.run(['keep', `--exit=${code}`, '--machine', 'build-box']);
    assert.equal(e.status, code, e.stderr);
    assert.doesNotMatch(e.stderr, /not reachable|OAK_EXIT_/);
  }
  assert.equal(w.probes(), 0, 'a recorded host is never probed');
});

test('machine windows: ignore --stdin and locate carry stdin after the request; the review gate refuses an older OAK', POSIX, t => {
  const w = windows(t);
  const bytes = Buffer.concat([Buffer.from('a.txt\r\nb c.txt\n\u0000'), crypto.randomBytes(256 * 1024)]);
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  for (const args of [['ignore', '--stdin', '--dry-run'], ['locate', '--session', 'abc']]) {
    const r = w.run([...args, '--machine', 'build-box'], { input: bytes });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).stdin, { len: bytes.length, sha }, args[0]);
  }
  assert.deepEqual(w.oakCalls().map((a) => a[0]), ['__review-protocol', 'ignore', 'locate']);
  fs.writeFileSync(path.join(w.remote, 'review-level'), '1');
  const old = w.run(['ignore', '--stdin', '--dry-run', '--machine', 'build-box'], { input: 'a\n' });
  assert.equal(old.status, 78);
  assert.match(old.stderr, /update OAK on build-box — this build does not support the requested review protocol/);
});

test('machine windows: no OAK on the Windows host is named, not taken for an unreachable one', POSIX, t => {
  const w = windows(t, { oak: false });
  const r = w.run(['sessions', '--json', '--root', '/x', '--machine', 'build-box']);
  assert.equal(r.status, 127);
  assert.match(r.stderr, /OAK is not installed on build-box/);
});

test('machine windows: a host saved with no record heals once: one probe, a retry through the bootstrap, then the record', POSIX, t => {
  const w = windows(t, { record: false });
  assert.equal(w.platform(), 'posix');
  const r = w.run(['keep', 'a b', '--machine', 'build-box']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).argv, ['keep', 'a b']);
  assert.equal(w.sent().length, 3);
  assert.match(w.sent()[0], /OAK_FORWARDED=1/, 'the POSIX command first');
  assert.deepEqual(w.sent().slice(1), [PROBE, BOOT]);
  assert.equal(w.platform(), 'windows');
  const again = w.run(['keep', '--machine', 'build-box']);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(w.sent().slice(3), [BOOT], 'recorded: straight to the bootstrap');
  assert.equal(w.probes(), 1);
});

test('machine windows: a POSIX host that ssh cannot reach is not probed', POSIX, t => {
  const w = windows(t, { record: false });
  const r = w.run(['keep', '--machine', 'build-box'], { extra: { SSH_FAKE_EXIT: '255', SSH_FAKE_STDERR: 'ssh: connect to host build-box.example port 22: Connection refused' } });
  assert.equal(r.status, 255);
  assert.match(r.stderr, /build-box is not reachable over ssh \(builder@build-box\.example\): ssh: connect to host/);
  assert.equal(w.sent().length, 1);
  assert.equal(w.platform(), 'posix');
});

test('machine windows: add to a host ssh cannot reach fails at once, without the Windows probe', POSIX, t => {
  const w = windows(t, { record: false });
  const r = w.run(['machine', 'add', 'win', TARGET], { extra: { MACHINE_EXEC_MACHINES: '[]', SSH_FAKE_EXIT: '255', SSH_FAKE_STDERR: 'ssh: connect to host build-box.example port 22: Connection refused' } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /could not reach builder@build-box\.example: ssh: connect to host/);
  assert.deepEqual(w.sent(), ['sh -s'], 'one ssh: the probe would meet the same failure');
  assert.equal(w.platform(), 'posix');
});

test('machine windows: the usage read heals the record, and sync plan and sync key reach the Windows host', POSIX, t => {
  const w = windows(t, { record: false, fake: false });
  // The usage read finds the host, records it, and answers with this build's brief.
  const pulled = w.run(['usage', '--pull-machines']);
  assert.equal(pulled.status, 0, pulled.stderr);
  const cache = JSON.parse(fs.readFileSync(path.join(w.env.CLAUDE_CONFIG_DIR, 'claude-observatory', 'remote-cache', 'machine-usage.json'), 'utf8'));
  assert.deepEqual(cache.outcomes.map((o) => [o.label, o.status]), [['build-box', 'ok']]);
  assert.equal(w.platform(), 'windows');
  assert.deepEqual(w.sent().slice(1), [PROBE, BOOT]);

  const plan = w.run(['sync', 'plan', '--json']);
  assert.equal(plan.status, 0, plan.stderr);
  const row = JSON.parse(plan.stdout).machines.find((m) => m.label === 'build-box');
  assert.ok(row && !['unreachable', 'no-oak', 'old-oak', 'failed', 'timeout'].includes(row.status), JSON.stringify(row));

  fs.writeFileSync(path.join(w.remote, 'fake-oak'), '');
  const key = w.run(['sync', 'key', '--from', 'build-box']);
  assert.equal(key.status, 1);
  assert.match(key.stderr, /build-box has no backup key either/);
  assert.deepEqual(w.sent().slice(3), [BOOT, BOOT], 'recorded: every later call through the bootstrap');
  assert.equal(w.probes(), 1);
});

test('machine windows: with no record, sync plan and sync key --from each find the Windows host and ask again', POSIX, t => {
  const w = windows(t, { record: false, fake: false });
  const plan = w.run(['sync', 'plan', '--json']);
  assert.equal(plan.status, 0, plan.stderr);
  const row = JSON.parse(plan.stdout).machines.find((m) => m.label === 'build-box');
  assert.ok(row && !['unreachable', 'no-oak', 'old-oak', 'failed', 'timeout'].includes(row.status), JSON.stringify(row));
  assert.deepEqual(w.sent().slice(1), [PROBE, BOOT]);
  assert.equal(w.platform(), 'windows');

  const k = windows(t, { record: false });
  const key = k.run(['sync', 'key', '--from', 'build-box']);
  assert.equal(key.status, 1);
  assert.match(key.stderr, /build-box has no backup key either/);
  assert.deepEqual(k.sent().slice(1), [PROBE, BOOT]);
  assert.deepEqual(k.oakCalls().map((a) => a[0]), ['__sync-key'], 'asked once, through the bootstrap');
  assert.equal(k.platform(), 'windows');
});

test('machine windows: update --check reads the Windows host\'s plan and its protocol level, found with no record', POSIX, async t => {
  const w = windows(t, { record: false });
  const target = JSON.parse(cp.execFileSync(process.execPath, [cli, 'version', '--json'], { env: w.env, encoding: 'utf8' })).current;
  const srv = require('node:http').createServer((req, res) => {
    if (!req.url.startsWith('/releases')) { res.statusCode = 404; return res.end(); }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify([{ tag_name: `v${target}`, prerelease: false, assets: [] }]));
  });
  t.after(() => srv.close());
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  fs.mkdirSync(path.join(w.home, 'tmp'));
  const extra = { CLAUDE_OBSERVATORY_RELEASES_API: `http://127.0.0.1:${srv.address().port}`, CLAUDE_OBSERVATORY_NO_UPDATE_CHECK: '1',
    npm_config_prefix: path.join(w.home, 'npm-prefix'), APPDATA: path.join(w.home, 'AppData'), TMPDIR: path.join(w.home, 'tmp') };
  const check = async () => {
    const child = cp.spawn(process.execPath, [cli, 'update', '--check', '--json'], { cwd: w.home, env: { ...w.env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    await new Promise((r) => child.on('close', r));
    try { return JSON.parse(out).machines; } catch { assert.fail(`not JSON: ${out}${err}`); }
  };
  assert.deepEqual((await check()).map((m) => [m.label, m.state]), [['build-box', 'current']]);
  fs.writeFileSync(path.join(w.remote, 'update-level'), '0');
  assert.deepEqual((await check()).map((m) => [m.label, m.state]), [['build-box', 'old-oak']]);
  assert.match(w.sent()[0], /oak update --here --json/, 'the POSIX command first');
  assert.deepEqual(w.sent().slice(1), [PROBE, BOOT, BOOT]);
  assert.equal(w.probes(), 1);
  assert.deepEqual(w.oakCalls().filter((a) => a[0] === 'update'), [['update', '--here', '--json']]);
});
