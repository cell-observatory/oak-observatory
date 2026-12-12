const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const root = path.resolve(__dirname, '..');
const cli = path.join(root, 'packages/cli/dist/index.js');
const pin = JSON.parse(fs.readFileSync(path.join(root, 'herdr.lock'))).version;
const posix = process.platform === 'win32' && 'POSIX fake SSH server; Windows layouts simulated on Linux';

function remote(t, system = 'Linux') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-remote-install-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'local'), there = path.join(dir, "remote user's home $cash"), bin = path.join(home, 'bin');
  const write = (file, body) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body, { mode: 0o755 }); };
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(there, 'tools'), { recursive: true });
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CODEX_HOME: path.join(home, '.codex'),
    XDG_CONFIG_HOME: path.join(home, '.config'), PATH: bin + path.delimiter + process.env.PATH, REMOTE: there, LOG: path.join(dir, 'calls'), };
  write(path.join(bin, 'herdr'), `#!/bin/sh\necho "herdr $*" >> "$LOG"\ncase "$*" in '--version') echo 'herdr ${pin}' ;; 'machine list --json') echo '[]' ;; esac\n`);
  write(path.join(bin, 'ssh'), `#!/bin/sh
[ "$1" = -G ] && exit 0
for a in "$@"; do last="$a"; done
printf 'ssh %s\\n' "$*" >> "$LOG"
if [ "$last" = 'sh -s' ]; then
  case " $* " in *' -n '*) echo 'stdin disabled for script' >&2; exit 91 ;; esac
  script=$(cat)
  printf 'stdin %s\\n' "$script" >> "$LOG"
else
  # The reported WSL launcher loses double-quoted assignments on the command line.
  if [ -n "$MANGLE" ]; then last=$(printf '%s' "$last" | sed 's/[A-Za-z_][A-Za-z_0-9]*="[^"]*"//g'); fi
  case "$last" in x=*|*oak-shell-ok*) script="$last" ;; *) echo 'script was sent as an argument' >&2; exit 92 ;; esac
fi
cd "$REMOTE" || exit 1
printf '%s\\n' "$script" | /usr/bin/env -i HOME="$REMOTE" PATH="$REMOTE/tools:/usr/bin:/bin" /bin/sh -s
`);
  write(path.join(bin, 'scp'), `#!/bin/sh
r=; skip=; n=$#; i=0
for a in "$@"; do
  i=$((i+1))
  if [ -n "$skip" ]; then skip=; continue; fi
  case "$a" in -o) skip=1 ;; -r) r=-r ;; -*) ;; *) if [ "$i" -eq "$n" ]; then dest="$REMOTE/\${a#*:}"; else src="$a"; fi ;; esac
done
printf 'scp %s\\n' "$*" >> "$LOG"
cp $r "$src" "$dest" || exit 1
if [ -n "$SLOW_COPY" ]; then case "$src" in *"$SLOW_COPY") exec sleep 4 ;; esac; fi
if [ -n "$FAIL_COPY" ]; then case "$src" in *"$FAIL_COPY") echo 'copy interrupted' >&2; exit 1 ;; esac; fi
`);
  write(path.join(there, 'tools', 'uname'), `#!/bin/sh\nif [ "$1" = -s ]; then printf '${system}\\r\\n'; else printf 'x86_64\\r\\n'; fi\n`);
  // In ~/.local/bin too, which leads OAK's remote PATH: a node in /usr/local/bin (a CI runner's) came before tools/.
  for (const dir of ['tools', '.local/bin']) write(path.join(there, dir, 'node'), `#!/bin/sh\nif [ "$1" = --version ]; then echo v24.18.0; else shift; if [ "$1" = --version ]; then if [ -f "$HOME/fail-version" ]; then echo broken; else echo 'oak 9.9.9'; fi; fi; fi\n`);
  write(path.join(there, 'tools', 'mv'), `#!/bin/sh\ncase "$1" in *-new) if [ -f "$HOME/fail-launch" ]; then echo 'launcher move failed' >&2; exit 1; fi ;; esac\nexec /bin/mv "$@"\n`);
  const herdr = (where, version = pin) => write(path.join(there, where), `#!/bin/sh\necho 'herdr ${version}'\n`);
  const oak = (where = 'tools/oak') => write(path.join(there, where), '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$HOME/oak-calls"\n[ "$1" = --version ] && echo "oak 9.9.9"\nexit 0\n');
  const add = (extra = {}) => cp.spawnSync(process.execPath, [cli, 'machine', 'add', 'box', 'fixture@box'], { cwd: home, env: { ...env, ...extra }, encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
  const log = () => fs.readFileSync(env.LOG, 'utf8');
  const leftovers = () => ['.local/bin', '.local/lib'].flatMap(p => { try { return fs.readdirSync(path.join(there, p)).filter(n => n.includes('.oak-')); } catch { return []; } });
  return { dir, there, write, herdr, oak, add, log, leftovers };
}

function shortenTimeout(f, file, match) {
  const preload = path.join(f.dir, 'scale.cjs');
  f.write(preload, `const cp = require('node:child_process');
const spawn = cp.spawnSync;
cp.spawnSync = (file, args, opts) => spawn(file, args,
  file === ${JSON.stringify(file)} && [120000, 600000].includes(opts?.timeout) &&
    (opts.input || args.join(' ')).includes(${JSON.stringify(match)}) ? { ...opts, timeout: 500 } : opts);
`);
  return { NODE_OPTIONS: `--require=${preload}` };
}

for (const [kind, action, reason] of [
  ['fails', 'echo "first line" >&2; echo "settings denied" >&2; exit 7', 'exit 7: settings denied'],
  ['times out', 'exec sleep 4', 'timed out after 120 s'],
]) {
  test(`machine remote: POSIX Codex hook setup ${kind} after the bundle lands`, { skip: posix }, t => {
    const f = remote(t);
    f.herdr('.local/bin/herdr');
    const node = path.join(f.there, '.local/bin/node');
    f.write(node, `#!/bin/sh
if [ "$1" = --version ]; then echo v24.18.0; exit; fi
shift
case "$*" in
  '--version') echo 'oak 9.9.9' ;;
  'init --no-codex') touch "$HOME/claude-hooks" ;;
  'init --codex') ${action} ;;
esac
`);
    const r = f.add(shortenTimeout(f, 'ssh', 'oak init --codex'));
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.equal(r.stderr, `oak: OAK runs on fixture@box (oak 9.9.9), but capture hook setup did not complete (oak init --codex): ${reason}\n`);
    assert.doesNotMatch(r.stdout, /\(oak 9\.9\.9\) \+ capture hooks/);
    assert.deepEqual(fs.readFileSync(path.join(f.there, '.local/lib/oak/cli.js')), fs.readFileSync(path.join(path.dirname(cli), 'cli.js')));
    const version = cp.spawnSync(path.join(f.there, '.local/bin/oak'), ['--version'], {
      env: { HOME: f.there, PATH: path.dirname(node) + path.delimiter + process.env.PATH }, encoding: 'utf8',
    });
    assert.equal(version.status, 0, version.stderr);
    assert.equal(version.stdout, 'oak 9.9.9\n');
    assert.ok(fs.existsSync(path.join(f.there, 'claude-hooks')));
    assert.deepEqual(f.leftovers(), []);
  });
}

test('machine remote: Windows Claude hook setup times out with OAK still working', { skip: posix }, t => {
  const f = remote(t);
  const oak = path.join(f.there, 'oak.cmd');
  f.write(oak, '#!/bin/sh\necho "oak 9.9.9"\n');
  f.write(path.join(f.dir, 'local/bin/ssh'), `#!/bin/sh
[ "$1" = -G ] && exit 0
for a in "$@"; do last="$a"; done
case "$last" in
  'sh -s') cat >/dev/null; echo "'sh' is not recognized" >&2; exit 1 ;;
  *powershell*|*PowerShell*)
    printf '\\noak-remote-output-ready:1\\noak-windows:AMD64\\noak-node:v24.18.0\\noak-herdr:herdr ${pin}\\noak-herdr-on-path:1\\n' ;;
  *'node -e'*)
    IFS= read -r request
    case "$request" in
      *--no-codex*) exec sleep 4 ;;
      *--version*) exec "$REMOTE/oak.cmd" ;;
    esac ;;
esac
`);
  const r = f.add(shortenTimeout(f, 'ssh', '--no-codex'));
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(r.stderr, 'oak: OAK runs on fixture@box (oak 9.9.9), but capture hook setup did not complete (oak init --no-codex): timed out after 120 s\n');
  assert.doesNotMatch(r.stdout, /\(oak 9\.9\.9\) \+ capture hooks/);
  const version = cp.spawnSync(oak, ['--version'], { encoding: 'utf8' });
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout, 'oak 9.9.9\n');
});

test('machine remote: a timed-out bundle copy names the file and keeps the installed bundle', { skip: posix }, t => {
  const f = remote(t);
  f.herdr('.local/bin/herdr');
  const first = f.add();
  assert.equal(first.status, 0, first.stderr + first.stdout);
  const installed = ['.local/lib/oak/cli.js', '.local/bin/oak'].map(p => path.join(f.there, p));
  const before = installed.map(p => fs.readFileSync(p));
  const r = f.add({ ...shortenTimeout(f, 'scp', '/capture.js'), SLOW_COPY: 'capture.js' });
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.equal(r.stderr, 'oak: timed out after 600 s copying oak/capture.js to fixture@box\n');
  assert.deepEqual(installed.map(p => fs.readFileSync(p)), before);
  assert.deepEqual(f.leftovers(), []);
});

// herdr 0.9.5 refuses a Windows host whose SSH login shell is Git Bash, MSYS2 or Cygwin, so OAK refuses it first, with
// the reason, before it saves the machine or copies anything there.
for (const system of ['MINGW64_NT-10.0-26100', 'MSYS_NT-10.0-26100', 'CYGWIN_NT-10.0']) {
  test(`machine remote: refuses a Windows ${system} login shell before saving or copying`, { skip: posix }, t => {
    const f = remote(t, system);
    f.herdr('.local/bin/herdr/herdr.exe');
    f.oak();
    const r = f.add();
    assert.equal(r.status, 1, r.stderr + r.stdout);
    assert.match(r.stderr, /herdr does not support a Git Bash, MSYS2 or Cygwin SSH login shell on Windows; use Windows OpenSSH's default shell \(cmd\.exe\) or PowerShell/);
    assert.doesNotMatch(f.log(), /scp |herdr machine add|mkdir /);
    assert.equal(fs.existsSync(path.join(f.there, 'oak-calls')), false);
  });
}

// The encoded command decodes with macOS's -D, and where -D is refused (GNU coreutils, busybox, Git Bash) with -d. A
// -d that does not decode (a macOS -d) is never reached, and the decoded script still reads the caller's input.
test('machine remote: the encoded command decodes with -D, or with -d where -D is refused', { skip: posix }, t => {
  const core = require('../packages/core/dist');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-b64-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const real = cp.execFileSync('sh', ['-c', 'command -v base64'], { encoding: 'utf8' }).trim();
  const command = core.remoteShellCommand("sed 's/^/decoded /'");
  for (const [kind, script] of [
    ['only -D decodes', `case "$1" in -D) exec "${real}" -d ;; *) echo "base64: -d is not decode here" >&2; exit 0 ;; esac`],
    ['-D refused', `case "$1" in -d) exec "${real}" -d ;; *) echo "base64: invalid option -- 'D'" >&2; exit 1 ;; esac`],
  ]) {
    const bin = path.join(dir, kind.replace(/\W+/g, '-'));
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'base64'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    const out = cp.execFileSync('sh', ['-c', command], { input: 'the input\n', encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    assert.equal(out, 'decoded the input\n', kind);
  }
});

test('machine remote: existing herdr is checked on every platform, with PATH fallback', { skip: posix }, t => {
  const f = remote(t, 'FreeBSD'); f.herdr('tools/herdr'); f.oak();
  const r = f.add();
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.doesNotMatch(f.log(), /scp /);
});

test('machine remote: quoting failure stops before saving or copying and names the distro sshd', { skip: posix }, t => {
  const f = remote(t); f.herdr('.local/bin/herdr');
  const r = f.add({ MANGLE: '1' });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /does not preserve shell quoting.*Windows OpenSSH.*WSL launcher.*distro's own sshd/);
  assert.doesNotMatch(f.log(), /scp |herdr machine add|mkdir /);
});

test('machine remote: stdin scripts install in a home with spaces and shell characters', { skip: posix }, t => {
  const f = remote(t); f.herdr('.local/bin/herdr');
  const r = f.add();
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.ok(fs.existsSync(path.join(f.there, '.local/lib/oak/cli.js')));
  assert.match(fs.readFileSync(path.join(f.there, '.local/bin/oak'), 'utf8'), /"\$HOME\/\.local\/lib\/oak\/index.js"/);
  assert.match(f.log(), /ssh -T -n .*x="a b"/);
  assert.deepEqual(f.leftovers(), []);
});

for (const step of ['copy', 'launch', 'version']) test(`machine remote: failed ${step} removes this run and preserves an older installation`, { skip: posix }, t => {
  for (const old of [false, true]) {
    const f = remote(t); f.herdr('.local/bin/herdr');
    const launcher = '#!/bin/sh\n# /.local/lib/oak/index.js\necho old\n';
    if (old) {
      f.write(path.join(f.there, '.local/bin/oak'), launcher);
      f.write(path.join(f.there, '.local/lib/oak/old-data'), 'old bundle');
    }
    if (step !== 'copy') f.write(path.join(f.there, `fail-${step}`), '');
    const r = f.add(step === 'copy' ? { FAIL_COPY: 'capture.js' } : {});
    assert.equal(r.status, 1, r.stderr + r.stdout);
    assert.match(r.stderr, step === 'copy' ? /copy interrupted/ : step === 'launch' ? /launcher move failed/ : /oak returned no version/);
    assert.deepEqual(f.leftovers(), [], r.stderr);
    if (old) {
      assert.equal(fs.readFileSync(path.join(f.there, '.local/bin/oak'), 'utf8'), launcher);
      assert.deepEqual(fs.readdirSync(path.join(f.there, '.local/lib/oak')), ['old-data']);
    } else {
      assert.equal(fs.existsSync(path.join(f.there, '.local/lib/oak')), false);
      assert.equal(fs.existsSync(path.join(f.there, '.local/bin/oak')), false);
    }
  }
});

test('machine remote: ssh scripts receive stdin; probes and scp receive none and bypass a local shell', { skip: posix }, t => {
  const f = remote(t); f.herdr('.local/bin/herdr');
  const preload = path.join(f.dir, 'spawns.cjs'), log = path.join(f.dir, 'spawns.jsonl');
  f.write(preload, `const cp = require('child_process'), fs = require('fs');
const original = cp.spawnSync;
cp.spawnSync = function(file, args, opts) {
  if (file === 'ssh' || file === 'scp') fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ file, args, stdio: opts.stdio, input: opts.input, shell: opts.shell }) + '\\n');
  return original.apply(this, arguments);
};`);
  const r = f.add({ NODE_OPTIONS: `--require=${preload}` });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(calls.length > 8);
  for (const c of calls) {
    assert.equal(c.shell, false, JSON.stringify(c));
    if (c.args.at(-1) === 'sh -s') {
      assert.ok(c.input.endsWith('\n'), 'the script arrives on stdin');
      assert.equal(c.args.includes('-n'), false, 'ssh must read the script');
    } else {
      assert.equal(c.stdio[0], 'ignore', JSON.stringify(c));
      assert.equal(c.input, undefined);
    }
  }
});

test('machine remote: a partial herdr copy is removed without replacing the old binary', { skip: posix || (process.platform !== 'linux' && 'Linux herdr asset reuse') }, t => {
  const f = remote(t); f.herdr('.local/bin/herdr', '0.0.1');
  const file = path.join(f.there, '.local/bin/herdr'), before = fs.readFileSync(file);
  const r = f.add({ FAIL_COPY: 'herdr' });
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.match(r.stderr, /copy interrupted/);
  assert.deepEqual(fs.readFileSync(file), before);
  assert.deepEqual(f.leftovers(), []);
});
