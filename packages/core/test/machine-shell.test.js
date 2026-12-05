/* The Windows transport to a saved machine (machine-shell.ts): the Node bootstrap OAK's ssh runs on a Windows host,
 * its request line, the PowerShell probe that finds such a host, and the per-target platform record.
 *
 * The bootstrap is one command string that a cmd.exe or PowerShell login runs unchanged, and so does sh: these tests
 * run it with `sh -c` against a fake npm prefix (`oak.cmd` beside `node_modules/oak-observatory`), whose entry reports
 * the argv, environment and stdin it was given. Requires the built dist (npm test builds first). */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const C = require('../dist');

const POSIX = { skip: process.platform === 'win32' && 'the bootstrap is run here with sh -c' };
const HOSTILE = ['a b', 'q"uote', "sq'uote", 'amp&er|pipe<gt>', 'pct%PATH%x', 'caret^x', 'bang!x', '', 'é😀中文', 'trail\\', 'back\\"slash', 'nl1\nnl2', '$HOME`tick', '(paren);semi,comma'];
const MARKER = 'OAK_EXIT_00112233445566778899aabb:';

// The fake OAK: `exit <n>` exits n; `say <out> <err> <n>` prints and exits; a protocol verb prints the level its
// environment names; anything else prints its argv, two environment variables and what stdin held, as JSON.
const ENTRY = `const fs = require('fs'), crypto = require('crypto');
const argv = process.argv.slice(2);
if (argv[0] === '__review-protocol') { process.stdout.write(process.env.FAKE_REVIEW_LEVEL ?? '2'); process.exit(0); }
if (argv[0] === '__conversation-protocol') { process.stdout.write(process.env.FAKE_CONVERSATION ?? '1'); process.exit(0); }
if (argv[0] === '__update-protocol') { process.stdout.write(process.env.FAKE_UPDATE_LEVEL ?? '2'); process.exit(0); }
if (argv[0] === 'exit') process.exit(Number(argv[1]));
if (argv[0] === 'say') { process.stdout.write(argv[1]); process.stderr.write(argv[2]); process.exit(Number(argv[3])); }
const stdin = fs.readFileSync(0);
process.stdout.write(JSON.stringify({ argv, env: { OAK_FORWARDED: process.env.OAK_FORWARDED ?? null, OAK_FORWARDED_MACHINE: process.env.OAK_FORWARDED_MACHINE ?? null },
  stdin: { len: stdin.length, sha: crypto.createHash('sha256').update(stdin).digest('hex') } }));
`;

function prefix(t, { oak = true, link = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-winboot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const npm = path.join(dir, 'npm');
  fs.mkdirSync(npm);
  if (oak) {
    const real = link ? path.join(dir, 'checkout', 'packages', 'cli') : path.join(npm, 'node_modules', 'oak-observatory');
    fs.mkdirSync(path.join(real, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(real, 'package.json'), JSON.stringify({ name: 'oak-observatory', bin: { oak: 'dist/index.js' } }));
    fs.writeFileSync(path.join(real, 'dist', 'index.js'), ENTRY);
    if (link) {
      fs.mkdirSync(path.join(dir, 'checkout', '.git'));
      fs.mkdirSync(path.join(npm, 'node_modules'));
      fs.symlinkSync(real, path.join(npm, 'node_modules', 'oak-observatory'));
    }
    fs.writeFileSync(path.join(npm, 'oak.cmd'), '@echo off\r\n');
  }
  return { dir, npm };
}

// What ssh hands a login: the command string, run by the login shell, with the request line and then the caller's
// own bytes on stdin.
function boot(npm, request, { input = Buffer.alloc(0), env = {} } = {}) {
  const r = cp.spawnSync('/bin/sh', ['-c', C.windowsOakCommand()], {
    input: Buffer.concat([Buffer.from(C.windowsOakRequest(request)), input]),
    env: { PATH: `${npm}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin:/bin`, HOME: path.dirname(npm), ...env },
    maxBuffer: 64 * 1024 * 1024,
  });
  return { status: r.status, stdout: r.stdout.toString('utf8'), stderr: r.stderr.toString('utf8') };
}

test('machine shell: the bootstrap command is one constant string under cmd.exe\'s length limit', () => {
  const command = C.windowsOakCommand();
  assert.equal(command, C.windowsOakCommand());
  assert.match(command, /^node -e "eval\(Buffer\.from\('[A-Za-z0-9+/=]+','base64'\)\.toString\(\)\)"$/);
  assert.ok(command.length < 8191, `${command.length} characters`);
});

test('machine shell: the bootstrap passes hostile arguments, the environment, stdin and the exit status, then its receipt', POSIX, t => {
  const { npm } = prefix(t);
  const bytes = Buffer.concat([Buffer.from([0, 13, 10, 26, 255]), crypto.randomBytes(1024 * 1024)]);
  const r = boot(npm, { marker: MARKER, env: { OAK_FORWARDED: '1', OAK_FORWARDED_MACHINE: "box's" }, steps: [{ argv: ['search', ...HOSTILE] }] }, { input: bytes });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, `\n${MARKER}0\n`);
  const got = JSON.parse(r.stdout);
  assert.deepEqual(got.argv, ['search', ...HOSTILE]);
  assert.deepEqual(got.env, { OAK_FORWARDED: '1', OAK_FORWARDED_MACHINE: "box's" });
  assert.deepEqual(got.stdin, { len: bytes.length, sha: crypto.createHash('sha256').update(bytes).digest('hex') });
  for (const code of [0, 1, 42, 78, 127]) {
    const e = boot(npm, { marker: MARKER, steps: [{ argv: ['exit', String(code)] }] });
    assert.equal(e.status, code);
    assert.equal(e.stderr, `\n${MARKER}${code}\n`);
  }
  // Without a marker (the usage and sync reads, which parse no receipt), nothing is added.
  const quiet = boot(npm, { steps: [{ argv: ['say', 'out', 'err', '3'] }] });
  assert.deepEqual(quiet, { status: 3, stdout: 'out', stderr: 'err' });
});

test('machine shell: no OAK there is the missing receipt and 127', POSIX, t => {
  const { npm } = prefix(t, { oak: false });
  const r = boot(npm, { marker: MARKER, steps: [{ argv: ['--version'] }] });
  assert.equal(r.status, 127);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, `\n${MARKER}missing\n`);
});

test('machine shell: a protocol gate refuses an older OAK with 78 and its message', POSIX, t => {
  const { npm } = prefix(t);
  const need = { argv: ['__review-protocol', '--level'], min: 2, msg: 'oak: update OAK on box' };
  const old = boot(npm, { marker: MARKER, need, steps: [{ argv: ['ignore', '--dry-run'] }] }, { env: { FAKE_REVIEW_LEVEL: '1' } });
  assert.deepEqual(old, { status: 78, stdout: '', stderr: 'oak: update OAK on box\n' });
  const junk = boot(npm, { marker: MARKER, need, steps: [{ argv: ['x'] }] }, { env: { FAKE_REVIEW_LEVEL: 'Legacy OAK' } });
  assert.equal(junk.status, 78);
  assert.equal(boot(npm, { marker: MARKER, need, steps: [{ argv: ['exit', '0'] }] }).status, 0);
  const conversation = { argv: ['__conversation-protocol'], min: 1, exact: true, msg: 'no conversation' };
  assert.equal(boot(npm, { marker: MARKER, need: conversation, steps: [{ argv: ['exit', '0'] }] }, { env: { FAKE_CONVERSATION: '2' } }).status, 78);
  assert.equal(boot(npm, { marker: MARKER, need: conversation, steps: [{ argv: ['exit', '0'] }] }).status, 0);
});

test('machine shell: an update runs its steps, keeps the first status and sends the first output to stderr', POSIX, t => {
  const { npm } = prefix(t);
  const steps = [{ argv: ['say', 'LOG', 'warn ', '5'], toStderr: true }, { argv: ['say', '{"plan":1}', '', '0'] }];
  const r = boot(npm, { marker: MARKER, update: true, steps });
  assert.equal(r.status, 5);
  assert.equal(r.stdout, '{"plan":1}');
  assert.equal(r.stderr, `LOGwarn \n${MARKER}5\n`);
  assert.deepEqual(boot(npm, { marker: MARKER, update: true, steps }, { env: { FAKE_UPDATE_LEVEL: '0' } }),
    { status: 78, stdout: '', stderr: `\n${MARKER}old\n` });
  // Before level 2, an OAK linked to a checkout is named and left alone; at level 2 it runs.
  const linked = prefix(t, { link: true });
  const l = boot(linked.npm, { marker: MARKER, update: true, steps }, { env: { FAKE_UPDATE_LEVEL: '1' } });
  assert.deepEqual(l, { status: 78, stdout: '', stderr: `\n${MARKER}linked ${fs.realpathSync(path.join(linked.dir, 'checkout'))}\n` });
  assert.equal(boot(linked.npm, { marker: MARKER, update: true, steps }).status, 5);
});

test('machine shell: the probe is herdr\'s PowerShell form and its answer is read after the marker alone', () => {
  const m = /^powershell\.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(C.windowsProbeCommand());
  assert.ok(m, C.windowsProbeCommand());
  const script = Buffer.from(m[1], 'base64').toString('utf16le');
  assert.match(script, /^\[Console\]::Out\.WriteLine\(\); \[Console\]::Out\.WriteLine\('oak-remote-output-ready:1'\);/);
  assert.match(script, /\$ProgressPreference = 'SilentlyContinue'/);
  assert.match(script, /'oak-windows:'/);
  // Whether herdr came from PATH, where herdr itself looks for it, or from OAK's folder alone.
  assert.match(script, /'oak-herdr-on-path:' \+ \[int\]\(\$null -ne \$herdr\)/);
  assert.ok(C.windowsProbeCommand().length < 8191, 'under cmd.exe\'s command-line limit');
  const answer = 'Windows PowerShell banner\r\noak-windows:fake\r\n\r\noak-remote-output-ready:1\r\noak-windows:AMD64\r\noak-node:v24.22.3\r\noak-herdr:herdr 0.9.5\r\noak-herdr-on-path:1\r\n';
  assert.deepEqual(C.parseWindowsProbe(answer), { arch: 'AMD64', node: 'v24.22.3', herdr: 'herdr 0.9.5', herdrOnPath: true });
  assert.deepEqual(C.parseWindowsProbe('\noak-remote-output-ready:1\noak-windows:ARM64\noak-node:\noak-herdr:\noak-herdr-on-path:0\n'), { arch: 'ARM64', node: null, herdr: null, herdrOnPath: false });
  assert.equal(C.parseWindowsProbe('oak-windows:AMD64\n'), null, 'no marker');
  assert.equal(C.parseWindowsProbe('\noak-remote-output-ready:1\n'), null, 'no Windows line');
  assert.equal(C.parseWindowsProbe(''), null);
});

test('machine shell: the platform record is kept per ssh target, and no record is POSIX', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-machine-shell-'));
  const before = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dir;
  t.after(() => {
    if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(C.machinePlatform('me@win'), 'posix');
  C.recordMachinePlatform('me@win', 'windows');
  C.recordMachinePlatform('me@other', 'windows');
  assert.equal(C.machinePlatform('me@win'), 'windows');
  assert.equal(C.machinePlatform('me@linux'), 'posix');
  const file = C.machineShellPath();
  assert.equal(path.basename(path.dirname(file)), 'remote-cache');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.machines['me@win'].platform, 'windows');
  assert.equal(typeof saved.machines['me@win'].probedAt, 'number');
  C.recordMachinePlatform('me@win', 'posix');
  assert.equal(C.machinePlatform('me@win'), 'posix');
  assert.equal(C.machinePlatform('me@other'), 'windows');
  fs.writeFileSync(file, 'not json');
  assert.equal(C.machinePlatform('me@other'), 'posix', 'an unreadable record is no record');
});
