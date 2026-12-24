/**
 * The Windows transport to a saved machine: how OAK's ssh runs `oak` on a host whose SSH login is Windows OpenSSH's
 * default shell (cmd.exe), or PowerShell.
 *
 * Neither shell can carry OAK's POSIX command (`remoteShellCommand`): cmd.exe expands `%VAR%` inside quotes, splits
 * on an `&` once a `\"` has flipped its quote parity, and drops everything after a newline, and Windows PowerShell 5.1
 * drops empty arguments and splits on embedded `"` when it starts a native program. So on such a host every call
 * sends one constant command, `node -e "eval(Buffer.from('<base64>','base64').toString())"`, which cmd.exe,
 * PowerShell 5.1 and 7, and sh all run unchanged, and the request (the argv, the environment, a protocol gate) goes
 * on the first line of stdin, as JSON. The bootstrap reads that line byte by byte, so the `oak` it starts inherits
 * stdin at the caller's own bytes. It finds OAK as npm's `oak.cmd` shim does and starts it with an argument array.
 *
 * Forwarded stdin must be read whole before the remote writes: Windows OpenSSH stalled a child that echoed its stdin
 * while still reading it (at 128 KiB and more). Every verb that reads forwarded stdin (`locate`, `ignore --stdin`,
 * `__sync-fetch`) reads all of it first.
 *
 * Which saved machines are Windows hosts is recorded per ssh target in `remote-cache/machine-shell.json`: by
 * `oak machine add`, and by the CLI when a POSIX call to a machine with no record fails and the PowerShell probe,
 * herdr's own form, finds Windows there. It is a cache: without it a machine is POSIX until a call says otherwise.
 */
import * as fs from 'fs';
import * as path from 'path';
import { rootDir } from './store';
import { writeAtomic } from './sync-state';

/** One `oak` run on the Windows host. `toStderr`: its stdout goes to stderr (an update's log, before its plan). */
export interface WindowsOakStep { argv: string[]; toStderr?: boolean }

export interface WindowsOakRequest {
  /** Run in order; the receipt and the exit status are the first step's. */
  steps: WindowsOakStep[];
  /** Set for every step, over the login's own environment. */
  env?: Record<string, string>;
  /** The private stderr receipt: `\n<marker><status>\n` at the end, or `\n<marker>missing\n` with exit 127 when no OAK
   *  is found. None without one (the usage and sync reads, which judge the exit status alone). */
  marker?: string;
  /** A protocol gate: the number `argv` prints must be at least `min` (exactly `min` when `exact`), or `msg` goes to
   *  stderr and the exit status is 78, as the POSIX gate's. */
  need?: { argv: string[]; min: number; exact?: boolean; msg: string };
  /** `oak update`'s gate: before `__update-protocol` level 1 the receipt is `old`, and before level 2 an OAK linked to
   *  a checkout is named (`linked <path>`), each with exit 78. */
  update?: boolean;
}

// The bootstrap, run by `node -e` on the Windows host. OAK is the first PATH directory holding `oak.cmd` with
// `node_modules\oak-observatory` beside it (npm's global prefix, %APPDATA%\npm by default, which is also tried last),
// and it runs on the `node.exe` there when npm put one beside the shim, as the shim does. A pipe read that would
// block (EAGAIN: only where stdin is non-blocking, never on Windows) waits 5 ms.
const BOOTSTRAP = `((fs, path, cp) => {
const bytes = [], one = Buffer.alloc(1);
for (;;) {
  let n;
  try { n = fs.readSync(0, one, 0, 1, null); } catch (e) {
    if (e.code === 'EAGAIN') { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); continue; }
    if (e.code === 'EOF') break;
    throw e;
  }
  if (!n || one[0] === 10) break;
  bytes.push(one[0]);
}
const r = JSON.parse(Buffer.from(bytes).toString('utf8'));
const say = (s) => { if (r.marker) process.stderr.write('\\n' + r.marker + s + '\\n'); };
const dirs = (process.env.PATH || '').split(path.delimiter);
if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
let pkg = null, entry = null, node = process.execPath;
for (const d of dirs) {
  if (!d || !fs.existsSync(path.join(d, 'oak.cmd'))) continue;
  const p = path.join(d, 'node_modules', 'oak-observatory');
  try {
    const j = JSON.parse(fs.readFileSync(path.join(p, 'package.json'), 'utf8'));
    const b = typeof j.bin === 'string' ? j.bin : j.bin && j.bin.oak;
    if (!b || !fs.existsSync(path.join(p, b))) continue;
    pkg = p; entry = path.join(p, b);
    if (fs.existsSync(path.join(d, 'node.exe'))) node = path.join(d, 'node.exe');
    break;
  } catch {}
}
if (!entry) { say('missing'); process.exit(127); }
const env = { ...process.env, ...(r.env || {}) };
const oak = (argv, stdio) => cp.spawnSync(node, [entry, ...argv], { stdio, env, windowsHide: true });
const level = (argv) => { const t = String(oak(argv, ['ignore', 'pipe', 'ignore']).stdout || '').trim(); return /^\\d+$/.test(t) ? Number(t) : 0; };
if (r.need) {
  const l = level(r.need.argv);
  if (r.need.exact ? l !== r.need.min : l < r.need.min) { process.stderr.write(r.need.msg + '\\n'); process.exit(78); }
}
if (r.update) {
  const l = level(['__update-protocol', '--level']);
  if (l < 1) { say('old'); process.exit(78); }
  if (l < 2 && fs.lstatSync(pkg).isSymbolicLink()) {
    let t = fs.realpathSync(pkg);
    if (path.basename(t) === 'cli' && path.basename(path.dirname(t)) === 'packages' && fs.existsSync(path.join(t, '..', '..', '.git'))) t = path.dirname(path.dirname(t));
    say('linked ' + t); process.exit(78);
  }
}
let status = null;
for (const s of r.steps) {
  const c = oak(s.argv, s.toStderr ? [0, 2, 2] : 'inherit');
  if (status === null) status = c.status === null ? 1 : c.status;
}
say(String(status));
process.exit(status);
})(require('fs'), require('path'), require('child_process'))`;

const COMMAND = `node -e "eval(Buffer.from('${Buffer.from(BOOTSTRAP, 'utf8').toString('base64')}','base64').toString())"`;

/** The command OAK's ssh sends a Windows host: the same for every call, about 3.3 KB, under cmd.exe's 8191 characters. */
export function windowsOakCommand(): string {
  return COMMAND;
}

/** The first line of stdin for windowsOakCommand. */
export function windowsOakRequest(request: WindowsOakRequest): string {
  return JSON.stringify(request) + '\n';
}

/** What follows the probe's marker; OAK reads nothing before it (a login's banner, PowerShell's progress records). */
const PROBE_MARKER = 'oak-remote-output-ready:1';
const PROBE = `[Console]::Out.WriteLine(); [Console]::Out.WriteLine('${PROBE_MARKER}'); [Console]::Out.Flush(); $ProgressPreference = 'SilentlyContinue'; ` +
  "$arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }; [Console]::Out.WriteLine('oak-windows:' + $arch); " +
  "$node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1; " +
  "$v = if ($null -ne $node) { & $node.Source --version 2>$null | Select-Object -First 1 } else { '' }; [Console]::Out.WriteLine('oak-node:' + $v); " +
  "$herdr = Get-Command herdr.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1; " +
  "$h = if ($null -ne $herdr) { $herdr.Source } else { Join-Path $env:USERPROFILE '.local\\bin\\herdr\\herdr.exe' }; " +
  "$hv = if (Test-Path -LiteralPath $h -PathType Leaf) { & $h --version 2>$null | Select-Object -First 1 } else { '' }; [Console]::Out.WriteLine('oak-herdr:' + $hv); " +
  "[Console]::Out.WriteLine('oak-herdr-on-path:' + [int]($null -ne $herdr)); exit 0";

/** The Windows probe, in herdr 0.9.5's form (`powershell.exe … -EncodedCommand`, UTF-16LE): it prints the marker, then
 *  `oak-windows:<arch>`, `oak-node:<node --version>` and `oak-herdr:<herdr --version>` (empty where there is none), and
 *  `oak-herdr-on-path:1` when that herdr is on PATH, where herdr itself looks for it, else `0`.
 *  A POSIX login cannot run it, and says so. */
export function windowsProbeCommand(): string {
  return `powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(PROBE, 'utf16le').toString('base64')}`;
}

export interface WindowsProbe { arch: string; node: string | null; herdr: string | null; herdrOnPath: boolean }

/** The probe's answer, read after its marker alone (line ends CRLF or LF); null unless it names a Windows host. */
export function parseWindowsProbe(stdout: string): WindowsProbe | null {
  const lines = String(stdout).split(/\r?\n/).map((l) => l.trim());
  const at = lines.indexOf(PROBE_MARKER);
  if (at < 0) return null;
  const after = lines.slice(at + 1);
  const value = (key: string): string | null => {
    const line = after.find((l) => l.startsWith(key + ':'));
    return line === undefined ? null : line.slice(key.length + 1).trim() || null;
  };
  const arch = value('oak-windows');
  return arch ? { arch, node: value('oak-node'), herdr: value('oak-herdr'), herdrOnPath: value('oak-herdr-on-path') === '1' } : null;
}

export type MachinePlatform = 'windows' | 'posix';
interface MachineShellCache { version: 1; machines: Record<string, { platform: 'windows'; probedAt: number }> }

export const machineShellPath = (): string => path.join(rootDir(), 'remote-cache', 'machine-shell.json');

function readCache(): MachineShellCache {
  try {
    const c = JSON.parse(fs.readFileSync(machineShellPath(), 'utf8'));
    if (c?.version === 1 && c.machines && typeof c.machines === 'object') return c;
  } catch { /* none yet, or unreadable: no record */ }
  return { version: 1, machines: {} };
}

/** What the record says of the saved machine at ssh `target`: POSIX unless it was found to be Windows. */
export function machinePlatform(target: string): MachinePlatform {
  const machines = readCache().machines;
  return Object.prototype.hasOwnProperty.call(machines, target) && machines[target]?.platform === 'windows' ? 'windows' : 'posix';
}

/** Record what `target` was found to be; POSIX removes its record. */
export function recordMachinePlatform(target: string, platform: MachinePlatform): void {
  const cache = readCache();
  if (platform === 'windows') cache.machines[target] = { platform, probedAt: Date.now() };
  else if (Object.prototype.hasOwnProperty.call(cache.machines, target)) delete cache.machines[target];
  else return;
  writeAtomic(machineShellPath(), JSON.stringify(cache));
}
