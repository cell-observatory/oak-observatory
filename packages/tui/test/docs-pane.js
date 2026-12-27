// The session docs pane's view: rendering a file, reading it within bounds, the keys, the frame, and the editor launch
// it shares with the dashboard.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tui = require('../dist');
const { stripSgr, displayWidth } = require('../dist/textwidth');

const key = (k, mods = {}) => ({ t: 'key', key: k, ctrl: false, alt: false, shift: false, ...mods });

for (const check of ['reuse-focus', 'reuse-tick', 'reuse-transient', 'reuse-editing', 'retarget-order', 'retarget-aba', 'retarget-close', 'bounded-refresh', 'paste', 'paste-cap', 'paste-end', 'probe-idle', 'probe-paste', 'probe-editor', 'restore-transcript']) {
  test(`docs host regression: ${check}`, () => {
    const result = require('node:child_process').spawnSync(process.execPath, [path.join(__dirname, 'fixtures/docs-pane-probe.cjs'), check],
      { encoding: 'utf8', timeout: 10000 });
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    assert.match(result.stderr, new RegExp(`PASS: ${check}`));
  });
}

test('docs paste: text fields take one sanitized insertion and no document commands', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-docs-paste-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'note.txt'); fs.writeFileSync(file, 'first\nneedle λ\n');
  let commands = 0;
  const c = tui.createDocsController({ depth: 'none', hide: () => commands++, jump: () => { commands++; return ''; } });
  t.after(() => c.close());
  c.resize(80, 10); c.show({ file });
  assert.equal(c.takesPaste(), false);
  const before = c.state;
  c.paste('>exT\r\x03'); assert.equal(c.state, before); assert.equal(commands, 0);
  c.handle(key('f', { ctrl: true })); c.paste('needle\tλ\x00\x9b');
  assert.deepEqual(tui.activeDocsTab(c.state).search, { query: 'needle λ', match: 0 });
  c.state = { ...c.state, picker: { filter: '', choices: [], cursor: 2, top: 3 } };
  c.paste('note\nname'); assert.deepEqual(c.state.picker, { filter: 'note name', choices: [], cursor: 0, top: null });
  c.state = { ...c.state, picker: null, save: { file: '', lines: [], scroll: 0, overwrites: false } };
  c.paste(file); assert.equal(c.state.save.file, file); assert.equal(c.state.save.overwrites, true);
  c.state = { ...c.state, save: null, active: 0 };
  c.paste('λ'.repeat(20000)); assert.equal(c.state.filter, 'λ'.repeat(20000), 'the insertion is complete');
  c.state = { ...c.state, collapsed: true };
  assert.equal(c.takesPaste(), false); c.paste('ignored'); assert.equal(c.state.filter.length, 20000);
  c.close(); assert.equal(c.takesPaste(), false);
});

test('docs source: gutter paint, find across wraps, citation and link clicks share text coordinates', async t => {
  const { Terminal } = require('@xterm/headless');
  const file = '/synthetic/example.ts', cols = 43, height = 22;
  const text = ['const s = "' + 'a'.repeat(35) + 'needle";', ...Array.from({ length: 10 }, () => 'const n = 7;')].join('\n');
  const doc = tui.renderDoc(text, cols, { markdown: false, depth: '256', file });
  let v = tui.showDocsTab(tui.emptyDocsView(), { kind: 'file', title: 'example.ts', file });
  for (const k of [key('f', { ctrl: true }), ...[...'needle'].map(ch => key(ch))]) v = tui.docsKey(v, k, 10, doc).v;
  v = tui.setDocsTab(v, { ...tui.activeDocsTab(v), scroll: 0 });
  // Local file links use text columns; the gutter must shift the mouse hit and the OSC 8 label together.
  // A file URL from a resolved path: Windows needs its drive letter in one.
  const target = path.resolve('/synthetic/next.ts');
  const url = require('node:url').pathToFileURL(target).href + ':3';
  doc.links = new Map([[0, [{ from: 0, to: 5, url }]]]);
  const layout = tui.docsLayout(v, cols, height, doc, '256');
  assert.ok(layout.lines.some(row => row.includes('Find: needle▏  1/1')));
  const hit = layout.hits.find(h => h.kind === 'link');
  assert.deepEqual([hit.from, hit.to], [3, 8]);
  const mouse = col => tui.docsMouse(v, { t: 'mouse', kind: 'down', button: 0, row: hit.row, col, ctrl: false, alt: false, shift: false }, layout, doc).effect;
  assert.equal(mouse(2), null, 'gutter is not a link');
  assert.deepEqual(mouse(3), { t: 'show', file: target, line: 3, byHand: true });
  assert.equal(mouse(8), null, 'exclusive right edge');
  const terminal = new Terminal({ cols, rows: height, allowProposedApi: true });
  t.after(() => terminal.dispose());
  await new Promise(resolve => terminal.write(layout.lines.join('\r\n'), resolve));
  const line = terminal.buffer.active.getLine(hit.row);
  assert.equal(line.translateToString(true), ' 1 const s =');
  assert.ok(line.getCell(1).isDim(), 'number is dim');
  assert.ok(!line.getCell(3).isDim(), 'text is not dimmed by the gutter');
  assert.equal(terminal.buffer.active.getLine(hit.row + 1).translateToString(true).slice(0, 3), '   ', 'continuation is unnumbered');
  let highlighted = '';
  for (let y = hit.row; y < height; y++) for (let x = 0; x < cols; x++) {
    const cell = terminal.buffer.active.getLine(y).getCell(x);
    if (cell.getBgColor() === 3) { assert.ok(x >= doc.gutter, 'find never highlights the gutter'); highlighted += cell.getChars(); }
  }
  assert.equal(highlighted, 'needle', 'the match straddles two rows at the shifted text columns');
  v = tui.docsKey(v, key('escape'), 10, doc).v;
  v = tui.setDocsTab(v, { ...tui.activeDocsTab(v), scroll: 1 });
  assert.match(stripSgr(tui.docsLayout(v, cols, height, doc, '256').lines[2]), /^   "/, 'scrolling into a continuation does not repeat its number');
  v = tui.setDocsTab(v, { ...tui.activeDocsTab(v), view: { kind: 'file', title: 'example.ts', file, line: 10 } });
  v = tui.scrollToDocsCitation(v, doc, 2);
  assert.equal(tui.activeDocsTab(v).scroll, doc.src[9]);
  const cited = tui.docsLayout(v, cols, 10, doc, '256');
  assert.match(stripSgr(cited.lines[2]), /^10 const n = 7;/);
  assert.ok(cited.lines.every(row => displayWidth(row.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, '')) <= cols), 'citation fill leaves room for gutter');
  v = tui.docsKey(v, key('f', { ctrl: true }), 3, doc).v;
  v = tui.docsKey(v, key('0'), 3, doc).v;
  assert.ok(tui.docsFrame(v, cols, height, doc, '256').some(row => row.includes('0 matches')), 'line numbers are not searched');
});

test('docs source: controller caches pretty JSON and source layout between inputs and paint', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-source-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'data.json');
  fs.writeFileSync(file, '{"ready":true,"count":42}');
  const controller = tui.createDocsController({ depth: '256' });
  t.after(() => controller.close());
  controller.resize(60, 24); controller.show({ file }); controller.prepare();
  const first = controller.snapshot();
  assert.deepEqual(first.doc.rows.map(stripSgr), ['{', '  "ready": true,', '  "count": 42', '}']);
  assert.match(first.doc.rows[1], /\x1b\[38;5;108m"ready"/);
  assert.equal(first.doc.gutter, 2);
  assert.deepEqual(first.doc.lineNumbers, [1, 2, 3, 4], 'JSON numbers describe the pretty preview');
  const content = require('../dist/docs-content'), syntax = require('../dist/syntax');
  const original = content.renderDoc; let layouts = 0;
  t.mock.method(content, 'renderDoc', (...args) => { layouts++; return original(...args); });
  controller.handle(key('j')); controller.prepare(); controller.resize(60, 24);
  assert.equal(controller.snapshot().doc, first.doc);
  assert.equal(layouts, 0);
  controller.resize(41, 24);
  assert.equal(layouts, 1, 'one new layout on resize');
  assert.equal(controller.snapshot().doc.gutter ?? 0, 0);
  controller.resize(60, 24);
  assert.equal(layouts, 2);
  const snapshot = controller.snapshot();
  for (const name of ['statSync', 'readFileSync', 'openSync']) t.mock.method(fs, name, () => { assert.fail('filesystem access on paint'); });
  t.mock.method(syntax, 'highlightSource', () => { assert.fail('tokenisation on paint'); });
  for (let i = 0; i < 3; i++) tui.docsLayout(snapshot.view, 60, 24, snapshot.doc, '256');
  assert.equal(layouts, 2);
  t.mock.restoreAll();
  fs.writeFileSync(file, '{"changed":false}');
  controller.show({ file }); controller.prepare();
  assert.match(stripSgr(controller.snapshot().doc.rows.join('\n')), /"changed": false/);
  assert.notEqual(controller.snapshot().doc, snapshot.doc, 'file stamp invalidates cached colours and numbers');
});

const summaryFixture = (session = 'summary-session') => ({ session, phase: 'working',
  attention: { kind: 'permission', message: 'Allow synthetic build?', ts: 100 },
  tasks: [{ title: 'Build fixture', status: 'in_progress' }, { title: 'Read fixture', status: 'completed' }],
  processes: [{ title: 'synthetic-build', running: true }],
  agents: [{ id: 'agent-one', session: 'agent-session', title: 'Inspect fixture', state: 'working', machine: null, file: null }],
  edits: [{ id: 1, file: '/workspace/a.txt' }, { id: 2, file: '/workspace/a.txt' }, { id: 3, file: '/workspace/b.txt' }],
  usage: { available: true, total: 1200000, input: 900000, output: 200000, cacheCreation: 100000, cacheRead: 9000000, hitPct: 90, cost: 3.4 } });

test('docs listing: cold selection and refresh use the worker, coalesce, and discard late sessions', async t => {
  const core = require('@oak-observatory/core'), backend = require('../dist/backend');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-docs-list-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = path.join(dir, 'first.md'), second = path.join(dir, 'second.md'), manual = path.join(dir, 'manual.md');
  for (const file of [first, second, manual]) fs.writeFileSync(file, '# Synthetic document\n');
  let now = 10000, reads = 0, closed = 0;
  t.mock.method(Date, 'now', () => now);
  const requests = [];
  t.mock.method(backend, 'createServeWorker', () => ({
    request: (views, args) => new Promise(resolve => requests.push({ views, args, resolve })), close: () => { closed++; },
  }));
  const noRead = () => { reads++; assert.fail('whole-history listing on the input thread'); };
  const injected = { ...core, sessionHere: noRead, sessionReplica: noRead, listSessionDocs: noRead, listSessionTranscripts: noRead,
    readGitLocal: async () => ({ ok: false, reason: 'not-a-repo', error: '' }) };
  const c = tui.createDocsController({ core: injected, cli: 'synthetic-cli', depth: 'none', summaryRead: async session => summaryFixture(session) });
  t.after(() => c.close());
  c.retarget({ session: 'first-session', kind: 'codex', cwd: dir });
  assert.equal(reads, 0); assert.equal(c.state.entries.length, 0);
  c.handle(key('x')); assert.equal(c.state.filter, 'x', 'input works before the cold listing answers');
  c.handle(key('escape'));
  await new Promise(setImmediate);
  assert.deepEqual(requests[0].views, ['docs-list']);
  for (let i = 0; i < 3; i++) { now += 3000; c.tick(); }
  await new Promise(setImmediate); assert.equal(requests.length, 1, 'one read remains in flight');
  c.show({ file: manual }, true);
  const answer = (session, files) => ({ 'docs-list': { session, store: { copy: null },
    listed: { ok: true, files: files.map((file, i) => ({ file, ts: 3 - i, kind: 'markdown', access: 'read' })),
      sources: [], cwd: dir, title: session, agent: 'codex', behind: false, indexBehind: false },
    transcripts: { subagents: [{ id: 'child', title: 'Synthetic child', status: 'running', agent: 'codex', kind: 'subagent', parent: session, depth: 1, ts: 1, file: '/synthetic/child.jsonl' }], sideChats: [] } } });
  requests[0].resolve(JSON.stringify(answer('first-session', [second, first])));
  await c.ready();
  assert.deepEqual(c.state.entries.map(e => e.file), [second, first, manual]);
  assert.equal(c.state.transcripts[0].id, 'child'); assert.equal(tui.activeDocsTab(c.state).view.file, manual);
  c.tick(); await new Promise(setImmediate); assert.equal(requests.length, 1, 'refresh delay begins at completion');
  now += 30000; c.tick(); await new Promise(setImmediate); assert.equal(requests.length, 2);
  c.retarget({ session: 'next-session', cwd: dir }); await new Promise(setImmediate);
  assert.equal(requests.length, 3); assert.equal(closed, 1);
  requests[1].resolve(JSON.stringify(answer('first-session', [first]))); await new Promise(setImmediate);
  assert.deepEqual(c.state.entries, [], 'an old session cannot populate the new pane');
  requests[2].resolve(JSON.stringify(answer('next-session', [second]))); await c.ready();
  assert.deepEqual(c.state.entries.map(e => e.file), [second]);
  now += 3000; c.tick(); await new Promise(setImmediate);
  requests[3].resolve(null); await c.ready(); assert.match(c.state.notice, /Docs worker did not answer/);
  assert.deepEqual(c.state.entries.map(e => e.file), [second], 'failure retains the last reading');
  now += 3000; c.tick(); await new Promise(setImmediate); assert.equal(requests.length, 5, 'a failed read is retried');
  c.close(); requests[4].resolve(JSON.stringify(answer('next-session', [first]))); await new Promise(setImmediate);
  assert.deepEqual(c.state.entries.map(e => e.file), [second], 'closed panes discard late reads'); assert.equal(reads, 0);
});

test('docs listing: the real views worker returns full-text citations while selection yields', async t => {
  const core = require('@oak-observatory/core');
  if (!core.indexRuntime().ok) return t.skip('requires node:sqlite');
  const { indexFixture, ask, reply } = require('../../core/test/fixtures/index-fixture.cjs');
  // Closed before the fixture removes its home (hooks run in the order they are added): Windows refuses to remove the
  // index while the worker holds it open, and a worker left running keeps this file's process from ever ending.
  let c;
  t.after(() => c?.close());
  const f = indexFixture(t, core), session = 'synthetic-worker-docs';
  const file = path.join(f.work, 'cited.md'); fs.writeFileSync(file, '# Synthetic document\n');
  f.claude(session, f.work, [ask('Inspect the document', 0), reply('long-answer', [{ type: 'text', text: 'Synthetic prose. '.repeat(100000) + '[document](cited.md)' }], 1)]);
  let synchronous = 0;
  const noRead = () => { synchronous++; assert.fail('synchronous listing during selection'); };
  c = tui.createDocsController({ core: { ...core, listSessionDocs: noRead, listSessionTranscripts: noRead, sessionHere: noRead },
    cli: path.resolve(__dirname, '../../cli/dist/index.js'), depth: 'none', summaryRead: async () => summaryFixture(session) });
  let ticks = 0; const timer = setInterval(() => ticks++, 1); t.after(() => clearInterval(timer));
  c.retarget({ session, kind: 'claude', cwd: f.work });
  assert.equal(synchronous, 0); assert.equal(c.state.entries.length, 0);
  await c.ready();
  assert.deepEqual(c.state.entries.map(e => e.file), [file], c.state.notice);
  assert.ok(ticks > 0, 'the cold child process leaves the input event loop free');
});

test('docs summary: core reads only the selected session and uses per-message list prices across models', t => {
  const core = require('@oak-observatory/core');
  if (!core.indexRuntime().ok) return t.skip('requires node:sqlite');
  const { indexFixture, ask, reply } = require('../../core/test/fixtures/index-fixture.cjs');
  const f = indexFixture(t, core), session = 'summary-session';
  const usage = { input_tokens: 1000, output_tokens: 100, cache_creation_input_tokens: 400, cache_read_input_tokens: 5000 };
  const first = reply('summary-message-one', [{ type: 'text', text: 'Synthetic response' }], 1, usage);
  first.message.model = 'claude-sonnet-4-5';
  const second = reply('summary-message-two', [{ type: 'text', text: 'Another synthetic response' }], 2, usage);
  second.message.model = 'claude-opus-4-5';
  f.claude(session, f.work, [ask('Synthetic ask', 0), first, second]);
  f.store(session, f.work, [['a.txt', 'old', 'new', 1], ['b.txt', 'x', 'y', 2, 'kept']]);
  f.store('unrelated-session', f.work, [['elsewhere.txt', 'a', 'b', 3]]);
  const result = core.docsSessionSummary(f.work, session);
  assert.equal(result.edits.length, 1); assert.equal(path.basename(result.edits[0].file), 'a.txt');
  assert.equal(result.usage.total, 3000); assert.equal(result.usage.cacheRead, 10000);
  assert.deepEqual(result.usage.total, core.sessionUsage(f.work, session).total);
  const split = { input: 1000, output: 100, cacheWrite: 400, cacheRead: 5000 };
  const expected = core.priceUsage(first.message.model, split).usd + core.priceUsage(second.message.model, split).usd;
  assert.ok(Math.abs(result.usage.cost - expected) < 1e-8, `${result.usage.cost} != ${expected}`);
});

test('docs summary: pending files request captured edit ids, never a working tree diff', async t => {
  const { EventEmitter } = require('node:events');
  const { PassThrough } = require('node:stream');
  const core = require('@oak-observatory/core');
  const spawned = [], jumps = [];
  const injected = { ...core, sessionHere: () => true, sessionReplica: () => null, logPath: () => '/missing-fixture',
    listSessionDocs: () => ({ ok: true, files: [], sources: [], cwd: null, agent: 'claude' }),
    listSessionTranscripts: () => ({ subagents: [], sideChats: [] }),
    spawnTool: (_exe, args) => {
      spawned.push(args); const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => {};
      setImmediate(() => { child.stdout.write(JSON.stringify({ patches: { 1: '-old\n+new', 2: '-new\n+newer' }, errors: {} })); child.emit('close', 0); });
      return child;
    } };
  const c = tui.createDocsController({ core: injected, cli: 'synthetic-cli', depth: 'none',
    listingRead: async ({ session }) => ({ session, listed: injected.listSessionDocs(), store: { copy: null }, transcripts: injected.listSessionTranscripts() }), summaryRead: async () => summaryFixture(),
    jump: target => { jumps.push(target); return 'Opened fixture'; } });
  t.after(() => c.close()); c.retarget({ session: 'summary-session', cwd: null }); await new Promise(setImmediate);
  c.openSummary('pending'); c.prepare(); c.handle(key('enter')); await new Promise(setImmediate);
  assert.deepEqual(spawned[0].slice(1), ['diff', '--ids', '1,2', '--patch', '--json', '--session', 'summary-session']);
  assert.equal(tui.activeDocsTab(c.state).view.kind, 'pending');
  assert.match(c.snapshot().doc.rows.join('\n'), /Edit #1[\s\S]*\+new[\s\S]*Edit #2[\s\S]*\+newer/);
  c.state = { ...c.state, cursor: tui.chooserItems(c.state).findIndex(i => i.kind === 'summary' && i.summary.id === 'usage') };
  c.handle(key('o', { alt: true })); await new Promise(setImmediate);
  assert.equal(jumps.at(-1).tab, 'review', 'a pending diff jumps to Review regardless of the list cursor');
  c.resize(16, 24); assert.ok(c.snapshot().doc.rows.every(row => displayWidth(row) <= 16));
  assert.equal(spawned.length, 1, 'resizing reuses captured patches');
});

// A hidden pane brought back, or a pane restarted by an update, reopens its tabs before the worker has listed the session.
test('docs pane: a transcript tab reopened before the session\'s transcripts are listed shows at once and is read once they are', async t => {
  const core = require('@oak-observatory/core');
  let release; const gate = new Promise(resolve => { release = resolve; });
  const child = (id, title) => ({ kind: 'subagent', agent: 'claude', id, title, status: 'done', ts: 1, depth: 1, parent: null, file: `/missing-synthetic-${id}.jsonl` });
  const reads = [];
  const injected = { ...core, sessionHere: () => true, sessionReplica: () => null, logPath: () => '/missing-synthetic-source',
    sessionTranscriptEvents: (tr) => { reads.push(tr.id); return { events: [], cursor: 1, truncated: 0 }; } };
  const c = tui.createDocsController({ core: injected, depth: 'none',
    listingRead: async ({ session }) => { await gate; return { session, listed: { ok: true, files: [], sources: [], cwd: '/workspace', agent: 'claude' },
      store: { copy: null }, transcripts: { subagents: [child('child-1', 'Synthetic child')], sideChats: [] } }; } });
  t.after(() => c.close());
  c.retarget({ session: 'restore-session', cwd: '/workspace' });
  c.openTranscript('child-1', 'Synthetic child');
  c.openTranscript('child-gone', 'Removed child');
  c.openTranscript('child-unsaved');
  assert.deepEqual(c.state.tabs.map(tab => tab.view.kind === 'transcript' ? tab.view.id : tab.view.kind), ['chooser', 'child-1', 'child-gone'],
    'saved tabs show at once; a transcript opened by hand still needs the listing');
  c.prepare(); assert.match(c.snapshot().doc.rows.join('\n'), /Reading the session's transcripts/);
  assert.deepEqual(reads, []);
  release(); await c.ready();
  assert.deepEqual(reads, ['child-1'], 'read once the listing names it');
  c.prepare(); assert.match(c.snapshot().doc.rows.join('\n'), /This session no longer lists this transcript/);
  c.state = { ...c.state, active: 1 };
  c.prepare(); assert.match(c.snapshot().doc.rows.join('\n'), /Nothing in this transcript yet/);
});

test('docs summary: list order, explicit zeros, distinct pending edits and exact token semantics', () => {
  const { observatoryRows, summaryDocument } = require('../dist/docs-observatory');
  const data = summaryFixture();
  const rows = observatoryRows(data, []);
  let v = tui.emptyDocsView('Synthetic', '/workspace'); v.store = { copy: null }; v.observatory = rows;
  v.entries = [{ file: '/workspace/notes.md', ts: 1 }];
  assert.deepEqual(tui.chooserItems(v).map(i => i.kind), ['store', 'summary', 'summary', 'summary', 'summary', 'file']);
  assert.equal(tui.homeCursor(v), 5, 'newest file remains the default');
  assert.match(rows[0].label, /blocked · 1 waiting on you · 1 tasks open · 1 processes running/);
  assert.equal(rows[1].label, 'Pending edits · 3 in 2 files');
  assert.deepEqual(rows[1].items[0].action.ids, [1, 2]);
  assert.equal(rows[2].label, 'Usage · 1.2M tokens · ~$3.40');
  assert.match(summaryDocument(rows[2], 80).rows.join('\n'), /Cache reads \(separate\): 9000000/);
  const empty = observatoryRows({ ...data, edits: [], agents: [], attention: null, tasks: [], processes: [] }, []);
  assert.equal(empty.length, 4); assert.equal(empty[1].label, 'Pending edits · 0 in 0 files');
  assert.equal(empty[3].label, 'Agents · 0 · 0 working');
  v.filter = 'pending'; assert.equal(tui.chooserItems(v)[0].summary.id, 'pending');
});

test('docs summary: enter, item click and jump click share actions; Alt+o leaves text prompts alone', () => {
  const { observatoryRows, summaryDocument } = require('../dist/docs-observatory');
  const row = observatoryRows(summaryFixture(), [])[1];
  let v = tui.emptyDocsView(); v.observatory = [row];
  assert.deepEqual(tui.docsKey(v, key('enter'), 20, null).effect, { t: 'summary', id: 'pending' });
  v = tui.showDocsTab(v, { kind: 'summary', id: 'pending', title: 'Pending edits', cursor: 0 });
  const doc = summaryDocument(row, 70);
  assert.deepEqual(tui.docsKey(v, key('enter'), 20, doc).effect, { t: 'summary-action', action: row.items[0].action });
  v = tui.docsKey(v, key('down'), 20, doc).v;
  assert.deepEqual(tui.docsKey(v, key('enter'), 20, doc).effect.action.ids, [3]);
  const layout = tui.docsLayout(v, 70, 22, doc, 'none', true);
  const click = hit => tui.docsMouse(v, { t: 'mouse', kind: 'down', button: 0, row: hit.row, col: hit.from, ctrl: false, alt: false, shift: false }, layout, doc).effect;
  assert.equal(click(layout.hits.find(h => h.kind === 'jump')).t, 'jump');
  assert.equal(click(layout.hits.find(h => h.kind === 'summary-action')).t, 'summary-action');
  assert.equal(tui.docsKey(v, key('o', { alt: true }), 20, doc).effect.t, 'jump');
  v = tui.docsKey(v, key('f', { ctrl: true }), 20, doc).v;
  assert.equal(tui.docsKey(v, key('o', { alt: true }), 20, doc).effect, null);
  const { docsFrameKey } = require('../dist/observatory-docs');
  assert.equal(docsFrameKey(key('o', { alt: true })), false);
  assert.equal(docsFrameKey(key('f2')), true);
});

test('docs summary: compact rail wraps in list order at 12 and 20 cells; click opens the row, embedded has no rail', () => {
  const { observatoryRows } = require('../dist/docs-observatory');
  let v = tui.emptyDocsView(); v.observatory = observatoryRows(summaryFixture(), []); v.collapsed = true;
  v = tui.showDocsTab(v, { kind: 'file', title: 'notes.md', file: '/workspace/notes.md' });
  v.filter = 'absent';
  for (const width of [12, 20]) {
    const layout = tui.docsLayout(v, width, 22, null, '256');
    const lines = layout.lines.map(stripSgr), text = lines.join('\n');
    assert.match(text, /⚑ 1\n☑ 1\n▶ 1\n✎ 3\n◔ 1.2M\n⚙ 1/);
    assert.ok(text.indexOf('⚙ 1') < text.indexOf('notes.md'));
    assert.ok(lines.every(line => displayWidth(line) <= width)); assert.doesNotMatch(text, /…/);
    assert.match(layout.lines.join(''), /\x1b\[38;/, 'semantic tone is applied');
    const hit = layout.hits.find(h => h.kind === 'rail-item' && h.index === 1);
    const effect = tui.docsMouse(v, { t: 'mouse', kind: 'down', button: 0, row: hit.row, col: 0, ctrl: false, alt: false, shift: false }, layout, null).effect;
    assert.equal(effect.t, 'rail-item'); assert.equal(effect.item.summary.id, 'pending');
    assert.ok(!tui.docsLayout(v, width, 22, null, 'none', true).hits.some(h => h.kind === 'rail-item'));
  }
  v.observatory[0].rail = { text: '⚑ 12345678901234567890', tone: 'bad' };
  const wrapped = tui.docsLayout(v, 12, 22, null, 'none').lines.join('\n');
  assert.match(wrapped.replace(/\s/g, ''), /12345678901234567890/);
});

test('docs summary: refresh is coalesced, late session reads discarded, caches are reused and rail selects before expand', async t => {
  const core = require('@oak-observatory/core');
  const reads = [], jumps = []; let now = 10000, expanded = null;
  t.mock.method(Date, 'now', () => now);
  const injected = { ...core, sessionHere: () => true, sessionReplica: () => null, logPath: () => '/missing-synthetic-source',
    listSessionDocs: () => ({ ok: true, files: [], sources: [], cwd: '/workspace', agent: 'claude' }),
    listSessionTranscripts: () => ({ subagents: [], sideChats: [] }) };
  const c = tui.createDocsController({ core: injected, depth: 'none',
    listingRead: async ({ session }) => ({ session, listed: injected.listSessionDocs(), store: { copy: null }, transcripts: injected.listSessionTranscripts() }),
    summaryRead: session => new Promise(resolve => reads.push({ session, resolve })),
    jump: target => { jumps.push(target); return 'Opened fixture'; }, expand: () => { expanded = tui.activeDocsTab(c.state).view.id; } });
  t.after(() => c.close());
  c.retarget({ session: 'summary-old', cwd: '/workspace' }); c.tick(); c.tick(); assert.equal(reads.length, 1);
  c.retarget({ session: 'summary-new', cwd: '/workspace' });
  reads[0].resolve(summaryFixture('summary-old')); await new Promise(setImmediate);
  assert.equal(c.state.observatory.length, 0);
  reads[1].resolve(summaryFixture('summary-new')); await new Promise(setImmediate);
  assert.equal(c.state.observatory[0].jump.session, 'summary-new');
  c.openSummary('usage'); c.prepare(); const snapshot = c.snapshot();
  t.mock.method(fs, 'readFileSync', () => { throw new Error('read on paint path'); });
  for (let i = 0; i < 5; i++) { c.prepare(); tui.docsLayout(c.snapshot().view, 80, 24, c.snapshot().doc, 'none'); }
  assert.equal(c.snapshot().doc, snapshot.doc);
  c.state = { ...c.state, collapsed: true };
  const layout = tui.docsLayout(c.state, 80, 24, null, 'none');
  const hit = layout.hits.find(h => h.kind === 'rail-item' && h.index === 2);
  c.handle({ t: 'mouse', kind: 'down', row: hit.row, col: 0, button: 0, ctrl: false, alt: false, shift: false });
  assert.equal(expanded, 'pending');
  c.state = { ...c.state, collapsed: false }; c.handle(key('o', { alt: true })); await new Promise(setImmediate);
  assert.equal(jumps.at(-1).tab, 'review'); assert.equal(jumps.at(-1).session, 'summary-new');
  c.tick(); assert.equal(reads.length, 2);
  now += 2001; c.tick(); assert.equal(reads.length, 3);
  reads[2].resolve({ ...summaryFixture('summary-new'), edits: [] }); await new Promise(setImmediate);
  assert.match(c.state.observatory[1].label, /0 in 0/);
});

test('docs pane: a document is parsed as markdown; the dashboard\'s line renderer stays exported', () => {
  assert.equal(typeof tui.mdAnsiLine, 'function');
  assert.equal(tui.mdAnsiLine('# Title', '256'), '\x1b[1mTitle\x1b[22m');
  const r = tui.renderDoc('# Title\n- item **bold**', 80, { markdown: true, depth: '256' });
  // A blank row separates the styled heading from the list.
  assert.deepEqual(r.rows, ['\x1b[1;4mTitle\x1b[0m', '', '• item \x1b[1mbold\x1b[0m']);
  assert.deepEqual(r.src, [0, 2]);
});

test('docs pane: a fenced block is a block: its body is not read as markdown', () => {
  const text = ['Intro', '```sh', '# not a heading', '- not a bullet', '```', '# Heading'].join('\n');
  const r = tui.renderDoc(text, 80, { markdown: true, depth: '256' });
  // Codex's code block: a blank row before it, no fences, and the body highlighted as its language.
  assert.deepEqual(r.rows.map(stripSgr), ['Intro', '', '# not a heading', '- not a bullet', '', 'Heading']);
  assert.match(r.rows[2], /^\x1b\[38;5;\d+m#\x1b\[0m not a heading$/, 'a shell comment');
  assert.equal(r.rows[5], '\x1b[1;4mHeading\x1b[0m', 'markdown again after the closing fence');
  assert.deepEqual(r.src, [0, 2, 2, 3, 5, 5]);
  // Without colour the fences stay, so the block still reads as code. Indentation survives wrapping: a code line's
  // own, and a list item's hanging indent.
  const code = tui.renderDoc('```\n    deeply indented code that is long enough to wrap\n```\n  - nested item that is long enough to wrap', 24, { markdown: true, depth: 'none' });
  assert.deepEqual(code.rows.slice(0, 5), ['```', '    deeply indented code', '    that is long enough', '    to wrap', '```']);
  assert.deepEqual(code.rows.slice(code.src[3]), ['• nested item that is', '  long enough to wrap']);
});

test('docs pane: lines wrap to the width and no control sequence from the file reaches the terminal', () => {
  const evil = 'safe \x1b[2J\x1b[1;1Hcleared \x1b]0;title\x07 \x1b[31mred\x1b[0m bell\x07 end';
  const r = tui.renderDoc(`${evil}\n${'word '.repeat(40)}`, 30, { markdown: true, depth: '256' });
  const all = r.rows.join('\n');
  assert.ok(!/\x1b\[2J|\x1b\[1;1H|\x1b\]|\x07|\x1b\[31m/.test(all), JSON.stringify(all));
  assert.match(stripSgr(all), /safe .*cleared .*red.* bell .*end/s);
  for (const row of r.rows) assert.ok(displayWidth(row) <= 30, row);
  assert.equal(r.src[1], 1);
  assert.ok(r.rows.length > 3, 'the long line wrapped');
  // Plain text (not markdown) is drawn as written.
  assert.deepEqual(tui.renderDoc('# not markdown', 80, { markdown: false, depth: '256' }).rows, ['# not markdown']);
});

test('docs pane: one line as long as the byte bound allows opens in every view at four columns (0.13.0 review)', (t) => {
  // Each wrapped row was spread into one push() call: a line of a million characters passed more arguments than V8
  // takes and threw out of the controller.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-docs-long-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const long = 'x'.repeat(require('@oak-observatory/core').DOCS_MAX_BYTES - 64);
  const files = {
    'one.patch': `+${long}\n`,
    'one.md': `| a | b |\n| - | - |\n| ${long} | b |\n`,
    'one.txt': `${long}\n`,
  };
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, body);
    const c = tui.createDocsController({ depth: 'none' });
    try {
      c.resize(4, 24);
      c.show({ file });
      c.prepare();
      assert.ok(c.snapshot().doc.rows.length > 100000, `${name}: ${c.snapshot().doc.rows.length} rows`);
    } finally { c.close(); }
  }
});

test('docs pane: a file is read within a byte bound; binary and unreadable files say why', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-docs-read-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const big = path.join(dir, 'big.md');
  fs.writeFileSync(big, 'x'.repeat(5000));
  const visited = [];
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...args) => { visited.push(file); return open(file, ...args); });
  const r = tui.readDoc(big, 1000);
  assert.equal(r.kind, 'error');
  assert.match(r.message, /too large.*5000.*1000/);
  assert.ok(!visited.includes(big), 'refused before open or read');
  const bin = path.join(dir, 'bin.md');
  fs.writeFileSync(bin, Buffer.from([0x23, 0x00, 0x01]));
  assert.equal(tui.readDoc(bin).kind, 'binary');
  assert.match(tui.readDoc(path.join(dir, 'missing.md')).message, /missing/);
  assert.match(tui.readDoc(dir).message, /not a regular file/);
  const denied = path.join(dir, 'denied.txt');
  fs.writeFileSync(denied, 'denied');
  t.mock.method(fs, 'openSync', (file, ...args) => {
    if (file === denied) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return open(file, ...args);
  });
  assert.match(tui.readDoc(denied).message, /permission denied/);
  const jpeg = path.join(dir, 'preview.JPG');
  fs.writeFileSync(jpeg, Buffer.from([0xff, 0xd8]));
  assert.equal(tui.readDoc(jpeg).kind, 'image', 'an image the pane draws is read by doc-images.ts, not here');
  const bmp = path.join(dir, 'preview.bmp');
  fs.writeFileSync(bmp, Buffer.from([0x42, 0x4d]));
  assert.match(tui.readDoc(bmp).message, /preview not available yet/);
  const invalid = path.join(dir, 'invalid.txt');
  fs.writeFileSync(invalid, Buffer.from([0xff, 0xd8]));
  assert.equal(tui.readDoc(invalid).kind, 'binary', 'binary without a NUL');
  assert.equal(tui.readDoc(denied.replace('denied', 'missing')).stamp, '');
  // An atomic replace (write a new file, rename it over) changes the stamp the pane polls.
  const doc = path.join(dir, 'doc.md');
  fs.writeFileSync(doc, 'one');
  const before = tui.docStamp(doc);
  fs.writeFileSync(`${doc}.tmp`, 'two');
  fs.renameSync(`${doc}.tmp`, doc);
  assert.notEqual(tui.docStamp(doc), before);
});

const fileView = (v, file, location = {}) => tui.showDocsTab(v, { kind: 'file', title: path.basename(file), file, ...location });
const shownDoc = (rows) => ({ rows, src: rows.map((_, i) => i) });
function view(files) {
  const v = tui.emptyDocsView('claude · Plan the parser · 0d0c0000', '/w', '/h');
  v.entries = files.map((file, i) => ({ file, ts: 100 - i }));
  return v;
}

test('docs pane: type to filter the list, enter to read, next and previous from the file view', () => {
  let v = view(['/w/docs/plan.md', '/w/notes/todo.md', '/w/README.md']);
  const press = (k, mods) => { const r = tui.docsKey(v, key(k, mods), 10, shownDoc(Array(50).fill('row'))); v = r.v; return r.effect; };
  for (const ch of 'todo') press(ch);
  assert.deepEqual(tui.visibleEntries(v).map((e) => e.file), ['/w/notes/todo.md']);
  press('backspace'); press('backspace'); press('backspace'); press('backspace');
  assert.equal(tui.visibleEntries(v).length, 3);
  press('down');
  assert.deepEqual(press('enter'), { t: 'show', file: '/w/notes/todo.md' });
  v = fileView(v, '/w/notes/todo.md');
  assert.deepEqual(press('n'), { t: 'show', file: '/w/README.md' });
  v = fileView(v, '/w/README.md');
  assert.deepEqual(press('n'), { t: 'show', file: '/w/docs/plan.md' }, 'wraps around');
  v = fileView(v, '/w/docs/plan.md');
  assert.deepEqual(press('p'), { t: 'show', file: '/w/README.md' });
  assert.deepEqual(press('e'), { t: 'edit' });
  press('G');
  assert.equal(tui.activeDocsTab(v).scroll, 40);
  press('q');
  assert.equal(tui.activeDocsTab(v).view.kind, 'chooser');
  assert.deepEqual(press('c', { ctrl: true }), { t: 'hide' });
});

test('docs pane: the picker filters, opens a choice by hand, and esc cancels', () => {
  let v = view(['/w/docs/plan.md']);
  v = { ...v, picker: { choices: [{ file: '/w/src/app.ts', line: 7 }, { file: '/w/docs/plan.md' }], filter: '', cursor: 0, top: null } };
  const press = (k) => { const r = tui.docsKey(v, key(k), 10, null); v = r.v; return r.effect; };
  for (const ch of 'plan') press(ch);
  assert.deepEqual(press('enter'), { t: 'show', file: '/w/docs/plan.md', byHand: true });
  v = { ...v, picker: { choices: [{ file: '/w/src/app.ts', line: 7 }], filter: '', cursor: 0, top: null } };
  press('escape');
  assert.equal(v.picker, null);
});

test('docs pane: the list\'s heading names the agent and session, fills the pane, and never runs past its width', { skip: process.platform === 'win32' && 'the session docs pane is Linux and macOS only' }, () => {
  const v = view(['/w/docs/a-very-long-file-name-that-will-not-fit-in-a-narrow-pane.md', '/h/elsewhere/todo.md']);
  v.notice = 'The index is catching up; files written in the last moments may be missing.';
  const lines = tui.docsFrame(v, 28, 20, null, '256');
  assert.equal(lines.length, 20);
  assert.match(stripSgr(lines.join('\n')), /\nOpen in sidebar\nclaude · Plan/, 'too narrow for both on one row: the session under the heading');
  assert.match(stripSgr(lines.join('')), /0d0c0000/);
  for (const l of lines) assert.ok(displayWidth(l) <= 28, JSON.stringify(l));
  assert.match(stripSgr(lines.join('\n')), /· todo\.md {2}~\/elsewhere/, 'a name, then its folder');
  assert.match(stripSgr(tui.docsFrame(v, 80, 16, null, '256')[2]), /^Open in sidebar +claude · Plan the parser · 0d0c0000$/, 'wide enough: on its right');
  assert.match(stripSgr(lines.join('')).replace(/\s+/g, ''), /narrow-pane\.md/, 'wrapped, not cut');
  assert.match(stripSgr(lines.join('\n')), /\n› · a-very-long/, 'a long name starts beside its mark');
  const preview = fileView(v, '/w/docs/x.md');
  const scrolled = tui.setDocsTab(preview, { ...tui.activeDocsTab(preview), scroll: 1 });
  const file = tui.docsFrame(scrolled, 40, 10, shownDoc(['r0', 'r1', 'r2']), 'none');
  assert.ok(file.includes('r1') && !file.includes('r0'), 'scrolled');
  // The way out is on screen in both views: › in the tab bar, and on a file > too. The list takes letters (and >) as its
  // filter, so neither `q` nor > leaves it.
  const listFrame = tui.docsFrame(v, 120, 12, null, 'none');
  const fileFrame = tui.docsFrame(fileView(v, '/w/docs/x.md'), 120, 8, { rows: ['r0'], src: [0] }, 'none');
  for (const [mode, w] of [[listFrame, 'list'], [fileFrame, 'file']]) assert.match(stripSgr(mode[0]), /›\s*$/, w);
  assert.match(stripSgr(fileFrame.slice(-2).join(' ')), /> hide/);
  assert.doesNotMatch(stripSgr(listFrame.slice(-2).join(' ')), /hide|ctrl\+q/);
});

test('docs pane: tabs are reused, switch with keys, keep their scroll and close individually', () => {
  let v = fileView(view([]), '/w/first.md');
  const doc = shownDoc(Array.from({ length: 20 }, (_, i) => String(i)));
  const press = (k, mods) => { v = tui.docsKey(v, key(k, mods), 5, doc).v; };
  press('j');
  v = fileView(v, '/w/second.md');
  v = fileView(v, '/w/first.md');
  assert.equal(v.tabs.length, 3);
  assert.equal(tui.activeDocsTab(v).scroll, 1);
  press('right');
  assert.equal(tui.activeDocsTab(v).view.file, '/w/second.md');
  press('pgup', { ctrl: true });
  press('pgdn', { ctrl: true });
  assert.equal(tui.activeDocsTab(v).view.file, '/w/second.md');
  press('pgup', { ctrl: true });
  assert.equal(tui.activeDocsTab(v).view.file, '/w/first.md');
  press('q');
  assert.equal(v.active, 0);
  press('w', { ctrl: true });
  assert.equal(v.tabs.length, 3, 'Files cannot be closed');
  press('tab');
  assert.equal(v.active, 1, 'the old Tab shortcut returns to the file');
  press('w', { ctrl: true });
  assert.deepEqual(v.tabs.map((tab) => tab.view.title), ['Files', 'second.md']);
  v = fileView(v, '/w/a-very-long-file-name.md');
  const narrow = tui.docsLayout(v, 18, 14, doc, 'none');
  assert.match(stripSgr(narrow.lines[0]), /^ +\+ {2}›$/, 'the controls keep their row');
  assert.deepEqual(narrow.lines.slice(1, 3).map(stripSgr), ['[a-very-long-f]', '[ile-name.md ×]'], 'the active name wraps whole below them');
  assert.ok(narrow.hits.some((h) => h.kind === 'close' && h.index === v.active));
});

test('docs pane: Ctrl+F searches and highlights multiple case-insensitive matches on a row', () => {
  const doc = shownDoc(['Unmatched', 'The Fox and FOX', 'line 3', 'line 4', 'Another fox', 'end']);
  let v = fileView(view([]), '/w/notes.md');
  const press = (k, mods) => { v = tui.docsKey(v, key(k, mods), 2, doc).v; };
  press('f', { ctrl: true });
  for (const ch of 'fox') press(ch);
  assert.equal(tui.activeDocsTab(v).scroll, 1);
  const lines = tui.docsFrame(v, 100, 10, doc, '256');
  assert.match(lines.join('\n'), /Find: fox▏  1\/3/);
  const line = lines.find((s) => stripSgr(s).includes('and FOX'));
  assert.ok(line.includes('\x1b[1;30;43mFox') && line.includes('\x1b[7mFOX'));
  press('enter');
  assert.equal(tui.activeDocsTab(v).search.match, 1, 'next match is on the same row');
  press('down');
  assert.equal(tui.activeDocsTab(v).scroll, 4);
  press('up');
  assert.equal(tui.activeDocsTab(v).search.match, 1);
  press('escape');
  assert.equal(tui.activeDocsTab(v).search, undefined);
  assert.equal(tui.activeDocsTab(v).view.file, '/w/notes.md');
});

test('docs pane: one search match can span two rows of a wrapped source line', () => {
  const doc = { rows: ['front of alpha', 'butter and another beta'], src: [0], logicalRows: ['front of alpha butter and another beta'] };
  let v = fileView(view([]), '/w/plans.txt');
  for (const k of [key('f', { ctrl: true }), ...[...'alpha butter'].map((ch) => key(ch))]) {
    v = tui.docsKey(v, k, 8, doc).v;
  }
  const lines = tui.docsFrame(v, 80, 12, doc, '256').join('\n');
  assert.match(lines, /Find: alpha butter▏  1\/1/);
  assert.match(lines, /\x1b\[1;30;43malpha/);
  assert.match(lines, /\x1b\[1;30;43mbutter/);
});

test('docs pane: split SGR mouse reports drive tabs, close marks, wrapped rows, wheel and hover', () => {
  const decoder = require('../dist/input').createDecoder();
  let v = view(['/w/one.md', '/w/二.md', '/w/a-file-with-a-name-that-wraps-at-the-pane-width.md', '/w/four.md']);
  v = fileView(fileView(v, '/w/one.md'), '/w/二.md');
  const doc = shownDoc(Array(30).fill('row'));
  function mouse(code, target) {
    const bytes = `\x1b[<${code};${target.from + 1};${target.row + 1}M`;
    assert.deepEqual(decoder.push(bytes.slice(0, 5)), []);
    const [m] = decoder.push(bytes.slice(5));
    const r = tui.docsMouse(v, m, tui.docsLayout(v, 30, 17, doc, '256'), doc);
    v = r.v;
    return r.effect;
  }
  const hit = (kind, index) => tui.docsLayout(v, 30, 17, doc, '256').hits.find((h) => h.kind === kind && h.index === index);
  mouse(35, hit('tab', 1));
  assert.equal(v.hover, 'tab:1');
  assert.match(tui.docsFrame(v, 30, 17, doc, '256')[0], /\x1b\[4mone.md/);
  mouse(0, hit('tab', 1));
  assert.equal(v.active, 1);
  mouse(65, { from: 2, row: 7 });
  assert.equal(tui.activeDocsTab(v).scroll, 3);
  mouse(0, hit('close', 2));
  assert.equal(v.tabs.length, 2);
  assert.equal(v.active, 1);
  mouse(65, hit('tab', 1));
  assert.equal(v.active, 0, 'the wheel switches tabs over the tab bar');
  mouse(0, hit('tab', 1));
  mouse(0, hit('tab', 0));
  const fileRows = tui.docsLayout(v, 30, 17, doc, '256').hits.filter((h) => h.kind === 'item' && h.index === 2);
  assert.ok(fileRows.length > 1);
  assert.deepEqual(mouse(0, fileRows[1]), { t: 'show', file: v.entries[2].file });
  mouse(65, hit('item', 2));
  assert.equal(v.top, 3);
  assert.equal(v.cursor, 2, 'list wheel scrolls independently of selection');
});

test('docs pane: a citation selects the whole source range including wrapped rows', () => {
  const file = '/w/file.txt';
  const doc = tui.renderDoc('before\nword '.trimEnd() + ' word'.repeat(35) + '\nnext\nafter', 42, { markdown: false, depth: 'none' });
  let v = fileView(view([]), file, { line: 2, endLine: 3 });
  v = tui.scrollToDocsCitation(v, doc, 1);
  assert.equal(tui.activeDocsTab(v).scroll, doc.src[1]);
  const lines = tui.docsFrame(v, 42, 20, doc, '256');
  // On the theme's selection ground, as the active tab above it is.
  const cited = lines.slice(1).filter((s) => s.includes('\x1b[48;5;238m')).map((line) => stripSgr(line).trimEnd());
  assert.deepEqual(cited, doc.rows.slice(doc.src[1], doc.src[3]));
});

test('docs pane: the header and Codex’s copy key carry the exact absolute path', { skip: process.platform === 'win32' && 'POSIX paths' }, () => {
  const file = '/w/文 file.md';
  const v = fileView(view([]), file);
  const { effect } = tui.docsKey(v, key('c'), 10, null);
  assert.deepEqual(effect, { t: 'copy', file });
  assert.match(stripSgr(tui.docsFrame(v, 80, 12, null, '256').join('\n')), /\/w\/文 file\.md/);
  assert.equal(tui.docsPathCopy(file), `\x1b]52;c;${Buffer.from(file).toString('base64')}\x07`);
});

// --- selecting and copying text (docs-select.ts): synthetic documents only.
const PLAN = ['# Plan', '', 'Ship the **parser** today, then the formatter once the parser is reviewed.', '', '- first step', '- second `step`'].join('\n');
const sel = require('../dist/docs-select');
/** A file tab on `doc` at 30×20 and a mouse at the document's row and cell (below the tab bar and its path). */
function selecting(doc, cols = 30, depth = '256') {
  const s = { v: fileView(view([]), '/w/plan.md') };
  s.layout = () => tui.docsLayout(s.v, cols, 20, doc, depth);
  s.mouse = (kind, row, col, button = 0) => {
    const r = tui.docsMouse(s.v, { t: 'mouse', kind, row: s.layout().body + row, col, button, ctrl: false, alt: false, shift: false }, s.layout(), doc);
    s.v = r.v;
    return r.effect;
  };
  s.press = (k, mods) => { const r = tui.docsKey(s.v, key(k, mods), s.layout().page, doc); s.v = r.v; return r.effect; };
  s.text = () => sel.selectionText(doc, tui.activeDocsTab(s.v).select);
  return s;
}

test('docs pane: no-color selection marks the exact cells without moving them or changing the copy', async t => {
  const { Terminal } = require('@xterm/headless');
  for (const cols of [30, 60]) {
    const doc = tui.renderDoc('prefix 界é👩‍💻 suffix\nnext line', cols, { markdown: false, depth: 'none', file: 'example.txt' });
    const s = selecting(doc, cols, 'none'), gutter = doc.gutter ?? 0;
    const before = s.layout();
    s.mouse('down', 0, gutter + 7); s.mouse('move', 0, gutter + 11);
    const marked = s.layout();
    assert.equal(marked.body, before.body);
    assert.match(marked.lines[marked.body], /界\u0332é\u0332👩‍💻\u0332/, 'each selected character has a plain-text underline');
    assert.doesNotMatch(marked.lines.join('\n'), /\x1b/, 'the selection adds no escape sequence');
    assert.equal(marked.lines[marked.body].replace(/\u0332/g, ''), before.lines[before.body]);
    assert.equal(displayWidth(marked.lines[marked.body]), displayWidth(before.lines[before.body]));
    const terminal = new Terminal({ cols, rows: 20, allowProposedApi: true });
    t.after(() => terminal.dispose());
    await new Promise(resolve => terminal.write(marked.lines.join('\r\n'), resolve));
    const line = terminal.buffer.active.getLine(marked.body);
    assert.equal(line.getCell(gutter + 7).getChars(), '界\u0332');
    assert.equal(line.getCell(gutter + 9).getChars(), 'é\u0332');
    assert.equal(line.getCell(gutter + 12).getChars(), ' ', 'the next cell has not shifted');
    assert.deepEqual(s.mouse('up', 0, gutter + 11), { t: 'copy-select' });
    assert.equal(s.text(), '界é👩‍💻');
    s.mouse('down', 0, gutter + 7); s.mouse('up', 1, gutter + 3);
    assert.match(s.layout().lines[s.layout().body + 1], /n\u0332e\u0332x\u0332t\u0332 line/);
    assert.equal(s.text(), '界é👩‍💻 suffix\nnext');
    s.press('escape');
    assert.ok(s.layout().lines.every(line => !line.includes('\u0332')), 'clearing removes the decoration');
  }
});

test('docs pane: narrow Find and jump rows wrap completely and keep the body and every hit in place', () => {
  for (const cols of [8, 12, 20]) {
    const doc = tui.renderDoc('body sentinel', cols, { markdown: false, depth: 'none' });
    let v = tui.showDocsTab(view([]), { kind: 'summary', title: 'Usage', id: 'usage', cursor: 0 });
    const layout = tui.docsLayout(v, cols, 80, doc, 'none');
    const hits = layout.hits.filter(h => h.kind === 'jump');
    assert.ok(hits.length > 1);
    assert.equal(hits.map(h => layout.lines[h.row]).join('').replace(/\s/g, ''), '↗Observatory·alt+o');
    for (const h of hits) {
      assert.ok(displayWidth(layout.lines[h.row]) <= cols);
      for (const col of [h.from, h.to - 1]) assert.deepEqual(tui.docsMouse(v,
        { t: 'mouse', kind: 'down', button: 0, row: h.row, col, ctrl: false, alt: false, shift: false }, layout, doc).effect, { t: 'jump' });
    }
    const query = 'a-long-界-query-with-its-ending';
    v = tui.setDocsTab(v, { ...tui.activeDocsTab(v), search: { query, match: 0 } });
    const found = tui.docsLayout(v, cols, 80, doc, 'none');
    const start = found.lines.findIndex(l => l.startsWith('Find:'));
    assert.ok(start >= 0);
    assert.equal(found.lines.slice(start, found.body).join('').replace(/\s/g, ''), `Find:${query}▏0matches`);
    assert.equal(found.lines[found.body], doc.rows[0]);
    assert.ok(found.lines.slice(start, found.body).every(l => displayWidth(l) <= cols));
    const press = tui.docsMouse(v, { t: 'mouse', kind: 'down', button: 0, row: found.body, col: 0, ctrl: false, alt: false, shift: false }, found, doc);
    assert.deepEqual(tui.activeDocsTab(press.v).select.anchor, { row: 0, col: 0 });
  }
});

test('docs pane: a long active tab wraps its complete name with working tab and close targets', () => {
  const { sliceVisible } = require('../dist/textwidth');
  const title = 'a-long-界-document-plan.md';
  const v = fileView(view([]), '/w/' + title);
  for (const cols of [8, 11, 18, 26]) for (const depth of ['none', '256']) {
    const layout = tui.docsLayout(v, cols, 80, null, depth);
    const hits = layout.hits.filter(h => h.kind === 'tab' && h.index === 1);
    assert.ok(hits.length > 1, `${cols}: the label needs more than one row`);
    const label = hits.map(h => sliceVisible(stripSgr(layout.lines[h.row]), h.from, h.to - h.from).replace(/[\[\] ]/g, '')).join('');
    assert.equal(label, title);
    const click = (view, h) => tui.docsMouse(view, { t: 'mouse', kind: 'down', button: 0, row: h.row, col: h.from, ctrl: false, alt: false, shift: false }, layout, null);
    for (const hit of hits) assert.equal(click({ ...v, active: 0 }, hit).v.active, 1);
    const close = layout.hits.find(h => h.kind === 'close' && h.index === 1);
    assert.ok(close);
    assert.equal(click(v, close).v.tabs.length, 1);
    assert.ok(layout.lines.every(l => displayWidth(stripSgr(l)) <= cols), `${cols}: every row fits`);
  }
});

test('docs pane: a drag selects text and copies the markdown behind it on release; a click selects nothing', () => {
  const doc = tui.renderDoc(PLAN, 30, { markdown: true, depth: '256' });
  const s = selecting(doc);
  assert.equal(s.layout().body, 2, 'the rows start under the tab bar and the path');
  assert.equal(s.mouse('down', 2, 9), null);
  assert.equal(s.mouse('up', 2, 9), null);
  assert.equal(tui.activeDocsTab(s.v).select, undefined, 'a click leaves no selection');
  // From the heading's first cell to "parser" on the paragraph's second row, which the drag ends on.
  s.mouse('down', 0, 0);
  assert.equal(s.mouse('move', 1, 3), null);
  assert.equal(s.mouse('move', 3, 28), null);
  assert.deepEqual(s.mouse('up', 3, 28), { t: 'copy-select' }, 'let go: the drag copies');
  assert.equal(s.text(), '# Plan\n\nShip the **parser** today, then the formatter once the parser');
  // The band covers the cells selected, in reverse video, and the footer names the selection's keys.
  const lines = tui.docsFrame(s.v, 30, 20, doc, '256');
  assert.match(lines[2], /\x1b\[7mPlan/);
  assert.equal(stripSgr(lines[5]), 'the formatter once the parser');
  assert.match(lines[5], /^\x1b\[7mthe formatter once the parser\x1b\[27m$/);
  assert.ok(!lines[6].includes('\x1b[7m'), 'nothing past the end');
  assert.match(stripSgr(lines.slice(-4).join(' ')), /ctrl\+c copy · shift\+arrows extend · esc clear/);
  // Within a row: a word in bold copies with its stars; a list item from its bullet copies its dash; right-click copies.
  s.mouse('down', 2, 9); s.mouse('move', 2, 14); s.mouse('up', 2, 14);
  assert.equal(s.text(), '**parser**');
  assert.deepEqual(s.mouse('down', 2, 9, 2), { t: 'copy-select' }, 'right-click copies the selection');
  s.mouse('down', 6, 0); s.mouse('up', 7, 12);
  assert.equal(s.text(), '- first step\n- second `step`');
  // Dragged up and left of the press: the press's cell is still in it.
  s.mouse('down', 2, 14); s.mouse('up', 2, 9);
  assert.equal(s.text(), '**parser**');
});

test('docs pane: a drag that loses its release ends where it was; a selection of another rendering is neither shown nor copied', () => {
  const doc = tui.renderDoc(PLAN, 30, { markdown: true, depth: '256' });
  const s = selecting(doc);
  s.mouse('down', 4, 0); s.mouse('move', 4, 11);
  // Motion with no button held: the release went elsewhere (outside the pane).
  assert.deepEqual(s.mouse('move', 9, 1, 3), { t: 'copy-select' });
  assert.equal(s.text(), 'is reviewed.');
  assert.equal(tui.activeDocsTab(s.v).select.drag, undefined);
  // A press below the document's last row is at its end; one on the tab bar is not a selection's.
  s.mouse('down', 7, 4); s.mouse('up', 12, 0);
  assert.equal(s.text(), 'cond `step`');
  // The file changed (or the width did): a new rendering leaves the selection behind.
  const again = tui.renderDoc(PLAN, 30, { markdown: true, depth: '256' });
  assert.ok(!tui.docsFrame(s.v, 30, 20, again, '256').some((line) => line.includes('\x1b[7m')));
  assert.equal(tui.docsKey(s.v, key('c', { ctrl: true }), 10, again).effect.t, 'hide', 'Ctrl+C has nothing to copy, so it hides');
});

test('docs pane: Shift+arrows select from the page\'s top left and the page follows; Ctrl+C copies once, then hides; Esc clears', () => {
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
  const doc = tui.renderDoc(lines.join('\n'), 30, { markdown: false, depth: '256' });
  const s = selecting(doc);
  s.press('j'); s.press('j');
  s.press('down', { shift: true }); s.press('right', { shift: true }); s.press('right', { shift: true });
  const page = s.layout().page;
  assert.equal(s.text(), 'line 3\nli');
  assert.equal(tui.activeDocsTab(s.v).view.kind, 'file', 'shift+right selects, it does not change tab');
  for (let i = 0; i < page; i++) s.press('down', { shift: true });
  const tab = tui.activeDocsTab(s.v);
  assert.equal(tab.select.head.row, 3 + page);
  assert.ok(tab.scroll + page > tab.select.head.row && tab.scroll > 2, 'the page followed the selection\'s end');
  s.press('left', { shift: true }); s.press('left', { shift: true }); s.press('left', { shift: true });
  assert.equal(s.text().split('\n').at(-1), `line ${3 + page}`, 'left over a row\'s start goes to the end of the row before');
  assert.deepEqual(s.press('c', { ctrl: true }), { t: 'copy-select', consume: true });
  // Esc clears a selection and is spent on it: the tab stays.
  s.press('up', { shift: true });
  assert.equal(s.press('escape'), null);
  assert.equal(tui.activeDocsTab(s.v).select, undefined);
  assert.equal(tui.activeDocsTab(s.v).view.kind, 'file');
  assert.deepEqual(s.press('c', { ctrl: true }), { t: 'hide' }, 'with nothing selected Ctrl+C hides the pane, as before');
  // Any other key clears it and does what it does.
  s.press('up', { shift: true });
  const before = tui.activeDocsTab(s.v).scroll;
  s.press('j');
  assert.equal(tui.activeDocsTab(s.v).select, undefined);
  assert.equal(tui.activeDocsTab(s.v).scroll, before + 1);
});

test('docs pane: a copy is the source: wrapped rows joined, tabs kept, no colour code, control sequence or padding', () => {
  const text = ['plain words that wrap across the narrow pane width here', '\tindented\twith tabs', 'a \x1b[31mred\x1b[0m word and a bell\x07', '', '```js', 'const answer = 42;', '```'].join('\n');
  const plain = tui.renderDoc(text, 20, { markdown: false, depth: '256' });
  const all = (doc) => sel.selectionText(doc, { anchor: { row: 0, col: 0 }, head: { row: doc.rows.length - 1, col: 99 }, doc });
  assert.equal(all(plain), ['plain words that wrap across the narrow pane width here', '\tindented\twith tabs', 'a red word and a bell ', '', '```js', 'const answer = 42;', '```'].join('\n'));
  // Part of a wrapped line: from its second row into its third, the space the wrap dropped included.
  assert.deepEqual(plain.rows.slice(1, 3).map(stripSgr), ['wrap across the', 'narrow pane width']);
  assert.equal(sel.selectionText(plain, { anchor: { row: 1, col: 12 }, head: { row: 2, col: 6 }, doc: plain }), 'the narrow');
  // Within a tabbed line, columns as drawn (a tab is four cells) map back to the line's own characters.
  const tabRow = plain.src[1];
  assert.equal(stripSgr(plain.rows[tabRow]), '    indented    with');
  assert.equal(sel.selectionText(plain, { anchor: { row: tabRow, col: 4 }, head: { row: tabRow, col: 20 }, doc: plain }), 'indented\twith');
  // Markdown with colour: the copy holds no escape at all.
  const md = tui.renderDoc(text, 20, { markdown: true, depth: 'truecolor' });
  assert.ok(md.rows.join('').includes('\x1b['), 'the rows carry colour');
  assert.doesNotMatch(all(md), /[\x00-\x08\x0b-\x1f\x7f]/);
  assert.match(all(md), /^plain words that wrap across the narrow pane width here\n\tindented\twith tabs\n/);
  // Rows with no source behind them (a diff, a transcript) copy as shown, each row's padding and a picture's cells left off.
  const rows = { rows: ['\x1b[32m+added line\x1b[0m   ', 'kept \u{10EEEE}\u0305\u0305 text', ''], src: [] };
  assert.equal(sel.selectionText(rows, { anchor: { row: 0, col: 0 }, head: { row: 2, col: 0 }, doc: rows }), '+added line\nkept  text\n');
  assert.equal(sel.copiedWhat('a\nb\nc'), 'copied 3 lines');
  assert.equal(sel.copiedWhat('one line\n'), 'copied 1 line');
  assert.equal(sel.copiedWhat('héllo'), 'copied 5 chars');
});

test('docs pane: a pointer\'s column less the gutter a host paints left of the rows is the row\'s cell', () => {
  const doc = { ...tui.renderDoc('alpha beta gamma', 30, { markdown: false, depth: '256' }), gutter: 4 };
  const s = selecting(doc);
  s.mouse('down', 0, 10); s.mouse('up', 0, 13);
  assert.equal(s.text(), 'beta', 'cells 10–13 of the pane are 6–9 of the row');
  s.mouse('down', 0, 1); s.mouse('up', 0, 8);
  assert.equal(s.text(), 'alpha', 'a press in the gutter is at the row\'s start');
});

test('docs pane: the clipboard door it shares with OAK: OSC 52 within its ceiling, the local tools past it, a refusal remotely', () => {
  const { createClipboard } = require('../dist/clipboard');
  const { OSC52_MAX } = require('../dist/frame');
  const run = (o) => {
    const said = { written: [], toast: [], refused: [], spawned: [] };
    const { EventEmitter } = require('node:events');
    const copy = createClipboard({ write: (t) => said.written.push(t), toast: (t) => said.toast.push(t), refused: (t) => said.refused.push(t), tmux: () => false,
      platform: 'linux', remote: false, ...o, spawn: (cmd, args) => {
        said.spawned.push(cmd);
        const child = new EventEmitter();
        child.stdin = Object.assign(new EventEmitter(), { end: () => queueMicrotask(() => child.emit('exit', 0)) });
        child.kill = () => {};
        return child;
      } });
    return { said, copy };
  };
  const small = run({});
  small.copy('# Plan', 'copied 6 chars');
  assert.deepEqual(small.said.written, [`\x1b]52;c;${Buffer.from('# Plan').toString('base64')}\x07`]);
  assert.deepEqual(small.said.toast, ['copied 6 chars']);
  const big = 'x'.repeat(OSC52_MAX);
  const local = run({});
  local.copy(big, 'copied 1 line');
  assert.deepEqual(local.said.written, []);
  assert.deepEqual(local.said.spawned, ['wl-copy']);
  const remote = run({ remote: true });
  remote.copy(big, 'copied 1 line');
  assert.deepEqual(remote.said.spawned, []);
  assert.match(remote.said.refused[0], /too large to copy through the terminal.*select less/);
  const tmux = run({ tmux: () => true });
  tmux.copy('# Plan', 'copied 6 chars');
  assert.deepEqual(tmux.said.spawned, ['tmux'], 'inside tmux its buffer, as in OAK');
});

test('docs pane: diff includes staged, unstaged and untracked changes, with a literal per-file scope', { skip: process.platform === 'win32' && 'POSIX paths' }, async (t) => {
  const git = require('node:util').promisify(require('node:child_process').execFile);
  const { readDocsDiff, renderDocsDiff } = require('../dist/docs-diff');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-docs-diff-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (...args) => git('git', args, { cwd: dir });
  const write = (name, value) => fs.writeFileSync(path.join(dir, name), value + '\n');
  await run('init', '-q');
  write('tracked.txt', 'before');
  await run('add', 'tracked.txt');
  await run('-c', 'user.email=test@example.invalid', '-c', 'user.name=Fixture', 'commit', '-qm', 'before');
  write('tracked.txt', 'unstaged');
  write('staged.txt', 'staged');
  await run('add', 'staged.txt');
  write(':file [1].txt', 'untracked');
  write('ignored.txt', 'ignored');
  write('.gitignore', 'ignored.txt');
  const patch = await readDocsDiff(dir);
  assert.match(patch, /-before/);
  for (const value of ['unstaged', 'staged', 'untracked']) assert.match(patch, new RegExp('^\\+' + value + '$', 'm'));
  assert.doesNotMatch(patch, /^\+ignored$/m);
  const scoped = await readDocsDiff(dir, path.join(dir, ':file [1].txt'));
  assert.match(scoped, /\+untracked/);
  assert.doesNotMatch(scoped, /\+unstaged|\+staged/);
  const r = renderDocsDiff(patch, 80, '256').rows.join('\n');
  assert.match(r, /\x1b\[31m-before/);
  assert.match(r, /\x1b\[32m\+untracked/);
  assert.match(r, /\x1b\[36m@@/);
  const v = fileView(view([]), path.join(dir, 'tracked.txt'));
  assert.deepEqual(tui.docsKey(v, key('d'), 5, null).effect, { t: 'diff', file: path.join(dir, 'tracked.txt') });
  assert.deepEqual(tui.docsKey(v, key('d', { ctrl: true }), 5, null).effect, { t: 'diff' });
});

// --- subagents and side chats ------------------------------------------------------------------------------------------

const transcript = (id, title, status, extra = {}) => ({ kind: 'subagent', agent: 'codex', id, title, status, ts: 0, file: `/t/${id}.jsonl`, parent: 'root', depth: 1, ...extra });
function withTranscripts() {
  const v = view(['/w/docs/plan.md']);
  v.transcripts = [
    transcript('a1', 'Euclid [explorer]', 'running'),
    transcript('a2', 'euclid/tests', 'done', { depth: 2, parent: 'a1' }),
    transcript('a3', '[fixer]', 'failed'),
    transcript('s1', 'What does the tokenizer return?', 'done', { kind: 'side-chat' }),
    transcript('s2', 'Retry question', 'stopped', { kind: 'side-chat' }),
  ];
  return v;
}

test('docs pane: the Files chooser lists subagents and side chats under the files, each with its status, within the width', { skip: process.platform === 'win32' && 'the session docs pane is Linux and macOS only' }, () => {
  const v = withTranscripts();
  const lines = tui.docsFrame(v, 60, 20, null, 'none');
  const text = lines.map((l) => stripSgr(l).trimEnd());
  const at = (s) => text.findIndex((l) => l === s);
  // Each section as Codex's sidebar draws one: its heading with its count, a blank row, its rows.
  assert.ok(at('Subagents  3') > text.findIndex((l) => l.includes('plan.md  docs')), text.join('\n'));
  assert.equal(text[at('Subagents  3') + 2], '  ● Euclid [explorer]  running');
  assert.equal(text[at('Subagents  3') + 3], '    ○ euclid/tests  done', 'a subagent\'s own subagent is indented under it');
  assert.equal(text[at('Subagents  3') + 4], '  ! [fixer]  failed');
  assert.equal(text[at('Side chats  2') + 2], '  ○ What does the tokenizer return?  done');
  assert.equal(text[at('Side chats  2') + 3], '  ○ Retry question  stopped');
  assert.ok(!text.some((l) => l.startsWith('Filter:')), 'no filter line until one is typed');
  for (const cols of [14, 28, 60]) for (const l of tui.docsFrame(v, cols, 30, null, '256')) assert.ok(displayWidth(l) <= cols, `${cols}: ${JSON.stringify(l)}`);
  // The headings are not rows of their own to the cursor or the mouse: the hits name the items.
  const layout = tui.docsLayout(v, 60, 20, null, 'none');
  assert.deepEqual([...new Set(layout.hits.filter((h) => h.kind === 'item').map((h) => h.index))], [0, 1, 2, 3, 4, 5]);
  assert.ok(!layout.hits.some((h) => h.row === at('Subagents  3') || h.row === at('Side chats  2')));
  // The filter matches titles as it matches paths; a section without a match is not drawn.
  const filtered = { ...v, filter: 'retry' };
  assert.deepEqual(tui.chooserItems(filtered).map((i) => i.transcript?.id), ['s2']);
  const shown = tui.docsFrame(filtered, 60, 20, null, 'none').map((l) => stripSgr(l).trimEnd());
  assert.ok(shown.includes('Side chats  1') && !shown.some((l) => l.startsWith('Subagents')), shown.join('\n'));
  assert.ok(shown.includes('Filter: retry▏  1 of 6'), shown.join('\n'));
});

test('docs pane: Enter or a click opens a subagent or side chat; ctrl+e edits files only', () => {
  let v = withTranscripts();
  const press = (k, mods) => { const r = tui.docsKey(v, key(k, mods), 10, null); v = r.v; return r.effect; };
  assert.deepEqual(press('enter'), { t: 'show', file: '/w/docs/plan.md' });
  press('down');
  assert.deepEqual(press('enter'), { t: 'transcript', id: 'a1' });
  assert.equal(press('e', { ctrl: true }), null, 'nothing to edit');
  for (let i = 0; i < 3; i++) press('down');
  assert.deepEqual(press('enter'), { t: 'transcript', id: 's1' }, 'the cursor crosses into the side chats');
  const layout = tui.docsLayout(v, 60, 20, null, 'none');
  const row = layout.hits.find((h) => h.kind === 'item' && h.index === 5);
  const r = tui.docsMouse(v, { t: 'mouse', kind: 'down', button: 0, row: row.row, col: 3, ctrl: false, alt: false, shift: false }, layout, null);
  assert.deepEqual(r.effect, { t: 'transcript', id: 's2' });
  assert.equal(r.v.cursor, 5);
});

test('docs pane: with the Store entry first, n and p leave the list\'s cursor on the file or transcript they opened', () => {
  const doc = shownDoc(Array(50).fill('row'));
  let v = { ...withTranscripts(), store: { copy: null } };
  v.entries = [{ file: '/w/a.md', ts: 3 }, { file: '/w/b.md', ts: 2 }, ...v.entries];
  const press = (k) => { const r = tui.docsKey(v, key(k), 10, doc); v = r.v; return r.effect; };
  v = fileView(v, '/w/a.md');
  assert.deepEqual(press('n'), { t: 'show', file: '/w/b.md' });
  const at = () => tui.chooserItems(v)[v.cursor];
  assert.equal(at().entry.file, '/w/b.md');
  v = fileView(v, '/w/b.md');
  assert.deepEqual(press('p'), { t: 'show', file: '/w/a.md' });
  assert.equal(at().entry.file, '/w/a.md');
  v = tui.showDocsTab(v, { kind: 'transcript', title: 'Euclid [explorer]', id: 'a1' });
  assert.deepEqual(press('n'), { t: 'transcript', id: 'a2' });
  assert.equal(at().transcript.id, 'a2');
});

test('docs pane: a transcript tab: its header names its kind and live status; n and p step through the subagents and side chats', () => {
  let v = tui.showDocsTab(withTranscripts(), { kind: 'transcript', title: 'Euclid [explorer]', id: 'a1' });
  assert.equal(tui.activeDocsTab(v).id, 'transcript:a1');
  const doc = shownDoc(Array.from({ length: 30 }, (_, i) => `row ${i}`));
  const text = () => tui.docsFrame(v, 100, 12, doc, 'none').map((l) => stripSgr(l)).join('\n');
  assert.match(text(), /Subagent · running/);
  assert.match(text(), /j\/k scroll · G follow · n\/p next\/prev · ctrl\+f find · q list/);
  v = { ...v, transcripts: v.transcripts.map((t) => t.id === 'a1' ? { ...t, status: 'done' } : t) };
  assert.match(text(), /Subagent · done/, 'the status is the latest listing\'s');
  const press = (k, mods) => { const r = tui.docsKey(v, key(k, mods), 10, doc); v = r.v; return r.effect; };
  assert.deepEqual(press('n'), { t: 'transcript', id: 'a2' });
  assert.equal(v.cursor, 2, 'the list\'s cursor follows');
  assert.deepEqual(press('p'), { t: 'transcript', id: 's2' }, 'wraps to the last side chat');
  for (const k of ['e', 'c', 'd']) assert.equal(press(k), null, `${k} is for files`);
  press('G');
  assert.equal(tui.activeDocsTab(v).scroll, 20);
  press('q');
  assert.equal(v.active, 0);
  v = tui.showDocsTab(v, { kind: 'transcript', title: 'Side', id: 's1' });
  assert.match(text(), /Side chat · done/);
});

test('docs pane: a transcript tab at its end follows the rows added; one scrolled up stays; the first read starts at the end', () => {
  let v = tui.showDocsTab(withTranscripts(), { kind: 'transcript', title: 'Euclid', id: 'a1' });
  const id = 'transcript:a1';
  v = tui.followDocsTail(v, id, 0, 30, 10);
  assert.equal(tui.activeDocsTab(v).scroll, 20, 'opened at its end');
  v = tui.followDocsTail(v, id, 30, 34, 10);
  assert.equal(tui.activeDocsTab(v).scroll, 24, 'followed');
  v = tui.setDocsTab(v, { ...tui.activeDocsTab(v), scroll: 5 });
  v = tui.followDocsTail(v, id, 34, 40, 10);
  assert.equal(tui.activeDocsTab(v).scroll, 5, 'scrolled up: stays');
  assert.equal(tui.followDocsTail(v, 'transcript:none', 0, 40, 10), v);
  // A short transcript fits the page: it starts at its top.
  v = tui.showDocsTab(v, { kind: 'transcript', title: 'Side', id: 's1' });
  assert.equal(tui.activeDocsTab(tui.followDocsTail(v, 'transcript:s1', 0, 4, 10)).scroll, 0);
});

test('docs pane: Codex\'s list and pager keys where the pane\'s own leave them free', () => {
  let v = withTranscripts();
  const doc = shownDoc(Array.from({ length: 40 }, (_, i) => `row ${i}`));
  const press = (k, mods) => { const r = tui.docsKey(v, key(k, mods), 10, doc); v = r.v; return r.effect; };
  // The chooser: Ctrl+K up, Ctrl+F a page down, Home and End; letters stay the filter.
  press('end');
  assert.equal(v.cursor, 5);
  press('k', { ctrl: true });
  assert.equal(v.cursor, 4);
  press('home');
  assert.equal(v.cursor, 0);
  press('f', { ctrl: true });
  assert.equal(v.cursor, 5, 'a page down, within the list');
  press('j');
  assert.equal(v.filter, 'j');
  // A preview: Ctrl+U half a page up; F3 opens find (and then steps it); Ctrl+F stays find, Ctrl+D the diff, / the list.
  v = tui.setDocsTab(fileView(view([]), '/w/notes.md'), { ...tui.activeDocsTab(fileView(view([]), '/w/notes.md')), scroll: 20 });
  press('u', { ctrl: true });
  assert.equal(tui.activeDocsTab(v).scroll, 15);
  press('f3');
  assert.deepEqual(tui.activeDocsTab(v).search, { query: '', match: -1 });
  press('escape');
  press('f', { ctrl: true });
  assert.ok(tui.activeDocsTab(v).search, 'ctrl+f is find');
  press('escape');
  assert.deepEqual(press('d', { ctrl: true }), { t: 'diff' });
  press('/');
  assert.equal(v.active, 0);
});

// --- the editor launch the dashboard and the docs pane share -----------------------------------------------------------

test('docs pane: one editor launcher: a terminal editor gets the terminal and is waited on', { skip: process.platform === 'win32' && 'POSIX sh' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-docs-editor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ed = path.join(dir, 'fake-editor');
  fs.writeFileSync(ed, `#!/bin/sh\nprintf '%s\\n' "$@" > "${dir}/argv"\necho edited >> "$2"\n`, { mode: 0o755 });
  const file = path.join(dir, 'a.md');
  fs.writeFileSync(file, 'x\n');
  const calls = [];
  const exited = new Promise((resolve) => {
    const waited = tui.launchEditorHere(ed, ['+3', file], {
      cwd: dir, suspend: () => calls.push('suspend'), resume: () => calls.push('resume'), status: (s) => calls.push(`status ${s}`), exited: (ok) => { calls.push(`exited ${ok}`); resolve(); },
    });
    assert.equal(waited, true);
  });
  await exited;
  assert.deepEqual(calls, ['suspend', 'resume', 'status back from ' + ed, 'exited true']);
  assert.deepEqual(fs.readFileSync(path.join(dir, 'argv'), 'utf8').trim().split('\n'), ['+3', file]);
  assert.equal(fs.readFileSync(file, 'utf8'), 'x\nedited\n');
  // A missing editor says so, and still reports that it ended.
  const missing = await new Promise((resolve) => {
    const seen = [];
    tui.launchEditorHere(path.join(dir, 'no-such-editor'), [file], { cwd: dir, suspend() {}, resume() {}, status: (s) => seen.push(s), exited: (ok) => resolve({ ok, seen }) });
  });
  assert.equal(missing.ok, false);
  assert.match(missing.seen.at(-1), /could not run \$EDITOR/);
});

test('docs pane: the dashboard\'s e runs the same launcher, not a copy of it', () => {
  const app = fs.readFileSync(path.join(__dirname, '../src/app.ts'), 'utf8');
  assert.match(app, /import \{ launchEditorHere as launchEditor \} from '\.\/editor'/);
  assert.doesNotMatch(app, /core\.spawnTool\(parts\[0\]/, 'the spawn lives in editor.ts only');
});


test('tui --open shows a shared trace and strips terminal sequences', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'shared-trace-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'shared trace.json');
  const secret = 'sk-proj-synthetic-only';
  fs.writeFileSync(file, JSON.stringify({
    format: 'oak-trace', formatVersion: 1, exportedAt: '2026-01-01T00:00:00Z',
    tool: 'oak-fixture', session: 'shared-fixture', title: 'Shared fixture', root: '/synthetic',
    edits: [{ id: 1, file: 'example.txt', tool: 'Edit', beforeBlob: 'a', afterBlob: 'b',
      status: 'pending', added: 1, removed: 1, ts: 1, diff: '-old\n+new\x1b[31m\n' }],
    skips: [], prompts: [{ id: 'p1', text: secret + '\x1b]0;BAD TITLE\x07', title: '', index: 0, ts: 1 }],
    actions: [{ tool: 'Read', category: 'read', target: 'example.txt', ts: 1, ok: true, isError: false }],
    subagents: null, tasks: null, egress: null, outsideWrites: null, observations: null, usage: null, summary: null,
    errors: [], secrets: [{ kind: 'api-key', section: 'prompts', index: 0, field: 'text', preview: 'sk-…' }],
  }));
  const cli = path.resolve(__dirname, '../../cli/dist/index.js');
  const { spawnSync } = require('node:child_process');
  const probe = spawnSync(process.execPath, ['-e', 'process.stdout.write("ready")'], { encoding: 'utf8', cwd: dir });
  if (probe.error?.code === 'EPERM') return t.skip('sandbox refuses child stdio pipes');
  assert.equal(probe.stdout, 'ready');
  const run = () => spawnSync(process.execPath,
    [cli, 'tui', '--open', file, '--once'], { encoding: 'utf8', cwd: dir });
  const opened = run();
  assert.equal(opened.status, 0, opened.stderr);
  assert.match(opened.stdout, /Read from a file[^\n]*\nExported .*oak-fixture/);
  assert.match(opened.stdout, /Likely secret · api-key · prompts\[0\]\.text · sk-…/);
  assert.match(opened.stdout, /example\.txt[\s\S]*#1 modify[\s\S]*Prompts[\s\S]*Actions/);
  assert.ok(opened.stdout.includes(secret));
  assert.doesNotMatch(opened.stdout, /\x1b|BAD TITLE/);
  fs.writeFileSync(file, '{');
  const refused = run();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /invalid JSON in trace file/);
});


test('trace viewer renders CLI text as data and keeps edit navigation separate', () => {
  const { TraceViewer } = require('../dist/shared-trace');
  const model = new TraceViewer(JSON.stringify({
    source: { kind: 'trace-file', title: 'Fixture', path: 'trace.json', exportedAt: '2026-01-01', tool: 'oak-fixture' },
    files: [{ path: 'example.txt', added: 1, removed: 0, edits: [12] }],
    edits: [{ n: 12, op: 'modify', added: 1, removed: 0, diff: '+new' }],
    prompts: [{ index: 0, text: 'a fake value\x1b[31m' }],
    actions: [{ tool: 'Read', target: 'example.txt' }],
    secrets: [{ kind: 'api-key', section: 'prompts', index: 0, field: 'text', preview: 'sk-…' }],
    errors: [],
  }));
  assert.match(model.heading, /Read from a file/);
  assert.match(model.lines.join('\n'), /oak-fixture[\s\S]*api-key.*sk-…[\s\S]*example\.txt[\s\S]*a fake value[\s\S]*Read · example/);
  assert.doesNotMatch(model.lines.join('\n'), /\x1b/);
  assert.equal(model.edits.get(model.lines.findIndex(line => line.includes('#12'))).diff, '+new');
});

// --- the Tracelet row and rendered traces -----------------------------------------------------------------------------

test('docs pane: the Tracelet row comes first, on screen however long the list; the newest file keeps the default selection', { skip: process.platform === 'win32' && 'the session docs pane is Linux and macOS only' }, () => {
  let v = { ...withTranscripts(), store: { copy: null }, cursor: 1 };
  v.entries = [{ file: '/w/docs/newest.md', ts: 200 }, ...v.entries];
  const items = tui.chooserItems(v);
  assert.deepEqual(items.map((i) => i.kind), ['store', 'file', 'file', 'transcript', 'transcript', 'transcript', 'transcript', 'transcript']);
  const text = tui.docsFrame(v, 60, 24, null, 'none').map((l) => stripSgr(l).trimEnd());
  const at = (s) => text.findIndex((l) => l === s || l.startsWith(s + '  '));
  const tracelet = text.findIndex((l) => l.startsWith('  ≡ Tracelet'));
  assert.ok(tracelet > 0 && tracelet < at('Files') && at('Files') < at('Subagents') && at('Side chats') > at('Subagents'), text.join('\n'));
  // A row of its own under the list's heading, with what it is on its right, as Codex's "New side chat" row.
  assert.match(text[tracelet - 2], /^Open in sidebar/);
  assert.match(text[tracelet], /^ {2}≡ Tracelet +This session's activity$/);
  assert.deepEqual(text.slice(tracelet + 1, tracelet + 4), ['', 'Files  2', '']);
  assert.ok(!text.includes('Store') && !text.some((l) => l.includes('Session trace')), text.join('\n'));
  assert.equal(text[at('Files') + 2], '› · newest.md  docs', 'the files have their heading, and the cursor is on the newest');
  assert.equal(tui.homeCursor(v), 1, 'the cursor starts on the newest file');
  // A list far longer than the pane still shows the entry, at the top.
  const many = { ...v, entries: Array.from({ length: 200 }, (_, i) => ({ file: `/w/f${i}.md`, ts: 1000 - i })) };
  const long = tui.docsFrame(many, 60, 24, null, 'none').map((l) => stripSgr(l).trimEnd());
  assert.ok(long.some((l) => l.startsWith('  ≡ Tracelet')) && long.includes('› · f0.md'), long.join('\n'));
  const press = (k, mods) => { const r = tui.docsKey(v, key(k, mods), 10, null); v = r.v; return r.effect; };
  assert.deepEqual(press('enter'), { t: 'show', file: '/w/docs/newest.md' });
  // Typing, Backspace and Esc put the cursor back on the first match after the entry, so enter opens a file.
  for (const k of ['e', 'backspace']) { press('home'); press(k); assert.equal(v.cursor, 1, `after ${k}`); }
  press('p');
  assert.deepEqual([tui.chooserItems(v)[0].kind, v.cursor], ['file', 0], 'a filter the entry does not match starts on the first match');
  press('backspace');
  press('l'); press('a'); press('home'); press('escape');
  assert.deepEqual([v.filter, v.cursor], ['', 1]);
  press('home');
  assert.deepEqual(press('enter'), { t: 'tracelet' }, 'Enter on the row opens the session\'s tracelet');
  assert.equal(press('e', { ctrl: true }), null, 'nothing to edit');
  // A click on it opens it too.
  const layout = tui.docsLayout(v, 60, 24, null, 'none');
  const row = layout.hits.find((h) => h.kind === 'item' && h.index === 0);
  assert.match(stripSgr(layout.lines[row.row]).trim(), /^› ≡ Tracelet +This session's activity$/);
  assert.deepEqual(tui.docsMouse(v, { t: 'mouse', kind: 'down', button: 0, row: row.row, col: 3, ctrl: false, alt: false, shift: false }, layout, null).effect, { t: 'tracelet' });
  // The filter matches its label as it matches a title; a filter it does not match hides the row.
  assert.deepEqual(tui.chooserItems({ ...v, filter: 'tracel' }).map((i) => i.kind), ['store']);
  assert.ok(!tui.chooserItems({ ...v, filter: 'newest' }).some((i) => i.kind === 'store'));
  assert.ok(!tui.docsFrame({ ...v, filter: 'newest' }, 60, 24, null, 'none').some((l) => stripSgr(l).includes('Tracelet')));
  // A copy oak sync fetched is labelled with its machine; no tracelet and no transcript, no row.
  assert.match(tui.docsFrame({ ...v, store: { copy: 'build-box' } }, 60, 24, null, 'none').map(stripSgr).join('\n'), /\n[ ›] ≡ Tracelet +Copy from build-box *\n/);
  assert.ok(!tui.chooserItems({ ...v, store: null }).some((i) => i.kind === 'store'));
  // Alone in the list, it still says the session has no files yet.
  const alone = tui.docsFrame({ ...tui.emptyDocsView('claude', '/w', '/h'), store: { copy: null } }, 60, 16, null, 'none').map((l) => stripSgr(l).trimEnd());
  const row0 = alone.findIndex((l) => l.startsWith('› ≡ Tracelet'));
  assert.deepEqual(alone.slice(row0 + 1, row0 + 5), ['', 'Files  0', '', 'No files from this session yet.'], alone.join('\n'));
});

/** A trace tab and the rows the pane renders for its view: a heading, then the viewer's lines, one per row. */
function traceTab(view = {}) {
  const v = tui.showDocsTab({ ...view_(), store: { copy: null } }, { kind: 'trace', title: 'Session trace', mode: 'view', cursor: 0, ...view }, `trace:${view.file ?? ''}`);
  const rows = ['Built from the session\'s tracelet · Fixture', 'Built 2026-01-01 · oak', '/store/s', '', 'Files and edits', 'a.txt  +1 −1', '  #4 modify  +1 −1', ...Array.from({ length: 30 }, (_, i) => `prompt ${i}`)];
  return { v, doc: { rows, src: rows.map((_, i) => i), logicalRows: rows, edits: new Map([[6, 4]]), status: 'Session trace · built 12:00:00' } };
}
const view_ = () => view(['/w/a.md', '/w/shared.json', '/w/b.md']);

test('docs pane: a trace tab moves a cursor over its lines, opens an edit\'s diff, switches to the raw JSON and asks for export, reveal and a rebuild', () => {
  let { v, doc } = traceTab();
  const press = (k, mods, d = doc) => { const r = tui.docsKey(v, key(k, mods), 10, d); v = r.v; return r.effect; };
  const tab = () => tui.activeDocsTab(v);
  const frame = (d = doc) => tui.docsFrame(v, 160, 16, d, 'none').map((l) => stripSgr(l).trimEnd()).join('\n');
  assert.match(frame(), /Session trace · built 12:00:00/);
  assert.match(frame(), /j\/k move · enter edit diff · v raw JSON · x export · o tracelet folder · r rebuild · ctrl\+f find · q list/);
  // Enter acts on an edit's line only.
  assert.equal(press('enter'), null);
  assert.equal(tab().view.mode, 'view');
  for (let i = 0; i < 6; i++) press('j');
  assert.equal(tab().view.cursor, 6);
  // Without colour, the cursor uses the line's leading space.
  const lines = tui.docsFrame(v, 80, 16, doc, 'none');
  assert.ok(lines.some((l) => l.startsWith('› #4 modify')), lines.join('\n'));
  press('enter');
  assert.deepEqual([tab().view.mode, tab().view.edit, tab().scroll], ['diff', 4, 0]);
  assert.match(frame(require('../dist/docs-diff').renderDocsDiff('-a\n+b', 80, 'none')), /Diff · edit #4 · read-only[\s\S]*j\/k scroll · ctrl\+f find · esc back/);
  press('escape');
  assert.deepEqual([tab().view.mode, tab().view.cursor, v.active], ['view', 6, 1], 'back on the view, on the same line');
  // Paging moves the cursor, and the page follows it; G and g go to the ends.
  press('G');
  assert.deepEqual([tab().view.cursor, tab().scroll], [doc.rows.length - 1, doc.rows.length - 10]);
  press('g');
  assert.deepEqual([tab().view.cursor, tab().scroll], [0, 0]);
  press('pgdn');
  assert.equal(tab().view.cursor, 9);
  // A cursor that find or the wheel left out of sight moves on from the top of the page.
  v = tui.setDocsTab(v, { ...tab(), scroll: 20 });
  press('j');
  assert.equal(tab().view.cursor, 21);
  // v: the raw JSON, scrolled as a file is; v again: back to the view where it was.
  press('v');
  assert.deepEqual([tab().view.mode, tab().scroll], ['raw', 0]);
  const raw = { rows: Array.from({ length: 40 }, (_, i) => `"row": ${i}`), src: [], status: 'Session trace · raw JSON · built 12:00:01' };
  assert.match(frame(raw), /raw JSON · built 12:00:01[\s\S]*j\/k scroll · v rendered · x export · o tracelet folder · r rebuild/);
  press('j', {}, raw);
  assert.equal(tab().scroll, 1);
  press('v', {}, raw);
  assert.deepEqual([tab().view.mode, tab().scroll, tab().view.cursor], ['view', 20, 21]);
  assert.deepEqual(press('x'), { t: 'export' });
  assert.deepEqual(press('o'), { t: 'reveal' });
  assert.deepEqual(press('r'), { t: 'trace-rebuild' });
  // None of these keys is taken by anything else in a file's tab or the list: a file tab ignores them, the list filters.
  let f = tui.showDocsTab(view_(), { kind: 'file', title: 'a.md', file: '/w/a.md' });
  for (const k of ['v', 'x', 'o', 'r']) assert.equal(tui.docsKey(f, key(k), 10, doc).effect, null, k);
  for (const k of ['v', 'x', 'o', 'r']) f = tui.docsKey({ ...f, active: 0 }, key(k), 10, null).v;
  assert.equal(f.filter, 'vxor');
  press('q');
  assert.equal(v.active, 0);
});

test('docs pane: a trace file\'s tab has no export or tracelet folder, and n and p step through the list as a file\'s do', () => {
  let { v, doc } = traceTab({ file: '/w/shared.json', title: 'shared.json' });
  const press = (k) => { const r = tui.docsKey(v, key(k), 10, doc); v = r.v; return r.effect; };
  assert.match(tui.docsFrame(v, 100, 16, doc, 'none').map(stripSgr).join('\n'), /v raw JSON · n\/p next\/prev · r reload · ctrl\+f find · q list/);
  assert.equal(press('x'), null);
  assert.equal(press('o'), null);
  assert.deepEqual(press('n'), { t: 'show', file: '/w/b.md' });
  v = traceTab({ file: '/w/shared.json', title: 'shared.json' }).v;
  assert.deepEqual(press('p'), { t: 'show', file: '/w/a.md' });
});

/** A tracelet as `oak tracelet --session <id> --json` prints it: every section, the logs holding only their newest. */
function traceletView(copy = null) {
  const t0 = Date.parse('2026-01-01T10:00:00Z');
  const evil = '\x1b]0;PWNED\x07\x1b[31mred\x1b[0m\u202e';
  return { session: 's-fixture', dir: '/h/.claude/oak/s-fixture', limit: 200, sections: {
    activity: { entries: [{ ts: t0, kind: 'prompt', label: '#0', promptText: `Fix the\nbuild ${evil}` }, { ts: t0 + 1000, kind: 'action', label: 'Edit', target: '/w/a.txt', ok: false },
      { ts: t0 + 2000, kind: 'reasoning', label: 'said', reasoning: 'Done.' }], total: 3, truncated: 0, note: 'no transcript — showing captured edits and hook events' },
    edits: { entries: [{ id: 7, ts: t0 + 1000, tool: 'Edit', file: '/w/a.txt', status: 'pending' }, { id: 12, ts: t0 + 1500, tool: 'MultiEdit', file: '/w/b.txt', status: 'kept' }], total: 2, truncated: 0 },
    logs: { entries: [{ ts: t0 + 500, source: 'capture-events.jsonl', kind: 'compact', text: 'compact phase=pre' }], total: 41, truncated: 40 },
    versions: { entries: [{ ts: t0 + 1000, file: '/w/a.txt', hash: '84'.repeat(32), size: 2048, edit: 7 }, { ts: t0 + 3000, file: '/w/c.txt', hash: 'cd'.repeat(32), size: null, edit: null, staging: true }], total: 2, truncated: 0 },
    sync: { copy: copy ? { machine: copy, host: 'abc123abc123' } : null, generation: '0123456789abcdef', generationMarked: copy !== null, lastSyncMs: copy ? t0 + 4000 : null } } };
}

test('docs pane: a tracelet shows a command whole, not the one-line head the Feed cuts short', () => {
  const long = `node build.js ${'--flag '.repeat(60)}&&\n  echo done`;
  const view = { session: 's', dir: '/d', limit: 200, sections: { activity: { total: 1, truncated: 0, entries: [
    { ts: 1, kind: 'action', label: 'Bash', target: `${long.replace(/\s+/g, ' ').slice(0, 299)}…`, cmd: long, ok: true }] } } };
  const row = tui.traceletLines(view, 2).lines.find((l) => l.includes('Bash'));
  assert.match(row, /--flag &&\s+echo done$/);
  assert.ok(!row.includes('…'), row);
});

test('docs pane: a tracelet is drawn in its five sections, in time order, as text; a section holding its newest says what it left out; a copy says whose', () => {
  const now = Date.parse('2026-01-01T12:00:00Z');
  const { lines, heads } = tui.traceletLines(traceletView(), now);
  assert.deepEqual(heads.map((h) => lines[h].split(' · ')[0]), ['Activity', 'Edits', 'Logs', 'File versions', 'Sync']);
  const text = lines.join('\n');
  assert.equal(lines[0], '/h/.claude/oak/s-fixture');
  assert.match(text, /Activity · 3\n {2}no transcript — showing captured edits and hook events\n/);
  // Each entry on one line, its time first; a multi-line prompt is one line, and nothing in it drives the terminal.
  const activity = lines.slice(heads[0] + 2, heads[1] - 1);
  assert.equal(activity.length, 3, activity.join('\n'));
  assert.match(activity[0], /^ {2}\S.* {2}prompt {5}#0 Fix the build red/);
  assert.doesNotMatch(activity[0], /[\x00-\x1f\x7f-\x9f]|PWNED/);
  // The pane draws it as a file's rows are drawn, so a bidirectional control goes too.
  assert.ok(!tui.renderDoc(lines.join('\n'), 80, { markdown: false, depth: 'none' }).rows.join('\n').includes('\u202e'));
  assert.match(activity[1], /action {5}Edit \/w\/a\.txt \(failed\)$/);
  assert.match(activity[2], /reasoning {2}said: Done\.$/);
  assert.match(text, /\n {2}\S+ {2}#7 {3}Edit {7}pending {2}\/w\/a\.txt\n {2}\S+ {2}#12 {2}MultiEdit {2}kept {5}\/w\/b\.txt\n/);
  assert.match(text, /\nLogs · the newest 1 of 41 · 40 older not shown\n {2}\S+ {2}capture-events\.jsonl {2}compact phase=pre\n/);
  assert.match(text, /\n {2}\S+ {2}848484848484 {2}2KB {6}\/w\/a\.txt {2}\(edit #7\)\n {2}\S+ {2}cdcdcdcdcdcd {2}missing {2}\/w\/c\.txt {2}\(staging\)\n/);
  assert.match(text, /\nSync\n {2}This machine’s own\n {2}Generation {3}0123456789abcdef {2}\(not written down by oak sync yet\)\n {2}Last synced {2}never$/);
  // A copy oak sync fetched: the view says whose, as the CLI marks it.
  const copy = tui.traceletLines(traceletView('build-box'), now).lines.join('\n');
  assert.match(copy, /\n {2}A copy oak sync fetched from build-box\n {2}Generation {3}0123456789abcdef {2}\(written down\)\n {2}Last synced {2}\S/);
  assert.equal(tui.traceletCopy(traceletView('build-box')), 'build-box');
  assert.equal(tui.traceletCopy({ ...traceletView(), source: { kind: 'replica', machine: 'archive' }, sections: {} }), 'archive');
  assert.equal(tui.traceletCopy(traceletView()), null);
  // An empty section says so.
  const empty = tui.traceletLines({ ...traceletView(), sections: { edits: { entries: [], total: 0, truncated: 0 } } }, now).lines;
  assert.deepEqual(empty.slice(1), ['', 'Edits · 0', '  None.']);
});

test('docs pane: the Tracelet tab scrolls as a file does; t opens the trace, x exports it, o shows the folder', () => {
  const { lines } = tui.traceletLines(traceletView('build-box'));
  const doc = { ...tui.renderDoc(lines.join('\n'), 80, { markdown: false, depth: 'none' }), status: 'Tracelet · copy from build-box · read 12:00:00' };
  let v = tui.showDocsTab({ ...view_(), store: { copy: 'build-box' } }, { kind: 'tracelet', title: 'Tracelet' }, 'tracelet');
  const press = (k, mods) => { const r = tui.docsKey(v, key(k, mods), 10, doc); v = r.v; return r.effect; };
  const frame = () => tui.docsFrame(v, 120, 16, doc, 'none').map((l) => stripSgr(l).trimEnd()).join('\n');
  assert.match(frame(), /^\[Tracelet ×\] +\+ {2}›\n/);
  assert.match(frame(), /\nTracelet · copy from build-box · read 12:00:00\n\/h\/\.claude\/oak\/s-fixture\n\nActivity · 3/);
  assert.match(frame(), /j\/k scroll · t trace · x export trace · o folder · ctrl\+f find · q list/);
  assert.deepEqual(press('t'), { t: 'trace' });
  assert.deepEqual(press('x'), { t: 'export' });
  assert.deepEqual(press('o'), { t: 'reveal' });
  assert.equal(press('t', { ctrl: true }), null, 'ctrl+t is not t');
  press('j');
  assert.equal(tui.activeDocsTab(v).scroll, 1);
  press('G');
  assert.equal(tui.activeDocsTab(v).scroll, doc.rows.length - 10);
  assert.match(tui.docsFrame(v, 120, 16, doc, 'none').map(stripSgr).join('\n'), /Last synced/);
  press('g');
  assert.equal(tui.activeDocsTab(v).scroll, 0);
  // n and p step through nothing here: the tracelet is no file of the list.
  assert.equal(press('n'), null);
  // Find searches every section at once.
  press('f', { ctrl: true });
  for (const ch of 'Last synced') press(ch);
  assert.match(frame(), /Find: Last synced▏ {2}1\/1/);
  press('escape');
  press('q');
  assert.equal(v.active, 0);
  // From the list, Enter on the row opens it.
  v = { ...v, cursor: 0 };
  assert.deepEqual(press('enter'), { t: 'tracelet' });
});

test('docs pane: the export prompt shows the preview, edits its destination, and saves only on Enter', () => {
  let { v } = traceTab();
  v = { ...v, save: { file: 'oak-trace-0d0c0000.json', lines: null, scroll: 0, overwrites: false } };
  const press = (k, mods) => { const r = tui.docsKey(v, key(k, mods), 10, null); v = r.v; return r.effect; };
  const frame = () => tui.docsFrame(v, 80, 16, null, 'none').map((l) => stripSgr(l).trimEnd()).join('\n');
  assert.match(frame(), /Export preview · enter saves · esc cancels\nSave to oak-trace-0d0c0000\.json▏\nBuilding the export preview…/);
  assert.equal(press('enter'), null, 'nothing is saved before the preview is read');
  v = { ...v, save: { ...v.save, lines: ['Trace size · 120 bytes', 'Likely secret · api-key · prompts[0].text · sk-…'], overwrites: true } };
  assert.match(frame(), /Save to oak-trace-0d0c0000\.json▏ · overwrites existing file\nTrace size · 120 bytes\nLikely secret · api-key/);
  for (let i = 0; i < 5; i++) press('backspace');
  for (const ch of 'x.json') press(ch);
  assert.equal(v.save.file, 'oak-trace-0d0c0000x.json');
  assert.deepEqual(press('enter'), { t: 'export-save', file: 'oak-trace-0d0c0000x.json' });
  press('u', { ctrl: true });
  assert.equal(press('enter'), null, 'no destination, no save');
  press('escape');
  assert.equal(v.save, null);
  assert.equal(tui.activeDocsTab(v).view.kind, 'trace', 'Esc cancels back to the trace');
});

test('docs pane: a listed trace file is told apart by its first bytes; any other JSON file is pretty-printed, or drawn as written', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-docs-json-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, body) => { const file = path.join(dir, name); fs.writeFileSync(file, body); return file; };
  assert.equal(tui.isTraceFile(write('trace.json', '{\n  "format": "oak-trace",\n  "formatVersion": 1\n}\n')), true);
  assert.equal(tui.isTraceFile(write('TRACE.JSON', '﻿{"format":"oak-trace"}')), true);
  assert.equal(tui.isTraceFile(write('other.json', '{"name": "format", "format": "oak-trace"}')), false, 'a later format key needs a formatVersion');
  // Keys in another order (a tool that sorts them): the top level decides, past the first 4 KiB too.
  const sorted = { edits: [{ diff: 'x'.repeat(8000) }], format: 'oak-trace', formatVersion: 1, prompts: [] };
  assert.equal(tui.isTraceFile(write('sorted.json', JSON.stringify(sorted, null, 2))), true, 'a sorted trace');
  assert.equal(tui.isTraceFile(write('small-sorted.json', JSON.stringify({ edits: [], format: 'oak-trace', formatVersion: 1 }))), true, 'a sorted trace within the first 4 KiB');
  assert.equal(tui.isTraceFile(write('nested.json', JSON.stringify({ data: { format: 'oak-trace', formatVersion: 1 } }))), false, 'a nested format');
  assert.equal(tui.isTraceFile(write('broken.json', '{"x": "' + 'y'.repeat(5000) + '", "format": "oak-trace", "formatVersion": 1')), false, 'JSON that does not parse');
  assert.equal(tui.isTraceFile(write('list.json', JSON.stringify([{ format: 'oak-trace', formatVersion: 1 }]))), false, 'a list');
  assert.equal(tui.isTraceFile(write('trace.txt', '{"format": "oak-trace"}')), false, '.json files only');
  assert.equal(tui.isTraceFile(path.join(dir, 'missing.json')), false);
  fs.mkdirSync(path.join(dir, 'folder.json'));
  assert.equal(tui.isTraceFile(path.join(dir, 'folder.json')), false, 'regular files only');
  if (process.platform !== 'win32') {
    // A named pipe nobody writes to: opening it to read must not wait for a writer.
    require('child_process').execFileSync('mkfifo', [path.join(dir, 'pipe.json')]);
    assert.equal(tui.isTraceFile(path.join(dir, 'pipe.json')), false, 'a pipe is not read');
  }
  // A big trace: only its head is read.
  const big = write('big.json', '{"format":"oak-trace","edits":"' + 'x'.repeat(3 * 1024 * 1024) + '"}');
  const reads = [];
  const read = fs.readSync;
  t.mock.method(fs, 'readSync', (fd, buf, ...rest) => { const n = read(fd, buf, ...rest); reads.push(n); return n; });
  assert.equal(tui.isTraceFile(big), true);
  assert.deepEqual(reads, [4096]);
  t.mock.restoreAll();
  assert.equal(tui.prettyJson('{"a":1,"b":[true,null]}'), '{\n  "a": 1,\n  "b": [\n    true,\n    null\n  ]\n}');
  assert.equal(tui.prettyJson('{"a":'), '{"a":', 'does not parse: as written');
  const wide = '[' + Array(900000).fill(0).join(',') + ']';
  assert.equal(tui.prettyJson(wide), wide, 'pretty-printed past the bound: as written');
  assert.ok(tui.prettyJson('[' + Array(1000).fill(0).join(',') + ']').startsWith('[\n  0,'));
});

// The pane process itself, with a scripted herdr inside it and a stub CLI: the session's trace builds in a child
// process while keys keep working, and every string a hostile trace carries is drawn as plain text.
test('docs pane: the session\'s tracelet, read again only while shown; its trace builds off the input path; its view, raw JSON, export and tracelet folder; listed JSON files', {
  skip: (process.platform === 'win32' && 'the session docs pane is Linux and macOS only'), timeout: 90000,
}, async (t) => {
  const core = require('../../core/dist');
  if (!core.indexRuntime().ok) return t.skip('no node:sqlite');
  const { indexFixture } = require('../../core/test/fixtures/index-fixture.cjs');
  const f = indexFixture(t, core);
  const SID = '0d0c0000-0000-4000-8000-00000000d0c5';
  const file = (name, body) => { fs.writeFileSync(path.join(f.work, name), body); return name; };
  const shared = { format: 'oak-trace', formatVersion: 1, exportedAt: '2026-01-01T00:00:00Z', tool: 'oak-fixture', session: 'shared', title: 'Shared', root: '/synthetic' };
  // The session wrote a trace someone sent, another JSON file, and (newest) a note.
  f.store(SID, f.work, [
    [file('shared.json', JSON.stringify(shared, null, 2)), null, '{}', 1000],
    [file('other.json', '{"name":"fixture","list":[1,2]}'), null, '{}', 2000],
    [file('notes.md', '# Notes\n'), null, '# Notes\n', 3000],
  ]);
  // Every string a trace holds, written to drive a terminal: an OSC title, a cursor move, an SGR colour, C1 and bidi.
  const hostile = (s) => `${s}\x1b]0;PWNED\x07\x1b[5;5H\x1b[38;5;196m\x9b2J\u202e\u2066${s}-end`;
  const view = { source: { kind: 'session-store', store: core.storeDir(SID), replica: null, exportedAt: '2026-01-01T00:00:00Z', tool: 'oak-fixture', session: SID, title: hostile('Title'), root: f.work },
    files: [{ path: hostile('a.txt'), added: 1, removed: 1, edits: [7] }],
    edits: [{ n: 7, file: 'a.txt', op: 'modify', added: 1, removed: 1, diff: `--- a/a.txt\n+++ b/a.txt\n-old\n+${hostile('new')}\n`, ts: 1 }],
    prompts: [{ index: 0, text: hostile('Prompt') }], actions: [{ tool: 'Read', target: hostile('target') }], subagents: null, usage: null,
    secrets: [{ kind: 'api-key', section: 'prompts', index: 0, field: 'text', preview: 'sk-…' }], errors: [] };
  const fileView = { ...view, source: { kind: 'trace-file', path: path.join(f.work, 'shared.json'), exportedAt: '2026-01-01T00:00:00Z', tool: 'oak-fixture', title: 'Shared' } };
  const stub = path.join(f.dir, 'stub-cli.js');
  const log = path.join(f.dir, 'cli-log');
  const built = path.join(f.dir, 'built');
  // What `oak tracelet --session <id> --json` answers: a file the test rewrites, so a read after it shows the change.
  const traceletFile = path.join(f.dir, 'tracelet.json');
  const t0 = Date.parse('2026-01-01T10:00:00Z');
  const traceletJson = (edits, copy = null) => JSON.stringify({ session: SID, dir: core.storeDir(SID), limit: 200, ...(copy ? { source: { kind: 'replica', machine: copy, host: 'abc123abc123' } } : {}), sections: {
    activity: { entries: [{ ts: t0, kind: 'prompt', label: '#0', promptText: hostile('Fix the build') }], total: 1, truncated: 0 },
    edits: { entries: edits.map((id) => ({ id, ts: t0 + id * 1000, tool: 'Edit', file: path.join(f.work, `edited-${id}.txt`), status: 'pending' })), total: edits.length, truncated: 0 },
    logs: { entries: [{ ts: t0 + 500, source: 'capture-events.jsonl', kind: 'compact', text: 'compact phase=pre' }], total: 3, truncated: 2 },
    versions: { entries: [{ ts: t0 + 1000, file: path.join(f.work, 'edited-1.txt'), hash: 'ab'.repeat(32), size: 12, edit: 1 }], total: 1, truncated: 0 },
    sync: { copy: copy ? { machine: copy, host: 'abc123abc123' } : null, generation: '0123456789abcdef', generationMarked: false, lastSyncMs: null } } });
  fs.writeFileSync(traceletFile, traceletJson([1]));
  fs.writeFileSync(stub, `
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
fs.appendFileSync(${JSON.stringify(log + '-cwd')}, process.cwd() + '\\n');
const has = (a) => args.includes(a);
if (args[0] === 'views') {
  const core = require(${JSON.stringify(path.resolve(__dirname, '../../core/dist'))});
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const req = JSON.parse(line), session = req.args[req.args.indexOf('--session') + 1];
    const data = req.views.includes('docs-list') ? { 'docs-list': { session, listed: core.listSessionDocs(session, { catchUp: true }),
      store: { copy: null }, transcripts: { subagents: [], sideChats: [] } } } : { '__problems': { 'docs-summary': 'No synthetic summary' } };
    process.stdout.write(JSON.stringify(data) + '\\n');
  });
}
else if (args[0] === 'open' && has('--session') && has('--json')) {
  // A big session: seconds to build.
  setTimeout(() => { process.stdout.write(${JSON.stringify(JSON.stringify(view))}); fs.writeFileSync(${JSON.stringify(built)}, ''); }, 3000);
} else if (args[0] === 'open' && has('--raw')) process.stdout.write(JSON.stringify({ format: 'oak-trace', title: ${JSON.stringify(hostile('Raw'))} }, null, 2) + '\\n');
else if (args[0] === 'open' && has('--json')) process.stdout.write(${JSON.stringify(JSON.stringify(fileView))});
else if (args[0] === 'export' && has('--preview')) process.stdout.write(JSON.stringify({ counts: { edits: 1, prompts: 1 }, sizeBytes: 321, dropped: [], errors: [], secrets: [{ kind: 'api-key', section: 'prompts', index: 0, field: 'text', preview: 'sk-…' }] }));
else if (args[0] === 'export' && has('--out')) fs.writeFileSync(args[args.indexOf('--out') + 1], '{"format":"oak-trace"}');
else if (args[0] === 'tracelet' && has('--session') && has('--json')) {
  fs.appendFileSync(${JSON.stringify(log + '-tracelet')}, Date.now() + '\\n');
  process.stdout.write(fs.readFileSync(${JSON.stringify(traceletFile)}, 'utf8'));
} else { process.stderr.write('stub: unexpected ' + args.join(' ')); process.exitCode = 2; }
`);
  // A file manager that records what it was asked to open.
  const bin = path.join(f.dir, 'bin');
  fs.mkdirSync(bin);
  const opened = path.join(f.dir, 'opened');
  for (const name of ['xdg-open', 'open']) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$1" >> '${opened}'\n`, { mode: 0o755 });
  const fake = path.join(f.dir, 'fake-herdr.cjs');
  fs.writeFileSync(fake, `
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const net = require('node:net');
net.createConnection = () => {
  const socket = new EventEmitter();
  socket.setEncoding = () => {};
  socket.destroy = () => {};
  socket.end = () => {};
  socket.write = (bytes) => {
    const q = JSON.parse(bytes);
    let result;
    if (q.method === 'pane.get') result = { type: 'pane', pane: { pane_id: q.params.pane_id, tab_id: 'w1:t1', terminal_id: q.params.pane_id === 'w1:p2' ? 't-docs' : 't-agent',
      foreground_cwd: ${JSON.stringify(f.work)}, agent: 'claude', agent_session: { kind: 'id', value: ${JSON.stringify(SID)} } } };
    if (q.method === 'events.subscribe') result = { type: 'subscription_started' };
    if (!result) throw new Error('unexpected fake herdr request: ' + q.method);
    queueMicrotask(() => socket.emit('data', JSON.stringify({ id: q.id, result }) + '\\n'));
  };
  queueMicrotask(() => socket.emit('connect'));
  return socket;
};
setInterval(() => {
  const file = process.env.FIXTURE_INPUT;
  if (!fs.existsSync(file)) return;
  const input = fs.readFileSync(file);
  fs.unlinkSync(file);
  process.stdin.emit('data', input);
}, 40);
`);
  const output = path.join(f.dir, 'frames');
  const input = path.join(f.dir, 'input');
  const fd = fs.openSync(output, 'w');
  const env = { ...process.env, HERDR_PANE_ID: 'w1:p2', OAK_DOCS_AGENT: 'w1:p1', HERDR_PLUGIN_STATE_DIR: path.join(f.dir, 'plugin-state'),
    HERDR_SOCKET_PATH: path.join(f.dir, 'no-socket'), HERDR_BIN: path.join(f.dir, 'absent-herdr'), XDG_CONFIG_HOME: path.join(f.dir, 'xdg'),
    OAK_NO_BACKGROUND: '1', FIXTURE_INPUT: input, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  for (const name of Object.keys(env)) if (name.startsWith('HERDR_') && !['HERDR_PANE_ID', 'HERDR_PLUGIN_STATE_DIR', 'HERDR_SOCKET_PATH', 'HERDR_BIN'].includes(name)) delete env[name];
  delete env.OAK_INDEX;
  const pane = require('node:child_process').spawn(process.execPath, ['--require', fake, '-e',
    `require(${JSON.stringify(path.join(__dirname, '../dist'))}).runDocsPane({ cli: ${JSON.stringify(stub)} })`], { env, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  const exited = require('node:events').once(pane, 'exit');
  t.after(() => { if (pane.exitCode === null) pane.kill(); });
  const raw = () => fs.readFileSync(output, 'utf8');
  const frames = () => raw().split('\x1b[1;1H').slice(1).map((frame) => frame.split(/\x1b\[\d+;1H/).map((row) => stripSgr(row.replace(/\x1b\[K/g, ''))));
  const screen = () => (frames().at(-1) ?? []).join('\n');
  const seen = async (...markers) => {
    for (let i = 0; i < 250; i++) {
      // A long message wraps, at a space or within a word: a marker may run across rows.
      const text = screen();
      if (markers.every((m) => text.includes(m) || text.replace(/\s/g, '').includes(m.replace(/\s/g, '')))) return;
      if (pane.exitCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.fail(`the pane did not show ${JSON.stringify(markers)}. Last frame:\n${screen()}`);
  };
  const type = async (bytes) => {
    fs.writeFileSync(input, bytes);
    for (let i = 0; i < 250 && fs.existsSync(input); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  };
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  /** The stub's next call matching `want`, after the one the last check found, once it has started: the pane draws
   *  before its child process is up, and a tracelet read the pane's timer started just before may log after it. */
  let checked = 0;
  const called = async (want) => {
    const found = () => calls().findIndex((c, i) => i >= checked && JSON.stringify(c) === JSON.stringify(want));
    for (let i = 0; i < 250 && found() < 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    const at = found();
    assert.ok(at >= 0, `${JSON.stringify(want)} after call ${checked}: ${JSON.stringify(calls().slice(checked))}`);
    checked = at + 1;
  };

  // The list: the Tracelet row first, then the files newest first, the cursor on the newest file.
  await seen('≡ Tracelet', 'Files  ', '› · notes.md', 'other.json', 'shared.json');
  const list = screen().split('\n');
  const files = list.findIndex((l) => l.startsWith('Files  '));
  assert.ok(list.findIndex((l) => l.startsWith('  ≡ Tracelet')) < files && files < list.findIndex((l) => l.includes('notes.md')), list.join('\n'));
  // Enter on the row opens the tracelet: its five sections in order, read by the CLI in the session's folder.
  await type('\x1b[A\r');
  await seen('Tracelet ×', 'Activity · 1', 'Fix the build', 'Edits · 1', 'edited-1.txt', 'Logs · the newest 1 of 3 · 2 older not shown',
    'File versions · 1', 'abababababab', 'j/k scroll · t trace · x export trace · o folder');
  assert.match(screen(), /Tracelet · read \d\d:\d\d:\d\d/);
  const order = ['Activity ·', 'Edits ·', 'Logs ·', 'File versions ·'].map((h) => screen().indexOf(h));
  assert.deepEqual([...order].sort((a, b) => a - b), order, 'the sections in their order');
  // The last section, Sync, is below the fold (its heading too where long paths wrap, as macOS's /private/tmp makes
  // them): G scrolls to it, g back.
  await type('G');
  await seen('Sync', 'This machine’s own', 'Generation   0123456789abcdef', 'Last synced  never');
  await type('g');
  await seen('Activity · 1');
  await called(['tracelet', '--session', SID, '--json']);
  assert.equal(fs.readFileSync(log + '-cwd', 'utf8').split('\n')[0], f.work, 'the CLI runs in the session\'s folder');
  for (const bad of ['PWNED', '\x1b[5;5H', '\x1b[38;5;196m', '\u009b', '\u202e', '\u2066']) assert.ok(!raw().includes(bad), `the tracelet drew ${JSON.stringify(bad)}`);
  // o: the tracelet's folder, its path said and a file manager asked to open it.
  await type('o');
  await seen(`Tracelet folder: ${core.storeDir(SID)}`);
  for (let i = 0; i < 100 && !fs.existsSync(opened); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fs.readFileSync(opened, 'utf8'), core.storeDir(SID) + '\n');
  // Shown, it is read again, never sooner than 2 s after the last read began; a read that finds a change shows it, and
  // a copy oak sync fetched says whose it is.
  const reads = () => fs.readFileSync(log + '-tracelet', 'utf8').trim().split('\n').map(Number);
  fs.writeFileSync(traceletFile, traceletJson([1, 2], 'build-box'));
  await seen('Edits · 2', 'edited-2.txt', 'Tracelet · copy from build-box');
  await type('G');
  await seen('A copy oak sync fetched from build-box');
  await type('g');
  for (let i = 0; i < 200 && reads().length < 4; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  const gaps = reads().slice(1).map((at, i) => at - reads()[i]);
  assert.ok(gaps.length >= 3 && gaps.every((gap) => gap >= 1500), `read again every 2 s at most: ${gaps.join(', ')} ms apart`);
  // Not shown, it is not read: the list is shown for 3 s, and no read starts. q comes just after a read is logged, so
  // no read the stub has yet to log is under way.
  const logged = reads().length;
  for (let i = 0; i < 100 && reads().length === logged; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  await type('q');
  await seen('Open in sidebar');
  const before = reads().length;
  await new Promise((resolve) => setTimeout(resolve, 3000));
  assert.equal(reads().length, before, 'no read while the list is shown');
  // x, back on it: the export's preview, as from the trace; Esc cancels it, and nothing is written. The tracelet is not
  // read while the prompt is open.
  await type('\x1b[C');
  await seen('Tracelet · copy from build-box');
  // Shown again after 3 s, it is read at once. The stub logs a read only once its process runs, late on a slow runner,
  // so that read is counted before the prompt opens.
  for (let i = 0; i < 100 && reads().length === before; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(reads().length, before + 1, 'read once shown again');
  await type('x');
  await seen('Export preview · enter saves · esc cancels', 'Save to oak-trace-0d0c0000.json▏');
  const prompted = reads().length;
  await new Promise((resolve) => setTimeout(resolve, 2500));
  assert.equal(reads().length, prompted, 'no read while the export prompt is open');
  await type('\x1b');
  await seen('Tracelet · copy from build-box');
  assert.ok(!calls().some((c) => c.includes('--out')), 'nothing written');
  // t: the session's trace starts building; the keys work while the CLI takes seconds.
  await type('t');
  await seen('Session trace ×', 'Session trace · building…', 'Building the session\'s trace from its tracelet');
  await called(['open', '--session', SID, '--json']);
  await type('q');
  await type('zz');
  await seen('Filter: zz▏');
  assert.ok(!fs.existsSync(built), 'the list answered keys while the trace was still being built');
  await type('\x7f\x7f\x1b[C\x1b[C');
  await seen('Session trace · building…');
  await seen('Built from the session\'s tracelet · Title', 'Files and edits', 'Likely secret · api-key', 'Prompt', 'Read · target');
  assert.match(screen(), /Session trace · built \d\d:\d\d:\d\d/);
  // Nothing the trace carried drives the terminal: no title, cursor move, colour, C1 or bidi control reaches the screen.
  const all = raw();
  for (const bad of ['PWNED', '\x1b[5;5H', '\x1b[38;5;196m', '\u009b', '\u202e', '\u2066']) assert.ok(!all.includes(bad), JSON.stringify(bad));
  // Enter on the edit's line shows its diff, read-only, in the pane's diff rendering; Esc goes back.
  // The cursor moves by line (a long one wraps to rows): the heading, built, store, the secret, a blank, the section,
  // the file, then its edit.
  await type('j'.repeat(7));
  // The keys are read when their file goes, and drawn a moment later: wait for the frame (a loaded runner lags).
  const lastFrame = () => fs.readFileSync(output, 'utf8').split('\x1b[1;1H').at(-1);
  for (let i = 0; i < 250 && !/› #7 modify/.test(lastFrame()); i++) await new Promise((resolve) => setTimeout(resolve, 40));
  assert.match(lastFrame(), /› #7 modify/);
  await type('\r');
  await seen('Diff · edit #7 · read-only', '-old', '+new');
  assert.doesNotMatch(screen(), /x export/, 'a diff offers no keep, undo or export');
  await type('\x1b');
  await seen('Files and edits', 'x export');
  // v: the raw JSON, cleaned as the view is; v again: the view.
  await type('v');
  await seen('Session trace · raw JSON · built', '"format": "oak-trace"', 'Raw');
  await called(['open', '--session', SID, '--raw']);
  // JSON escapes C0 controls (ESC is the six characters \u001b, drawn as text); C1 and bidi controls it leaves as they are.
  assert.match(screen(), /\\u001b\]0;PWNED/);
  for (const bad of ['\x1b]0;PWNED', '\x1b[5;5H', '\x1b[38;5;196m', '\u009b', '\u202e', '\u2066']) assert.ok(!raw().includes(bad), JSON.stringify(bad));
  await type('v');
  await seen('Files and edits');
  // x: the export's preview first; the file is written only on Enter.
  const dest = path.join(f.work, 'oak-trace-0d0c0000.json');
  await type('x');
  await seen('Export preview · enter saves · esc cancels', 'Save to oak-trace-0d0c0000.json▏', 'Trace size · 321 bytes', 'Likely secret · api-key');
  await called(['export', '--session', SID, '--preview', '--json']);
  assert.ok(!fs.existsSync(dest) && !calls().some((c) => c.includes('--out')), 'nothing is written before the confirm');
  await type('\r');
  await seen(`Wrote ${dest}`);
  await called(['export', '--session', SID, '--out', dest]);
  assert.equal(fs.readFileSync(dest, 'utf8'), '{"format":"oak-trace"}');
  // o: the tracelet folder's path, and the file manager asked to open it, from the trace as from the tracelet.
  await type('o');
  await seen(`Tracelet folder: ${core.storeDir(SID)}`);
  for (let i = 0; i < 100 && fs.readFileSync(opened, 'utf8').split('\n').length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fs.readFileSync(opened, 'utf8'), `${core.storeDir(SID)}\n${core.storeDir(SID)}\n`);
  // A listed trace file renders through `oak open <file> --json`, labelled as read from a file.
  await type('q');
  await type('shared');
  await type('\r');
  await seen('shared.json ×', 'Read from a file · Shared', 'Trace file · read');
  await called(['open', path.join(f.work, 'shared.json'), '--json']);
  // Any other JSON file is pretty-printed.
  await type('q');
  await type('\x7f'.repeat(6) + 'other');
  await type('\r');
  await seen('other.json ×', '  "name": "fixture",', '  "list": [');
  // A trace opened by path (`oak docs open <path>`, a selection, the picker): the opener's request, as it sends one.
  const sent = path.join(f.dir, 'sent', 'trace from a colleague.json');
  fs.mkdirSync(path.dirname(sent));
  fs.writeFileSync(sent, JSON.stringify(shared, null, 2));
  fs.writeFileSync(core.docsLockFile(path.join(f.dir, 'plugin-state'), 'w1:t1').replace(/\.lock$/, '.request'), JSON.stringify({ kind: 'show', file: sent }));
  await seen('trace from a colleague.json ×', 'Read from a file');
  await called(['open', sent, '--json']);
  await type('q');
  await type('\x7f'.repeat(5));
  await seen('· trace from a colleague.json', '(opened)');
  await type('\x03');
  assert.deepEqual(await exited, [0, null]);
});

test('docs pane: the tab bar is Codex\'s: the tabs from the left, the active one shaded; + opens the list and › hides the pane', () => {
  let v = fileView(fileView(view(['/w/docs/plan.md', '/w/notes/todo.md']), '/w/docs/plan.md'), '/w/notes/todo.md');
  const layout = tui.docsLayout(v, 40, 12, null, 'none');
  const bar = stripSgr(layout.lines[0]);
  // › is one cell in from the row's end (a character in the last column is erased by the row's erase-to-end), and the
  // last cell clicks it too; + is before it, and the tabs stop before both.
  assert.equal(bar, ` plan.md × [todo.md ×]${' '.repeat(13)}+  ›`);
  assert.equal(displayWidth(bar), 39);
  const at = (kind, index) => layout.hits.find((h) => h.kind === kind && h.index === index);
  assert.deepEqual([at('hide', 0).from, at('hide', 0).to], [37, 40]);
  assert.deepEqual([at('tab', 0).from, at('tab', 0).to], [34, 37], '+ is the list\'s tab');
  assert.deepEqual([at('tab', 2).from, at('close', 2).from], [11, 20]);
  const click = (l, row, col) => tui.docsMouse(v, { t: 'mouse', kind: 'down', button: 0, row, col, ctrl: false, alt: false, shift: false }, l, null);
  assert.deepEqual(click(layout, 0, 39).effect, { t: 'hide' });
  assert.deepEqual(click(layout, 0, 38).effect, { t: 'hide' });
  assert.equal(click(layout, 0, 35).v.active, 0, '+ shows the list');
  assert.deepEqual(tui.docsKey(v, key('>'), 10, null).effect, { t: 'hide' }, '> hides it too');
  assert.deepEqual(tui.docsKey(v, key('q', { ctrl: true }), 10, null).effect, null, 'not ctrl+q: OAK takes it to quit');
  // OAK's colours (glyphs.ts): the active tab on the theme's selection grey, the list's + on the coral, in the panel's ink,
  // while the list is shown, as OAK's own active tab; brackets where there is no colour.
  const colour = tui.docsFrame(v, 40, 12, null, '256')[0];
  assert.match(colour, /\x1b\[48;5;238m todo\.md × \x1b\[49m/);
  assert.doesNotMatch(colour, /\x1b\[48;5;173;38;5;234m/);
  assert.match(tui.docsFrame({ ...v, active: 0 }, 40, 12, null, '256')[0], /\x1b\[48;5;173;38;5;234m \+ \x1b\[39;49m/);
  assert.match(tui.docsFrame({ ...v, active: 0 }, 40, 12, null, 'truecolor')[0], /\x1b\[48;2;204;120;92;38;2;26;29;36m \+ /);
  assert.match(tui.docsFrame({ ...v, active: 0 }, 40, 12, null, '16')[0], /\x1b\[30;43m \+ /);
  for (const depth of ['16', '256', 'truecolor']) assert.doesNotMatch(tui.docsFrame({ ...v, active: 0 }, 40, 12, null, depth).join('\n'), /\x1b\[[0-9;]*(?:4[46]|48;5;39)m/, `${depth}: no blue`);
  assert.match(tui.docsFrame({ ...v, active: 0 }, 40, 12, null, 'none')[0], /\[\+\]/);
  // The list's selected row is a bar across the pane but its last column.
  const list = tui.docsFrame({ ...v, active: 0 }, 40, 12, null, '256');
  const selected = list.find((l) => stripSgr(l).startsWith('› '));
  assert.ok(selected.startsWith('\x1b[48;5;173;38;5;234m') && displayWidth(stripSgr(selected)) === 39, JSON.stringify(selected));
  // A pane too narrow for › keeps + and its tabs.
  const narrow = tui.docsLayout(v, 11, 12, null, 'none');
  assert.equal(narrow.hits.some((h) => h.kind === 'hide'), false);
  assert.match(stripSgr(narrow.lines[0]), /\+ $/);
  for (const cols of [3, 4, 11, 12, 40]) for (const l of tui.docsFrame(v, cols, 6, null, '256')) assert.ok(displayWidth(l) <= cols, `${cols}: ${JSON.stringify(l)}`);
});

test('docs pane: hidden, the pane is a rail: ‹ and its tabs\' names bring it back, the active one shaded; nothing else is read there', () => {
  const long = '/w/notes/todo-with-a-long-name.md';
  const v = { ...fileView(fileView(view(['/w/docs/plan.md', long]), '/w/docs/plan.md'), long), collapsed: true };
  const layout = tui.docsLayout(v, 13, 10, null, 'none');
  const rows = layout.lines.map(stripSgr);
  assert.equal(rows[0], ' ‹');
  assert.equal(rows[2].trim(), 'plan.md');
  const name = rows.slice(3).filter((r) => r.trim() && r.trim() !== '< show');
  assert.ok(name.length > 1, 'a long name wraps');
  assert.equal(name.map((r) => r.replace(/^›/, '').trim()).join(''), path.basename(long), 'whole, never cut');
  assert.equal(rows.at(-1).trim(), '< show');
  for (const cols of [4, 7, 13, 25]) for (const depth of ['none', '256']) for (const l of tui.docsFrame(v, cols, 10, null, depth)) {
    assert.ok(displayWidth(stripSgr(l)) <= cols - 1, `${cols}/${depth}: the last column stays empty: ${JSON.stringify(l)}`);
  }
  // The active tab's name on the theme's selection grey.
  const colour = tui.docsFrame(v, 13, 10, null, '256');
  assert.ok(colour.slice(3).some((l) => l.includes('\x1b[48;5;238m') && stripSgr(l).includes(name[0].replace(/^›/, '').trim())));
  assert.ok(!colour[2].includes('\x1b[48;5;238m'), 'the other tab is not shaded');
  const at = (kind, row) => layout.hits.find((h) => h.kind === kind && (row === undefined || h.row === row));
  const click = (row, col) => tui.docsMouse(v, { t: 'mouse', kind: 'down', button: 0, row, col, ctrl: false, alt: false, shift: false }, layout, null);
  assert.ok(at('expand', 0));
  assert.deepEqual(click(0, 1).effect, { t: 'expand' }, '‹ brings it back');
  assert.equal(click(0, 1).v.active, v.active, 'on the tab it had');
  assert.deepEqual([click(2, 5).effect, click(2, 5).v.active], [{ t: 'expand' }, 1], 'a name brings it back on that tab');
  assert.deepEqual([click(4, 2).effect, click(4, 2).v.active], [{ t: 'expand' }, 2], 'a wrapped name\'s next row too');
  const wheel = tui.docsMouse(v, { t: 'mouse', kind: 'wheel-down', button: 0, row: 0, col: 1, ctrl: false, alt: false, shift: false }, layout, null);
  assert.deepEqual([wheel.effect, wheel.v.active], [null, v.active], 'the wheel does nothing there');
  for (const k of [key('enter'), key(' '), key('<'), key('left')]) assert.deepEqual(tui.docsKey(v, k, 10, null).effect, { t: 'expand' }, JSON.stringify(k));
  for (const k of [key('j'), key('x'), key('escape'), key('>'), key('q', { ctrl: true }), key('c', { ctrl: true }), key('w', { ctrl: true }), key('pgdn', { ctrl: true })]) {
    const r = tui.docsKey(v, k, 10, null);
    assert.deepEqual([r.effect, r.v.tabs.length, r.v.active], [null, v.tabs.length, v.active], `${JSON.stringify(k)} is not read on the rail`);
  }
  // Shown, > hides it, from a document only: the list's filter and find take it as text. ctrl+q is OAK's.
  const shown = { ...v, collapsed: false };
  assert.deepEqual(tui.docsKey(shown, key('>'), 10, null).effect, { t: 'hide' });
  assert.deepEqual(tui.docsKey(shown, key('q', { ctrl: true }), 10, null).effect, null);
  const list = tui.docsKey(shown, key('q'), 10, null).v;
  const typed = tui.docsKey(list, key('>'), 10, null);
  assert.deepEqual([typed.effect, typed.v.filter], [null, '>'], 'typed in the list\'s filter');
  const finding = tui.docsKey(shown, key('f', { ctrl: true }), 10, null).v;
  const found = tui.docsKey(finding, key('>'), 10, null);
  assert.deepEqual([found.effect, tui.activeDocsTab(found.v).search.query], [null, '>'], 'typed in find');
  // The footer names > only where it hides.
  const foot = (view) => stripSgr(tui.docsFrame(view, 200, 12, null, 'none').at(-1));
  assert.match(foot(shown), / · > hide$/);
  assert.ok(!foot(list).includes('hide') && !foot(finding).includes('hide') && !foot(shown).includes('ctrl+q'), `${foot(list)} | ${foot(finding)}`);
});

test('docs pane: where herdr does not narrow it (no split to move), › closes the pane: it ends, closed by hand, and the next pane for the session opens its tabs again', {
  skip: process.platform === 'win32' && 'the session docs pane is Linux and macOS only', timeout: 30000,
}, async (t) => {
  const core = require('../../core/dist');
  const SID = '0d0c0000-0000-4000-8000-0000000041de';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-docs-hide-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const work = path.join(dir, 'work');
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'a.txt'), Array.from({ length: 100 }, (_, i) => `line ${i}`).join('\n'));
  fs.writeFileSync(path.join(work, 'b.txt'), 'b only\n');
  const fake = path.join(dir, 'fake-herdr.cjs');
  // A herdr whose tab is the agent (w1:p1, running the session) with the docs pane (w1:p2) to its right.
  fs.writeFileSync(fake, `
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const net = require('node:net');
net.createConnection = () => {
  const socket = new EventEmitter();
  socket.setEncoding = () => {}; socket.destroy = () => {}; socket.end = () => {};
  socket.write = (bytes) => {
    const q = JSON.parse(bytes);
    let result;
    if (q.method === 'pane.get') result = { type: 'pane_info', pane: { pane_id: q.params.pane_id, tab_id: 'w1:t1', terminal_id: 't-' + q.params.pane_id, cwd: ${JSON.stringify(work)},
      ...(q.params.pane_id === 'w1:p1' ? { agent: 'claude', agent_session: { kind: 'id', value: ${JSON.stringify(SID)} } } : {}) } };
    if (q.method === 'events.subscribe') result = { type: 'subscription_started' };
    if (q.method === 'pane.layout') result = { type: 'pane_layout', layout: { zoomed: false, panes: [], splits: [] } };
    if (q.method === 'pane.resize') result = { type: 'pane_resize', resize: { changed: false, reason: 'unchanged', focused_pane_id: 'w1:p1', pane_id: q.params.pane_id,
      layout: { zoomed: false, panes: [], splits: [] } } };
    if (!result) throw new Error('unexpected fake herdr request: ' + q.method);
    queueMicrotask(() => socket.emit('data', JSON.stringify({ id: q.id, result }) + '\\n'));
  };
  queueMicrotask(() => socket.emit('connect'));
  return socket;
};
setInterval(() => {
  const file = process.env.FIXTURE_INPUT;
  if (!fs.existsSync(file)) return;
  const input = fs.readFileSync(file);
  fs.unlinkSync(file);
  process.stdin.emit('data', input);
}, 40);
`);
  const state = path.join(dir, 'plugin-state');
  const input = path.join(dir, 'input');
  const env = { ...process.env, HERDR_PANE_ID: 'w1:p2', OAK_DOCS_AGENT: 'w1:p1', HERDR_PLUGIN_STATE_DIR: state, HERDR_SOCKET_PATH: path.join(dir, 'no-socket'),
    HERDR_BIN: path.join(dir, 'absent-herdr'), XDG_CONFIG_HOME: path.join(dir, 'xdg'), HOME: dir, OAK_NO_BACKGROUND: '1', FIXTURE_INPUT: input };
  for (const name of Object.keys(env)) if (name.startsWith('HERDR_') && !['HERDR_PANE_ID', 'HERDR_PLUGIN_STATE_DIR', 'HERDR_SOCKET_PATH', 'HERDR_BIN'].includes(name)) delete env[name];
  delete env.OAK_INDEX;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const start = (name, extra = {}) => {
    const output = path.join(dir, name);
    const fd = fs.openSync(output, 'w');
    const pane = require('node:child_process').spawn(process.execPath, ['--require', fake, '-e', `require(${JSON.stringify(path.join(__dirname, '../dist'))}).runDocsPane()`],
      { env: { ...env, ...extra }, stdio: ['ignore', fd, fd] });
    fs.closeSync(fd);
    t.after(() => { if (pane.exitCode === null) pane.kill(); });
    const screen = () => (fs.readFileSync(output, 'utf8').split('\x1b[1;1H').at(-1) ?? '').split(/\x1b\[\d+;1H/).map((row) => stripSgr(row.replace(/\x1b\[K/g, '')));
    const until = async (what, ok) => { for (let i = 0; i < 250 && !ok(); i++) await wait(40); assert.ok(ok(), `${what}. Screen:\n${screen().join('\n')}`); };
    const type = async (bytes) => { fs.writeFileSync(input, bytes); await until('the pane read the input', () => !fs.existsSync(input)); };
    return { exited: require('node:events').once(pane, 'exit'), screen, until, type, raw: () => fs.readFileSync(output, 'utf8') };
  };
  // The first pane: a.txt and b.txt open, a.txt active and scrolled down five rows.
  const first = start('frames-1', { OAK_DOCS_FILE: path.join(work, 'a.txt') });
  await first.until('a.txt is shown', () => first.screen()[0]?.includes('a.txt ×'));
  fs.writeFileSync(core.docsLockFile(state, 'w1:t1').replace(/\.lock$/, '.request'), JSON.stringify({ kind: 'show', file: path.join(work, 'b.txt') }));
  await first.until('b.txt is shown', () => first.screen()[0]?.includes('b.txt ×') && first.screen().includes('1 b only'));
  await first.type('\x1b[<0;3;1M\x1b[<0;3;1m');
  await first.type('jjjjj');
  // The first line of the body, below a header that a long path may wrap. Its 100-line gutter has three digits.
  const top = (screen) => screen.find((row) => /^ *\d+ line \d+$/.test(row));
  await first.until('a.txt is scrolled', () => top(first.screen()) === '  6 line 5');
  // The frame is 80 columns (output is a file): › is in column 79.
  await first.type('\x1b[<0;79;1M\x1b[<0;79;1m');
  assert.deepEqual(await first.exited, [0, null], 'the pane ends: herdr closes it');
  assert.ok(core.docsHandClosed(state, 'w1:p1', 't-w1:p1'), 'closed by hand: the agent\'s next focus does not open it again');
  const saved = tui.savedTabsFile(state, SID);
  assert.ok(fs.existsSync(saved), 'its tabs are kept');
  // The next pane for the session ("Show session docs") opens them again, a.txt active where it was read.
  const second = start('frames-2');
  await second.until('the tabs are back', () => /a\.txt ×.*b\.txt ×/.test(second.screen()[0] ?? '') && top(second.screen()) === '  6 line 5');
  assert.match(second.screen()[1], /a\.txt(?: {2}1\/| *$)/, 'a.txt is the active tab, its header on the row below the tabs (a long path wraps it)');
  assert.ok(!fs.existsSync(saved), 'once: the saved tabs are used up');
  await second.type('\x1b[<0;3;1M\x1b[<0;3;1m');
  // A drag over two lines copies them through OSC 52 (herdr, the pane's terminal, takes it on) and says so.
  const osc = (text) => `\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`;
  // The text starts after the line-number gutter: the drag goes from its first column to the third, a row down.
  const index = second.screen().findIndex((r) => /^ *\d+ line 5$/.test(r));
  const row = index + 1, from = second.screen()[index].indexOf('line 5') + 1;
  await second.type(`\x1b[<0;${from};${row}M\x1b[<32;${from + 2};${row + 1}M\x1b[<0;${from + 2};${row + 1}m`);
  await second.until('the copy is said', () => second.screen().some((r) => r.includes('copied 2 lines')));
  assert.ok(second.raw().includes(osc('line 5\nlin')), 'the two lines, the second to the drag\'s end');
  // With a selection Ctrl+C copies it and ends it, and the pane stays; Shift+Down extended it first.
  await second.type('\x1b[1;2B');
  await second.type('\x03');
  await second.until('Ctrl+C copied', () => second.raw().includes(osc('line 5\nline 6\nlin')));
  await second.until('the copy is said', () => second.screen().some((r) => r.includes('copied 3 lines')));
  // Without one, Ctrl+C hides the pane, as before.
  await second.type('\x03');
  assert.deepEqual(await second.exited, [0, null]);
});

test('docs pane: › and > narrow the pane to the rail; ‹, a tab\'s name, < or a file asked for widen it back to where its split was; a pane ended there keeps its tabs, and starts on the rail after an update', {
  skip: process.platform === 'win32' && 'the session docs pane is Linux and macOS only', timeout: 60000,
}, async (t) => {
  const core = require('../../core/dist');
  const SID = '0d0c0000-0000-4000-8000-0000000041df';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-docs-rail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const work = path.join(dir, 'work');
  fs.mkdirSync(work);
  fs.writeFileSync(path.join(work, 'a.txt'), 'a only\n');
  fs.writeFileSync(path.join(work, 'b.txt'), 'b only\n');
  const fake = path.join(dir, 'fake-herdr.cjs');
  const split = path.join(dir, 'split.json');
  const resizes = path.join(dir, 'resizes.log');
  fs.writeFileSync(split, JSON.stringify({ ratio: 0.5 }));
  // A herdr whose tab is the agent (w1:p1) and the docs pane (w1:p2) on one split, 160 columns, which moves as herdr's
  // does: a pane grows toward the side named, a tenth of the split each side at least. Every resize is logged.
  fs.writeFileSync(fake, `
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const net = require('node:net');
const SPLIT = ${JSON.stringify(split)};
const layout = () => {
  const { ratio } = JSON.parse(fs.readFileSync(SPLIT, 'utf8'));
  const left = Math.round(160 * ratio);
  return { zoomed: false, area: { x: 0, y: 0, width: 160, height: 40 }, focused_pane_id: 'w1:p1', tab_id: 'w1:t1', workspace_id: 'w1',
    panes: [{ pane_id: 'w1:p1', focused: true, rect: { x: 0, y: 0, width: left, height: 40 } }, { pane_id: 'w1:p2', focused: false, rect: { x: left, y: 0, width: 160 - left, height: 40 } }],
    splits: [{ id: 'split_0_root', direction: 'right', ratio, rect: { x: 0, y: 0, width: 160, height: 40 } }] };
};
net.createConnection = () => {
  const socket = new EventEmitter();
  socket.setEncoding = () => {}; socket.destroy = () => {}; socket.end = () => {};
  socket.write = (bytes) => {
    const q = JSON.parse(bytes);
    let result;
    if (q.method === 'pane.get') result = { type: 'pane_info', pane: { pane_id: q.params.pane_id, tab_id: 'w1:t1', terminal_id: 't-' + q.params.pane_id, cwd: ${JSON.stringify(work)},
      ...(q.params.pane_id === 'w1:p1' ? { agent: 'claude', agent_session: { kind: 'id', value: ${JSON.stringify(SID)} } } : {}) } };
    if (q.method === 'events.subscribe') result = { type: 'subscription_started' };
    if (q.method === 'pane.layout') result = { type: 'pane_layout', layout: layout() };
    if (q.method === 'pane.resize') {
      fs.appendFileSync(${JSON.stringify(resizes)}, JSON.stringify(q.params) + '\\n');
      const { ratio } = JSON.parse(fs.readFileSync(SPLIT, 'utf8'));
      const { pane_id: pane, direction, amount } = q.params;
      const next = pane === 'w1:p1' && direction === 'right' ? Math.min(0.9, ratio + amount) : pane === 'w1:p2' && direction === 'left' ? Math.max(0.1, ratio - amount) : ratio;
      fs.writeFileSync(SPLIT, JSON.stringify({ ratio: next }));
      result = { type: 'pane_resize', resize: { changed: next !== ratio, focused_pane_id: 'w1:p1', pane_id: pane, layout: layout() } };
    }
    if (!result) throw new Error('unexpected fake herdr request: ' + q.method);
    queueMicrotask(() => socket.emit('data', JSON.stringify({ id: q.id, result }) + '\\n'));
  };
  queueMicrotask(() => socket.emit('connect'));
  return socket;
};
setInterval(() => {
  const file = process.env.FIXTURE_INPUT;
  if (!fs.existsSync(file)) return;
  const input = fs.readFileSync(file);
  fs.unlinkSync(file);
  process.stdin.emit('data', input);
}, 40);
`);
  const state = path.join(dir, 'plugin-state');
  const input = path.join(dir, 'input');
  const env = { ...process.env, HERDR_PANE_ID: 'w1:p2', OAK_DOCS_AGENT: 'w1:p1', HERDR_PLUGIN_STATE_DIR: state, HERDR_SOCKET_PATH: path.join(dir, 'no-socket'),
    HERDR_BIN: path.join(dir, 'absent-herdr'), XDG_CONFIG_HOME: path.join(dir, 'xdg'), HOME: dir, OAK_NO_BACKGROUND: '1', FIXTURE_INPUT: input };
  for (const name of Object.keys(env)) if (name.startsWith('HERDR_') && !['HERDR_PANE_ID', 'HERDR_PLUGIN_STATE_DIR', 'HERDR_SOCKET_PATH', 'HERDR_BIN'].includes(name)) delete env[name];
  delete env.OAK_INDEX;
  delete env.OAK_DOCS_RAIL;
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const ratio = () => JSON.parse(fs.readFileSync(split, 'utf8')).ratio;
  const logged = () => fs.existsSync(resizes) ? fs.readFileSync(resizes, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const request = (r) => fs.writeFileSync(`${core.docsLockFile(state, 'w1:t1').replace(/\.lock$/, '.request')}.${Date.now()}-${process.pid}`, JSON.stringify(r));
  const start = (name, extra = {}) => {
    const output = path.join(dir, name);
    const fd = fs.openSync(output, 'w');
    const pane = require('node:child_process').spawn(process.execPath, ['--require', fake, '-e', `require(${JSON.stringify(path.join(__dirname, '../dist'))}).runDocsPane()`],
      { env: { ...env, ...extra }, stdio: ['ignore', fd, fd] });
    fs.closeSync(fd);
    t.after(() => { if (pane.exitCode === null) pane.kill(); });
    const screen = () => (fs.readFileSync(output, 'utf8').split('\x1b[1;1H').at(-1) ?? '').split(/\x1b\[\d+;1H/).map((row) => stripSgr(row.replace(/\x1b\[K/g, '')));
    const until = async (what, ok) => { for (let i = 0; i < 250 && !ok(); i++) await wait(40); assert.ok(ok(), `${what}. Screen:\n${screen().join('\n')}`); };
    const type = async (bytes) => { fs.writeFileSync(input, bytes); await until('the pane read the input', () => !fs.existsSync(input)); };
    return { pane, exited: require('node:events').once(pane, 'exit'), screen, until, type };
  };
  const rail = (s) => s[0] === ' ‹';
  const bar = (s) => /a\.txt ×.*b\.txt ×/.test(s[0] ?? '');
  // Widened: the bar is drawn as the key or click is read, before herdr has moved the split, so a widen is waited on until
  // both are done. The split's file can be read while it is written, which reads as not yet.
  const widened = (s) => { try { return bar(s) && Math.abs(ratio() - 0.5) < 1e-9; } catch { return false; } };
  const first = start('frames-1', { OAK_DOCS_FILE: path.join(work, 'a.txt') });
  await first.until('a.txt is shown', () => first.screen()[0]?.includes('a.txt ×'));
  request({ kind: 'show', file: path.join(work, 'b.txt') });
  await first.until('b.txt is shown', () => bar(first.screen()) && first.screen().includes('1 b only'));
  // › (column 79 of the 80 a file's frame has): the agent's pane grows right over it, as far as herdr lets it.
  await first.type('\x1b[<0;79;1M\x1b[<0;79;1m');
  await first.until('the rail is shown', () => rail(first.screen()));
  assert.deepEqual(logged(), [{ pane_id: 'w1:p1', direction: 'right', amount: 1 }]);
  assert.equal(ratio(), 0.9);
  assert.equal(first.pane.exitCode, null, 'the pane stays');
  assert.deepEqual(first.screen().slice(2, 4).map((r) => r.replace(/^›/, '').trim()), ['a.txt', 'b.txt'], 'its tabs\' names');
  await first.type('jx\x03');
  await wait(200);
  assert.ok(rail(first.screen()) && logged().length === 1, 'other keys, ctrl+c among them, are not read on the rail');
  // A tab's name (row 3, 1-based 4): back to where the split was, on that tab.
  await first.type('\x1b[<0;3;4M\x1b[<0;3;4m');
  await first.until('the pane is back on b.txt', () => widened(first.screen()) && first.screen().includes('1 b only'));
  assert.deepEqual(logged()[1].pane_id + ' ' + logged()[1].direction, 'w1:p2 left');
  assert.ok(Math.abs(logged()[1].amount - 0.4) < 1e-9 && Math.abs(ratio() - 0.5) < 1e-9, `back to 0.5: ${JSON.stringify(logged())} ${ratio()}`);
  // > hides it and < shows it again; > pressed twice at once, the second waits on the first rather than closing the pane.
  await first.type('>>');
  await first.until('the rail again', () => rail(first.screen()));
  await wait(200);
  assert.equal(first.pane.exitCode, null, 'a second > while the first narrows does not close the pane');
  await first.type('\x11');
  await wait(200);
  assert.ok(rail(first.screen()), 'ctrl+q is not read on the rail: OAK takes it to quit');
  await first.type('<');
  await first.until('back again', () => widened(first.screen()));
  assert.ok(Math.abs(ratio() - 0.5) < 1e-9);
  // A file asked for (a link, `oak docs open`) brings it back from the rail.
  await first.type('>');
  await first.until('the rail a third time', () => rail(first.screen()));
  request({ kind: 'show', file: path.join(work, 'a.txt') });
  await first.until('back on a.txt', () => widened(first.screen()) && first.screen().includes('1 a only'));
  assert.ok(Math.abs(ratio() - 0.5) < 1e-9);
  // Ended on the rail (here a newer pane took over): hidden by hand, its tabs kept.
  await first.type('>');
  await first.until('the rail a fourth time', () => rail(first.screen()));
  request({ kind: 'yield', terminal: 't-w1:p2', agent: 'w1:p1' });
  assert.deepEqual(await first.exited, [0, null]);
  assert.ok(core.docsHandClosed(state, 'w1:p1', 't-w1:p1'), 'the agent\'s next focus does not open it again');
  assert.ok(fs.existsSync(tui.savedTabsFile(state, SID)), 'its tabs are kept');
  // A pane started on the rail (as a new version of OAK starts after `oak update`) shows it with its tabs, and widens
  // back to where the split was before it was hidden.
  const second = start('frames-2', { OAK_DOCS_RAIL: JSON.stringify({ split: 'split_0_root', ratio: 0.5 }) });
  await second.until('the rail, with the tabs back', () => rail(second.screen()) && second.screen().slice(2, 4).map((r) => r.replace(/^›/, '').trim()).join(' ') === 'a.txt b.txt');
  await second.type('\x1b[<0;2;1M\x1b[<0;2;1m');
  await second.until('the pane is back', () => widened(second.screen()));
  assert.ok(Math.abs(ratio() - 0.5) < 1e-9, `back to 0.5: ${ratio()}`);
  await second.type('>');
  await second.until('the rail', () => rail(second.screen()));
  second.pane.kill();
});

// A pane runs the code it started with until it ends: after `oak update` it started a new pane only by hand.
test('docs pane: after its CLI is updated, a pane starts its new version in place, once the new version answers', {
  skip: process.platform === 'win32' && 'the session docs pane is Linux and macOS only',
  timeout: 60000,
}, async (t) => {
  if (typeof process.execve !== 'function') return t.skip('this Node has no process.execve');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-docs-update-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cli = path.join(dir, 'oak-cli.js');
  // Each version answers --version, and the pane's check that its terminal app loads (`docs __pane --check`), as told; the
  // length differs, so the files' stamp does too.
  const version = (code, note, check = code, checkNote = note) => fs.writeFileSync(cli, `const asked = process.argv.slice(2).join(' ');
if (asked === '--version') { process.stderr.write(${JSON.stringify(note)}); process.exitCode = ${code}; }
if (asked === 'docs __pane --check') { process.stderr.write(${JSON.stringify(checkNote)}); process.exitCode = ${check}; }\n`);
  version(0, 'v1');
  const starts = path.join(dir, 'starts');
  const fake = path.join(dir, 'fake-herdr.cjs');
  fs.writeFileSync(fake, `
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const net = require('node:net');
fs.appendFileSync(${JSON.stringify(starts)}, process.pid + ' ' + (process.env.OAK_DOCS_AGENT || '-') + ' ' + process.cwd() + '\\n');
net.createConnection = () => {
  const socket = new EventEmitter();
  socket.setEncoding = () => {};
  socket.destroy = () => {};
  socket.end = () => {};
  socket.write = (bytes) => {
    const q = JSON.parse(bytes);
    let result;
    // The agent (w1:p1) runs a session, so the pane keeps its tabs across the restart.
    if (q.method === 'pane.get') result = { type: 'pane', pane: { pane_id: q.params.pane_id, tab_id: 'w1:t1', terminal_id: 't-' + q.params.pane_id, agent: 'claude',
      ...(q.params.pane_id === 'w1:p1' ? { agent_session: { kind: 'id', value: '0d0c0000-0000-4000-8000-00000000ab0e' } } : {}) } };
    if (q.method === 'events.subscribe') result = { type: 'subscription_started' };
    if (q.method === 'pane.layout') result = { type: 'pane_layout', layout: { zoomed: false, panes: [], splits: [] } };
    if (!result) throw new Error('unexpected fake herdr request: ' + q.method);
    queueMicrotask(() => socket.emit('data', JSON.stringify({ id: q.id, result }) + '\\n'));
  };
  queueMicrotask(() => socket.emit('connect'));
  return socket;
};
setInterval(() => {
  const file = process.env.FIXTURE_INPUT;
  if (!fs.existsSync(file)) return;
  const input = fs.readFileSync(file);
  fs.unlinkSync(file);
  process.stdin.emit('data', input);
}, 40);
`);
  const output = path.join(dir, 'frames');
  const input = path.join(dir, 'input');
  const fd = fs.openSync(output, 'w');
  // No OAK_DOCS_AGENT: the pane takes its agent from herdr's context, and hands it to its new version.
  const env = { ...process.env, HERDR_PANE_ID: 'w1:p2', HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ focused_pane_id: 'w1:p1' }),
    HERDR_PLUGIN_STATE_DIR: path.join(dir, 'plugin-state'), HERDR_SOCKET_PATH: path.join(dir, 'no-socket'), HERDR_BIN: path.join(dir, 'absent-herdr'),
    XDG_CONFIG_HOME: path.join(dir, 'xdg'), OAK_NO_BACKGROUND: '1', FIXTURE_INPUT: input };
  for (const name of Object.keys(env)) if (name.startsWith('HERDR_') && !['HERDR_PANE_ID', 'HERDR_PLUGIN_CONTEXT_JSON', 'HERDR_PLUGIN_STATE_DIR', 'HERDR_SOCKET_PATH', 'HERDR_BIN'].includes(name)) delete env[name];
  delete env.OAK_DOCS_AGENT;
  delete env.OAK_INDEX;
  const pane = require('node:child_process').spawn(process.execPath, ['--require', fake, '-e',
    `require(${JSON.stringify(path.join(__dirname, '../dist'))}).runDocsPane({ cli: ${JSON.stringify(cli)} })`], { env, cwd: dir, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  const exited = require('node:events').once(pane, 'exit');
  t.after(() => { if (pane.exitCode === null) pane.kill(); });
  const screen = () => (fs.readFileSync(output, 'utf8').split('\x1b[1;1H').at(-1) ?? '').split(/\x1b\[\d+;1H/).map((row) => stripSgr(row.replace(/\x1b\[K/g, ''))).join('\n');
  const lines = () => fs.existsSync(starts) ? fs.readFileSync(starts, 'utf8').trim().split('\n') : [];
  const until = async (what, ok, ms = 20000) => {
    for (const end = Date.now() + ms; Date.now() < end; await new Promise((resolve) => setTimeout(resolve, 50))) if (ok()) return;
    assert.fail(`${what}. Starts: ${JSON.stringify(lines())}. Last frame:\n${screen()}`);
  };
  await until('the pane did not draw', () => screen().includes('Open in sidebar'));
  assert.equal(lines().length, 1);
  // Unchanged files: no restart, through two checks.
  await new Promise((resolve) => setTimeout(resolve, 4500));
  assert.equal(lines().length, 1, 'no update, no restart');
  // An update whose new version does not start: said once, and the pane keeps running.
  version(3, 'broken install');
  await until('the failed update was not reported', () => screen().replace(/\s/g, '').includes('itsnewversiondidnotstart(brokeninstall)'));
  assert.equal(lines().length, 1, 'a version that does not start is not started');
  // One whose CLI answers but whose terminal app does not load (dist/tui.js missing or cut short): not started either.
  version(0, 'v2 answers', 4, 'terminal app cut short');
  await until('the broken terminal app was not reported', () => screen().replace(/\s/g, '').includes('itsnewversiondidnotstart(terminalappcutshort)'));
  assert.equal(lines().length, 1, 'a version whose terminal app does not load is not started');
  // A file open in a tab: the new version opens it again.
  fs.writeFileSync(path.join(dir, 'kept.txt'), 'kept line\n');
  fs.writeFileSync(require('../../core/dist').docsLockFile(path.join(dir, 'plugin-state'), 'w1:t1').replace(/\.lock$/, '.request'), JSON.stringify({ kind: 'show', file: path.join(dir, 'kept.txt') }));
  await until('the file did not open', () => screen().includes('kept.txt ×') && screen().includes('kept line'));
  // A good update: the same process starts again, with the agent it had, in the new CLI's folder, with its tab.
  const clears = fs.readFileSync(output, 'utf8').split('\x1b[2J').length;
  version(0, 'v3 works');
  await until('the pane did not restart', () => lines().length === 2);
  const [first, second] = lines().map((l) => l.split(' '));
  assert.equal(second[0], first[0], 'the same process: herdr sees the pane go on');
  assert.deepEqual([first[1], second[1]], ['-', 'w1:p1']);
  assert.equal(second[2], fs.realpathSync(dir));
  // A new process's first frame clears the screen; then it settles.
  await until('the restarted pane did not draw', () => fs.readFileSync(output, 'utf8').split('\x1b[2J').length > clears);
  // It opens the tab once it has listed the session's files.
  await until('the restarted pane did not open its tab again', () => screen().includes('kept.txt ×') && screen().includes('kept line'));
  fs.writeFileSync(input, '\x03');
  assert.deepEqual(await exited, [0, null]);
});

test('docs pane: beside a Codex pane whose session herdr does not know (on the shared server, not started by OAK), the pane finds it from the pane\'s `codex … resume <id>`, tells herdr and follows it; beside a shell it still says it has none', { skip: process.platform === 'win32' && 'no docs pane on Windows' }, async (t) => {
  const core = require('../../core/dist');
  const { indexFixture } = require('../../core/test/fixtures/index-fixture.cjs');
  const f = indexFixture(t, core);
  const SID = '0199abab-0000-7000-8000-000000000001';
  const fake = path.join(f.dir, 'fake-herdr.cjs');
  fs.writeFileSync(fake, `
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const net = require('node:net');
let reported = null;
net.createConnection = () => {
  const socket = new EventEmitter();
  socket.setEncoding = () => {};
  socket.destroy = () => {};
  socket.end = () => {};
  socket.write = (bytes) => {
    const q = JSON.parse(bytes);
    fs.appendFileSync(process.env.FIXTURE_RPC, JSON.stringify(q) + '\\n');
    const codex = !process.env.FIXTURE_SHELL;
    let result;
    if (q.method === 'pane.get') result = { type: 'pane', pane: { pane_id: q.params.pane_id, tab_id: 'w1:t1', terminal_id: q.params.pane_id === 'w1:p2' ? 't-docs' : 't-agent',
      foreground_cwd: ${JSON.stringify(f.work)}, ...(q.params.pane_id === 'w1:p1' && codex ? { agent: 'codex', agent_session: reported } : {}) } };
    if (q.method === 'pane.process_info') result = { type: 'pane_process_info', process_info: { pane_id: q.params.pane_id, shell_pid: 100, foreground_process_group_id: 300,
      foreground_processes: [{ pid: 300, name: 'codex', argv: ['codex', '--remote', 'unix:///x/control.sock', 'resume', ${JSON.stringify(SID)}], cwd: ${JSON.stringify(f.work)} }] } };
    if (q.method === 'pane.report_agent_session') { reported = { kind: 'id', value: q.params.agent_session_id, agent: 'codex' }; result = { type: 'ok' }; }
    if (q.method === 'events.subscribe') result = { type: 'subscription_started' };
    const reply = result ? { id: q.id, result } : { id: q.id, error: { code: 'unknown_method', message: 'unscripted ' + q.method } };
    queueMicrotask(() => socket.emit('data', JSON.stringify(reply) + '\\n'));
  };
  queueMicrotask(() => socket.emit('connect'));
  return socket;
};
`);
  const NONE = 'This pane has no agent session that herdr knows of.';
  const run = async (name, extra = {}) => {
    const output = path.join(f.dir, `${name}-frames`), rpc = path.join(f.dir, `${name}-rpc.jsonl`);
    const env = { ...process.env, HERDR_PANE_ID: 'w1:p2', OAK_DOCS_AGENT: 'w1:p1', HERDR_PLUGIN_STATE_DIR: path.join(f.dir, `${name}-state`),
      HERDR_SOCKET_PATH: path.join(f.dir, 'no-socket'), HERDR_BIN: path.join(f.dir, 'absent-herdr'), XDG_CONFIG_HOME: path.join(f.dir, 'xdg'),
      OAK_NO_BACKGROUND: '1', FIXTURE_RPC: rpc, ...extra };
    for (const k of Object.keys(env)) if (k.startsWith('HERDR_') && !['HERDR_PANE_ID', 'HERDR_PLUGIN_STATE_DIR', 'HERDR_SOCKET_PATH', 'HERDR_BIN'].includes(k)) delete env[k];
    delete env.OAK_INDEX;
    const fd = fs.openSync(output, 'w');
    const pane = require('node:child_process').spawn(process.execPath, ['--require', fake, '-e', `require(${JSON.stringify(path.join(__dirname, '../dist'))}).runDocsPane()`],
      { env, stdio: ['ignore', fd, fd] });
    fs.closeSync(fd);
    t.after(() => { if (pane.exitCode === null) pane.kill(); });
    const screen = () => stripSgr((fs.readFileSync(output, 'utf8').split('\x1b[1;1H').at(-1) ?? '').replace(/\x1b\[\d+;1H/g, '\n').replace(/\x1b\[K/g, ''));
    const requests = () => fs.existsSync(rpc) ? fs.readFileSync(rpc, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    return { pane, screen, requests };
  };
  const until = async (what, ok, shown) => { for (let i = 0; i < 250 && !ok(); i++) await new Promise((r) => setTimeout(r, 40)); assert.ok(ok(), `${what}. Screen:\n${shown()}`); };

  const codex = await run('codex');
  await until('herdr is told the session', () => codex.requests().some((q) => q.method === 'pane.report_agent_session'), codex.screen);
  const report = codex.requests().find((q) => q.method === 'pane.report_agent_session').params;
  assert.deepEqual([report.pane_id, report.agent_session_id, report.source, report.resume_argv], ['w1:p1', SID, 'herdr:codex', ['codex', '--remote', 'unix:///x/control.sock', 'resume', SID]]);
  await until('the pane has drawn', () => codex.screen().trim().length > 0, codex.screen);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!codex.screen().replace(/\s/g, '').includes(NONE.replace(/\s/g, '')), `follows the session:\n${codex.screen()}`);
  assert.equal(core.readHerdrPaneLink(SID)?.paneId, 'w1:p1', 'the hooks reach the pane through the link');
  codex.pane.kill();

  // Control: beside a shell, nothing is asked of its process and the pane says it has no session.
  const shell = await run('shell', { FIXTURE_SHELL: '1' });
  await until('the pane says it has no session', () => shell.screen().replace(/\s/g, '').includes(NONE.replace(/\s/g, '')), shell.screen);
  assert.ok(!shell.requests().some((q) => q.method === 'pane.process_info' && q.params.pane_id === 'w1:p1'));
  shell.pane.kill();
});


test('docs pane: no-color keeps active buttons and cursor markers without SGR in lists, tabs, documents or the rail', () => {
  const listed = view(['/w/docs/plan.md']);
  const opened = fileView(listed, '/w/docs/plan.md');
  const doc = { rows: ['\x1b[1mA document\x1b[0m'], src: [0], text: ['A document'] };
  for (const v of [listed, { ...listed, hover: 'item:0' }, opened, { ...opened, collapsed: true }]) {
    const layout = tui.docsLayout(v, 40, 12, doc, 'none');
    assert.doesNotMatch(layout.lines.join('\n'), /\x1b\[[0-9;:]*m/);
    assert.ok(layout.lines.every(line => displayWidth(line) <= 40));
  }
  const lines = tui.docsFrame(listed, 40, 12, null, 'none');
  assert.match(lines[0], /\[\+\]/);
  assert.ok(lines.some(line => line.startsWith('› ')), 'the chooser cursor remains visible');
  assert.match(tui.docsFrame(opened, 40, 12, doc, 'none')[0], /\[plan.md ×\]/);
});
