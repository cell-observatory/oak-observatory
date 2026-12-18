/**
 * What the session docs pane's Git and GitHub rows read: the session folder's work tree (its status, unpushed and
 * session commits, worktrees) with local git, and its GitHub repository's Actions runs and pull requests with `gh`.
 *
 * Everything here only reads. Every git command runs with `--no-optional-locks` (status never refreshes the index,
 * so it never takes `index.lock` while an agent commits) and `diff.autoRefreshIndex=false` (a porcelain `git diff`
 * rewrites the index even with `--no-optional-locks`: measured on git 2.53). Every subprocess is asynchronous and
 * bounded by a timeout and an output cap; `gh` never prompts. Nothing here is called on a paint or per keystroke: the
 * docs controller calls it on its refresh cadence while a row or tab is shown.
 */
import type { ChildProcess } from 'child_process';
import * as path from 'path';
import { execFileTool, spawnTool } from './spawn';
import { repoRoot } from './session';

/** One git read's deadline. */
export const GIT_READ_TIMEOUT_MS = 3000;
/** One `gh` call's deadline: it goes over the network. */
export const GH_TIMEOUT_MS = 15000;
/** The most of any one command's output kept. */
const MAX_OUTPUT = 1024 * 1024;
/** The other worktrees read for their dirty and ahead/behind state, at most. */
export const WORKTREE_DETAILS_MAX = 12;

const GIT_FLAGS = ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'diff.autoRefreshIndex=false', '-c', 'color.ui=false'];
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C' };

export interface GitFile {
  /** Relative to the work tree's top, as git prints it (an untracked folder ends in `/`). */
  path: string;
  /** Absolute. */
  file: string;
  /** git's two status letters, `.` for unchanged: the index's, then the work tree's. `??` untracked, `UU` etc. a conflict. */
  xy: string;
  /** A rename's or copy's source. */
  from?: string;
}
export interface GitCommit { sha: string; short: string; ts: number; author: string; subject: string }
export interface GitHubRepo {
  host: string;
  /** owner/name */
  repo: string;
  /** What `gh -R` takes: owner/name on github.com, host/owner/name elsewhere. */
  spec: string;
  /** https://host/owner/name */
  url: string;
}
export interface GitRemote { name: string; url: string; github: GitHubRepo | null }
export interface GitChanges {
  root: string;
  branch: string | null;
  /** The commit HEAD is at, or null before the first commit. */
  head: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: GitFile[];
  unstaged: GitFile[];
  untracked: GitFile[];
  conflicted: GitFile[];
  /** Commits not pushed: past the upstream, or with no upstream, on no remote branch. */
  unpushed: GitCommit[];
  /** What `unpushed` is measured against: the upstream, every remote branch, or nothing (no remote). */
  unpushedBase: 'upstream' | 'remotes' | null;
  /** The remote the branch tracks, else `origin`, else the first. */
  remote: GitRemote | null;
  /** The remote's default branch, as `refs/remotes/<remote>/HEAD` names it. */
  defaultBranch: string | null;
}
export interface GitWorktree {
  path: string;
  head: string | null;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
  /** The session's own work tree. */
  current: boolean;
  /** Read for the session's tree always, for the others while details are asked for. */
  state?: { changed: number; ahead: number; behind: number; upstream: string | null } | { error: string };
}
export type GitLocal =
  | { ok: true; changes: GitChanges; commits: GitCommit[] | null; worktrees: GitWorktree[]; readMs: number; durationMs: number }
  | { ok: false; reason: 'not-a-repo' | 'error'; error: string; readMs: number };

interface Run { code: number | null; stdout: string; stderr: string; error?: NodeJS.ErrnoException; timedOut: boolean }
/** A child under way, so the pane can stop what it started when it closes or moves to another session. */
export interface GitReads { children: Set<ChildProcess> }
export const gitReads = (): GitReads => ({ children: new Set() });

function run(file: string, args: string[], o: { cwd: string; timeout: number; env?: NodeJS.ProcessEnv; reads?: GitReads }): Promise<Run> {
  return new Promise((resolve) => {
    let child: ChildProcess | undefined;
    try {
      child = execFileTool(file, args, { cwd: o.cwd, timeout: o.timeout, maxBuffer: MAX_OUTPUT, env: { ...process.env, ...o.env } }, (error, stdout, stderr) => {
        if (child) o.reads?.children.delete(child);
        const e = error as (NodeJS.ErrnoException & { killed?: boolean; signal?: string; code?: number | string }) | null;
        resolve({ code: e ? (typeof e.code === 'number' ? e.code : null) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''),
          error: e && typeof e.code === 'string' ? e : undefined, timedOut: !!e?.killed && !!e.signal });
      });
      o.reads?.children.add(child);
    } catch (e) {
      resolve({ code: null, stdout: '', stderr: '', error: e as NodeJS.ErrnoException, timedOut: false });
    }
  });
}

const git = (cwd: string, args: string[], reads?: GitReads, timeout = GIT_READ_TIMEOUT_MS): Promise<Run> =>
  run('git', [...GIT_FLAGS, ...args], { cwd, timeout, env: GIT_ENV, reads });
const gitOk = async (cwd: string, args: string[], reads?: GitReads, timeout?: number): Promise<string> => {
  const r = await git(cwd, args, reads, timeout);
  if (r.code !== 0) throw new Error(r.timedOut ? `git ${args[0]} timed out` : r.error?.code === 'ENOENT' ? 'git is not installed' : (r.stderr.trim().split('\n')[0] || `git ${args[0]} failed`));
  return r.stdout;
};

const LOG_FORMAT = '--format=%H%x1f%h%x1f%ct%x1f%an%x1f%s%x1e';
function parseLog(text: string): GitCommit[] {
  return text.split('\x1e').map((s) => s.replace(/^\n/, '')).filter(Boolean).flatMap((row) => {
    const [sha, short, ct, author, subject] = row.split('\x1f');
    return sha && /^[0-9a-f]{7,64}$/.test(sha) ? [{ sha, short, ts: Number(ct) * 1000 || 0, author: author ?? '', subject: subject ?? '' }] : [];
  });
}

/** `git status --porcelain=v2 --branch -z`, parsed. Paths stay as git prints them, relative to the top. */
export function parseStatusV2(text: string, root: string): Pick<GitChanges, 'branch' | 'head' | 'upstream' | 'ahead' | 'behind' | 'staged' | 'unstaged' | 'untracked' | 'conflicted'> {
  const out = { branch: null as string | null, head: null as string | null, upstream: null as string | null, ahead: 0, behind: 0,
    staged: [] as GitFile[], unstaged: [] as GitFile[], untracked: [] as GitFile[], conflicted: [] as GitFile[] };
  const fields = text.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (!f) continue;
    if (f.startsWith('# ')) {
      const [, key, ...rest] = f.split(' ');
      const value = rest.join(' ');
      if (key === 'branch.oid') out.head = value === '(initial)' ? null : value;
      else if (key === 'branch.head') out.branch = value === '(detached)' ? null : value;
      else if (key === 'branch.upstream') out.upstream = value;
      else if (key === 'branch.ab') {
        const m = /^\+(\d+) -(\d+)$/.exec(value);
        if (m) { out.ahead = Number(m[1]); out.behind = Number(m[2]); }
      }
      continue;
    }
    const kind = f[0];
    const file = (p: string, xy: string, from?: string): GitFile => ({ path: p, file: path.join(root, p), xy, ...(from ? { from } : {}) });
    if (kind === '?') { out.untracked.push(file(f.slice(2), '??')); continue; }
    if (kind === '!') continue;
    const parts = f.split(' ');
    const xy = parts[1] ?? '..';
    if (kind === '1') {
      const p = parts.slice(8).join(' ');
      if (xy[0] !== '.') out.staged.push(file(p, xy));
      if (xy[1] !== '.') out.unstaged.push(file(p, xy));
    } else if (kind === '2') {
      const p = parts.slice(9).join(' ');
      const from = fields[++i];
      if (xy[0] !== '.') out.staged.push(file(p, xy, from));
      if (xy[1] !== '.') out.unstaged.push(file(p, xy, from));
    } else if (kind === 'u') out.conflicted.push(file(parts.slice(10).join(' '), xy));
  }
  return out;
}

/** Parse a GitHub remote's URL: scp-like (`git@host:owner/name.git`), ssh:// or https://. `hosts` are the GitHub hosts
 *  known (github.com, and GH_HOST's); any other host is not GitHub, as far as this pane can tell. */
export function githubRepoOf(url: string, hosts: string[] = ['github.com']): GitHubRepo | null {
  let host = '', p = '';
  try {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) { const u = new URL(url); host = u.hostname; p = u.pathname; }
    else {
      const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(url);
      if (!scp) return null;
      host = scp[1]; p = '/' + scp[2];
    }
  } catch { return null; }
  host = host.toLowerCase();
  if (host === 'ssh.github.com' || host === 'www.github.com') host = 'github.com';
  if (!hosts.map((h) => h.toLowerCase()).includes(host)) return null;
  const m = /^\/+([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/*$/.exec(p);
  if (!m) return null;
  const repo = `${m[1]}/${m[2]}`;
  return { host, repo, spec: host === 'github.com' ? repo : `${host}/${repo}`, url: `https://${host}/${repo}` };
}

/** The GitHub hosts this pane accepts: github.com, and the one GH_HOST (or GH_ENTERPRISE_HOST) names. */
export function githubHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set(['github.com', env.GH_HOST, env.GH_ENTERPRISE_HOST].filter((h): h is string => !!h).map((h) => h.toLowerCase()))];
}

/** `git worktree list --porcelain`, parsed. */
export function parseWorktreeList(text: string, current: string | null): GitWorktree[] {
  const same = (a: string, b: string): boolean => process.platform === 'win32'
    ? path.win32.resolve(a).toLowerCase() === path.win32.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
  return text.split(/\n\n+/).flatMap((block) => {
    const lines = block.split('\n');
    const p = /^worktree (.+)$/.exec(lines[0] ?? '')?.[1];
    if (!p) return [];
    const get = (key: string): string | null => lines.find((l) => l === key || l.startsWith(key + ' '))?.slice(key.length + 1) ?? null;
    const has = (key: string): boolean => lines.some((l) => l === key || l.startsWith(key + ' '));
    return [{ path: p, head: get('HEAD'), branch: get('branch')?.replace(/^refs\/heads\//, '') ?? null, detached: has('detached'), bare: has('bare'),
      locked: has('locked'), prunable: has('prunable'), current: !!current && same(p, current) }];
  });
}

/**
 * The session folder's work tree, read: status, the remote and its default branch, unpushed commits, the commits made
 * since `sinceMs` (the session's), and the repository's worktrees (each one's state when `worktreeDetails`). Not a work
 * tree, it says so without running git (`not-a-repo`).
 */
export async function readGitLocal(cwd: string | null, o: { sinceMs?: number | null; worktreeDetails?: boolean; budgetMs?: number; reads?: GitReads; env?: NodeJS.ProcessEnv } = {}): Promise<GitLocal> {
  const readMs = Date.now();
  const start = Date.now();
  if (!cwd || !repoRoot(cwd)) return { ok: false, reason: 'not-a-repo', error: 'not inside a Git work tree', readMs };
  const reads = o.reads;
  try {
    const top = await git(cwd, ['rev-parse', '--show-toplevel'], reads);
    if (top.code !== 0) {
      if (/not a git repository/i.test(top.stderr)) return { ok: false, reason: 'not-a-repo', error: 'not inside a Git work tree', readMs };
      throw new Error(top.timedOut ? 'git rev-parse timed out' : top.error?.code === 'ENOENT' ? 'git is not installed' : top.stderr.trim().split('\n')[0] || 'git rev-parse failed');
    }
    const root = top.stdout.replace(/\r?\n$/, '');
    const [status, remotes, list] = await Promise.all([
      gitOk(root, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal'], reads),
      git(root, ['config', '--get-regexp', '^remote\\..*\\.url$'], reads).then((r) => r.code === 0 ? r.stdout : ''),
      gitOk(root, ['worktree', 'list', '--porcelain'], reads),
    ]);
    const s = parseStatusV2(status, root);
    const all: GitRemote[] = remotes.split('\n').flatMap((line) => {
      const m = /^remote\.(.+)\.url (.+)$/.exec(line.trim());
      return m ? [{ name: m[1], url: m[2], github: githubRepoOf(m[2], githubHosts(o.env)) }] : [];
    });
    // The upstream's remote: the longest remote name the upstream starts with (a remote's name may hold a slash).
    const tracked = s.upstream ? all.filter((r) => s.upstream!.startsWith(r.name + '/')).sort((a, b) => b.name.length - a.name.length)[0] : undefined;
    const remote = tracked ?? all.find((r) => r.name === 'origin') ?? all[0] ?? null;
    const [defaultRef, unpushedLog, sessionLog] = await Promise.all([
      remote ? git(root, ['symbolic-ref', '-q', '--short', `refs/remotes/${remote.name}/HEAD`], reads).then((r) => r.code === 0 ? r.stdout.trim() : '') : Promise.resolve(''),
      !s.head ? Promise.resolve('') : s.upstream ? gitOk(root, ['log', LOG_FORMAT, '-n', '50', '@{upstream}..HEAD', '--'], reads)
        : all.length ? gitOk(root, ['log', LOG_FORMAT, '-n', '50', 'HEAD', '--not', '--remotes', '--'], reads) : Promise.resolve(''),
      s.head && o.sinceMs ? gitOk(root, ['log', LOG_FORMAT, '-n', '100', 'HEAD', '--'], reads) : Promise.resolve(null),
    ]);
    const defaultBranch = remote && defaultRef.startsWith(remote.name + '/') ? defaultRef.slice(remote.name.length + 1) : null;
    const worktrees = parseWorktreeList(list, root);
    for (const w of worktrees) {
      if (w.current) { w.state = { changed: s.staged.length + s.unstaged.length + s.untracked.length + s.conflicted.length - overlap(s), ahead: s.ahead, behind: s.behind, upstream: s.upstream }; }
    }
    if (o.worktreeDetails) {
      const budget = o.budgetMs ?? 3000;
      for (const w of worktrees.filter((x) => !x.current && !x.bare && !x.prunable).slice(0, WORKTREE_DETAILS_MAX)) {
        const left = budget - (Date.now() - start);
        if (left <= 50) { w.state = { error: 'not read: the read ran out of time' }; continue; }
        try {
          const ws = parseStatusV2(await gitOk(w.path, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=normal'], reads, Math.min(GIT_READ_TIMEOUT_MS, left)), w.path);
          w.state = { changed: ws.staged.length + ws.unstaged.length + ws.untracked.length + ws.conflicted.length - overlap(ws), ahead: ws.ahead, behind: ws.behind, upstream: ws.upstream };
        } catch (e) { w.state = { error: String((e as Error).message || e) }; }
      }
    }
    const commits = sessionLog === null ? null : parseLog(sessionLog).filter((c) => c.ts >= (o.sinceMs ?? 0));
    return { ok: true, readMs, durationMs: Date.now() - start, worktrees, commits,
      changes: { root, ...s, unpushed: parseLog(unpushedLog), unpushedBase: s.upstream ? 'upstream' : all.length ? 'remotes' : null, remote, defaultBranch } };
  } catch (e) {
    return { ok: false, reason: 'error', error: String((e as Error).message || e), readMs };
  }
}

/** A path both staged and changed again in the work tree counts once. */
function overlap(s: Pick<GitChanges, 'staged' | 'unstaged'>): number {
  const staged = new Set(s.staged.map((f) => f.path));
  return s.unstaged.filter((f) => staged.has(f.path)).length;
}

/** A commit's message and patch, as `git show` prints it (no colour, no external diff), within the docs pane's bound. */
export async function readCommitPatch(root: string, sha: string, reads?: GitReads): Promise<string> {
  if (!/^[0-9a-f]{7,64}$/.test(sha)) return 'Not a commit id.';
  const r = await git(root, ['show', '--no-ext-diff', '--no-textconv', '--no-color', '--format=fuller', '--end-of-options', sha, '--'], reads, 5000);
  if (r.code === 0) return r.stdout || 'This commit has no changes.';
  if (/maxBuffer/i.test(String(r.error?.message ?? r.error?.code ?? ''))) return 'The commit exceeds the 1 MiB preview limit.';
  return `Git could not show the commit: ${r.timedOut ? 'it took too long' : r.stderr.trim().split('\n')[0] || 'git show failed'}`;
}

// --- GitHub, through gh ---------------------------------------------------------------------------------------------

export type GhFailure = 'missing' | 'auth' | 'not-github' | 'no-remote' | 'error';
export type GhResult<T> = { ok: true; data: T; at: number } | { ok: false; reason: GhFailure; message: string; at: number };

export interface GhRun {
  id: number; workflow: string; title: string; branch: string; sha: string; event: string;
  /** queued, in_progress, completed, waiting, requested, pending */
  status: string;
  /** success, failure, cancelled, skipped, timed_out, action_required, neutral, startup_failure, or '' while running */
  conclusion: string;
  createdMs: number; updatedMs: number; url: string;
}
export interface GhChecks { total: number; passed: number; failed: number; pending: number; skipped: number }
export interface GhCheck { name: string; state: 'passed' | 'failed' | 'pending' | 'skipped'; detail: string; url: string }
export interface GhPr {
  number: number; title: string; branch: string; base: string; author: string; draft: boolean;
  /** APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED, or '' */
  review: string;
  /** MERGEABLE, CONFLICTING, UNKNOWN */
  mergeable: string;
  /** CLEAN, BLOCKED, BEHIND, DIRTY, UNSTABLE, DRAFT, HAS_HOOKS, UNKNOWN */
  mergeState: string;
  checks: GhChecks; url: string; updatedMs: number;
}
export interface GhPrDetail extends GhPr { body: string; state: string; additions: number; deletions: number; changedFiles: number; checkList: GhCheck[]; createdMs: number }
export interface GhJob { id: number; name: string; status: string; conclusion: string; url: string; steps: { number: number; name: string; status: string; conclusion: string }[] }
export interface GhRunDetail { run: GhRun; jobs: GhJob[]; /** A failed job's failed step's log, its last lines, by job id. */ logs: Record<number, string[]> }

const RUNNING = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending']);
export const runIsRunning = (r: Pick<GhRun, 'status'>): boolean => RUNNING.has(r.status.toLowerCase());
const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);
export const runFailed = (r: Pick<GhRun, 'status' | 'conclusion'>): boolean => !runIsRunning(r) && FAILED.has(r.conclusion.toLowerCase());

const GH_ENV = { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_SPINNER_DISABLED: '1', NO_COLOR: '1', CLICOLOR: '0', GH_PAGER: 'cat', PAGER: 'cat' };
const firstLine = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '').trim().split('\n').find((l) => l.trim())?.trim() ?? '';

/** Run gh in `cwd` for `repo` and parse its JSON. A missing gh, a gh that is not signed in, or any other failure is a
 *  one-line reason, never a prompt (no terminal, GH_PROMPT_DISABLED). */
export async function ghJson<T>(cwd: string, args: string[], o: { reads?: GitReads; timeout?: number; env?: NodeJS.ProcessEnv } = {}): Promise<GhResult<T>> {
  const r = await run('gh', args, { cwd, timeout: o.timeout ?? GH_TIMEOUT_MS, env: { ...GH_ENV, ...o.env }, reads: o.reads });
  const at = Date.now();
  if (r.error?.code === 'ENOENT') return { ok: false, reason: 'missing', message: 'gh is not installed', at };
  if (r.code === 4 || /gh auth login|not logged in|authentication required/i.test(r.stderr)) return { ok: false, reason: 'auth', message: 'gh is not signed in: run gh auth login', at };
  if (r.code !== 0) return { ok: false, reason: 'error', message: r.timedOut ? 'gh took too long' : `gh failed: ${firstLine(r.stderr) || `exit ${r.code ?? 'on a signal'}`}`, at };
  try { return { ok: true, data: JSON.parse(r.stdout) as T, at }; }
  catch { return { ok: false, reason: 'error', message: 'gh printed something other than JSON', at }; }
}

const ms = (s: unknown): number => { const t = Date.parse(String(s ?? '')); return Number.isFinite(t) ? t : 0; };
const str = (s: unknown): string => typeof s === 'string' ? s : s === null || s === undefined ? '' : String(s);
const num = (s: unknown): number => Number.isFinite(Number(s)) ? Number(s) : 0;

function toRun(r: Record<string, unknown>): GhRun {
  return { id: num(r.databaseId), workflow: str(r.workflowName || r.name), title: str(r.displayTitle), branch: str(r.headBranch), sha: str(r.headSha),
    event: str(r.event), status: str(r.status).toLowerCase(), conclusion: str(r.conclusion).toLowerCase(), createdMs: ms(r.createdAt), updatedMs: ms(r.updatedAt), url: str(r.url) };
}
/** A check's state, whether it is a check run (status and conclusion) or a commit status (state). */
export function checkOf(c: Record<string, unknown>): GhCheck {
  const name = str(c.name || c.context) || 'check';
  const url = str(c.detailsUrl || c.targetUrl);
  if (c.__typename === 'StatusContext' || ('state' in c && !('status' in c))) {
    const s = str(c.state).toUpperCase();
    return { name, url, detail: s.toLowerCase(), state: s === 'SUCCESS' ? 'passed' : s === 'FAILURE' || s === 'ERROR' ? 'failed' : 'pending' };
  }
  const status = str(c.status).toUpperCase();
  const conclusion = str(c.conclusion).toUpperCase();
  if (status && status !== 'COMPLETED') return { name, url, detail: status.toLowerCase().replace(/_/g, ' '), state: 'pending' };
  const detail = conclusion.toLowerCase().replace(/_/g, ' ') || 'completed';
  if (['SUCCESS', 'NEUTRAL'].includes(conclusion)) return { name, url, detail, state: 'passed' };
  if (['SKIPPED', 'STALE'].includes(conclusion)) return { name, url, detail, state: 'skipped' };
  if (!conclusion) return { name, url, detail: 'pending', state: 'pending' };
  return { name, url, detail, state: 'failed' };
}
export function checksOf(rollup: unknown): GhChecks {
  const list = Array.isArray(rollup) ? rollup.map((c) => checkOf(c as Record<string, unknown>)) : [];
  return { total: list.length, passed: list.filter((c) => c.state === 'passed').length, failed: list.filter((c) => c.state === 'failed').length,
    pending: list.filter((c) => c.state === 'pending').length, skipped: list.filter((c) => c.state === 'skipped').length };
}
function toPr(p: Record<string, unknown>): GhPr {
  return { number: num(p.number), title: str(p.title), branch: str(p.headRefName), base: str(p.baseRefName), author: str((p.author as { login?: string } | null)?.login),
    draft: !!p.isDraft, review: str(p.reviewDecision), mergeable: str(p.mergeable), mergeState: str(p.mergeStateStatus), checks: checksOf(p.statusCheckRollup),
    url: str(p.url), updatedMs: ms(p.updatedAt) };
}

const RUN_FIELDS = 'databaseId,name,displayTitle,headBranch,headSha,event,status,conclusion,createdAt,updatedAt,url,workflowName';
const PR_FIELDS = 'number,title,headRefName,baseRefName,author,isDraft,reviewDecision,mergeable,mergeStateStatus,statusCheckRollup,url,updatedAt';

/** Where gh can be asked: the GitHub repository the branch's remote names, or why there is none. */
export function ghTarget(changes: Pick<GitChanges, 'remote'>): { ok: true; repo: GitHubRepo } | { ok: false; reason: GhFailure; message: string } {
  if (!changes.remote) return { ok: false, reason: 'no-remote', message: 'no remote' };
  if (!changes.remote.github) return { ok: false, reason: 'not-github', message: `the remote ${changes.remote.name} is not on GitHub` };
  return { ok: true, repo: changes.remote.github };
}

/** The branch's runs, newest first, and the default branch's latest run of each workflow. */
export async function readGitHubRuns(cwd: string, repo: GitHubRepo, branch: string | null, defaultBranch: string | null, o: { reads?: GitReads; env?: NodeJS.ProcessEnv } = {}): Promise<GhResult<{ branch: GhRun[]; main: GhRun[] }>> {
  const list = (b: string): Promise<GhResult<Record<string, unknown>[]>> => ghJson(cwd, ['run', 'list', '-R', repo.spec, '--branch', b, '--limit', '10', '--json', RUN_FIELDS], o);
  const [mine, main] = await Promise.all([
    branch ? list(branch) : Promise.resolve(null),
    defaultBranch && defaultBranch !== branch ? list(defaultBranch) : Promise.resolve(null),
  ]);
  const failed = [mine, main].find((r): r is Extract<GhResult<unknown>, { ok: false }> => !!r && !r.ok);
  if (failed) return failed;
  const sort = (runs: GhRun[]): GhRun[] => runs.sort((a, b) => b.createdMs - a.createdMs || b.id - a.id);
  const latest = sort((main && main.ok ? main.data : []).map(toRun)).filter((r, i, all) => all.findIndex((x) => x.workflow === r.workflow) === i);
  return { ok: true, at: Date.now(), data: { branch: sort((mine && mine.ok ? mine.data : []).map(toRun)), main: latest } };
}

/** The repository's open pull requests, the most recently updated first (the tab lists the branch's own above them). */
export async function readGitHubPrs(cwd: string, repo: GitHubRepo, o: { reads?: GitReads; env?: NodeJS.ProcessEnv } = {}): Promise<GhResult<GhPr[]>> {
  const r = await ghJson<Record<string, unknown>[]>(cwd, ['pr', 'list', '-R', repo.spec, '--state', 'open', '--limit', '50', '--json', PR_FIELDS], o);
  if (!r.ok) return r;
  const prs = (Array.isArray(r.data) ? r.data : []).map(toPr);
  prs.sort((a, b) => b.updatedMs - a.updatedMs || b.number - a.number);
  return { ok: true, at: r.at, data: prs };
}

/** Lines of a job's failed steps' log kept, from its end. */
export const LOG_TAIL_LINES = 40;
/** A run's jobs, and for each failed job (three at most) the last lines of its failed step's log. */
export async function readGitHubRun(cwd: string, repo: GitHubRepo, id: number, o: { reads?: GitReads; env?: NodeJS.ProcessEnv } = {}): Promise<GhResult<GhRunDetail>> {
  const r = await ghJson<Record<string, unknown>>(cwd, ['run', 'view', String(id), '-R', repo.spec, '--json', `${RUN_FIELDS},jobs`], o);
  if (!r.ok) return r;
  const jobs: GhJob[] = (Array.isArray(r.data.jobs) ? r.data.jobs as Record<string, unknown>[] : []).map((j) => ({
    id: num(j.databaseId), name: str(j.name), status: str(j.status).toLowerCase(), conclusion: str(j.conclusion).toLowerCase(), url: str(j.url),
    steps: (Array.isArray(j.steps) ? j.steps as Record<string, unknown>[] : []).map((s) => ({ number: num(s.number), name: str(s.name), status: str(s.status).toLowerCase(), conclusion: str(s.conclusion).toLowerCase() })),
  }));
  const logs: Record<number, string[]> = {};
  for (const job of jobs.filter((j) => runFailed(j)).slice(0, 3)) {
    const tail = await ghTail(cwd, ['run', 'view', '-R', repo.spec, '--job', String(job.id), '--log-failed'], o);
    logs[job.id] = tail;
  }
  return { ok: true, at: r.at, data: { run: toRun(r.data), jobs, logs } };
}

/** A command's output, its last LOG_TAIL_LINES lines only: a log can run to megabytes, and only its end is kept. */
function ghTail(cwd: string, args: string[], o: { reads?: GitReads; env?: NodeJS.ProcessEnv }): Promise<string[]> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try { child = spawnTool('gh', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...GH_ENV, ...o.env }, windowsHide: true }); }
    catch (e) { resolve([`The log could not be read: ${String((e as Error).message || e)}`]); return; }
    o.reads?.children.add(child);
    let tail = '', err = '';
    const keep = 64 * 1024;
    child.stdout!.on('data', (b: Buffer) => { tail = (tail + b.toString('utf8')).slice(-keep); });
    child.stderr!.on('data', (b: Buffer) => { if (err.length < 4096) err += b.toString('utf8'); });
    const timer = setTimeout(() => child.kill(), GH_TIMEOUT_MS);
    let done = false;
    const end = (code: number | null, message?: string): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      o.reads?.children.delete(child);
      if (code !== 0 && !tail) return resolve([`The log could not be read: ${message ?? (firstLine(err) || `gh exited ${code ?? 'on a signal'}`)}`]);
      const lines = tail.replace(/\r/g, '').split('\n').filter((l, i, all) => l || i < all.length - 1);
      // gh prefixes each line with the job's and the step's names and a timestamp; the step is said once above the tail.
      resolve(lines.slice(-LOG_TAIL_LINES).map((l) => (l.split('\t').slice(2).join('\t') || l).replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/, '')));
    };
    child.on('error', (e) => end(null, e.message));
    child.on('close', (code) => end(code));
  });
}

/** A pull request's description, checks, review state and mergeability. */
export async function readGitHubPr(cwd: string, repo: GitHubRepo, n: number, o: { reads?: GitReads; env?: NodeJS.ProcessEnv } = {}): Promise<GhResult<GhPrDetail>> {
  const r = await ghJson<Record<string, unknown>>(cwd, ['pr', 'view', String(n), '-R', repo.spec, '--json', `${PR_FIELDS},body,state,additions,deletions,changedFiles,createdAt`], o);
  if (!r.ok) return r;
  const d = r.data;
  const checkList = (Array.isArray(d.statusCheckRollup) ? d.statusCheckRollup as Record<string, unknown>[] : []).map(checkOf);
  return { ok: true, at: r.at, data: { ...toPr(d), body: str(d.body), state: str(d.state), additions: num(d.additions), deletions: num(d.deletions),
    changedFiles: num(d.changedFiles), checkList, createdMs: ms(d.createdAt) } };
}

/** A web page on the repository's GitHub: a branch or a commit. */
export function githubUrl(repo: GitHubRepo, what: { branch: string } | { commit: string }): string {
  if ('commit' in what) return `${repo.url}/commit/${encodeURIComponent(what.commit)}`;
  return `${repo.url}/tree/${what.branch.split('/').map(encodeURIComponent).join('/')}`;
}

/** When the session started, as the index has it (its first event), or null. */
export function sessionStartMs(session: string): number | null {
  const { openIndexReadOnly } = require('./index/db') as typeof import('./index/db');
  const opened = openIndexReadOnly();
  if (!opened.ok) return null;
  try {
    const row = opened.db.prepare(`SELECT first_ms FROM sessions WHERE session_id = ? AND machine_id IN (SELECT machine_id FROM machines WHERE is_self = 1)`).get(session) as { first_ms: number | null } | undefined;
    return row?.first_ms ? Number(row.first_ms) : null;
  } catch { return null; } finally { opened.close(); }
}
