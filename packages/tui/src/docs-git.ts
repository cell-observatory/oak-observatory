/**
 * The docs pane's Git and GitHub rows: Changes, Commits & edits, Worktrees, CI and PRs. Each is a row in the list whose
 * label carries its live status, and a tab that lists what the label counts, with a cursor on one item: enter opens a
 * file's diff, a commit's patch, a run's jobs or a pull request; `w` opens the item's GitHub page in the browser.
 *
 * Read-only: nothing here changes the repository or GitHub. The reads are core's (session-git.ts), started by the
 * controller's tick on a cadence while a row or tab is shown (createGitSource), never on a paint or per keystroke;
 * the labels and the tabs' rows are drawn from what the last read found.
 */
import * as path from 'path';
import type * as Core from '@oak-observatory/core';
import type { GhPr, GhPrDetail, GhResult, GhRun, GhRunDetail, GitChanges, GitCommit, GitFile, GitLocal, GitReads } from '@oak-observatory/core';
import { renderDoc, type RenderedDoc } from './docs-content';
import { displayWidth, sanitizeCell, stripSgr, wrapVisible } from './textwidth';

export type GitTabKind = 'changes' | 'edits' | 'worktrees' | 'ci' | 'prs';
export const GIT_TABS: readonly GitTabKind[] = ['changes', 'edits', 'worktrees', 'ci', 'prs'];
/** The rows' names. `Commits & edits` is git's view of the session's work (its commits and its files' git state), not
 *  OAK's tracked edits awaiting review. */
export const GIT_TITLES: Record<GitTabKind, string> = { changes: 'Changes', edits: 'Commits & edits', worktrees: 'Worktrees', ci: 'CI', prs: 'PRs' };
/** What a git tab shows instead of its list: a commit's patch, a run's jobs, a pull request. */
export type GitDetail = { t: 'commit'; sha: string } | { t: 'run'; id: number } | { t: 'pr'; number: number };
/** A row's compact form for the collapsed pane's rail, drawn under ‹ in list order; none when there is nothing to report. */
export interface GitRail { text: string; tone?: 'ok' | 'busy' | 'warn' | 'bad' }
export interface GitRow { git: GitTabKind; label: string; rail?: GitRail }
/** The list's git rows: null outside a git work tree, and until the first read. */
export interface GitRows { branch: string | null; rows: GitRow[] }

/** What the reads found. `local` is the last good read; `localError` says the newest one failed. */
export interface GitData {
  local: Extract<GitLocal, { ok: true }> | null;
  localError: string;
  notRepo: boolean;
  ci: GhResult<{ branch: GhRun[]; main: GhRun[] }> | null;
  prs: GhResult<GhPr[]> | null;
  /** The session's start, ms: commits since then are the session's. Null when the index does not know it. */
  startMs: number | null;
}
export const emptyGitData = (): GitData => ({ local: null, localError: '', notRepo: false, ci: null, prs: null, startMs: null });

/** A session file, as the list has it. */
interface Entry { file: string; access?: 'written' | 'read'; byHand?: boolean }

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const ghFailure = (r: Extract<GhResult<unknown>, { ok: false }>): string =>
  r.reason === 'missing' ? 'gh not installed' : r.reason === 'auth' ? 'gh not signed in' : r.reason === 'not-github' ? 'remote not on GitHub'
    : r.reason === 'no-remote' ? 'no remote' : 'gh failed';

/** Distinct paths with an uncommitted change: staged, changed in the tree, untracked or in conflict. */
export function changedPaths(c: Pick<GitChanges, 'staged' | 'unstaged' | 'untracked' | 'conflicted'>): number {
  return new Set([...c.staged, ...c.unstaged, ...c.untracked, ...c.conflicted].map((f) => f.path)).size;
}

/** The newest completed run of each workflow on each branch, and the runs under way. */
export function ciSummary(runs: GhRun[]): { running: number; failed: number; passed: number; total: number } {
  const running = runs.filter((r) => isRunning(r)).length;
  const latest = new Map<string, GhRun>();
  for (const r of [...runs].sort((a, b) => b.createdMs - a.createdMs || b.id - a.id)) {
    const key = `${r.branch}\0${r.workflow}`;
    if (!isRunning(r) && !latest.has(key)) latest.set(key, r);
  }
  const done = [...latest.values()];
  return { running, failed: done.filter(isFailed).length, passed: done.filter((r) => r.conclusion === 'success').length, total: runs.length };
}
const RUNNING = new Set(['queued', 'in_progress', 'waiting', 'requested', 'pending']);
const isRunning = (r: { status: string }): boolean => RUNNING.has(r.status);
const isFailed = (r: { status: string; conclusion: string }): boolean => !isRunning(r) && ['failure', 'timed_out', 'startup_failure'].includes(r.conclusion);

/** The session's files in the work tree (what it wrote, as the list has them), each with its git state. */
export function sessionFiles(entries: Entry[], c: GitChanges): { file: string; path: string; state: string; mark: string; dirty: boolean }[] {
  const root = c.root.endsWith(path.sep) ? c.root : c.root + path.sep;
  const staged = new Map(c.staged.map((f) => [f.path, f]));
  const unstaged = new Map(c.unstaged.map((f) => [f.path, f]));
  const conflicted = new Set(c.conflicted.map((f) => f.path));
  // Untracked files by path, and untracked folders (git lists one as `dir/`) by prefix: a file is untracked when it, or a
  // folder above it, is listed. Looked up per file, not scanned: thousands of written files against thousands of
  // untracked ones made each selection seconds of comparisons.
  const untrackedFiles = new Set<string>(), untrackedDirs = new Set<string>();
  for (const f of c.untracked) (f.path.endsWith('/') ? untrackedDirs : untrackedFiles).add(f.path);
  const isUntracked = (rel: string): boolean => {
    if (untrackedFiles.has(rel)) return true;
    if (untrackedDirs.size) for (let i = rel.indexOf('/'); i >= 0; i = rel.indexOf('/', i + 1)) if (untrackedDirs.has(rel.slice(0, i + 1))) return true;
    return false;
  };
  return entries.filter((e) => e.access === 'written' && !e.byHand && e.file.startsWith(root)).map((e) => {
    const rel = path.relative(c.root, e.file).split(path.sep).join('/');
    const untracked = isUntracked(rel);
    const s = staged.get(rel), u = unstaged.get(rel);
    const state = conflicted.has(rel) ? 'in conflict' : untracked ? 'untracked'
      : [u ? (u.xy[1] === 'D' ? 'deleted' : 'modified') : '', s ? 'staged' : ''].filter(Boolean).join(', ') || 'committed or unchanged';
    const mark = conflicted.has(rel) ? 'U' : untracked ? '?' : u ? u.xy[1] : s ? s.xy[0] : '·';
    return { file: e.file, path: rel, state, mark, dirty: mark !== '·' };
  });
}

/** The list's rows: their labels (the live status the list alone shows) and their rail forms. */
export function gitRows(d: GitData, entries: Entry[]): GitRows | null {
  if (d.notRepo || (!d.local && !d.localError)) return null;
  const rows: GitRow[] = [];
  const l = d.local;
  if (!l) {
    for (const g of GIT_TABS) rows.push({ git: g, label: `${GIT_TITLES[g]} · git could not read the work tree` });
    return { branch: null, rows };
  }
  const c = l.changes;
  // Changes.
  const changed = changedPaths(c);
  const parts = [c.conflicted.length && plural(c.conflicted.length, 'conflict'), c.staged.length && `${c.staged.length} staged`,
    c.unstaged.length && `${c.unstaged.length} modified`, c.untracked.length && `${c.untracked.length} untracked`,
    c.ahead && `${c.ahead} ahead`, c.behind && `${c.behind} behind`].filter(Boolean);
  const unpushed = c.upstream ? c.ahead : c.unpushed.length;
  if (!c.upstream && c.unpushed.length) parts.push(`${c.unpushed.length} unpushed`);
  const rail = [changed && `± ${changed}`, unpushed && `⇡ ${unpushed}`].filter(Boolean).join(' ');
  rows.push({ git: 'changes', label: `Changes · ${parts.join(' · ') || 'clean'}${d.localError ? ' · not read again' : ''}`,
    ...(rail ? { rail: { text: rail, tone: c.conflicted.length ? 'bad' : 'warn' } } : {}) });
  // Commits & edits.
  const files = sessionFiles(entries, c);
  const dirty = files.filter((f) => f.dirty).length;
  const commits = l.commits?.length ?? 0;
  const edits = [commits && plural(commits, 'commit'), files.length && plural(files.length, 'file'), dirty && `${dirty} uncommitted`].filter(Boolean);
  rows.push({ git: 'edits', label: `${GIT_TITLES.edits} · ${edits.join(' · ') || 'none yet'}` });
  // Worktrees.
  const trees = l.worktrees.filter((w) => !w.bare);
  const dirtyTrees = trees.filter((w) => w.state && 'changed' in w.state && w.state.changed > 0).length;
  rows.push({ git: 'worktrees', label: `Worktrees · ${trees.length}${dirtyTrees ? ` · ${dirtyTrees} with changes` : ''}` });
  // CI.
  if (!d.ci) rows.push({ git: 'ci', label: 'CI · reading…' });
  else if (!d.ci.ok) rows.push({ git: 'ci', label: `CI · ${ghFailure(d.ci)}` });
  else {
    const s = ciSummary([...d.ci.data.branch, ...d.ci.data.main]);
    const ci = [s.running && `${s.running} running`, s.failed && `${s.failed} failed`].filter(Boolean);
    const label = ci.join(' · ') || (s.passed ? 'passing' : s.total ? 'no result yet' : `no runs for ${c.branch ?? 'this commit'}`);
    const r: GitRail | undefined = s.running ? { text: 'CI ●', tone: 'busy' } : s.failed ? { text: 'CI ✗', tone: 'bad' } : s.passed ? { text: 'CI ✓', tone: 'ok' } : undefined;
    rows.push({ git: 'ci', label: `CI · ${label}`, ...(r ? { rail: r } : {}) });
  }
  // PRs.
  if (!d.prs) rows.push({ git: 'prs', label: 'PRs · reading…' });
  else if (!d.prs.ok) rows.push({ git: 'prs', label: `PRs · ${ghFailure(d.prs)}` });
  else {
    const prs = d.prs.data;
    const failing = prs.filter((p) => p.checks.failed > 0).length;
    const pending = prs.filter((p) => p.checks.failed === 0 && p.checks.pending > 0).length;
    const label = [`${prs.length} open`, failing && `${failing} failing checks`, pending && `${pending} checks running`].filter(Boolean).join(' · ');
    const mine = prs.find((p) => !!c.branch && p.branch === c.branch);
    const r: GitRail | undefined = !mine || !mine.checks.total ? undefined : mine.checks.failed ? { text: 'PR ✗', tone: 'bad' }
      : mine.checks.pending ? { text: 'PR ●', tone: 'busy' } : { text: 'PR ✓', tone: 'ok' };
    rows.push({ git: 'prs', label: `PRs · ${label}`, ...(r ? { rail: r } : {}) });
  }
  return { branch: c.branch, rows };
}

// --- the tabs -------------------------------------------------------------------------------------------------------

/** What enter and `w` do on an item: a file's diff, a commit's patch, a run or pull request, its GitHub page. */
export interface GitTarget { key: string; file?: string; detail?: GitDetail; url?: string }
/** A git tab's rows: its items' targets by source line, the selectable lines, the shown item's page. */
export interface GitDoc extends RenderedDoc { targets: (GitTarget | null)[]; selectable: number[]; cursor: number; url?: string }

/** A commit's hash as git abbreviates it, its first seven hex digits; text that is not a hash, whole. */
export const shortSha = (sha: string): string => /^[0-9a-f]{7}/i.exec(sha)?.[0] ?? sha;

/** A wall-clock time, as the pane's other headers show one (local, HH:MM:SS), with the date when it is not today. */
export function gitClock(ms: number, now = Date.now()): string {
  if (!ms) return '?';
  const d = new Date(ms), n = new Date(now);
  const time = d.toTimeString().slice(0, 5);
  if (d.toDateString() === n.toDateString()) return time;
  const pad = (x: number): string => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
}

type Tone = 'ok' | 'bad' | 'busy' | 'warn' | 'dim' | 'bold' | '';
const SGR: Record<Exclude<Tone, ''>, [string, string]> = { ok: ['32', '39'], bad: ['31', '39'], busy: ['33', '39'], warn: ['33', '39'], dim: ['2', '22'], bold: ['1', '22'] };
interface Line { parts: [string, Tone][]; target?: GitTarget; indent?: number }

/** Lines into rows: each part sanitized (what git and GitHub hold is data, never a terminal sequence), coloured, wrapped. */
function layout(lines: Line[], cols: number, depth: string, sel: string | undefined, status: string, url?: string): GitDoc {
  const rows: string[] = [], src: number[] = [], targets: (GitTarget | null)[] = [], selectable: number[] = [];
  lines.forEach((line, i) => { targets.push(line.target ?? null); if (line.target) selectable.push(i); });
  const cursor = selectable.find((i) => targets[i]!.key === sel) ?? selectable[0] ?? -1;
  lines.forEach((line, i) => {
    src.push(rows.length);
    const text = line.parts.map(([s, tone]) => {
      const clean = sanitizeCell(stripSgr(s).replace(/[\t\r\n]/g, ' '));
      return tone && depth !== 'none' ? `\x1b[${SGR[tone][0]}m${clean}\x1b[${SGR[tone][1]}m` : clean;
    }).join('');
    const pad = ' '.repeat(line.indent ?? 0);
    const wrapped = wrapVisible(text, Math.max(4, cols - (line.indent ?? 0))).map((r) => pad + r);
    if (i === cursor) {
      // The cursor's item, drawn inverse across the pane, as a trace's cursor line is.
      for (const r of wrapped) rows.push(`\x1b[7m${r.replace(/\x1b\[0m/g, '\x1b[0m\x1b[7m')}${' '.repeat(Math.max(0, cols - displayWidth(r)))}\x1b[27m`);
    } else rows.push(...wrapped);
  });
  return { rows, src, targets, selectable, cursor, status, ...(url ? { url } : {}) };
}

const head = (text: string, count?: number | string, note = ''): Line => ({ parts: [[text, 'bold'], ...(count !== undefined ? [[`  ${count}`, ''] as [string, Tone]] : []), ...(note ? [[`  ${note}`, 'dim'] as [string, Tone]] : [])] });
const blank: Line = { parts: [['', '']] };
const say = (text: string, tone: Tone = 'dim'): Line => ({ parts: [[text, tone]], indent: 2 });

const runMark = (r: { status: string; conclusion: string }): [string, Tone] =>
  isRunning(r) ? ['●', 'busy'] : r.conclusion === 'success' ? ['✓', 'ok'] : isFailed(r) ? ['✗', 'bad'] : ['○', 'dim'];
const fileTarget = (f: { file: string; path: string }, repo: Core.GitHubRepo | null | undefined, branch: string | null): GitTarget =>
  ({ key: `file:${f.path}`, file: f.file, ...(repo && branch ? { url: `${repo.url}/blob/${branch.split('/').map(encodeURIComponent).join('/')}/${f.path.split('/').map(encodeURIComponent).join('/')}` } : {}) });
const commitTarget = (c: GitCommit, repo: Core.GitHubRepo | null | undefined): GitTarget =>
  ({ key: `commit:${c.sha}`, detail: { t: 'commit', sha: c.sha }, ...(repo ? { url: `${repo.url}/commit/${c.sha}` } : {}) });
const commitLine = (c: GitCommit, repo: Core.GitHubRepo | null | undefined, now: number): Line =>
  ({ parts: [[c.short, 'busy'], [`  ${c.subject}`, ''], [`  · ${c.author} · ${gitClock(c.ts, now)}`, 'dim']], target: commitTarget(c, repo), indent: 2 });
const branchUrl = (repo: Core.GitHubRepo | null | undefined, branch: string | null): string | undefined =>
  repo && branch ? `${repo.url}/tree/${branch.split('/').map(encodeURIComponent).join('/')}` : undefined;

function changesLines(c: GitChanges, now: number): Line[] {
  const repo = c.remote?.github;
  const lines: Line[] = [];
  const ab = [c.ahead && `${c.ahead} ahead`, c.behind && `${c.behind} behind`].filter(Boolean).join(' · ');
  lines.push({ parts: [['Branch  ', 'bold'], [c.branch ?? `detached at ${c.head ? shortSha(c.head) : 'no commit'}`, ''],
    [c.upstream ? `  → ${c.upstream}` : c.remote ? '  no upstream' : '  no remote', 'dim'], [ab ? `  · ${ab}` : '', 'busy']],
  target: { key: 'branch', url: branchUrl(repo, c.branch) } });
  const files = (title: string, list: GitFile[], letter: (f: GitFile) => string, tone: Tone): void => {
    if (!list.length) return;
    lines.push(blank, head(title, list.length));
    for (const f of list) lines.push({ parts: [[letter(f), tone], [`  ${f.path}`, ''], [f.from ? `  ← ${f.from}` : '', 'dim']], target: fileTarget(f, repo, c.branch), indent: 2 });
  };
  files('Conflicts', c.conflicted, (f) => f.xy, 'bad');
  files('Staged', c.staged, (f) => f.xy[0], 'ok');
  files('Not staged', c.unstaged, (f) => f.xy[1], 'bad');
  files('Untracked', c.untracked, () => '?', 'dim');
  if (!c.staged.length && !c.unstaged.length && !c.untracked.length && !c.conflicted.length) lines.push(blank, say('No uncommitted changes.'));
  if (c.unpushedBase) {
    lines.push(blank, head('Unpushed commits', c.unpushed.length, c.unpushedBase === 'upstream' ? `not on ${c.upstream}` : 'on no remote branch'));
    if (!c.unpushed.length) lines.push(say('Everything is pushed.'));
    for (const commit of c.unpushed) lines.push(commitLine(commit, repo, now));
  }
  return lines;
}

function editsLines(d: GitData, entries: Entry[], now: number): Line[] {
  const l = d.local!;
  const c = l.changes;
  const repo = c.remote?.github;
  const lines: Line[] = [];
  const since = d.startMs ? `since ${gitClock(d.startMs, now)} on ${c.branch ?? 'this HEAD'}` : '';
  lines.push(head('Commits during this session', l.commits ? l.commits.length : '?', since));
  if (!l.commits) lines.push(say('The session\'s start is not known to OAK\'s index, so its commits cannot be told apart.'));
  else if (!l.commits.length) lines.push(say('No commits on this branch since the session started.'));
  for (const commit of l.commits ?? []) lines.push(commitLine(commit, repo, now));
  const files = sessionFiles(entries, c);
  const outside = entries.filter((e) => e.access === 'written' && !e.byHand).length - files.length;
  lines.push(blank, head('Files this session edited', files.length, outside > 0 ? `${outside} more outside this repository` : ''));
  if (!files.length) lines.push(say('None in this repository yet.'));
  for (const f of files) {
    lines.push({ parts: [[f.mark, f.dirty ? 'bad' : 'dim'], [`  ${f.path}`, ''], [`  ${f.state}`, 'dim']], target: fileTarget(f, repo, c.branch), indent: 2 });
  }
  return lines;
}

function worktreeLines(l: Extract<GitLocal, { ok: true }>): Line[] {
  const repo = l.changes.remote?.github;
  const lines: Line[] = [head('Worktrees', l.worktrees.length, 'of this repository')];
  for (const w of l.worktrees) {
    const s = w.state;
    const state: [string, Tone] = !s ? ['not read', 'dim'] : 'error' in s ? [`state unavailable: ${s.error}`, 'dim']
      : s.changed ? [`${plural(s.changed, 'change')}`, 'bad'] : ['clean', 'ok'];
    const ab = s && 'changed' in s ? [s.ahead && `↑${s.ahead}`, s.behind && `↓${s.behind}`].filter(Boolean).join(' ') : '';
    const flags = [w.bare && 'bare', w.locked && 'locked', w.prunable && 'prunable', w.current && 'this session'].filter(Boolean).join(' · ');
    lines.push({ parts: [[w.current ? '● ' : '○ ', w.current ? 'ok' : 'dim'], [w.path, w.current ? 'bold' : ''], [`  ${w.branch ?? (w.detached ? 'detached' : '—')}`, 'busy'],
      [`  ${w.head ? shortSha(w.head) : ''}`, 'dim'], ['  ', ''], state, [ab ? `  ${ab}` : '', ''], [flags ? `  · ${flags}` : '', 'dim']],
    target: { key: `tree:${w.path}`, url: branchUrl(repo, w.branch) }, indent: 2 });
  }
  return lines;
}

const ghLines = (r: Extract<GhResult<unknown>, { ok: false }>): Line[] => [say(
  r.reason === 'missing' ? 'gh, the GitHub CLI, is not installed here, so this pane cannot read GitHub. The git rows still work.'
    : r.reason === 'auth' ? 'gh is not signed in to GitHub. Run gh auth login in a terminal; this pane never asks.'
      : r.reason === 'not-github' || r.reason === 'no-remote' ? `This repository's ${r.message}, so there is nothing to read on GitHub.` : `GitHub could not be read: ${r.message}`)];

function runLine(r: GhRun, now: number): Line {
  return { parts: [runMark(r), [`  ${r.workflow}`, 'bold'], [`  ${r.title}`, ''], [`  · ${r.event} · ${shortSha(r.sha)} · ${gitClock(r.createdMs, now)} · `, 'dim'],
    [isRunning(r) ? r.status.replace(/_/g, ' ') : r.conclusion.replace(/_/g, ' ') || 'completed', runMark(r)[1]]],
  target: { key: `run:${r.id}`, detail: { t: 'run', id: r.id }, url: r.url }, indent: 2 };
}

function ciLines(d: GitData, now: number): Line[] {
  const c = d.local!.changes;
  if (!d.ci) return [say('Reading the runs…')];
  if (!d.ci.ok) return ghLines(d.ci);
  const { branch, main } = d.ci.data;
  const lines: Line[] = [head(c.branch ?? 'This commit', plural(branch.length, 'run'), 'newest first')];
  if (!c.branch) lines.push(say('HEAD is detached: no branch to list runs for.'));
  else if (!branch.length) lines.push(say('No runs for this branch.'));
  for (const r of branch) lines.push(runLine(r, now));
  if (c.defaultBranch && c.defaultBranch !== c.branch) {
    lines.push(blank, head(c.defaultBranch, undefined, 'default branch · latest run of each workflow'));
    if (!main.length) lines.push(say('No runs.'));
    for (const r of main) lines.push(runLine(r, now));
  }
  return lines;
}

const checksText = (p: GhPr): [string, Tone][] => {
  const k = p.checks;
  if (!k.total) return [['no checks', 'dim']];
  const tone: Tone = k.failed ? 'bad' : k.pending ? 'busy' : 'ok';
  return [[`${k.failed ? '✗' : k.pending ? '●' : '✓'} checks`, tone], [` ${[k.failed && `${k.failed} failed`, k.pending && `${k.pending} running`, k.passed && `${k.passed} passed`, k.skipped && `${k.skipped} skipped`].filter(Boolean).join(', ')}`, '']];
};
const reviewText = (review: string): string => ({ APPROVED: 'approved', CHANGES_REQUESTED: 'changes requested', REVIEW_REQUIRED: 'review required' } as Record<string, string>)[review] ?? 'no review decision';
const mergeText = (p: GhPr): string => {
  const m = ({ MERGEABLE: 'mergeable', CONFLICTING: 'conflicts', UNKNOWN: 'mergeability not computed yet' } as Record<string, string>)[p.mergeable] ?? (p.mergeable.toLowerCase() || 'mergeability unknown');
  return p.mergeState && !['CLEAN', 'UNKNOWN'].includes(p.mergeState) ? `${m} (${p.mergeState.toLowerCase().replace(/_/g, ' ')})` : m;
};

function prLine(p: GhPr, now: number): Line {
  return { parts: [[`#${p.number}`, 'busy'], [`  ${p.title}`, 'bold'], [p.draft ? '  draft' : '', 'dim'], [`  · ${p.author || 'unknown'} · ${p.branch} → ${p.base}`, 'dim'],
    ['  ·  ', ''], ...checksText(p), [`  · ${reviewText(p.review)} · ${mergeText(p)} · updated ${gitClock(p.updatedMs, now)}`, 'dim']],
  target: { key: `pr:${p.number}`, detail: { t: 'pr', number: p.number }, url: p.url }, indent: 2 };
}

function prLines(d: GitData, now: number): Line[] {
  const c = d.local!.changes;
  if (!d.prs) return [say('Reading the pull requests…')];
  if (!d.prs.ok) return ghLines(d.prs);
  const prs = d.prs.data;
  const mine = prs.filter((p) => !!c.branch && p.branch === c.branch);
  const rest = prs.filter((p) => !mine.includes(p));
  const lines: Line[] = [head('This branch', c.branch ?? 'detached')];
  if (!mine.length) lines.push(say('No open pull request for this branch.'));
  for (const p of mine) lines.push(prLine(p, now));
  lines.push(blank, head('Open', rest.length, 'most recently updated first'));
  if (!rest.length) lines.push(say('No other open pull requests.'));
  for (const p of rest) lines.push(prLine(p, now));
  return lines;
}

function runDetailLines(r: GhRunDetail, now: number): Line[] {
  const run = r.run;
  const lines: Line[] = [{ parts: [runMark(run), [`  ${run.workflow}`, 'bold'], [`  run ${run.id}`, 'dim'], [`  ${isRunning(run) ? run.status.replace(/_/g, ' ') : run.conclusion.replace(/_/g, ' ')}`, runMark(run)[1]]] },
    { parts: [[run.title, '']] },
    { parts: [[`${run.branch} · ${run.event} · ${shortSha(run.sha)} · started ${gitClock(run.createdMs, now)} · updated ${gitClock(run.updatedMs, now)}`, 'dim']] },
    blank, head('Jobs', r.jobs.length)];
  if (!r.jobs.length) lines.push(say('No jobs yet.'));
  for (const job of r.jobs) {
    lines.push({ parts: [runMark(job), [`  ${job.name}`, ''], [`  ${isRunning(job) ? job.status.replace(/_/g, ' ') : job.conclusion.replace(/_/g, ' ')}`, 'dim']], indent: 2 });
    if (!isFailed(job) && !isRunning(job)) continue;
    for (const step of job.steps.filter((s) => isFailed(s) || isRunning(s))) {
      lines.push({ parts: [runMark(step), [`  ${step.number}. ${step.name}`, ''], [`  ${isRunning(step) ? step.status.replace(/_/g, ' ') : step.conclusion.replace(/_/g, ' ')}`, 'dim']], indent: 6 });
    }
    const log = r.logs[job.id];
    if (log) {
      lines.push({ parts: [[`The failed step's log, its last ${log.length} lines:`, 'dim']], indent: 6 });
      for (const row of log) lines.push({ parts: [[row, '']], indent: 8 });
    }
  }
  return lines;
}

function prDetailRows(p: GhPrDetail, now: number): { lines: Line[]; body: string } {
  const lines: Line[] = [{ parts: [[`#${p.number}`, 'busy'], [`  ${p.title}`, 'bold']] },
    { parts: [[`${p.state.toLowerCase() || 'open'}${p.draft ? ' · draft' : ''} · ${p.author || 'unknown'} · ${p.branch} → ${p.base} · +${p.additions} −${p.deletions} in ${plural(p.changedFiles, 'file')}`, 'dim']] },
    { parts: [[`Review: ${reviewText(p.review)} · ${mergeText(p)} · opened ${gitClock(p.createdMs, now)} · updated ${gitClock(p.updatedMs, now)}`, 'dim']] },
    blank, { parts: [['Checks', 'bold'], ['  ', ''], ...checksText(p)] }];
  const order = { failed: 0, pending: 1, passed: 2, skipped: 3 } as const;
  for (const k of [...p.checkList].sort((a, b) => order[a.state] - order[b.state] || a.name.localeCompare(b.name))) {
    const mark: [string, Tone] = k.state === 'passed' ? ['✓', 'ok'] : k.state === 'failed' ? ['✗', 'bad'] : k.state === 'pending' ? ['●', 'busy'] : ['○', 'dim'];
    lines.push({ parts: [mark, [`  ${k.name}`, ''], [`  ${k.detail}`, 'dim']], indent: 2 });
  }
  lines.push(blank, head('Description'));
  return { lines, body: p.body.trim() || '_No description._' };
}

export type GitDetailData =
  | { t: 'commit'; text: string | null }
  | { t: 'run'; result: GhResult<GhRunDetail> | null }
  | { t: 'pr'; result: GhResult<GhPrDetail> | null };

/**
 * A git tab's rows at `cols`: its list (an item under the cursor, `sel`), or the detail it shows. `status` is the line
 * under the tab bar: what the tab is and when it was read.
 */
export function gitDoc(view: { git: GitTabKind; sel?: string; detail?: GitDetail }, d: GitData, entries: Entry[], detail: GitDetailData | null,
  cols: number, depth: string, renderPatch: (patch: string) => { rows: string[]; src: number[] }, now = Date.now()): GitDoc {
  const l = d.local;
  const read = l ? `read ${new Date(l.readMs).toTimeString().slice(0, 8)}${d.localError ? ` · the last read failed: ${d.localError}` : ''}` : d.localError ? `could not be read: ${d.localError}` : 'reading…';
  const title = GIT_TITLES[view.git];
  if (!l) return layout([say(d.localError ? `Git could not read the work tree: ${d.localError}` : 'Reading the work tree…')], cols, depth, undefined, `${title} · ${read}`);
  const repo = l.changes.remote?.github;
  if (view.detail) {
    const x = view.detail;
    if (x.t === 'commit') {
      const text = detail?.t === 'commit' ? detail.text : null;
      const patch = renderPatch(text ?? 'Reading the commit…');
      return { ...patch, targets: [], selectable: [], cursor: -1, status: `${title} · commit ${shortSha(x.sha)} · read-only`, ...(repo ? { url: `${repo.url}/commit/${x.sha}` } : {}) };
    }
    if (x.t === 'run') {
      const r = detail?.t === 'run' ? detail.result : null;
      const url = r?.ok ? r.data.run.url : undefined;
      const at = r ? ` · read ${new Date(r.at).toTimeString().slice(0, 8)}` : ' · reading…';
      if (!r || !r.ok) return layout(r ? ghLines(r) : [say('Reading the run…')], cols, depth, undefined, `CI · run ${x.id}${at}`, url);
      return layout(runDetailLines(r.data, now), cols, depth, undefined, `CI · run ${x.id}${isRunning(r.data.run) ? ' · in progress' : ''}${at}`, url);
    }
    const r = detail?.t === 'pr' ? detail.result : null;
    const at = r ? ` · read ${new Date(r.at).toTimeString().slice(0, 8)}` : ' · reading…';
    if (!r || !r.ok) return layout(r ? ghLines(r) : [say('Reading the pull request…')], cols, depth, undefined, `PRs · #${x.number}${at}`);
    const { lines, body } = prDetailRows(r.data, now);
    const top = layout(lines, cols, depth, undefined, `PRs · #${x.number}${at}`, r.data.url);
    // The description is markdown, drawn as a document is (and cleaned as one: it is someone else's text).
    const md = renderDoc(body, Math.max(4, cols - 2), { markdown: true, depth });
    return { ...top, rows: [...top.rows, ...md.rows.map((row) => '  ' + row)], src: [...top.src, ...md.src.map((s) => s + top.rows.length)] };
  }
  const lines = view.git === 'changes' ? changesLines(l.changes, now) : view.git === 'edits' ? editsLines(d, entries, now)
    : view.git === 'worktrees' ? worktreeLines(l) : view.git === 'ci' ? ciLines(d, now) : prLines(d, now);
  const gh = view.git === 'ci' ? d.ci : view.git === 'prs' ? d.prs : null;
  const ghRead = gh ? ` · GitHub read ${new Date(gh.at).toTimeString().slice(0, 8)}` : view.git === 'ci' || view.git === 'prs' ? ' · GitHub reading…' : '';
  return layout(lines, cols, depth, view.sel, `${title} · ${l.changes.branch ?? 'detached'} · ${read}${ghRead}`);
}

/** A git tab's keys (docsKey calls it first): the list's cursor, enter, `w` for GitHub and `r` to read again; in a
 *  detail, back to the list. Null leaves the key to the pane's own (scrolling, find, tabs). */
export type GitKeyResult = { sel?: string; scroll?: number; detail?: GitDetail | null; effect?: { t: 'diff'; file: string } | { t: 'browse'; url: string } | { t: 'git-refresh' }; message?: string } | null;
export function gitKey(view: { sel?: string; detail?: GitDetail; listScroll?: number }, scroll: number, k: { key: string; ctrl: boolean; alt: boolean }, page: number, doc: GitDoc | null): GitKeyResult {
  const plain = !k.ctrl && !k.alt;
  if (plain && k.key === 'r') return { effect: { t: 'git-refresh' } };
  if (view.detail) {
    if (plain && ['escape', 'q', 'backspace', 'h', 'left'].includes(k.key)) return { detail: null, scroll: view.listScroll ?? 0 };
    if (plain && k.key === 'w') return doc?.url ? { effect: { t: 'browse', url: doc.url } } : { message: 'This has no GitHub page: the repository is not on GitHub.' };
    return null;
  }
  if (!doc) return null;
  const at = doc.selectable.indexOf(doc.cursor);
  const target = doc.cursor >= 0 ? doc.targets[doc.cursor] : null;
  if (plain && k.key === 'w') return target?.url ? { effect: { t: 'browse', url: target.url } } : { message: 'This row has no GitHub page: the repository is not on GitHub, or the branch is detached.' };
  if (plain && k.key === 'enter') {
    if (target?.file) return { effect: { t: 'diff', file: target.file } };
    if (target?.detail) return { detail: target.detail, scroll: 0 };
    return null;
  }
  if (!doc.selectable.length) return null;
  const rowOf = (line: number): number => doc.src[line] ?? doc.rows.length;
  const last = doc.selectable.length - 1;
  const pageRows = Math.max(1, page - 1);
  // An item at a time, a page of rows at a time (to the first item that far on, or back), or to the first or last.
  const rows = k.ctrl && !k.alt && k.key === 'u' ? -Math.max(1, Math.floor(page / 2))
    : plain ? ({ ' ': pageRows, pgdn: pageRows, b: -pageRows, pgup: -pageRows } as Record<string, number>)[k.key] ?? 0 : 0;
  const items = plain ? ({ j: 1, down: 1, k: -1, up: -1, g: -Infinity, home: -Infinity, G: Infinity, end: Infinity } as Record<string, number>)[k.key] ?? 0 : 0;
  if (!rows && !items) return null;
  let next: number;
  if (items) next = Math.max(0, Math.min(last, at + items));
  else {
    const want = rowOf(doc.cursor) + rows;
    next = rows > 0 ? doc.selectable.findIndex((line) => rowOf(line) >= want) : last - [...doc.selectable].reverse().findIndex((line) => rowOf(line) <= want);
    if (next > last) next = -1;
    if (next < 0) next = rows > 0 ? last : 0;
  }
  const line = doc.selectable[next];
  const first = rowOf(line), end = rowOf(line + 1);
  const max = Math.max(0, doc.rows.length - page);
  // The page follows the cursor; the first item brings the top of the tab (its heading) into view.
  const top = next === 0 ? 0 : first < scroll ? first : end > scroll + page ? Math.min(first, end - page) : scroll;
  return { sel: doc.targets[line]!.key, scroll: Math.max(0, Math.min(max, top)) };
}

// --- the reads --------------------------------------------------------------------------------------------------------

/** How often the work tree is read while the list or a git tab is shown, and while the pane is on its rail. */
export const GIT_LOCAL_MS = 2000;
export const GIT_RAIL_MS = 10000;
/** How often GitHub is read while a CI or PR row or tab is shown: faster while a run is under way. */
export const GH_REFRESH_MS = 30000;
export const GH_RUNNING_MS = 10000;

/** What is on screen, as far as the reads are concerned. */
export interface GitShown {
  /** The list is the pane's active tab. */
  list: boolean;
  /** The pane is on its rail, which shows the rows' compact forms. */
  rail: boolean;
  /** The git tab shown, and its detail. */
  tab: GitTabKind | null;
  detail?: GitDetail;
  /** Whether the list shows its CI or PR row: asked only when a GitHub read is due. */
  ghRows?(): boolean;
}

export interface GitSourceOptions {
  core: typeof Core;
  env?: NodeJS.ProcessEnv;
  cwd(): string | null;
  session(): string | null;
  /** New data: the controller sets the rows again and paints. */
  changed(): void;
}

/** The git rows' reads for one pane: started by `tick` when due, each kind one at a time; a reset drops what is under way. */
export function createGitSource(o: GitSourceOptions) {
  const c = o.core;
  let data = emptyGitData();
  let version = 0;
  let gen = 0;
  let reads: GitReads = c.gitReads();
  // `localDone`: a tree read ended since the last tick (`tick`, its time).
  const t = { local: 0, localBusy: false, localDone: false, tick: 0, details: 0, ci: 0, ciBusy: false, prs: 0, prsBusy: false, start: 0 };
  const details = new Map<string, { data: GitDetailData; at: number; busy: boolean }>();
  const detailKey = (x: GitDetail): string => x.t === 'commit' ? `commit:${x.sha}` : x.t === 'run' ? `run:${x.id}` : `pr:${x.number}`;
  const bump = (): void => { version++; o.changed(); };

  const readLocal = (worktreeDetails: boolean, now: number): void => {
    const g = gen;
    const dir = o.cwd();
    const session = o.session();
    // The session's start, from the index: once, and again every 30 s while it is unknown.
    if (session && data.startMs === null && now - t.start >= 30000) { t.start = now; try { data.startMs = c.sessionStartMs(session); } catch { /* unknown */ } }
    t.local = now;
    if (worktreeDetails) t.details = now;
    t.localBusy = true;
    void c.readGitLocal(dir, { sinceMs: data.startMs, worktreeDetails, reads, env: o.env }).then((r) => {
      if (g !== gen) return;
      t.localBusy = false;
      t.localDone = true;
      if (r.ok) {
        // A read without the other worktrees' state keeps what the last detailed read found.
        if (!worktreeDetails && data.local) for (const w of r.worktrees) if (!w.current) w.state = data.local.worktrees.find((x) => x.path === w.path)?.state;
        data = { ...data, local: r, localError: '', notRepo: false };
      } else if (r.reason === 'not-a-repo') data = { ...emptyGitData(), notRepo: true, startMs: data.startMs };
      else data = { ...data, localError: r.error };
      bump();
    });
  };
  const readGh = (which: 'ci' | 'prs', now: number): void => {
    const l = data.local;
    if (!l) return;
    const g = gen;
    const target = c.ghTarget(l.changes);
    t[which] = now;
    if (!target.ok) {
      const failed = { ok: false as const, reason: target.reason, message: target.message, at: Date.now() };
      if (which === 'ci') data = { ...data, ci: failed }; else data = { ...data, prs: failed };
      return bump();
    }
    const root = l.changes.root;
    if (which === 'ci') {
      t.ciBusy = true;
      void c.readGitHubRuns(root, target.repo, l.changes.branch, l.changes.defaultBranch, { reads, env: o.env }).then((r) => {
        if (g !== gen) return;
        t.ciBusy = false;
        data = { ...data, ci: r };
        bump();
      });
    } else {
      t.prsBusy = true;
      void c.readGitHubPrs(root, target.repo, { reads, env: o.env }).then((r) => {
        if (g !== gen) return;
        t.prsBusy = false;
        data = { ...data, prs: r };
        bump();
      });
    }
  };
  const readDetail = (x: GitDetail, now: number): void => {
    const l = data.local;
    if (!l) return;
    const key = detailKey(x);
    const was = details.get(key);
    const entry = { data: was?.data ?? ({ t: x.t, ...(x.t === 'commit' ? { text: null } : { result: null }) } as GitDetailData), at: now, busy: true };
    details.set(key, entry);
    const g = gen;
    const done = (next: GitDetailData): void => {
      if (g !== gen || details.get(key) !== entry) return;
      entry.busy = false;
      entry.data = next;
      bump();
    };
    if (x.t === 'commit') { void c.readCommitPatch(l.changes.root, x.sha, reads).then((text) => done({ t: 'commit', text })); return; }
    const target = c.ghTarget(l.changes);
    if (!target.ok) return done({ t: x.t, result: { ok: false, reason: target.reason, message: target.message, at: Date.now() } } as GitDetailData);
    if (x.t === 'run') void c.readGitHubRun(l.changes.root, target.repo, x.id, { reads, env: o.env }).then((result) => done({ t: 'run', result }));
    else void c.readGitHubPr(l.changes.root, target.repo, x.number, { reads, env: o.env }).then((result) => done({ t: 'pr', result }));
  };
  const ciRunning = (): boolean => !!data.ci?.ok && [...data.ci.data.branch, ...data.ci.data.main].some((r) => isRunning(r));

  return {
    get data(): GitData { return data; },
    get version(): number { return version; },
    /** A read is under way. */
    get busy(): boolean { return t.localBusy || t.ciBusy || t.prsBusy || [...details.values()].some((d) => d.busy); },
    detail(x: GitDetail): GitDetailData | null { return details.get(detailKey(x))?.data ?? null; },
    /** Start what is due for what is shown. True when a read started. */
    tick(shown: GitShown, now = Date.now()): boolean {
      const fresh = t.localDone && now - t.tick <= 1000;
      t.localDone = false;
      t.tick = now;
      if (data.notRepo && now - t.local < GIT_RAIL_MS) return false;
      const visible = shown.list || shown.rail || !!shown.tab;
      if (!visible) return false;
      let started = false;
      // GitHub is read for the branch and remote the tree's newest read found: never while a read of it is under way (after
      // `r`, the remote may have changed). On the list, only while its CI or PR row is on screen; asked only when a read is due.
      const gh = (): { ci: boolean; prs: boolean } => {
        if (!data.local || t.localBusy) return { ci: false, prs: false };
        const ciDue = !t.ciBusy && now - t.ci >= (ciRunning() ? GH_RUNNING_MS : GH_REFRESH_MS);
        const prsDue = !t.prsBusy && now - t.prs >= GH_REFRESH_MS;
        if (!ciDue && !prsDue) return { ci: false, prs: false };
        const rows = shown.list && (shown.ghRows?.() ?? true);
        return { ci: ciDue && (shown.tab === 'ci' || shown.rail || rows), prs: prsDue && (shown.tab === 'prs' || shown.rail || rows) };
      };
      // The detail shown (a commit, a run, a PR), when it is due: read after the tree's read, never during it.
      const detailDue = (): GitDetail | null => {
        if (!data.local || t.localBusy || !shown.detail) return null;
        const x = shown.detail;
        const d = details.get(detailKey(x));
        const live = x.t === 'run' && d?.data.t === 'run' && d.data.result?.ok && isRunning(d.data.result.data.run);
        const due = !d ? 0 : x.t === 'commit' ? Infinity : live ? GH_RUNNING_MS : GH_REFRESH_MS;
        return !d?.busy && (!d || now - d.at >= due) ? x : null;
      };
      const localDue = !t.localBusy && now - t.local >= (shown.list || shown.tab ? GIT_LOCAL_MS : GIT_RAIL_MS);
      // A tree read that takes most of its interval is due again at the first tick after it ends, and would keep GitHub
      // and the detail shown waiting for good: when a read ended since the last tick, a moment ago, a due GitHub read or
      // detail goes first and the tree waits one tick.
      const first = localDue && fresh ? gh() : null;
      const firstDetail = localDue && fresh ? detailDue() : null;
      if (localDue && !first?.ci && !first?.prs && !firstDetail) {
        // The other worktrees' state: every read while their tab is shown, every 10 s while the list is.
        readLocal(shown.tab === 'worktrees' || (shown.list && now - t.details >= 10000), now);
        started = true;
      }
      const go = first ?? gh();
      if (go.ci) { readGh('ci', now); started = true; }
      if (go.prs) { readGh('prs', now); started = true; }
      const detail = firstDetail ?? detailDue();
      if (detail) { readDetail(detail, now); started = true; }
      return started;
    },
    /** `r`: read everything shown again at the next tick. */
    force(): void { t.local = 0; t.localDone = false; t.ci = 0; t.prs = 0; t.details = 0; for (const d of details.values()) d.at = 0; },
    /** A detail no tab shows any more is dropped. */
    keep(shown: GitDetail[]): void { const keys = new Set(shown.map(detailKey)); for (const k of details.keys()) if (!keys.has(k)) details.delete(k); },
    reset(): void {
      gen++;
      for (const child of reads.children) child.kill();
      reads = c.gitReads();
      data = emptyGitData();
      details.clear();
      Object.assign(t, { local: 0, localBusy: false, localDone: false, tick: 0, details: 0, ci: 0, ciBusy: false, prs: 0, prsBusy: false, start: 0 });
      version++;
    },
    stop(): void { gen++; for (const child of reads.children) child.kill(); reads = c.gitReads(); t.localBusy = t.ciBusy = t.prsBusy = false; },
  };
}
export type GitSource = ReturnType<typeof createGitSource>;
