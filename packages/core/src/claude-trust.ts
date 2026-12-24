/**
 * Claude Code's folder trust, written before OAK starts a Claude agent (delegated.ts), so Claude Code shows it no
 * folder-trust prompt.
 *
 * Claude Code 2.1.352, measured with a temporary config: it asks unless its global config (`.claude.json`, claudeJsonPath)
 * has `projects[<folder>].hasTrustDialogAccepted: true` for the folder, or for the repository the folder is in (a
 * worktree's main checkout counts). A trusted folder above a repository does not trust that repository.
 *
 * Claude Code rewrites that file while it runs. It saves under a lock of its own, the directory `<file>.lock` made with
 * mkdir and removed once the file is renamed into place, and it re-reads the file under that lock (traced with strace).
 * OAK takes the same lock, re-reads, sets that one key and renames, so neither loses the other's write: with four
 * Claude Code sessions starting and exiting meanwhile, every entry and every one of their saves was kept, where the
 * same writer without the lock lost some of each.
 */
import * as fs from 'fs';
import { randomBytes } from 'crypto';
import { claudeJsonPath } from './paths';

/** How old Claude Code's lock may get before it is taken to be left behind (proper-lockfile's default, which it uses). */
const STALE_MS = 10_000;
const WAIT_MS = 10_000;

function withClaudeConfigLock<T>(file: string, run: () => T): T {
  const lock = `${file}.lock`, deadline = Date.now() + WAIT_MS;
  for (;;) {
    try { fs.mkdirSync(lock); break; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let at: number;
      try { at = fs.statSync(lock).mtimeMs; } catch { continue; /* released meanwhile */ }
      if (Date.now() - at > STALE_MS) { try { fs.rmdirSync(lock); } catch { /* taken over first */ } continue; }
      if (Date.now() >= deadline) throw new Error(`Claude Code's config stayed locked (${lock}) for ${WAIT_MS / 1000} s`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try { return run(); } finally { try { fs.rmdirSync(lock); } catch { /* taken over as stale */ } }
}

/** Trust each of `folders` (an agent's folder as given and as resolved) in Claude Code's global config. Returns the file
 *  written, or null when every folder was trusted already or there is no config yet (Claude Code's first run, whose
 *  own screens come first). The rest of the file is kept as it was read under the lock. */
export function trustClaudeFolder(folders: string[], file = claudeJsonPath()): string | null {
  let real: string;
  try { real = fs.realpathSync(file); } catch { return null; }
  return withClaudeConfigLock(real, () => {
    const config = JSON.parse(fs.readFileSync(real, 'utf8')) as { projects?: Record<string, Record<string, unknown>> };
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error(`${file} is not a JSON object`);
    const keys = [...new Set(folders)];
    const missing = keys.filter((k) => config.projects?.[k]?.hasTrustDialogAccepted !== true);
    if (!missing.length) return null;
    config.projects ??= {};
    for (const k of missing) config.projects[k] = { ...config.projects[k], hasTrustDialogAccepted: true };
    const tmp = `${real}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: fs.statSync(real).mode & 0o777, flag: 'wx' });
      fs.renameSync(tmp, real);
    } finally {
      try { fs.rmSync(tmp, { force: true }); } catch { /* renamed */ }
    }
    return file;
  });
}
