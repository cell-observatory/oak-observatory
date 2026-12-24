// A synthetic repository for the docs pane's Git and GitHub rows, and a fake `gh` that serves fixture JSON.
//
// The repository: `main` with one commit; `feature/synthetic` tracking `origin/feature/synthetic`, two commits ahead
// of it (both made after the session started); a second worktree on `other-branch` with a change; and in the session's
// tree a staged file, two changed ones and an untracked one. The remote is named like a GitHub repository, but nothing
// is ever fetched or pushed: its refs are written locally.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const T0 = Date.parse('2026-03-02T14:00:00Z');
const REPO = 'example-org/example-repo';
const BRANCH = 'feature/synthetic';

function sh(cwd, args, at) {
  const env = { ...process.env, GIT_AUTHOR_NAME: 'Test Author', GIT_AUTHOR_EMAIL: 'author@example.invalid', GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'author@example.invalid', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  if (at) env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = `@${Math.floor(at / 1000)} +0000`;
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
}

/** The repository, under `dir`. `remote` is the remote's URL (a GitHub one by default). */
function makeRepo(dir, o = {}) {
  const work = path.join(dir, 'work');
  fs.mkdirSync(work, { recursive: true });
  const git = (args, at) => sh(work, args, at);
  const write = (name, body) => { fs.mkdirSync(path.dirname(path.join(work, name)), { recursive: true }); fs.writeFileSync(path.join(work, name), body); };
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'Test Author']);
  git(['config', 'user.email', 'author@example.invalid']);
  write('a.txt', 'a\n'); write('b.txt', 'b\n'); write('c.txt', 'c\n'); write('src/kept.txt', 'kept\n');
  git(['add', '.']);
  git(['commit', '-q', '-m', 'Initial commit'], T0);
  const base = git(['rev-parse', 'HEAD']);
  git(['remote', 'add', 'origin', o.remote ?? `https://github.com/${REPO}.git`]);
  git(['update-ref', 'refs/remotes/origin/main', base]);
  git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
  git(['checkout', '-q', '-b', BRANCH]);
  write('a.txt', 'a\nfirst\n');
  git(['commit', '-q', '-am', 'Pushed work'], T0 + 10 * 60000);
  git(['update-ref', `refs/remotes/origin/${BRANCH}`, git(['rev-parse', 'HEAD'])]);
  git(['config', `branch.${BRANCH}.remote`, 'origin']);
  git(['config', `branch.${BRANCH}.merge`, `refs/heads/${BRANCH}`]);
  // The session starts at T0 + 20 min: these two commits are its.
  write('src/kept.txt', 'kept\nby the session\n');
  git(['commit', '-q', '-am', 'Session commit one'], T0 + 30 * 60000);
  write('d.txt', 'd\n');
  git(['add', 'd.txt']);
  git(['commit', '-q', '-m', 'Session commit two'], T0 + 40 * 60000);
  // A second worktree, with a change of its own.
  const other = path.join(dir, 'other-tree');
  git(['worktree', 'add', '-q', '-b', 'other-branch', other, base]);
  fs.writeFileSync(path.join(other, 'a.txt'), 'changed in the other tree\n');
  // The session's tree: b staged, a and c changed, notes.md new.
  write('b.txt', 'b\nstaged\n');
  git(['add', 'b.txt']);
  write('a.txt', 'a\nfirst\nunstaged\n');
  write('c.txt', 'c\nunstaged\n');
  write('notes.md', '# Notes\n');
  return { work, other, base, git, sessionStart: T0 + 20 * 60000,
    entries: [
      { file: path.join(work, 'a.txt'), ts: T0 + 50 * 60000, access: 'written' },
      { file: path.join(work, 'b.txt'), ts: T0 + 49 * 60000, access: 'written' },
      { file: path.join(work, 'notes.md'), ts: T0 + 48 * 60000, access: 'written' },
      { file: path.join(work, 'src/kept.txt'), ts: T0 + 29 * 60000, access: 'written' },
      { file: path.join(work, 'c.txt'), ts: T0 + 28 * 60000, access: 'read' },
      { file: path.join(dir, 'outside.md'), ts: T0 + 27 * 60000, access: 'written' },
    ] };
}

const run = (id, over = {}) => ({ databaseId: id, name: 'CI', workflowName: 'CI', displayTitle: 'Session commit two', headBranch: BRANCH, headSha: 'c0ffee0000000000000000000000000000000000',
  event: 'push', status: 'completed', conclusion: 'success', createdAt: '2026-03-02T14:41:00Z', updatedAt: '2026-03-02T14:45:00Z',
  url: `https://github.com/${REPO}/actions/runs/${id}`, ...over });
const check = (name, status, conclusion) => ({ __typename: 'CheckRun', name, status, conclusion, workflowName: 'CI', detailsUrl: `https://github.com/${REPO}/actions/runs/1` });
const pr = (n, over = {}) => ({ number: n, title: `Synthetic change ${n}`, headRefName: `topic-${n}`, baseRefName: 'main', author: { login: 'test-user' }, isDraft: false,
  reviewDecision: 'REVIEW_REQUIRED', mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED', statusCheckRollup: [check('build', 'COMPLETED', 'SUCCESS')],
  url: `https://github.com/${REPO}/pull/${n}`, updatedAt: '2026-03-02T13:00:00Z', ...over });

/** The fixture JSON gh serves, by file. */
function ghFixtures() {
  return {
    'runs-feature': [
      run(1003, { status: 'in_progress', conclusion: '', createdAt: '2026-03-02T14:41:00Z' }),
      run(1002, { name: 'Lint', workflowName: 'Lint', conclusion: 'failure', createdAt: '2026-03-02T14:40:30Z', displayTitle: 'Session commit two' }),
      run(1001, { conclusion: 'success', createdAt: '2026-03-02T14:11:00Z', displayTitle: 'Pushed work' }),
    ],
    'runs-main': [run(900, { headBranch: 'main', displayTitle: 'Initial commit', createdAt: '2026-03-02T14:01:00Z' })],
    prs: [
      pr(7, { title: 'Another synthetic change', updatedAt: '2026-03-02T14:55:00Z' }),
      pr(12, { title: 'The synthetic feature', headRefName: BRANCH, reviewDecision: 'CHANGES_REQUESTED', mergeStateStatus: 'UNSTABLE', updatedAt: '2026-03-02T14:50:00Z',
        statusCheckRollup: [check('build', 'COMPLETED', 'SUCCESS'), check('lint', 'COMPLETED', 'FAILURE'), check('test', 'IN_PROGRESS', ''),
          { __typename: 'StatusContext', context: 'deploy/preview', state: 'SUCCESS', targetUrl: 'https://example.invalid/preview' }] }),
    ],
    'run-1002': { ...run(1002, { name: 'Lint', workflowName: 'Lint', conclusion: 'failure' }), jobs: [
      { databaseId: 5001, name: 'lint', status: 'completed', conclusion: 'failure', url: `https://github.com/${REPO}/actions/runs/1002/job/5001`,
        steps: [{ number: 1, name: 'Set up job', status: 'completed', conclusion: 'success' }, { number: 4, name: 'Run the linter', status: 'completed', conclusion: 'failure' }] },
      { databaseId: 5002, name: 'format', status: 'completed', conclusion: 'success', url: '', steps: [] }] },
    'run-1003': { ...run(1003, { status: 'in_progress', conclusion: '' }), jobs: [
      { databaseId: 5003, name: 'build', status: 'in_progress', conclusion: '', url: '', steps: [{ number: 3, name: 'Compile', status: 'in_progress', conclusion: '' }] }] },
    'log-5001': Array.from({ length: 60 }, (_, i) => `lint\tRun the linter\t2026-03-02T14:42:${String(i % 60).padStart(2, '0')}.0000000Z log line ${i + 1}`).join('\n')
      + '\nlint\tRun the linter\t2026-03-02T14:43:00.0000000Z \x1b]0;PWNED\x07error: synthetic lint failure\n',
    'pr-12': { ...pr(12, { title: 'The synthetic feature', headRefName: BRANCH, reviewDecision: 'CHANGES_REQUESTED', mergeStateStatus: 'UNSTABLE', updatedAt: '2026-03-02T14:50:00Z',
      statusCheckRollup: [check('build', 'COMPLETED', 'SUCCESS'), check('lint', 'COMPLETED', 'FAILURE'), check('test', 'IN_PROGRESS', ''),
        { __typename: 'StatusContext', context: 'deploy/preview', state: 'SUCCESS', targetUrl: 'https://example.invalid/preview' }] }),
    body: '## Summary\n\nAdds the **synthetic** feature.\n\n- one\n- two\n', state: 'OPEN', additions: 12, deletions: 3, changedFiles: 2, createdAt: '2026-03-02T14:20:00Z' },
  };
}

/** A fake `gh` in `dir/bin`: it logs each call's arguments to `dir/gh-log`, serves `dir/gh/<name>.json`, and for
 *  `dir/gh-mode` = auth answers as gh does when it is not signed in. Rewrite a fixture file to change what it serves. */
function fakeGh(dir) {
  const bin = path.join(dir, 'bin');
  const data = path.join(dir, 'gh');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(data, { recursive: true });
  for (const [name, value] of Object.entries(ghFixtures())) fs.writeFileSync(path.join(data, `${name}.json`), typeof value === 'string' ? value : JSON.stringify(value));
  const log = path.join(dir, 'gh-log');
  const mode = path.join(dir, 'gh-mode');
  const script = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, promptDisabled: process.env.GH_PROMPT_DISABLED ?? null, stdinTTY: !!process.stdin.isTTY }) + '\\n');
const mode = fs.existsSync(${JSON.stringify(mode)}) ? fs.readFileSync(${JSON.stringify(mode)}, 'utf8').trim() : '';
if (mode === 'auth') { process.stderr.write('To get started with GitHub CLI, please run:  gh auth login\\n'); process.exit(4); }
const at = (flag) => args[args.indexOf(flag) + 1];
const serve = (name) => {
  const file = path.join(${JSON.stringify(data)}, name + '.json');
  if (!fs.existsSync(file)) { process.stderr.write('fake gh: no fixture ' + name + '\\n'); process.exit(1); }
  process.stdout.write(fs.readFileSync(file, 'utf8'));
};
if (args[0] === 'run' && args[1] === 'list') serve(at('--branch') === 'main' ? 'runs-main' : 'runs-feature');
else if (args[0] === 'run' && args[1] === 'view' && args.includes('--log-failed')) serve('log-' + at('--job'));
else if (args[0] === 'run' && args[1] === 'view') serve('run-' + args[2]);
else if (args[0] === 'pr' && args[1] === 'list') serve('prs');
else if (args[0] === 'pr' && args[1] === 'view') serve('pr-' + args[2]);
else { process.stderr.write('fake gh: unexpected ' + args.join(' ') + '\\n'); process.exit(1); }
`;
  fs.writeFileSync(path.join(bin, 'gh'), script, { mode: 0o755 });
  // A browser opener that records the page it was asked to open.
  const opened = path.join(dir, 'opened');
  for (const name of ['xdg-open', 'open']) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$1" >> '${opened}'\n`, { mode: 0o755 });
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l).args) : [];
  const env = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { bin, data, log, mode, opened, calls, env,
    set: (name, value) => fs.writeFileSync(path.join(data, `${name}.json`), typeof value === 'string' ? value : JSON.stringify(value)),
    get: (name) => JSON.parse(fs.readFileSync(path.join(data, `${name}.json`), 'utf8')) };
}

module.exports = { makeRepo, fakeGh, ghFixtures, sh, T0, REPO, BRANCH };
