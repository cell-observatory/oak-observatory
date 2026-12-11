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

test('docs pane: a document is parsed as markdown; the dashboard\'s line renderer stays exported', () => {
  assert.equal(typeof tui.mdAnsiLine, 'function');
  assert.equal(tui.mdAnsiLine('# Title', '256'), '\x1b[1mTitle\x1b[22m');
  const r = tui.renderDoc('# Title\n- item **bold**', 80, { markdown: true, depth: '256' });
  // Codex's layout: the heading keeps its `#`, a blank row separates blocks, and `•` marks an item.
  assert.deepEqual(r.rows, ['\x1b[1;4m# Title\x1b[0m', '', '• item \x1b[1mbold\x1b[0m']);
  assert.deepEqual(r.src, [0, 2]);
});

test('docs pane: a fenced block is a block: its body is not read as markdown', () => {
  const text = ['Intro', '```sh', '# not a heading', '- not a bullet', '```', '# Heading'].join('\n');
  const r = tui.renderDoc(text, 80, { markdown: true, depth: '256' });
  // Codex's code block: a blank row before it, no fences, and the body highlighted as its language.
  assert.deepEqual(r.rows.map(stripSgr), ['Intro', '', '# not a heading', '- not a bullet', '', '# Heading']);
  assert.match(r.rows[2], /^\x1b\[38;5;\d+m#\x1b\[0m not a heading$/, 'a shell comment');
  assert.equal(r.rows[5], '\x1b[1;4m# Heading\x1b[0m', 'markdown again after the closing fence');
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
  assert.deepEqual(press('c', { ctrl: true }), { t: 'quit' });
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

test('docs pane: the frame names the agent and session, fills the pane, and never runs past its width', { skip: process.platform === 'win32' && 'the session docs pane is Linux and macOS only' }, () => {
  const v = view(['/w/docs/a-very-long-file-name-that-will-not-fit-in-a-narrow-pane.md', '/h/elsewhere/todo.md']);
  v.notice = 'The index is catching up; files written in the last moments may be missing.';
  const lines = tui.docsFrame(v, 28, 16, null, '256');
  assert.equal(lines.length, 16);
  assert.match(stripSgr(lines.join('\n')), /OAK docs · claude · Plan/);
  assert.match(stripSgr(lines.join('')), /0d0c0000/);
  for (const l of lines) assert.ok(displayWidth(l) <= 28, JSON.stringify(l));
  assert.match(stripSgr(lines.join('')), /~\/elsewhere\/todo\.md/);
  assert.match(stripSgr(lines.join('')).replace(/\s+/g, ''), /narrow-pane\.md/, 'wrapped, not cut');
  const preview = fileView(v, '/w/docs/x.md');
  const scrolled = tui.setDocsTab(preview, { ...tui.activeDocsTab(preview), scroll: 1 });
  const file = tui.docsFrame(scrolled, 40, 10, shownDoc(['r0', 'r1', 'r2']), 'none');
  assert.ok(file.includes('r1') && !file.includes('r0'), 'scrolled');
  // The way out is on screen in both views: the list takes letters as its filter, so `q` cannot close it.
  for (const [mode, w] of [[tui.docsFrame(v, 120, 12, null, 'none'), 'list'], [tui.docsFrame(fileView(v, '/w/docs/x.md'), 120, 8, { rows: ['r0'], src: [0] }, 'none'), 'file']]) {
    assert.match(stripSgr(mode.slice(-2).join(' ')), /ctrl\+q close/, w);
  }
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
  assert.match(stripSgr(narrow.lines[0]), /^Files .*×/);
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
  const cited = lines.filter((s) => s.includes('\x1b[44m')).map((line) => stripSgr(line).trimEnd());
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
  assert.ok(at('Subagents') > text.findIndex((l) => l.includes('docs/plan.md')), text.join('\n'));
  assert.equal(text[at('Subagents') + 1], '  ● Euclid [explorer] · running');
  assert.equal(text[at('Subagents') + 2], '    ○ euclid/tests · done', 'a subagent\'s own subagent is indented under it');
  assert.equal(text[at('Subagents') + 3], '  ! [fixer] · failed');
  assert.equal(text[at('Side chats') + 1], '  ○ What does the tokenizer return? · done');
  assert.equal(text[at('Side chats') + 2], '  ○ Retry question · stopped');
  assert.match(text.join('\n'), /filter: ▏  6 of 6/);
  for (const cols of [14, 28, 60]) for (const l of tui.docsFrame(v, cols, 30, null, '256')) assert.ok(displayWidth(l) <= cols, `${cols}: ${JSON.stringify(l)}`);
  // The headings are not rows of their own to the cursor or the mouse: the hits name the items.
  const layout = tui.docsLayout(v, 60, 20, null, 'none');
  assert.deepEqual([...new Set(layout.hits.filter((h) => h.kind === 'item').map((h) => h.index))], [0, 1, 2, 3, 4, 5]);
  assert.ok(!layout.hits.some((h) => h.row === at('Subagents') || h.row === at('Side chats')));
  // The filter matches titles as it matches paths; a section without a match is not drawn.
  const filtered = { ...v, filter: 'retry' };
  assert.deepEqual(tui.chooserItems(filtered).map((i) => i.transcript?.id), ['s2']);
  const shown = tui.docsFrame(filtered, 60, 20, null, 'none').map((l) => stripSgr(l).trimEnd());
  assert.ok(shown.includes('Side chats') && !shown.includes('Subagents'), shown.join('\n'));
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
