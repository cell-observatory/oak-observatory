/**
 * Where the local index lives: `oak-index/index-v<format>-<key>.sqlite` (data-dir.ts) beside the store's config (in
 * the Claude config folder, where a store move is coordinated too), with `<key>` the first 16 hex digits of a sha256 of
 * the store's folder. Never inside the store's own folder, which can move: `oak clean` deletes a store-root folder it
 * does not know, a store moved onto a network share would put SQLite's write-ahead log where it is unsafe, and a move
 * would copy a database while it is open.
 *
 * The format is in the file's name: an OAK that changes the schema in a way a migration cannot builds a new file from
 * the sources, carrying over only what the sources no longer hold (archive.ts), and `oak clean` reclaims the old file
 * once that is done.
 */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { claudeConfigDir } from '../paths';
import { oakFolder, OAK_FOLDERS } from '../data-dir';
import { rootDir, tryLockFile, lockFileHeld } from '../store';
import { spawnTool, noBackgroundChildren } from '../spawn';
import { oakCliEntry } from '../cli-entry';

/** The index file's format. A change no `user_version` migration can make bumps it, and a new file is built. */
export const INDEX_FORMAT = 1;

export function indexDir(): string {
  return oakFolder('index');
}

/** Whether OAK supports a Node release to run the index, by its version (`v24.1.0` or `24.1.0`; runtime.ts INDEX_NODES):
 *  24 and later. Here, by its version alone, so the capture hooks' kick loads nothing that reads SQLite. */
export function nodeRunsIndex(version: string): boolean {
  const m = /^v?(\d+)\.(\d+)\./.exec(version.trim());
  if (!m) return false;
  const major = Number(m[1]);
  return major >= 24;
}

/** How often a background build may be started. */
const KICK_MS = 60_000;

/** How long a build that could not open the index holds the next one off (`backOffIndexBuild`): the claim is dated this
 *  far ahead, and a kick within it starts nothing. */
export const KICK_BACKOFF_MS = 60 * 60_000;

/** How far ahead of this clock a claim may be dated and still be a kick, not a backoff (a file's time is finer than
 *  Date.now's millisecond, and a file server's clock may run ahead). A build compares the claim with what it read before
 *  its pass, never with this clock (claimChangedFrom): the claim that started it may be dated after it began. */
const CLAIM_AHEAD_MS = 1000;

/** How far ahead a lifted backoff is dated (liftOlderBackoff). An older OAK's kicks hold off for it as for a backoff, a
 *  hook's for a moved hand included, which went ahead of a claim dated now and started a build that could not open the
 *  index after every lift. This OAK's kicks count from the lift itself (kickIndexBuild). */
const LIFT_AHEAD_MS = 30_000;

/** A lifted backoff's claim: who lifted it, and when (liftOlderBackoff). */
const LIFTED = /^\d+ lifted (\d+)$/;

/** The claim every kick shares, beside the index: when one was last started, or how long builds are held off. */
function kickClaim(): string {
  return path.join(indexDir(), 'build.kick');
}

/** How long the build lock holds builds off whatever its pid says (the store's staleLock `abandonedMs`); a dead build's
 *  lock is broken once ten seconds old. A build is one process of five passes at most, each with a wait of 95 s at most
 *  for a permission prompt, so one still running after six hours is stuck in one long call, and a pid that answers that
 *  late may be another process that reused it. Shorter, and a stuck build would have company again, one more each
 *  horizon. */
export const BUILD_LOCK_ABANDONED_MS = 6 * 3600_000;

/** The lock a running build holds beside the index (`oak __index-build`): one build at a time. */
function buildLock(): string {
  return path.join(indexDir(), 'build.lock');
}

/** Take the build lock for as long as this process runs, without waiting: its release, or null while a live build holds
 *  it (or no lock can be made here), and this build then does nothing. */
export function takeIndexBuildLock(): (() => void) | null {
  try {
    fs.mkdirSync(indexDir(), { recursive: true, mode: 0o700 });
  } catch {
    return null;
  }
  return tryLockFile(buildLock(), BUILD_LOCK_ABANDONED_MS);
}

/** Start `oak __index-build` detached, at most once a minute (`build.kick` beside the index is the claim every caller
 *  shares: a reader whose catch-up was left undone, the usage readout, a machine asked to publish, and the capture
 *  hooks), never under OAK_NO_BACKGROUND or OAK_INDEX=off, nor from a Node that cannot run the index, nor while a build
 *  that could not open the index holds the next off (KICK_BACKOFF_MS). While a live build holds the build lock, the
 *  claim is all a kick writes: that build takes another pass for it. One stat when none is due (and a read of the claim
 *  where a lifted backoff may decide), and nothing else loaded. `hook`: the capture hooks' kick, which publishes what
 *  they recorded to this machine's record log for the other machines, so it starts nothing until oak sync has run here
 *  (`sync/status.json`), as their background sync. */
export function kickIndexBuild(cli: string | undefined = oakCliEntry(), opts: { hook?: boolean; now?: boolean } = {}): boolean {
  try {
    if (!cli || noBackgroundChildren() || process.env.OAK_INDEX === 'off' || !nodeRunsIndex(process.version)) return false;
    const claim = kickClaim();
    try {
      // Within a minute of the last start, or inside a backoff (a claim dated ahead, no further than the backoff: one
      // further ahead than that is a clock that was stepped back). `now` (a hook that moved a hand) is held off by a
      // backoff alone: the build a minute's claim stands for may have read the hand before it moved, and one running
      // then takes the new claim for another pass (`claimChangedFrom`). A claim up to a second ahead is no backoff, as
      // there: a kick just written, on a file server whose clock runs ahead. A backoff this OAK lifted, dated ahead for an
      // older OAK's kicks (liftOlderBackoff), counts from the lift it names, read only where that decides.
      let age = Date.now() - fs.statSync(claim).mtimeMs;
      if (opts.now ? age < -CLAIM_AHEAD_MS : age >= KICK_MS - LIFT_AHEAD_MS && age < KICK_MS) {
        const lifted = LIFTED.exec(fs.readFileSync(claim, 'utf8').trim());
        if (lifted) age = Date.now() - Number(lifted[1]);
      }
      if (age < KICK_MS && age > -KICK_BACKOFF_MS - KICK_MS && (!opts.now || age < -CLAIM_AHEAD_MS)) return false;
    } catch {
      /* never kicked */
    }
    if (opts.hook && !fs.existsSync(path.join(rootDir(), 'sync', 'status.json'))) return false;
    fs.mkdirSync(indexDir(), { recursive: true, mode: 0o700 });
    // Each kick's own token: two kicks within one tick of the file's time still differ (claimChangedFrom).
    fs.writeFileSync(claim, `${process.pid} ${Date.now()} ${Math.random()}`, { mode: 0o600 });
    // One build at a time (issue #179): a running build takes another pass for this claim (`claimChangedFrom`), or
    // starts one successor for it as it exits. The claim is written before the lock is read here, and a build lets the
    // lock go before it reads the claim a last time, so one of the two sees the other.
    if (lockFileHeld(buildLock(), BUILD_LOCK_ABANDONED_MS)) return false;
    const child = spawnTool(process.execPath, [cli, '__index-build'], { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => {
      /* the next kick tries again */
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** The claim as a build reads it before a pass: its time and its kick's token, or '' while there is none. */
export function indexBuildClaim(): string {
  try {
    const claim = kickClaim();
    return `${fs.statSync(claim).mtimeMs} ${fs.readFileSync(claim, 'utf8')}`;
  } catch {
    return '';
  }
}

/** Whether a kick claimed a build since a build read `mark` (indexBuildClaim), and not into a backoff: that build then
 *  takes another pass, for what the kick was for. The claim is compared with itself, never with this clock: on a file
 *  server whose clock runs ahead, the claim that started a build is dated after the build began, and a build that took
 *  it for a new kick took every pass and then started a successor, which did the same, without end. A claim dated up to
 *  CLAIM_AHEAD_MS ahead is a kick; a backoff is dated an hour ahead. */
export function claimChangedFrom(mark: string): boolean {
  const now = indexBuildClaim();
  return now !== '' && now !== mark && Number(now.slice(0, now.indexOf(' '))) <= Date.now() + CLAIM_AHEAD_MS;
}

/** A build that could not open the index (this Node cannot run it, a newer OAK wrote it, its file is damaged): the next
 *  kick waits KICK_BACKOFF_MS, rather than one doomed process a minute while the hooks fire. The claim names `schema`,
 *  the schema version this OAK knows (schema.ts SCHEMA_VERSION, passed in so that a kick loads nothing more), for
 *  liftOlderBackoff. */
export function backOffIndexBuild(schema: number): void {
  try {
    const claim = kickClaim();
    fs.mkdirSync(indexDir(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(claim, `${process.pid} backoff schema ${schema}`, { mode: 0o600 });
    const until = new Date(Date.now() + KICK_BACKOFF_MS);
    fs.utimesSync(claim, until, until);
  } catch {
    /* the next kick tries again */
  }
}

/** This OAK, which knows schema version `schema`, opened the index itself (useIndex): a backoff an older OAK wrote,
 *  which names no schema version (before 0.13.0) or an older one, is lifted. That OAK's build could not open a file this
 *  one had migrated past what it knows (a build still running at the update), which a build of this one opens, and it
 *  held this one's builds off for an hour, in which the migration's work waits for one. A backoff that this OAK or a
 *  newer one wrote stands: its build could not open the index for a reason of its own. One stat while there is none. */
export function liftOlderBackoff(schema: number): void {
  try {
    const claim = kickClaim();
    if (fs.statSync(claim).mtimeMs <= Date.now() + CLAIM_AHEAD_MS) return;
    // A backoff only: an older OAK's names its pid alone, this one's its schema version. A kick's claim (pid, time,
    // token) dated ahead by a file server's clock is no backoff, and stays, as does a backoff already lifted.
    const text = fs.readFileSync(claim, 'utf8').trim();
    const named = /^\d+ backoff schema (\d+)$/.exec(text);
    if (named ? Number(named[1]) >= schema : !/^\d+$/.test(text)) return;
    // Not removed: removed, an older OAK's hook started another build at once, which failed and backed off again, for each
    // lift. Dated LIFT_AHEAD_MS ahead, so that an older OAK's kicks wait as for a backoff, a hook's for a moved hand too
    // (dated now, one went ahead at once, for each lift), and then their minute; and it names when it was lifted, so that
    // this OAK's wait their minute from the lift, and one for a moved hand goes ahead, as after any build started.
    const now = Date.now();
    fs.writeFileSync(claim, `${process.pid} lifted ${now}`, { mode: 0o600 });
    const at = new Date(now + LIFT_AHEAD_MS);
    fs.utimesSync(claim, at, at);
  } catch {
    /* no claim, or none to lift */
  }
}

/** The store a file of the index belongs to: 16 hex digits of the sha256 of its folder. The default folder is keyed by the
 *  name it had before 0.13.0 (data-dir.ts), so its rename keeps the index file, which holds sessions kept after their
 *  files were removed, and an older OAK still running opens the same one. */
export function storeKey(root: string = rootDir()): string {
  const config = claudeConfigDir();
  const at = path.resolve(root) === path.resolve(config, OAK_FOLDERS.data.name) ? path.join(config, OAK_FOLDERS.data.legacy) : root;
  return createHash('sha256').update(path.resolve(at)).digest('hex').slice(0, 16);
}

export function indexFile(format: number = INDEX_FORMAT, root: string = rootDir()): string {
  return path.join(indexDir(), `index-v${format}-${storeKey(root)}.sqlite`);
}

/** One index file in the folder, with SQLite's own files beside it. */
export interface IndexFileInfo {
  file: string;
  format: number;
  key: string;
  bytes: number;
  mtimeMs: number;
  /** The file this OAK opens for the store it uses now. */
  current: boolean;
}

const NAME = /^index-v(\d+)-([0-9a-f]{16})\.sqlite$/;

/** Every index file in the folder, newest first; SQLite's `-wal` and `-shm` files count toward each one's bytes. */
export function indexFiles(): IndexFileInfo[] {
  const dir = indexDir();
  const current = indexFile();
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: IndexFileInfo[] = [];
  for (const name of names) {
    const m = NAME.exec(name);
    if (!m) continue;
    const file = path.join(dir, name);
    let bytes = 0;
    let mtimeMs = 0;
    for (const f of [file, `${file}-wal`, `${file}-shm`]) {
      try {
        const st = fs.statSync(f);
        bytes += st.size;
        if (f === file) mtimeMs = st.mtimeMs;
      } catch {
        /* SQLite's side files come and go */
      }
    }
    out.push({ file, format: Number(m[1]), key: m[2], bytes, mtimeMs, current: file === current });
  }
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** Remove an index file with its side files; true when nothing of it is left. */
export function removeIndexFile(file: string): boolean {
  let ok = true;
  for (const f of [file, `${file}-wal`, `${file}-shm`, `${file}-journal`]) {
    try {
      fs.rmSync(f, { force: true });
    } catch {
      ok = false;
    }
  }
  return ok;
}
