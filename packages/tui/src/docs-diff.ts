import { execFile } from 'child_process';
import * as path from 'path';
import { DOCS_MAX_BYTES } from '@oak-observatory/core';
import { sanitizeCell, wrapVisible } from './textwidth';

/** A patch against HEAD, plus every unignored untracked file. A literal pathspec limits it to one file. */
export async function readDocsDiff(cwd: string | null, file?: string): Promise<string> {
  if (!cwd) return 'The agent has no working directory.';
  const git = (dir: string, args: string[], noIndex = false): Promise<string> => new Promise((resolve, reject) => {
    // Never the index's lock: a porcelain diff refreshes and rewrites the index unless told not to, even with
    // --no-optional-locks (git 2.53), and the pane must not race an agent's commit for index.lock.
    execFile('git', ['--no-optional-locks', '-c', 'diff.autoRefreshIndex=false', '--literal-pathspecs', ...args], { cwd: dir, encoding: 'utf8', timeout: 3000, maxBuffer: DOCS_MAX_BYTES }, (error, stdout) => {
      if (!error || (noIndex && error.code === 1)) resolve(stdout);
      else reject(error);
    });
  });
  const root = await git(cwd, ['rev-parse', '--show-toplevel']).then((s) => s.replace(/\r?\n$/, ''), () => null);
  if (!root) return 'The agent is outside a Git working tree.';
  const rel = file ? path.relative(root, file) : null;
  if (rel !== null && (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))) return 'This file is outside the agent’s Git working tree.';
  const scope = rel === null ? [] : [rel];
  const opts = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-relative'];
  try {
    const head = await git(root, ['rev-parse', '--verify', 'HEAD']).then(() => true, () => false);
    const patches = head
      ? [await git(root, ['diff', ...opts, 'HEAD', '--', ...scope])]
      : await Promise.all([
        git(root, ['diff', ...opts, '--cached', '--', ...scope]),
        git(root, ['diff', ...opts, '--', ...scope]),
      ]);
    let size = patches.reduce((n, patch) => n + Buffer.byteLength(patch), 0);
    const untracked = await git(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', ...scope]);
    for (const name of untracked.split('\0').filter(Boolean)) {
      const patch = await git(root, ['diff', ...opts, '--no-index', '--', '/dev/null', './' + name], true);
      size += Buffer.byteLength(patch);
      if (size > DOCS_MAX_BYTES) return 'The diff exceeds the 1 MiB preview limit.';
      patches.push(patch);
    }
    return patches.join('') || 'No changes.';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
      ? 'The diff exceeds the 1 MiB preview limit.'
      : 'Git could not read the working tree diff.';
  }
}

/** A patch line's SGR colour, the same in the diff tab and in a fenced diff block: file headers bold, hunk headers
 *  cyan, added lines green, removed lines red, context none. */
export function diffLineSgr(line: string): string {
  return /^(diff |index |--- |\+\+\+ )/.test(line) ? '1' : line.startsWith('@@') ? '36'
    : line.startsWith('+') ? '32' : line.startsWith('-') ? '31' : '';
}

export function renderDocsDiff(patch: string, cols: number, depth: string): { rows: string[]; src: number[] } {
  const rows: string[] = [];
  const src: number[] = [];
  for (const raw of patch.replace(/\n$/, '').split('\n')) {
    src.push(rows.length);
    const line = sanitizeCell(raw.replace(/\t/g, '    '));
    const color = diffLineSgr(line);
    // One push per row: spreading a very long line's rows into one call passes more arguments than V8 takes.
    for (const row of wrapVisible(color && depth !== 'none' ? `\x1b[${color}m${line}\x1b[0m` : line, Math.max(4, cols))) rows.push(row);
  }
  return { rows, src };
}
