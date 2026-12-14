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
  // The tab strip's first row says Files too: the heading is the last row that does.
  const at = (s) => text.lastIndexOf(s);
  assert.ok(at('  Tracelet') < at('Files') && at('Files') < at('Subagents') && at('Side chats') > at('Subagents'), text.join('\n'));
  // One row of its own, with no heading: the row above it is the list's filter line.
  assert.match(text[at('  Tracelet') - 1], /^filter: ▏/);
  assert.equal(text[at('  Tracelet') + 1], 'Files');
  assert.ok(!text.includes('Store') && !text.some((l) => l.includes('Session trace')), text.join('\n'));
  assert.equal(text[at('Files') + 1], '› docs/newest.md', 'the files have their heading, and the cursor is on the newest');
  assert.match(text.join('\n'), /filter: ▏  8 of 8/);
  assert.equal(tui.homeCursor(v), 1, 'the cursor starts on the newest file');
  // A list far longer than the pane still shows the entry, at the top.
  const many = { ...v, entries: Array.from({ length: 200 }, (_, i) => ({ file: `/w/f${i}.md`, ts: 1000 - i })) };
  const long = tui.docsFrame(many, 60, 24, null, 'none').map((l) => stripSgr(l).trimEnd());
  assert.ok(long.includes('  Tracelet') && long.includes('› f0.md'), long.join('\n'));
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
  assert.equal(stripSgr(layout.lines[row.row]).trim(), '› Tracelet');
  assert.deepEqual(tui.docsMouse(v, { t: 'mouse', kind: 'down', button: 0, row: row.row, col: 3, ctrl: false, alt: false, shift: false }, layout, null).effect, { t: 'tracelet' });
  // The filter matches its label as it matches a title; a filter it does not match hides the row.
  assert.deepEqual(tui.chooserItems({ ...v, filter: 'tracel' }).map((i) => i.kind), ['store']);
  assert.ok(!tui.chooserItems({ ...v, filter: 'newest' }).some((i) => i.kind === 'store'));
  assert.ok(!tui.docsFrame({ ...v, filter: 'newest' }, 60, 24, null, 'none').some((l) => stripSgr(l).trim() === 'Tracelet'));
  // A copy oak sync fetched is labelled with its machine; no tracelet and no transcript, no row.
  assert.match(tui.docsFrame({ ...v, store: { copy: 'build-box' } }, 60, 24, null, 'none').map(stripSgr).join('\n'), /\n[ ›] Tracelet · copy from build-box\n/);
  assert.ok(!tui.chooserItems({ ...v, store: null }).some((i) => i.kind === 'store'));
  // Alone in the list, it still says the session has no files yet.
  const alone = tui.docsFrame({ ...tui.emptyDocsView('claude', '/w', '/h'), store: { copy: null } }, 60, 16, null, 'none').map((l) => stripSgr(l).trimEnd());
  assert.deepEqual(alone.slice(alone.indexOf('No files from this session yet.'), alone.indexOf('No files from this session yet.') + 3), ['No files from this session yet.', '', '› Tracelet']);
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
  // The cursor's line is drawn inverse.
  const lines = tui.docsFrame(v, 80, 16, doc, 'none');
  assert.ok(lines.some((l) => l.includes('\x1b[7m  #4 modify')), lines.join('\n'));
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
  assert.match(frame(), /^Files Tracelet ×/);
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
if (args[0] === 'open' && has('--session') && has('--json')) {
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
  /** The stub's last call, once it has started: the pane draws before its child process is up. */
  const called = async (want) => {
    for (let i = 0; i < 250 && JSON.stringify(calls().at(-1)) !== JSON.stringify(want); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(calls().at(-1), want);
  };

  // The list: the Tracelet row first, then the files newest first, the cursor on the newest file.
  await seen('  Tracelet', 'Files', '› notes.md', 'other.json', 'shared.json');
  const list = screen().split('\n');
  assert.ok(list.indexOf('  Tracelet') < list.lastIndexOf('Files') && list.lastIndexOf('Files') < list.findIndex((l) => l.includes('notes.md')), list.join('\n'));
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
  await seen('filter: ▏');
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
  await seen('filter: zz▏');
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
  for (let i = 0; i < 250 && !/\x1b\[7m {2}#7 modify/.test(lastFrame()); i++) await new Promise((resolve) => setTimeout(resolve, 40));
  assert.match(lastFrame(), /\x1b\[7m {2}#7 modify/);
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
  await seen('trace from a colleague.json (opened)');
  await type('\x11');
  assert.deepEqual(await exited, [0, null]);
});

test('docs pane: the ▸ at the tab row\'s end folds the pane; the folded strip lists the names and its ◂ or Enter opens it back', () => {
  let v = view(['/w/docs/plan.md', '/w/notes/todo.md']);
  const layout = tui.docsLayout(v, 40, 12, null, 'none');
  // The button is one cell in from the tab row's end (a character in the last column is erased by the row's
  // erase-to-end), the last cell clicks it too, and the tabs stop before it.
  assert.equal(stripSgr(layout.lines[0]).at(-1), '▸', layout.lines[0]);
  assert.equal(displayWidth(stripSgr(layout.lines[0])), 39);
  const button = layout.hits.find((h) => h.kind === 'fold');
  assert.deepEqual([button.row, button.from, button.to], [0, 38, 40]);
  const click = (l, row, col) => tui.docsMouse(v, { t: 'mouse', kind: 'down', button: 0, row, col, ctrl: false, alt: false, shift: false }, l, null);
  assert.deepEqual(click(layout, 0, 39).effect, { t: 'fold' });
  // A pane too narrow for both keeps its tabs and has no button.
  assert.equal(tui.docsLayout(v, 11, 12, null, 'none').hits.some((h) => h.kind === 'fold'), false);

  v = { ...v, folded: true };
  const strip = tui.docsLayout(v, 12, 6, null, 'none');
  assert.deepEqual(strip.lines.map((l) => stripSgr(l)), ['◂ docs', 'plan.md', 'todo.md', '', '', '']);
  assert.ok(strip.lines.every((l) => displayWidth(stripSgr(l)) <= 12));
  assert.deepEqual(click(strip, 0, 5).effect, { t: 'fold' });
  // Folded, the names are not buttons and the keys act on nothing they cannot show.
  assert.deepEqual(click(strip, 1, 2).effect, null);
  assert.equal(tui.docsMouse(v, { t: 'mouse', kind: 'wheel-down', button: 0, row: 1, col: 1, ctrl: false, alt: false, shift: false }, strip, null).v, v);
  assert.deepEqual(tui.docsKey(v, key('enter'), 10, null).effect, { t: 'fold' });
  assert.deepEqual(tui.docsKey(v, key('down'), 10, null).effect, null);
  assert.equal(tui.docsKey(v, key('x'), 10, null).v.filter, '');
  assert.deepEqual(tui.docsKey(v, key('q', { ctrl: true }), 10, null).effect, { t: 'quit' });
  assert.deepEqual(stripSgr(tui.docsLayout(v, 3, 2, null, 'none').lines[0]), '◂');
});

test('docs pane: the split a fold sets is the innermost one with the pane on its right, addressed from the tab\'s root', () => {
  // layout.export's shape (herdr 0.9.5): an agent split down beside the docs pane.
  const pane = (id) => ({ type: 'pane', pane_id: id, cwd: '/w' });
  const split = (direction, ratio, first, second) => ({ type: 'split', direction, ratio, first, second });
  assert.deepEqual(tui.rightSplitOf(split('right', 0.5, split('down', 0.5, pane('w1:p1'), pane('w1:p3')), pane('w1:p2')), 'w1:p2'), { path: [], ratio: 0.5 });
  // Beside an agent in the right half of the tab: the inner split, not the outer one.
  const nested = split('right', 0.3, pane('w1:p9'), split('right', 0.6, pane('w1:p1'), pane('w1:p2')));
  assert.deepEqual(tui.rightSplitOf(nested, 'w1:p2'), { path: [true], ratio: 0.6 });
  // The docs pane split below something on the right side: that side's split still folds it.
  assert.deepEqual(tui.rightSplitOf(split('right', 0.55, pane('w1:p1'), split('down', 0.5, pane('w1:p4'), pane('w1:p2'))), 'w1:p2'), { path: [], ratio: 0.55 });
  // On the left of every split, under a down split only, alone, or not in the tab: nothing to fold.
  assert.equal(tui.rightSplitOf(split('right', 0.5, pane('w1:p2'), pane('w1:p1')), 'w1:p2'), null);
  assert.equal(tui.rightSplitOf(split('down', 0.5, pane('w1:p1'), pane('w1:p2')), 'w1:p2'), null);
  assert.equal(tui.rightSplitOf(pane('w1:p2'), 'w1:p2'), null);
  assert.equal(tui.rightSplitOf(nested, 'w1:p7'), null);
  assert.equal(tui.FOLDED_RATIO, 0.9);
});

test('docs pane: a click on ▸ sets the split to herdr\'s widest ratio and focuses the agent; an open request or Enter sets it back', {
  skip: process.platform === 'win32' && 'the session docs pane is Linux and macOS only', timeout: 30000,
}, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-docs-fold-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'herdr-log');
  const fake = path.join(dir, 'fake-herdr.cjs');
  // A herdr whose tab is the agent (w1:p1) with the docs pane (w1:p2) split to its right at 0.6; it logs every change.
  fs.writeFileSync(fake, `
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const net = require('node:net');
let ratio = 0.6;
net.createConnection = () => {
  const socket = new EventEmitter();
  socket.setEncoding = () => {}; socket.destroy = () => {}; socket.end = () => {};
  socket.write = (bytes) => {
    const q = JSON.parse(bytes);
    let result;
    if (q.method === 'pane.get') result = { type: 'pane_info', pane: { pane_id: q.params.pane_id, tab_id: 'w1:t1', terminal_id: 't-' + q.params.pane_id, cwd: ${JSON.stringify(dir)} } };
    if (q.method === 'events.subscribe') result = { type: 'subscription_started' };
    if (q.method === 'layout.export') result = { type: 'layout_export', layout: { workspace_id: 'w1', tab_id: 'w1:t1', zoomed: false, focused_pane_id: 'w1:p2',
      root: { type: 'split', direction: 'right', ratio, first: { type: 'pane', pane_id: 'w1:p1' }, second: { type: 'pane', pane_id: 'w1:p2' } } } };
    if (q.method === 'layout.set_split_ratio') { ratio = q.params.ratio; result = { type: 'layout_split_ratio_set', layout: {} }; }
    if (q.method === 'pane.focus') result = { type: 'pane_info', pane: { pane_id: q.params.pane_id } };
    if (q.method === 'pane.layout') result = { type: 'pane_layout', layout: { zoomed: false, panes: [], splits: [] } };
    if (!result) throw new Error('unexpected fake herdr request: ' + q.method);
    if (!['pane.get', 'events.subscribe', 'pane.layout', 'layout.export'].includes(q.method)) fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify([q.method, q.params]) + '\\n');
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
  const state = path.join(dir, 'plugin-state');
  const fd = fs.openSync(output, 'w');
  const env = { ...process.env, HERDR_PANE_ID: 'w1:p2', OAK_DOCS_AGENT: 'w1:p1', HERDR_PLUGIN_STATE_DIR: state, HERDR_SOCKET_PATH: path.join(dir, 'no-socket'),
    HERDR_BIN: path.join(dir, 'absent-herdr'), XDG_CONFIG_HOME: path.join(dir, 'xdg'), HOME: dir, OAK_NO_BACKGROUND: '1', FIXTURE_INPUT: input };
  for (const name of Object.keys(env)) if (name.startsWith('HERDR_') && !['HERDR_PANE_ID', 'HERDR_PLUGIN_STATE_DIR', 'HERDR_SOCKET_PATH', 'HERDR_BIN'].includes(name)) delete env[name];
  delete env.OAK_INDEX;
  const pane = require('node:child_process').spawn(process.execPath, ['--require', fake, '-e', `require(${JSON.stringify(path.join(__dirname, '../dist'))}).runDocsPane()`],
    { env, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  t.after(() => { if (pane.exitCode === null) pane.kill(); });
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const screen = () => (fs.readFileSync(output, 'utf8').split('\x1b[1;1H').at(-1) ?? '').split(/\x1b\[\d+;1H/).map((row) => stripSgr(row.replace(/\x1b\[K/g, '')));
  const changes = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];
  const until = async (what, ok) => { for (let i = 0; i < 250 && !ok(); i++) await wait(40); assert.ok(ok(), `${what}. Screen:\n${screen().join('\n')}\nherdr: ${JSON.stringify(changes())}`); };
  const type = async (bytes) => { fs.writeFileSync(input, bytes); await until('the pane read the input', () => !fs.existsSync(input)); };

  // The frame is 80 columns (output is a file): ▸ is in column 79, one in from the end.
  await until('the tab bar shows ▸', () => screen()[0]?.endsWith('▸'));
  await type('\x1b[<0;79;1M\x1b[<0;79;1m');
  await until('the pane folded', () => screen()[0]?.startsWith('◂ docs'));
  assert.deepEqual(changes(), [['layout.set_split_ratio', { pane_id: 'w1:p2', path: [], ratio: tui.FOLDED_RATIO }], ['pane.focus', { pane_id: 'w1:p1' }]]);
  // "Show session docs" on a folded pane: its request opens it back to the ratio it had.
  const docsDir = path.join(state, 'docs');
  const lock = fs.readdirSync(docsDir).find((f) => f.endsWith('.lock'));
  fs.writeFileSync(path.join(docsDir, lock.replace(/\.lock$/, '.request')), JSON.stringify({ kind: 'open' }));
  await until('the request opened the pane', () => screen()[0]?.endsWith('▸'));
  assert.deepEqual(changes().at(-1), ['layout.set_split_ratio', { pane_id: 'w1:p2', path: [], ratio: 0.6 }]);
  // Folded again, Enter opens it back.
  await type('\x1b[<0;79;1M\x1b[<0;79;1m');
  await until('the pane folded again', () => screen()[0]?.startsWith('◂ docs'));
  await type('\r');
  await until('Enter opened the pane', () => screen()[0]?.endsWith('▸'));
  assert.deepEqual(changes().filter(([m]) => m === 'layout.set_split_ratio').map(([, p]) => p.ratio), [tui.FOLDED_RATIO, 0.6, tui.FOLDED_RATIO, 0.6]);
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
  // Each version answers --version as told; the length differs, so the files' stamp does too.
  const version = (code, note) => fs.writeFileSync(cli, `if (process.argv[2] === '--version') { process.stderr.write(${JSON.stringify(note)}); process.exitCode = ${code}; }\n`);
  version(0, 'v1');
  const starts = path.join(dir, 'starts');
  const fake = path.join(dir, 'fake-herdr.cjs');
  fs.writeFileSync(fake, `
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const net = require('node:net');
fs.appendFileSync(${JSON.stringify(starts)}, process.pid + ' ' + (process.env.OAK_DOCS_AGENT || '-') + ' ' + process.cwd() + ' ' + (process.env.OAK_DOCS_FOLDED || '-') + '\\n');
// The tab: the agent (w1:p1) with this pane (w1:p2) split to its right, at a ratio kept across restarts in a file.
const ratioFile = ${JSON.stringify(starts)} + '.ratio';
const ratio = () => fs.existsSync(ratioFile) ? Number(fs.readFileSync(ratioFile, 'utf8')) : 0.6;
net.createConnection = () => {
  const socket = new EventEmitter();
  socket.setEncoding = () => {};
  socket.destroy = () => {};
  socket.end = () => {};
  socket.write = (bytes) => {
    const q = JSON.parse(bytes);
    let result;
    if (q.method === 'pane.get') result = { type: 'pane', pane: { pane_id: q.params.pane_id, tab_id: 'w1:t1', terminal_id: 't-' + q.params.pane_id, agent: 'claude' } };
    if (q.method === 'events.subscribe') result = { type: 'subscription_started' };
    if (q.method === 'layout.export') result = { type: 'layout_export', layout: { workspace_id: 'w1', tab_id: 'w1:t1', zoomed: false, focused_pane_id: 'w1:p2',
      root: { type: 'split', direction: 'right', ratio: ratio(), first: { type: 'pane', pane_id: 'w1:p1' }, second: { type: 'pane', pane_id: 'w1:p2' } } } };
    if (q.method === 'layout.set_split_ratio') { fs.writeFileSync(ratioFile, String(q.params.ratio)); result = { type: 'layout_split_ratio_set', layout: {} }; }
    if (q.method === 'pane.focus') result = { type: 'pane_info', pane: { pane_id: q.params.pane_id } };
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
  await until('the pane did not draw', () => screen().includes('OAK docs'));
  assert.equal(lines().length, 1);
  // Unchanged files: no restart, through two checks.
  await new Promise((resolve) => setTimeout(resolve, 4500));
  assert.equal(lines().length, 1, 'no update, no restart');
  // An update whose new version does not start: said once, and the pane keeps running.
  version(3, 'broken install');
  await until('the failed update was not reported', () => screen().replace(/\s/g, '').includes('itsnewversiondidnotstart(brokeninstall)'));
  assert.equal(lines().length, 1, 'a version that does not start is not started');
  // Folded (its ▸), the pane restarts folded.
  fs.writeFileSync(input, '\x1b[<0;79;1M\x1b[<0;79;1m');
  await until('the pane did not fold', () => screen().startsWith('◂ docs') && fs.existsSync(`${starts}.ratio`) && fs.readFileSync(`${starts}.ratio`, 'utf8') === '0.9');
  // A good update: the same process starts again, with the agent it had, in the new CLI's folder, still folded.
  const clears = fs.readFileSync(output, 'utf8').split('\x1b[2J').length;
  version(0, 'v3 works');
  await until('the pane did not restart', () => lines().length === 2);
  const [first, second] = lines().map((l) => l.split(' '));
  assert.equal(second[0], first[0], 'the same process: herdr sees the pane go on');
  assert.deepEqual([first[1], second[1]], ['-', 'w1:p1']);
  assert.equal(second[2], fs.realpathSync(dir));
  assert.deepEqual([first[3], second[3]], ['-', '0.6'], 'folded, with the width it opens back to');
  // A new process's first frame clears the screen; then it settles.
  await until('the restarted pane did not draw', () => fs.readFileSync(output, 'utf8').split('\x1b[2J').length > clears);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.ok(screen().startsWith('◂ docs'), `restarted folded:\n${screen()}`);
  // Enter opens it back, to the width it had before the fold.
  fs.writeFileSync(input, '\r');
  await until('the restarted pane did not open back', () => screen().includes('OAK docs') && fs.readFileSync(`${starts}.ratio`, 'utf8') === '0.6');
  fs.writeFileSync(input, '\x11');
  assert.deepEqual(await exited, [0, null]);
});
