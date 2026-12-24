// The docs pane's Git and GitHub rows (docs-git.ts, core session-git.ts): their labels and rail forms, their tabs, enter
// and w on each kind of item, gh missing or signed out, a remote that is not GitHub, no repository, a running run that
// completes, the read cadence, and that no read takes the index's lock. A synthetic repository and a fake gh serve every
// read (fixtures/git-fixture.cjs); nothing reaches GitHub.
process.env.TZ = 'America/New_York';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const tui = require('../dist');
const core = require('../../core/dist');
const git = require('../dist/docs-git');
const { readDocsDiff } = require('../dist/docs-diff');
const fx = require('./fixtures/git-fixture.cjs');

const skip = process.platform === 'win32' && 'POSIX fixtures (a shebang gh, sh openers)';
const SID = '0d0c0000-0000-4000-8000-00000000617a';
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
const { stripSgr, displayWidth } = require('../dist/textwidth');
const plain = (lines) => lines.map((l) => stripSgr(l).replace(/\s+$/, ''));

/** A git binary alone on a PATH: no gh. */
function gitOnlyBin(dir) {
  const bin = path.join(dir, 'git-only');
  fs.mkdirSync(bin, { recursive: true });
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  fs.symlinkSync(real, path.join(bin, 'git'));
  return bin;
}

/** A controller over the fixture repository (or a plain folder), with the fake gh first on PATH. */
function setup(t, o = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oak-docs-git-')));
  const r = o.noRepo ? null : fx.makeRepo(dir, o);
  const gh = fx.fakeGh(dir);
  const before = process.env.PATH;
  process.env.PATH = o.noGh ? gitOnlyBin(dir) : gh.bin + path.delimiter + before;
  const counts = { local: 0, runs: 0, prs: 0 };
  const fake = { ...core, sessionHere: () => true, sessionReplica: () => null, sessionStartMs: () => r?.sessionStart ?? null,
    listSessionDocs: () => ({ ok: true, files: o.files ? o.files() : r ? r.entries : [], behind: false, indexBehind: false, agent: 'claude', title: 'Synthetic session', cwd: r ? r.work : dir, sources: [] }),
    listSessionTranscripts: () => ({ subagents: [], sideChats: [] }), logPath: () => path.join(dir, 'none.log'),
    readGitLocal: (...a) => { counts.local++; return core.readGitLocal(...a); },
    readGitHubRuns: (...a) => { counts.runs++; return core.readGitHubRuns(...a); },
    readGitHubPrs: (...a) => { counts.prs++; return core.readGitHubPrs(...a); } };
  const writes = [];
  const env = { ...process.env, DISPLAY: o.display === false ? '' : ':99', WAYLAND_DISPLAY: '' };
  const c = tui.createDocsController({ core: fake, depth: 'none', env,
    listingRead: async ({ session }) => ({ session, listed: fake.listSessionDocs(), store: { copy: null }, transcripts: fake.listSessionTranscripts() }), write: (s) => writes.push(s) });
  t.after(() => { c.close(); process.env.PATH = before; fs.rmSync(dir, { recursive: true, force: true }); });
  c.resize(100, 40);
  c.retarget({ session: SID, kind: 'claude', cwd: r ? r.work : dir });
  const key = (k, mods = {}) => c.handle({ t: 'key', key: k, ctrl: false, alt: false, shift: false, ...mods });
  const frame = () => { c.prepare(); return plain(tui.docsLayout(c.state, 100, 40, c.snapshot().doc, 'none').lines); };
  const wait = async (cond, what, ms = 10000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) assert.fail(`timed out waiting for ${what}`);
      c.tick();
      await sleep(25);
    }
  };
  const labels = () => (c.state.git?.rows ?? []).map((row) => row.label);
  const settled = () => !!c.state.git && !labels().some((l) => /reading/.test(l));
  /** The shown tab once its reads are in. */
  const shown = async (what) => wait(() => { c.prepare(); const d = c.snapshot().doc; return !!d && !/reading…/.test(d.status ?? '') && !/Reading/.test(d.rows.join('\n')); }, what);
  return { dir, r, gh, c, key, frame, wait, labels, settled, shown, counts, writes };
}

test('git rows: the labels count the changes, the session\'s commits and files, the worktrees, CI and PRs; they sit after the Tracelet row, before the files', { skip }, async (t) => {
  const s = setup(t);
  await s.wait(s.settled, 'the rows');
  assert.deepEqual(s.labels(), [
    'Changes · 1 staged · 2 modified · 1 untracked · 2 ahead',
    'Commits & edits · 2 commits · 4 files · 3 uncommitted',
    'Worktrees · 2 · 2 with changes',
    'CI · 1 running · 1 failed',
    'PRs · 2 open · 1 failing checks',
  ]);
  const items = tui.chooserItems(s.c.state);
  assert.deepEqual(items.map((i) => i.kind).slice(0, 7), ['store', 'git', 'git', 'git', 'git', 'git', 'file']);
  // The cursor stays on the newest file: the rows arrived after the list, and enter still opens it.
  assert.equal(items[s.c.state.cursor].kind, 'file');
  assert.equal(items[s.c.state.cursor].entry.file, s.r.entries[0].file);
  const f = s.frame();
  const at = f.findIndex((l) => /^Git {2}feature\/synthetic$/.test(l));
  assert.ok(at > 0, f.join('\n'));
  assert.ok(f.findIndex((l) => l.includes('≡ Tracelet')) < at && at < f.findIndex((l) => /^Files {2}6$/.test(l)), 'Tracelet, Git, then Files');
  assert.ok(f.includes('  ▶ CI · 1 running · 1 failed'), f.join('\n'));
  // The filter matches a row's label.
  for (const ch of 'running') s.key(ch);
  assert.deepEqual(tui.chooserItems(s.c.state).filter((i) => i.kind === 'git').map((i) => i.git), ['ci']);
});

test('git rows: the cursor starts on the newest file, also when the first file arrives after the rows, and when the filter is cleared', { skip }, async (t) => {
  let files = [];
  const s = setup(t, { files: () => files });
  await s.wait(s.settled, 'the rows');
  const item = () => tui.chooserItems(s.c.state)[s.c.state.cursor];
  // Only the rows above the files are listed: the cursor is on the first by default, not by choice.
  assert.equal(item()?.kind, 'store');
  files = s.r.entries;
  fs.writeFileSync(path.join(s.dir, 'none.log'), '{}\n'); // the session's log changed: the list is read again
  await s.wait(() => s.c.state.entries.length > 0, 'the files', 15000);
  assert.equal(item()?.kind, 'file', 'the first file to arrive takes the cursor from the Tracelet row');
  assert.equal(item().entry.file, s.r.entries[0].file);
  // A filter typed and cleared puts it back on the newest file, past the Tracelet and git rows.
  s.key('t');
  s.key('escape');
  assert.equal(item()?.kind, 'file');
  assert.equal(item().entry.file, s.r.entries[0].file);
});

test('git rows: each row\'s rail form says what it has to report, and is absent when there is nothing', () => {
  const fixtures = fx.ghFixtures();
  const files = (n) => Array.from({ length: n }, (_, i) => ({ path: `f${i}`, file: `/w/f${i}`, xy: '.M' }));
  const local = (over = {}) => ({ ok: true, readMs: 0, durationMs: 0, commits: [], worktrees: [],
    changes: { root: '/w', branch: fx.BRANCH, head: 'a'.repeat(40), upstream: `origin/${fx.BRANCH}`, ahead: 0, behind: 0, staged: [], unstaged: [], untracked: [], conflicted: [],
      unpushed: [], unpushedBase: 'upstream', remote: null, defaultBranch: 'main', ...over } });
  const run = (status, conclusion, workflow = 'CI') => ({ id: 1, workflow, title: '', branch: fx.BRANCH, sha: '', event: 'push', status, conclusion, createdMs: 1, updatedMs: 1, url: '' });
  const pr = (checks) => ({ number: 1, title: '', branch: fx.BRANCH, base: 'main', author: '', draft: false, review: '', mergeable: '', mergeState: '', checks, url: '', updatedMs: 0 });
  const rails = (d) => Object.fromEntries(git.gitRows({ ...git.emptyGitData(), ...d }, []).rows.map((r) => [r.git, r.rail ?? null]));
  const ok = (data) => ({ ok: true, at: 0, data });
  const checks = (o) => ({ total: 0, passed: 0, failed: 0, pending: 0, skipped: 0, ...o });
  // Uncommitted changes and unpushed commits.
  assert.deepEqual(rails({ local: local({ unstaged: files(3), untracked: files(1).map((f) => ({ ...f, path: 'n', xy: '??' })), ahead: 2 }) }).changes, { text: '± 4 ⇡ 2', tone: 'warn' });
  assert.deepEqual(rails({ local: local({ ahead: 2 }) }).changes, { text: '⇡ 2', tone: 'warn' });
  assert.deepEqual(rails({ local: local({ unstaged: files(1) }) }).changes, { text: '± 1', tone: 'warn' });
  // CI: running first, then failed, then passing; nothing without runs.
  assert.deepEqual(rails({ local: local(), ci: ok({ branch: [run('in_progress', ''), run('completed', 'failure', 'Lint')], main: [] }) }).ci, { text: 'CI ●', tone: 'busy' });
  assert.deepEqual(rails({ local: local(), ci: ok({ branch: [run('completed', 'failure')], main: [] }) }).ci, { text: 'CI ✗', tone: 'bad' });
  assert.deepEqual(rails({ local: local(), ci: ok({ branch: [run('completed', 'success')], main: [] }) }).ci, { text: 'CI ✓', tone: 'ok' });
  // The branch's own pull request's checks.
  assert.deepEqual(rails({ local: local(), prs: ok([pr(checks({ total: 2, failed: 1, passed: 1 }))]) }).prs, { text: 'PR ✗', tone: 'bad' });
  assert.deepEqual(rails({ local: local(), prs: ok([pr(checks({ total: 2, passed: 2 }))]) }).prs, { text: 'PR ✓', tone: 'ok' });
  assert.deepEqual(rails({ local: local(), prs: ok([pr(checks({ total: 1, pending: 1 }))]) }).prs, { text: 'PR ●', tone: 'busy' });
  // Nothing to report: a clean pushed tree, no runs, no pull request of this branch, gh unavailable.
  assert.deepEqual(rails({ local: local(), ci: ok({ branch: [], main: [] }), prs: ok([{ ...pr(checks({ total: 1, failed: 1 })), branch: 'someone-else' }]) }),
    { changes: null, edits: null, worktrees: null, ci: null, prs: null });
  assert.deepEqual(rails({ local: local(), ci: { ok: false, reason: 'missing', message: '', at: 0 } }).ci, null);
  assert.ok(fixtures.prs.length, 'fixtures load');
});

test('git rows: a click on a git row\'s line in the rail opens that row\'s tab', { skip }, async (t) => {
  const s = setup(t);
  await s.wait(s.settled, 'the rows');
  s.c.state = { ...s.c.state, collapsed: true };
  const items = tui.chooserItems({ ...s.c.state, filter: '' });
  const hit = tui.docsLayout(s.c.state, 100, 40, null, 'none').hits.find((h) => h.kind === 'rail-item' && items[h.index]?.kind === 'git');
  assert.ok(hit, 'a git row has a line on the rail');
  s.c.handle({ t: 'mouse', kind: 'down', row: hit.row, col: 0, button: 0, ctrl: false, alt: false, shift: false });
  const view = tui.activeDocsTab(s.c.state).view;
  assert.equal(view.kind, 'git');
  assert.equal(view.git, items[hit.index].git);
});

test('git tabs: Changes, Commits & edits, Worktrees, CI and PRs at 100 columns', { skip }, async (t) => {
  const s = setup(t);
  await s.wait(s.settled, 'the rows');
  const tab = async (g) => { s.c.openGit(g); await s.shown(g); return s.frame(); };
  const changes = await tab('changes');
  for (const line of ['Branch  feature/synthetic  → origin/feature/synthetic  · 2 ahead', 'Staged  1', '  M  b.txt', 'Not staged  2', '  M  a.txt', '  M  c.txt',
    'Untracked  1', '  ?  notes.md', 'Unpushed commits  2  not on origin/feature/synthetic']) assert.ok(changes.some((l) => l.trimEnd() === line), `${line}\n${changes.join('\n')}`);
  assert.match(changes[1], /^Changes · feature\/synthetic · read \d\d:\d\d:\d\d$/);
  assert.ok(changes.some((l) => /^ {2}[0-9a-f]{7} {2}Session commit two {2}· Test Author · 2026-03-02 09:40$/.test(l)), 'commit times in the pane\'s local time');
  const edits = await tab('edits');
  for (const line of ['Commits during this session  2  since 2026-03-02 09:20 on feature/synthetic', 'Files this session edited  4  1 more outside this repository',
    '  M  a.txt  modified', '  M  b.txt  staged', '  ?  notes.md  untracked', '  ·  src/kept.txt  committed or unchanged']) assert.ok(edits.some((l) => l.trimEnd() === line), `${line}\n${edits.join('\n')}`);
  assert.ok(!edits.some((l) => l.includes('c.txt')), 'a file the session only read is not its edit');
  assert.ok(!edits.some((l) => l.includes('Pushed work')), 'a commit from before the session is not its');
  const trees = await tab('worktrees');
  // A long temporary path wraps: the rows are read as one text.
  const flat = trees.map((l) => l.trim()).join(' ');
  assert.ok(flat.includes(`● ${s.r.work}  feature/synthetic`) && /● [^○]*4 changes {2}↑2 {2}· this session/.test(flat), flat);
  assert.ok(flat.includes(`○ ${s.r.other}  other-branch`) && /○ [^●]*1 change\b/.test(flat), flat);
  const ci = await tab('ci');
  const runs = ci.filter((l) => /^ {2}[●✗✓○] {2}/.test(l));
  assert.deepEqual(runs.map((l) => l.slice(2, 3)), ['●', '✗', '✓', '✓'], ci.join('\n'));
  assert.ok(ci.includes('feature/synthetic  3 runs  newest first') && ci.includes('main  default branch · latest run of each workflow'), ci.join('\n'));
  const prs = await tab('prs');
  const mine = prs.findIndex((l) => l.includes('#12  The synthetic feature'));
  assert.ok(mine > 0 && mine < prs.findIndex((l) => l.includes('#7  Another synthetic change')), 'the branch\'s pull request first');
  assert.match(prs.slice(mine, mine + 2).map((l) => l.trim()).join(' '), /✗ checks 1 failed, 1 running, 2 passed .*changes requested .*mergeable \(unstable\)/);
  for (const f of [changes, edits, trees, ci, prs]) for (const l of f) assert.ok(displayWidth(l) < 100, l);
});

test('git tabs: enter opens a file\'s diff, a commit\'s patch, a run\'s jobs with the failed step\'s log, a pull request; esc goes back; w opens its GitHub page', { skip }, async (t) => {
  const s = setup(t);
  await s.wait(s.settled, 'the rows');
  // A file: the working-tree diff tab.
  s.c.openGit('changes');
  await s.shown('changes');
  s.key('g'); s.key('j'); s.key('enter');
  assert.equal(tui.activeDocsTab(s.c.state).view.kind, 'diff');
  assert.equal(tui.activeDocsTab(s.c.state).view.file, path.join(s.r.work, 'b.txt'));
  await s.shown('the diff');
  assert.ok(s.frame().includes('+staged'), s.frame().join('\n'));
  // An unpushed commit: its patch, in the diff colours; esc back to the list, the cursor where it was.
  s.c.openGit('changes');
  s.key('G');
  const sel = tui.activeDocsTab(s.c.state).view.sel;
  assert.match(sel, /^commit:/);
  s.key('enter');
  await s.shown('the commit');
  let f = s.frame();
  assert.match(f[1], /^Changes · commit [0-9a-f]{7} · read-only$/);
  assert.ok(f.includes('Session commit one') || f.some((l) => l.trim() === 'Session commit one'), f.join('\n'));
  assert.ok(f.includes('+by the session'), f.join('\n'));
  s.key('escape');
  assert.equal(tui.activeDocsTab(s.c.state).view.detail, undefined);
  assert.equal(tui.activeDocsTab(s.c.state).view.sel, sel);
  // A failed run: its jobs, its failed step, the last lines of that step's log, cleaned of terminal sequences.
  s.c.openGit('ci');
  await s.shown('ci');
  s.key('g'); s.key('j'); s.key('enter');
  await s.shown('the run');
  f = s.frame();
  assert.equal(f[1], `CI · run 1002 · read ${f[1].slice(-8)}`);
  assert.ok(f.some((l) => l.trim() === '✗  lint  failure'), f.join('\n'));
  assert.ok(f.some((l) => l.trim() === '✗  4. Run the linter  failure'), f.join('\n'));
  assert.ok(f.some((l) => l.includes(`The failed step's log, its last ${core.LOG_TAIL_LINES} lines:`)), f.join('\n'));
  s.key('G');
  f = s.frame();
  assert.ok(f.some((l) => l.trim() === 'error: synthetic lint failure'), f.join('\n'));
  assert.ok(!f.some((l) => /log line 21$/.test(l)), 'only the tail');
  assert.ok(!s.c.snapshot().doc.rows.join('\n').includes('PWNED'), 'an OSC title in a log is not passed to the terminal');
  // w: the run's page.
  s.key('w');
  assert.equal(s.c.state.message, `Opened https://github.com/${fx.REPO}/actions/runs/1002`);
  s.key('escape');
  // A pull request: its review state, mergeability, checks and description.
  s.c.openGit('prs');
  await s.shown('prs');
  s.key('g'); s.key('enter');
  await s.shown('the pull request');
  f = s.frame();
  for (const line of ['#12  The synthetic feature', 'open · test-user · feature/synthetic → main · +12 −3 in 2 files', '  ✗  lint  failure', '  ●  test  in progress',
    '  ✓  deploy/preview  success', 'Description']) assert.ok(f.includes(line), `${line}\n${f.join('\n')}`);
  assert.ok(f.some((l) => l.includes('Adds the') && l.includes('synthetic')), f.join('\n'));
  s.key('w');
  assert.equal(s.c.state.message, `Opened https://github.com/${fx.REPO}/pull/12`);
  // w on the list's rows: a commit's page, the branch's page.
  s.key('escape');
  s.c.openGit('edits');
  await s.shown('edits');
  s.key('g'); s.key('w');
  assert.match(s.c.state.message, new RegExp(`^Opened https://github.com/${fx.REPO}/commit/[0-9a-f]{40}$`));
  s.c.openGit('worktrees');
  await s.shown('worktrees');
  s.key('g'); s.key('w');
  assert.equal(s.c.state.message, `Opened https://github.com/${fx.REPO}/tree/feature/synthetic`);
  s.key('enter');
  assert.equal(tui.activeDocsTab(s.c.state).view.kind, 'git', 'enter on a worktree opens nothing');
  await s.wait(() => fs.existsSync(s.gh.opened) && fs.readFileSync(s.gh.opened, 'utf8').trim().split('\n').length === 4, 'the browser opener');
  // Each page once. The order they reach the log is the openers' (each w starts one, and two can finish in either
  // order); the order of the presses is checked above, by the message each one left.
  assert.deepEqual(fs.readFileSync(s.gh.opened, 'utf8').trim().split('\n').map((u) => u.replace(/commit\/[0-9a-f]{40}$/, 'commit/<sha>')).sort(), [
    `https://github.com/${fx.REPO}/actions/runs/1002`, `https://github.com/${fx.REPO}/pull/12`, `https://github.com/${fx.REPO}/commit/<sha>`, `https://github.com/${fx.REPO}/tree/feature/synthetic`].sort());
  // Every gh call was a read, and none could prompt.
  for (const call of s.gh.env()) {
    assert.ok(['run list', 'run view', 'pr list', 'pr view'].includes(call.args.slice(0, 2).join(' ')), call.args.join(' '));
    assert.equal(call.promptDisabled, '1');
    assert.equal(call.stdinTTY, false);
  }
});

test('git tabs: with no display, w puts the link on the clipboard instead', { skip: process.platform !== 'linux' && 'the no-display check is Linux\'s' }, async (t) => {
  const s = setup(t, { display: false });
  await s.wait(s.settled, 'the rows');
  s.c.openGit('prs');
  await s.shown('prs');
  s.key('g'); s.key('w');
  assert.equal(s.c.state.message, `No browser on this machine (no display); the link is on the clipboard: https://github.com/${fx.REPO}/pull/12`);
  assert.ok(s.writes.includes(`\x1b]52;c;${Buffer.from(`https://github.com/${fx.REPO}/pull/12`).toString('base64')}\x07`));
  await sleep(100);
  assert.ok(!fs.existsSync(s.gh.opened), 'no opener ran');
});

test('git rows: with gh missing, CI and PRs say so in one line and the git rows still work', { skip }, async (t) => {
  const s = setup(t, { noGh: true });
  await s.wait(s.settled, 'the rows');
  assert.deepEqual(s.labels(), ['Changes · 1 staged · 2 modified · 1 untracked · 2 ahead', 'Commits & edits · 2 commits · 4 files · 3 uncommitted',
    'Worktrees · 2 · 2 with changes', 'CI · gh not installed', 'PRs · gh not installed']);
  s.c.openGit('ci');
  await s.shown('ci');
  assert.ok(s.frame().some((l) => l.includes('gh, the GitHub CLI, is not installed here')), s.frame().join('\n'));
});

test('git rows: with gh signed out, CI and PRs say to sign in; nothing prompts', { skip }, async (t) => {
  const s = setup(t);
  fs.writeFileSync(s.gh.mode, 'auth');
  await s.wait(s.settled, 'the rows');
  assert.deepEqual(s.labels().slice(3), ['CI · gh not signed in', 'PRs · gh not signed in']);
  assert.match(s.labels()[0], /^Changes · 1 staged/);
  s.c.openGit('prs');
  await s.shown('prs');
  assert.ok(s.frame().some((l) => l.includes('gh is not signed in to GitHub. Run gh auth login in a terminal; this pane never asks.')), s.frame().join('\n'));
  assert.ok(s.gh.env().length > 0 && s.gh.env().every((c) => c.promptDisabled === '1' && !c.stdinTTY));
});

test('git rows: a remote that is not on GitHub, and no remote at all, need no gh call', { skip }, async (t) => {
  const s = setup(t, { remote: 'https://git.example.invalid/team/project.git' });
  await s.wait(s.settled, 'the rows');
  assert.deepEqual(s.labels().slice(3), ['CI · remote not on GitHub', 'PRs · remote not on GitHub']);
  s.c.openGit('ci');
  await s.shown('ci');
  assert.ok(s.frame().some((l) => l.includes('This repository\'s the remote origin is not on GitHub')), s.frame().join('\n'));
  s.c.openGit('changes');
  await s.shown('changes');
  s.key('g'); s.key('w');
  assert.match(s.c.state.message, /has no GitHub page/);
  assert.deepEqual(s.gh.calls(), []);
  // Without a remote: the same, and nothing is unpushed against anything.
  s.r.git(['remote', 'remove', 'origin']);
  s.c.openGit('ci');
  s.key('r');
  await s.wait(() => s.labels()[3] === 'CI · no remote', 'no remote');
  assert.deepEqual(s.gh.calls(), []);
});

test('git rows: outside a git work tree there are no rows and no error', { skip }, async (t) => {
  const s = setup(t, { noRepo: true });
  for (let i = 0; i < 20; i++) { s.c.tick(); await sleep(10); }
  assert.equal(s.c.state.git, null);
  assert.ok(!tui.chooserItems(s.c.state).some((i) => i.kind === 'git'));
  const f = s.frame();
  assert.ok(!f.some((l) => /^Git\b/.test(l)), f.join('\n'));
  assert.equal(s.c.state.message, '');
  assert.equal(s.c.state.notice, '');
  assert.deepEqual(s.gh.calls(), []);
  // One look whether the folder is a work tree, not one per tick.
  assert.equal(s.counts.local, 1);
  const read = await core.readGitLocal(s.dir);
  assert.deepEqual([read.ok, read.reason], [false, 'not-a-repo']);
});

test('git rows: a running run is read again every 10 s and shows completed; 30 s once none runs; nothing while hidden, on a paint or a keystroke', { skip, timeout: 60000 }, async (t) => {
  const s = setup(t);
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;
  t.after(() => { Date.now = realNow; });
  await s.wait(s.settled, 'the rows');
  assert.equal(s.labels()[3], 'CI · 1 running · 1 failed');
  const runsAt = s.counts.runs;
  // The run completes on GitHub; the pane has not looked yet.
  const runs = s.gh.get('runs-feature');
  runs[0] = { ...runs[0], status: 'completed', conclusion: 'success' };
  s.gh.set('runs-feature', runs);
  // Paints and keys read nothing.
  for (let i = 0; i < 100; i++) { s.key(i % 2 ? 'up' : 'down'); s.frame(); }
  for (let i = 0; i < 10; i++) { s.c.tick(); await sleep(5); }
  assert.equal(s.counts.runs, runsAt, 'not read again before 10 s');
  assert.equal(s.labels()[3], 'CI · 1 running · 1 failed');
  offset += 10000;
  await s.wait(() => s.labels()[3] === 'CI · 1 failed', 'the run to show completed');
  assert.equal(s.counts.runs, runsAt + 1);
  assert.deepEqual(s.c.state.git.rows[3].rail, { text: 'CI ✗', tone: 'bad' });
  // Nothing runs now: 10 s later it is not read again; 30 s later it is.
  offset += 10000;
  for (let i = 0; i < 10; i++) { s.c.tick(); await sleep(5); }
  assert.equal(s.counts.runs, runsAt + 1);
  offset += 20000;
  await s.wait(() => s.counts.runs === runsAt + 2, 'the 30 s read');
  // Hidden behind a file's tab: nothing is read, however long.
  s.c.show({ file: s.r.entries[0].file });
  await sleep(50);
  const hidden = { ...s.counts };
  for (let n = 0; n < 5; n++) { offset += 60000; for (let i = 0; i < 4; i++) { s.c.tick(); await sleep(5); } }
  assert.deepEqual(s.counts, hidden, 'no git or gh read while neither the list nor a git tab is shown');
});

test('git reads: none takes or rewrites the index while an agent commits (index.lock held; stale stat info)', { skip }, async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oak-docs-git-lock-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const r = fx.makeRepo(dir);
  const index = path.join(r.work, '.git', 'index');
  const stamp = () => { const st = fs.statSync(index); return `${st.mtimeMs}:${fs.readFileSync(index).toString('base64')}`; };
  // A clean tracked file whose stat no longer matches the index: a status or diff that refreshes the index rewrites it.
  const stale = () => { const old = new Date('2001-01-01T00:00:00Z'); fs.utimesSync(path.join(r.work, 'd.txt'), old, old); };
  const sha = r.git(['rev-parse', 'HEAD']);
  const reads = async () => {
    const l = await core.readGitLocal(r.work, { sinceMs: r.sessionStart, worktreeDetails: true });
    assert.equal(l.ok, true, l.error);
    assert.equal(l.changes.staged.length + l.changes.unstaged.length + l.changes.untracked.length, 4);
    assert.match(await core.readCommitPatch(r.work, sha), /Session commit two/);
    assert.match(await readDocsDiff(r.work), /\+unstaged/);
    assert.match(await readDocsDiff(r.work, path.join(r.work, 'b.txt')), /\+staged/);
  };
  stale();
  let before = stamp();
  await reads();
  assert.equal(stamp(), before, 'the reads did not rewrite the index');
  // The positive control: git's own status does rewrite it, so the check above can see a write.
  r.git(['status', '--porcelain']);
  assert.notEqual(stamp(), before, 'plain git status refreshes the index');
  // An agent committing holds index.lock: every read still works, and the lock is left as it was.
  stale();
  const lock = path.join(r.work, '.git', 'index.lock');
  fs.writeFileSync(lock, 'held by the test');
  before = stamp();
  await reads();
  assert.equal(fs.readFileSync(lock, 'utf8'), 'held by the test');
  assert.equal(stamp(), before);
  fs.rmSync(lock);
});

test('git source: the cadence by what is shown — 2 s for the tree while a row or tab is, 10 s on the rail; GitHub only while a CI or PR row or tab is', async () => {
  const calls = [];
  const local = { ok: true, readMs: 0, durationMs: 0, commits: [], worktrees: [], changes: { root: '/w', branch: 'b', head: 'a'.repeat(40), upstream: null, ahead: 0, behind: 0,
    staged: [], unstaged: [], untracked: [], conflicted: [], unpushed: [], unpushedBase: null, remote: { name: 'origin', url: '', github: { host: 'github.com', repo: 'o/r', spec: 'o/r', url: 'https://github.com/o/r' } }, defaultBranch: 'main' } };
  const c = { ...core, sessionStartMs: () => 1, gitReads: core.gitReads,
    readGitLocal: async (...a) => { calls.push(['local', a[1].worktreeDetails]); return local; },
    readGitHubRuns: async () => { calls.push(['runs']); return { ok: true, at: 0, data: { branch: [], main: [] } }; },
    readGitHubPrs: async () => { calls.push(['prs']); return { ok: true, at: 0, data: [] }; } };
  const src = git.createGitSource({ core: c, cwd: () => '/w', session: () => 's', changed: () => {} });
  const flush = () => new Promise((res) => setImmediate(res));
  const none = { list: false, rail: false, tab: null };
  let now = 1e9;
  assert.equal(src.tick(none, now), false, 'nothing shown, nothing read');
  src.tick({ ...none, list: true, ghRows: () => false }, now); await flush();
  assert.deepEqual(calls.splice(0), [['local', true]], 'the list without its CI and PR rows on screen reads the tree only');
  src.tick({ ...none, list: true, ghRows: () => true }, now += 1000); await flush();
  assert.deepEqual(calls.splice(0), [['runs'], ['prs']]);
  src.tick({ ...none, list: true, ghRows: () => true }, now += 1000); await flush();
  assert.deepEqual(calls.splice(0), [['local', false]], '2 s on: the tree again, GitHub not yet');
  src.tick({ ...none, rail: true }, now += 2000); await flush();
  assert.deepEqual(calls.splice(0), [], 'the rail reads the tree every 10 s');
  src.tick({ ...none, rail: true }, now += 8000); await flush();
  assert.deepEqual(calls.splice(0), [['local', false]]);
  src.tick({ ...none, tab: 'worktrees' }, now += 2000); await flush();
  assert.deepEqual(calls.splice(0), [['local', true]], 'the Worktrees tab reads every worktree\'s state');
  src.tick({ ...none, tab: 'ci' }, now += 30000); await flush();
  assert.deepEqual(calls.splice(0), [['local', false]], 'GitHub waits for the tree\'s read under way: its branch or remote may have changed');
  src.tick({ ...none, tab: 'ci' }, now += 400); await flush();
  assert.deepEqual(calls.splice(0), [['runs']], 'the CI tab reads the runs, not the pull requests');
});

test('git rows: a session file\'s untracked state is looked up, not scanned for each file (0.13.0 review)', () => {
  const root = path.join(path.sep, 'w');
  const changes = (untracked) => ({ root, branch: 'b', head: 'a'.repeat(40), upstream: null, ahead: 0, behind: 0, staged: [], unstaged: [], untracked, conflicted: [], unpushed: [], unpushedBase: null, remote: null });
  const entry = (rel) => ({ file: path.join(root, ...rel.split('/')), access: 'written' });
  // Exact files, untracked folders, and a sibling whose name only starts like a folder's.
  const listed = [{ path: 'new.ts' }, { path: 'gen/' }, { path: 'a/b/' }];
  const files = ['new.ts', 'gen/x.ts', 'gen/deep/y.ts', 'a/b/c.ts', 'a/bc.ts', 'general.ts', 'kept.ts', 'a/new.ts'];
  const got = Object.fromEntries(git.sessionFiles(files.map(entry), changes(listed)).map((f) => [f.path, f.mark]));
  assert.deepEqual(got, { 'new.ts': '?', 'gen/x.ts': '?', 'gen/deep/y.ts': '?', 'a/b/c.ts': '?', 'a/bc.ts': '·', 'general.ts': '·', 'kept.ts': '·', 'a/new.ts': '·' });
  // 2,000 written files against 2,000 untracked ones: the list is read once, not once per file.
  let reads = 0;
  const many = Array.from({ length: 2000 }, (_, i) => ({ path: `m${i}/u.txt` }));
  const counted = new Proxy(many, { get: (a, k, r) => { if (typeof k === 'string' && /^\d+$/.test(k)) reads++; return Reflect.get(a, k, r); } });
  const rows = git.sessionFiles(Array.from({ length: 2000 }, (_, i) => entry(`m${i}/w.ts`)), changes(counted));
  assert.equal(rows.length, 2000);
  assert.ok(reads <= 2 * many.length, `${reads} reads of the untracked list`);
});

test('git source: a tree read that takes most of its interval still leaves GitHub and the commit shown their turn (0.13.0 review)', async () => {
  // Each 1.8 s tree read was due again at the first 400 ms tick after it ended and started there, before GitHub was
  // asked: GitHub waits for a read under way, so CI and PR rows said "reading…" for good.
  const local = { ok: true, readMs: 0, durationMs: 0, commits: [], worktrees: [], changes: { root: '/w', branch: 'b', head: 'a'.repeat(40), upstream: null, ahead: 0, behind: 0,
    staged: [], unstaged: [], untracked: [], conflicted: [], unpushed: [], unpushedBase: null, remote: { name: 'origin', url: '', github: { host: 'github.com', repo: 'o/r', spec: 'o/r', url: 'https://github.com/o/r' } } } };
  const list = { list: true, rail: false, tab: null, ghRows: () => true };
  const commit = { list: false, rail: false, tab: 'commits', detail: { t: 'commit', sha: 'c'.repeat(40) } };
  const run = async (readMs, shown = list) => {
    const calls = { local: 0, runs: 0, prs: 0, detail: 0 };
    let pending = null, began = 0;
    const c = { ...core, sessionStartMs: () => 1, gitReads: core.gitReads,
      readGitLocal: () => { calls.local++; return new Promise((res) => { pending = res; }); },
      readGitHubRuns: async () => { calls.runs++; return { ok: true, at: 0, data: { branch: [], main: [] } }; },
      readGitHubPrs: async () => { calls.prs++; return { ok: true, at: 0, data: [] }; },
      readCommitPatch: async () => { calls.detail++; return 'synthetic commit patch'; } };
    const src = git.createGitSource({ core: c, cwd: () => '/w', session: () => 's', changed: () => {} });
    const flush = () => new Promise((res) => setImmediate(res));
    for (let now = 1e9; now <= 1e9 + 12000; now += 400) {
      if (pending && now - began >= readMs) { const res = pending; pending = null; res(local); await flush(); }
      const before = calls.local;
      src.tick(shown, now);
      if (calls.local !== before) began = now;
      await flush();
    }
    src.stop();
    return calls;
  };
  const quick = await run(100);
  assert.ok(quick.runs >= 1 && quick.prs >= 1 && quick.local >= 5, `quick reads: ${JSON.stringify(quick)}`);
  const slow = await run(1800);
  assert.ok(slow.runs >= 1 && slow.prs >= 1, `GitHub is read between 1.8 s tree reads: ${JSON.stringify(slow)}`);
  assert.ok(slow.local >= 4, `the tree is still read: ${JSON.stringify(slow)}`);
  // The commit shown on the Commits tab: read once between slow tree reads, as with quick ones.
  assert.equal((await run(100, commit)).detail, 1, 'control: quick tree reads leave the commit its read');
  const slowCommit = await run(1800, commit);
  assert.equal(slowCommit.detail, 1, `the commit is read between 1.8 s tree reads: ${JSON.stringify(slowCommit)}`);
  assert.ok(slowCommit.local >= 4, `the tree is still read: ${JSON.stringify(slowCommit)}`);
});

test('git source: a read still under way when the pane follows another session is dropped when it finishes', async () => {
  const pending = [];
  const later = (value) => new Promise((res) => pending.push(() => res(value)));
  const changes = { root: '/a', branch: 'b', head: 'a'.repeat(40), upstream: null, ahead: 0, behind: 0, staged: [], unstaged: [], untracked: [], conflicted: [],
    unpushed: [], unpushedBase: null, remote: { name: 'origin', url: '', github: { host: 'github.com', repo: 'o/r', spec: 'o/r', url: 'https://github.com/o/r' } }, defaultBranch: 'main' };
  let cwd = '/a';
  const c = { ...core, sessionStartMs: () => 1, gitReads: core.gitReads,
    readGitLocal: async (dir) => dir === '/a' ? later({ ok: true, readMs: 0, durationMs: 0, commits: [], worktrees: [], changes }) : { ok: false, reason: 'not-a-repo', error: '', readMs: 0 },
    readGitHubRuns: () => later({ ok: true, at: 0, data: { branch: [{ id: 1, status: 'in_progress' }], main: [] } }),
    readGitHubPrs: () => later({ ok: true, at: 0, data: [] }) };
  const src = git.createGitSource({ core: c, cwd: () => cwd, session: () => 's', changed: () => {} });
  const flush = () => new Promise((res) => setImmediate(res));
  const shown = { list: true, rail: false, tab: null, ghRows: () => true };
  let now = 1e9;
  // /a: its tree read in, then its GitHub reads under way.
  src.tick(shown, now); await flush();
  pending.shift()(); await flush();
  assert.equal(src.data.local?.changes.root, '/a');
  src.tick(shown, now += 1000); await flush();
  assert.equal(pending.length, 2, 'the runs and pull requests are being read');
  // A tree read of /a under way when the pane follows a session in /b, which is in no repository.
  src.tick(shown, now += 2000); await flush();
  assert.equal(pending.length, 3);
  src.reset();
  cwd = '/b';
  src.tick(shown, now += 100); await flush();
  assert.equal(src.data.notRepo, true);
  // /a's reads finish now: none of them is /b's.
  for (const done of pending.splice(0)) done();
  await flush();
  assert.equal(src.data.local, null, 'the tree read of /a is dropped');
  assert.equal(src.data.notRepo, true);
  assert.equal(src.data.ci, null, 'the runs of /a are dropped');
  assert.equal(src.data.prs, null, 'the pull requests of /a are dropped');
});

test('git rows in the Observatory: a pinned local session has them; a session on another machine shows the attach line and reads nothing', { skip }, async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oak-docs-git-obs-')));
  const r = fx.makeRepo(dir);
  const gh = fx.fakeGh(dir);
  const before = process.env.PATH;
  process.env.PATH = gh.bin + path.delimiter + before;
  let localReads = 0;
  const injected = { ...core, sessionHere: () => true, sessionReplica: () => null, sessionStartMs: () => r.sessionStart,
    listSessionDocs: () => ({ ok: true, files: r.entries, cwd: r.work, agent: 'claude', title: 'Synthetic', sources: [] }),
    listSessionTranscripts: () => ({ subagents: [], sideChats: [] }), readGitLocal: (...a) => { localReads++; return core.readGitLocal(...a); } };
  const state = { observatory: { machines: [{ id: 'here', local: true, label: 'this machine' }, { id: 'away', local: false, label: 'remote-box' }] } };
  const host = tui.createObservatoryDocs(injected, state, { depth: 'none',
    listingRead: async ({ session }) => ({ session, listed: injected.listSessionDocs(), store: { copy: null }, transcripts: injected.listSessionTranscripts() }) });
  t.after(() => { host.close(); process.env.PATH = before; fs.rmSync(dir, { recursive: true, force: true }); });
  const viewports = [{ id: 'obs-docs', cols: 100, rows: 40 }], ids = new Set(['obs-docs']);
  const pinned = { machineId: 'here', session: SID, root: r.work };
  const end = Date.now() + 10000;
  while (!(state.docs['obs-docs']?.view.git?.rows ?? []).every((row) => !/reading/.test(row.label)) || !state.docs['obs-docs']?.view.git) {
    if (Date.now() > end) assert.fail('no rows in the Observatory');
    host.sync(viewports, ids, pinned);
    await sleep(25);
  }
  assert.deepEqual(state.docs['obs-docs'].view.git.rows.map((row) => row.label.split(' · ')[0]), ['Changes', 'Commits & edits', 'Worktrees', 'CI', 'PRs']);
  // Its keys: enter on a row opens its tab; w is the view's, not a frame key.
  const key = (k) => host.handle('obs-docs', { t: 'key', key: k, ctrl: false, alt: false, shift: false });
  key('home'); key('down');
  host.sync(viewports, ids, pinned);
  key('enter');
  assert.equal(tui.activeDocsTab(state.docs['obs-docs'].view).view.kind, 'git');
  assert.equal(tui.docsFrameKey({ key: 'w', ctrl: false, alt: false }), false);
  assert.equal(tui.docsKeyIsText(state.docs['obs-docs'].view, { key: 'w', ctrl: false, alt: false }), false, 'w in a git tab is a command, not text');
  // Minimized (not among the viewports): nothing more is read.
  const reads = localReads, ghCalls = gh.calls().length;
  for (let i = 0; i < 10; i++) { host.sync([], ids, pinned); await sleep(5); }
  assert.equal(localReads, reads);
  // On another machine: the attach line, and no git or gh call.
  host.sync(viewports, ids, { machineId: 'away', session: SID, root: '/elsewhere' });
  await sleep(50);
  for (let i = 0; i < 10; i++) host.sync(viewports, ids, { machineId: 'away', session: SID, root: '/elsewhere' });
  assert.equal(state.docs['obs-docs'].message, 'Session docs are on remote-box. Run oak attach remote-box.');
  assert.equal(localReads, reads);
  assert.equal(gh.calls().length, ghCalls);
});

test('git keys: w is a command in a git tab and text in the list\'s filter; it collides with no docs or Observatory key', () => {
  const v = tui.showDocsTab(tui.emptyDocsView('Synthetic', '/w'), { kind: 'git', title: 'CI', git: 'ci' }, 'git:ci');
  assert.equal(tui.docsKeyIsText(v, { key: 'w', ctrl: false, alt: false }), false);
  assert.equal(tui.docsKeyIsText(tui.emptyDocsView('Synthetic', '/w'), { key: 'w', ctrl: false, alt: false }), true);
  assert.equal(tui.docsFrameKey({ key: 'w', ctrl: false, alt: false }), false);
  assert.ok(!['minimize', 'zoom', 'reset'].includes(core.keymap(core.parsePrefs({})).get('w')), 'not one of the window keys the Observatory keeps');
});

test('session-git: status, remotes and worktree listings are parsed as git prints them', () => {
  // A hash shows as git abbreviates it; text that is not one (status's `(initial)`) shows whole, never cut mid-character.
  assert.equal(git.shortSha('c0ffee0c0ffee0c0ffee0c0ffee0c0ffee0c0ff'), 'c0ffee0');
  assert.equal(git.shortSha('(initial)'), '(initial)');
  const root = '/w';
  const s = core.parseStatusV2(['# branch.oid ' + 'a'.repeat(40), '# branch.head topic', '# branch.upstream origin/topic', '# branch.ab +2 -1',
    '1 M. N... 100644 100644 100644 1111111 2222222 staged file.txt', '1 .M N... 100644 100644 100644 1111111 1111111 changed.txt', '1 MM N... 100644 100644 100644 1 2 both.txt',
    '2 R. N... 100644 100644 100644 1 1 R100 new name.txt', 'old name.txt', 'u UU N... 100644 100644 100644 100644 1 2 3 conflict.txt', '? notes/', '! ignored.log', ''].join('\0'), root);
  assert.deepEqual([s.branch, s.upstream, s.ahead, s.behind], ['topic', 'origin/topic', 2, 1]);
  assert.deepEqual(s.staged.map((f) => [f.path, f.xy, f.from ?? '']), [['staged file.txt', 'M.', ''], ['both.txt', 'MM', ''], ['new name.txt', 'R.', 'old name.txt']]);
  assert.deepEqual(s.unstaged.map((f) => f.path), ['changed.txt', 'both.txt']);
  assert.deepEqual(s.conflicted.map((f) => f.path), ['conflict.txt']);
  assert.deepEqual(s.untracked.map((f) => [f.path, f.file]), [['notes/', path.join(root, 'notes/')]]);
  assert.equal(git.changedPaths(s), 6, 'a path staged and changed again counts once');
  assert.deepEqual(core.parseStatusV2('# branch.oid (initial)\0# branch.head (detached)\0', root), { branch: null, head: null, upstream: null, ahead: 0, behind: 0, staged: [], unstaged: [], untracked: [], conflicted: [] });
  for (const [url, repo] of [['git@github.com:example-org/example-repo.git', 'example-org/example-repo'], ['https://github.com/example-org/example-repo', 'example-org/example-repo'],
    ['ssh://git@ssh.github.com:443/example-org/example-repo.git', 'example-org/example-repo'], ['https://git.example.invalid/team/project.git', null], ['/srv/git/project.git', null],
    ['C:\\repos\\project', null], ['https://github.com/example-org', null]]) assert.equal(core.githubRepoOf(url)?.repo ?? null, repo, url);
  assert.equal(core.githubRepoOf('git@git.example.invalid:team/project.git', core.githubHosts({ GH_HOST: 'git.example.invalid' })).spec, 'git.example.invalid/team/project');
  const list = core.parseWorktreeList(['worktree /w', 'HEAD ' + 'a'.repeat(40), 'branch refs/heads/main', '', 'worktree /x', 'HEAD ' + 'b'.repeat(40), 'detached', 'locked reason', '', ''].join('\n'), '/w');
  assert.deepEqual(list.map((w) => [w.path, w.branch, w.detached, w.locked, w.current]), [['/w', 'main', false, false, true], ['/x', null, true, true, false]]);
  assert.deepEqual(core.checksOf([{ __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SUCCESS' }, { __typename: 'CheckRun', status: 'QUEUED', conclusion: '' },
    { __typename: 'StatusContext', state: 'ERROR' }, { __typename: 'CheckRun', status: 'COMPLETED', conclusion: 'SKIPPED' }]), { total: 4, passed: 1, failed: 1, pending: 1, skipped: 1 });
});
