// The docs pane's markdown renderer (doc-markdown.ts): Codex's layout, ported with its snapshot tests, and what the pane
// adds to it (file links through OSC 8, citations, footnotes, colour off).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const tui = require('../dist');
const core = require('../../core/dist');
const { stripSgr, displayWidth } = require('../dist/textwidth');
// Sources and expected plain output of Codex's snapshot tests (codex-rs/tui/src/markdown_render*, Apache-2.0). Paths and
// ids in one table are replaced by synthetic ones of the same length, so every row wraps where Codex's does.
const codex = require('./fixtures/markdown/codex-snapshots.json');

const plain = (md, width, o = {}) => tui.renderDoc(md, width, { markdown: true, depth: 'truecolor', ...o }).rows
  .map((row) => stripSgr(row).replace(/\s+$/, '')).join('\n').replace(/\n+$/, '');
const key = (k, mods = {}) => ({ t: 'key', key: k, ctrl: false, alt: false, shift: false, ...mods });
const trimmed = (s) => s.split('\n').map((l) => l.replace(/\s+$/, '')).join('\n');

test('markdown: a diff or patch fence is coloured line by line as the diff tab colours a patch, and keeps its fences without colour', () => {
  const md = ['```diff', 'diff --git a/x.ts b/x.ts', '--- a/x.ts', '+++ b/x.ts', '@@ -1,2 +1,2 @@', ' same', '-old', '+new', '```'].join('\n');
  for (const fence of ['diff', 'patch']) {
    const rows = tui.renderDoc(md.replace('```diff', '```' + fence), 60, { markdown: true, depth: '256' }).rows;
    assert.deepEqual(rows.slice(0, 4), ['\x1b[1mdiff --git a/x.ts b/x.ts\x1b[0m', '\x1b[1m--- a/x.ts\x1b[0m', '\x1b[1m+++ b/x.ts\x1b[0m', '\x1b[36m@@ -1,2 +1,2 @@\x1b[0m'], fence);
    assert.deepEqual(rows.slice(5), ['\x1b[31m-old\x1b[0m', '\x1b[32m+new\x1b[0m'], fence);
    assert.equal(rows[4], '\x1b[38;5;179m same\x1b[0m', 'context stays in the code colour');
  }
  assert.ok(tui.renderDoc(md.replace('```diff', '```text'), 60, { markdown: true, depth: '256' }).rows.includes('\x1b[38;5;179m+new\x1b[0m'), 'control: a text fence is not');
  assert.deepEqual(tui.renderDoc(md, 60, { markdown: true, depth: 'none' }).rows, md.split('\n'));
});

test('docs markdown: Codex\'s complex document with pane headings, bars, inline HTML and links', () => {
  // The pane names a remote image and its URL (it never fetches one); Codex shows the alt text alone.
  const want = codex.complex.want.replace(/^# /, '').replace(/^> >|^>/gm, (bars) => bars.replaceAll('>', '│'))
    .replace(/ \(https:\/\/example\.(com|org)\)/g, '').replace('<sup>sup</sup> and <sub>sub</sub>', 'ˢᵘᵖ and ₛᵤb')
    .replace('Image: alt text', 'Image: [image: alt text] https://example.com/img.png');
  assert.equal(plain(codex.complex.md, 200), trimmed(want));
});

test('docs markdown: tables fit the width as Codex lays them out, as a grid, records or stacked records', () => {
  assert.equal(codex.tables.length, 6);
  for (const t of codex.tables) {
    t.widths.forEach((width, k) => assert.equal(plain(t.md, width), trimmed(t.want[k].replace(/\s+\(https:[^)]+\)/g, '')), `${t.name} at ${width}`));
  }
  // Numbers align right under a heavy header rule; colour off keeps the same rules.
  assert.equal(plain('| Name | Count |\n|---|--:|\n| alpha | 7 |\n| beta | 1234 |', 40, { depth: 'none' }),
    ' Name     Count\n━━━━━━━  ━━━━━━━\n alpha        7\n───────  ───────\n beta      1234');
});

test('docs markdown: task lists take Codex\'s markers, nesting and spacing', () => {
  assert.equal(codex.tasks.length, 13);
  // In addition to bars and inline styles, markdown-it reads `- [x] ---` as text, not a task holding a rule; code in a list wraps
  // instead of running past the pane; and an HTML block after a marker takes one space, not two.
  const differs = {
    7: '☐\n    • child\n\n☑ # title\n☑ > quote\n☑ ---',
    8: '•\n      [x] code, not a\n      task',
    10: '☑ <div>done</div>',
  };
  codex.tasks.forEach((t, i) => assert.equal(plain(t.md, 24), differs[i] ?? t.want.replace(/^>/gm, '│').replace('<b>done</b>', 'done'), `task source ${i}: ${JSON.stringify(t.md)}`));
});

test('docs markdown: lists number, nest, hang and space as Codex does', () => {
  for (const [source, width, want] of [
    ['8.', 80, '8.'],
    ['-\n  -', 80, '•\n    •'],
    ['> -\n>   -', 80, '│ •\n│     •'],
    ['3. First\n4. Second\n', 80, '3. First\n4. Second'],
    ['1. First\n\n2. Second\n', 80, '1. First\n2. Second'],
    ['1. First:\n\n   ```rust\n   fn first() {}\n   ```\n\n2. Second:\n', 80, '1. First:\n\n   fn first() {}\n\n2. Second:'],
    ['1. First:\n   - Nested:\n\n     ```rust\n     fn first() {}\n     ```\n\n2. Second:\n', 80, '1. First:\n    • Nested:\n\n      fn first() {}\n\n2. Second:'],
    ['1. This item wraps onto another visible rendered line\n2. Next item\n', 24, '1. This item wraps onto\n   another visible\n   rendered line\n\n2. Next item'],
    ['- List item 1\n  - Nested list item 1\n', 80, '• List item 1\n    • Nested list item 1'],
  ]) assert.equal(plain(source, width), want, JSON.stringify(source));
  const findings = '**Findings**\n\n1. **Correctness issue: server tool-search completions are always rejected.**\n\n   In `next_prompt_suggestion.rs`, the output is ignored, suppressing suggestions after completed searches.\n\n   Minimal correction: count matching outputs and suppress only missing ones.\n\n2. **High-confidence simplification: remove the unused error channel.**\n\n   The implementation resolves failures to `None`, so its contract can be narrower.\n\n3. **High-confidence churn reduction: consolidate table-driven filter tests.**\n';
  assert.equal(plain(findings, 400), [
    'Findings', '', '1. Correctness issue: server tool-search completions are always rejected.', '',
    '   In next_prompt_suggestion.rs, the output is ignored, suppressing suggestions after completed searches.', '',
    '   Minimal correction: count matching outputs and suppress only missing ones.', '',
    '2. High-confidence simplification: remove the unused error channel.', '',
    '   The implementation resolves failures to None, so its contract can be narrower.', '',
    '3. High-confidence churn reduction: consolidate table-driven filter tests.'].join('\n'));
  // Ordered markers are blue; a quote is dim.
  const r = tui.renderDoc('1. one\n\n> said', 80, { markdown: true, depth: '256' });
  assert.equal(r.rows[0], '\x1b[38;5;173m1. \x1b[0mone', 'a list number in OAK\'s coral');
  assert.equal(r.rows[2], '\x1b[2m│ said\x1b[0m');
});

test('docs markdown: prose wraps at word boundaries, measures only link labels, and breaks between ideographs', () => {
  assert.equal(plain('This is a simple sentence that should wrap.', 16), 'This is a simple\nsentence that\nshould wrap.');
  assert.equal(plain('This paragraph keeps **strikethrough** intact near a [link](https://example.com/path) while enough surrounding prose forces wrapping.', 48),
    'This paragraph keeps strikethrough intact near a\nlink while enough surrounding prose forces\nwrapping.');
  // A hyphenated word and a path break after `-` and before a directory; a word longer than the row breaks anywhere.
  assert.equal(plain('one well-known src/parser/inline.ts', 18), 'one well-known\nsrc/parser/\ninline.ts');
  assert.equal(plain('x'.repeat(25), 10), 'xxxxxxxxxx\nxxxxxxxxxx\nxxxxx');
  // Between two ideographs a row may end, but not before a closing mark or a sound mark.
  assert.equal(plain('日本語の文章です。とても長い。', 10), '日本語の文\n章です。と\nても長い。');
  assert.equal(plain('あいう。えお', 6), 'あい\nう。え\nお', 'a row never starts with 。');
  assert.equal(plain('ｶﾞﾊﾟｶﾞﾊﾟ', 4), 'ｶﾞﾊﾟ\nｶﾞﾊﾟ');
  // No row runs past the pane, whatever the block.
  const doc = ['# A heading long enough to wrap at the narrowest width', '> quoted text that is long enough to wrap', '- [ ] a task long enough to wrap twice over', '```js', 'const answer = computeTheAnswerFromAVeryLongFunctionName(42);', '```', '| a | b | c |', '|---|---|---|', '| one | two words | three more words here |', 'https://example.com/a/very/long/url/that/cannot/split', '$$\\frac{1}{2}$$'].join('\n\n');
  for (const width of [12, 20, 33, 60]) {
    const r = tui.renderDoc(doc, width, { markdown: true, depth: '256' });
    for (const row of r.rows) assert.ok(displayWidth(row) <= width, `${width}: ${JSON.stringify(row)}`);
    assert.ok(r.src.every((row, i) => row <= r.rows.length && (i === 0 || row >= r.src[i - 1])), JSON.stringify(r.src));
  }
});

test('docs markdown: headings, quotes, rules, code, HTML, entities and escapes', () => {
  const r = tui.renderDoc('# H1\n## H2\n### H3\n#### H4\n> quote\n>> nested\n\n---\n\n    indented code\n\n```python\ndef f(x): return x\n```', 80, { markdown: true, depth: '256' });
  assert.deepEqual(r.rows.slice(0, 7), ['\x1b[1;4mH1\x1b[0m', '', '\x1b[1mH2\x1b[0m', '', '\x1b[1;3mH3\x1b[0m', '', '\x1b[3mH4\x1b[0m']);
  assert.deepEqual(r.rows.slice(8, 13).map(stripSgr), ['│ quote', '│ ', '│ │ nested', '', '———']);
  assert.equal(r.rows[14], '    \x1b[38;5;179mindented code\x1b[0m', 'code in OAK\'s amber');
  assert.match(r.rows[16], /^\x1b\[38;5;\d+mdef\x1b\[0m /, 'the existing highlighter colours the fence');
  assert.equal(plain('<div>raw *html*</div>\n\nInline <b>bold</b> &amp; &copy; \\*lit\\* and a\\\nbreak', 80),
    '<div>raw *html*</div>\n\nInline bold & © *lit* and a\nbreak');
});

test('docs markdown: with colour off, emphasis, code and fences keep their markers so the page still reads', () => {
  assert.equal(plain('**bold** *em* ~~gone~~ `code` [site](https://example.com)', 80, { depth: 'none' }),
    '**bold** *em* ~~gone~~ `code` site');
  assert.equal(plain('```sh\necho hi\n```', 80, { depth: 'none' }), '```sh\necho hi\n```');
  const r = tui.renderDoc('**bold** text', 80, { markdown: true, depth: 'none' });
  assert.ok(!r.rows.join('').includes('\x1b'), 'no escape sequence at all');
});

test('docs markdown: footnotes are numbered where they are cited and drawn where they are defined', () => {
  assert.equal(plain('Cited here[^a] and again[^b], once more[^a].\n\n[^a]: The first note.\n[^b]: A second note\n    on two lines.\n\nAfter.', 80),
    'Cited here[1] and again[2], once more[1].\n\n[1] The first note.\n\n[2] A second note\n    on two lines.\n\nAfter.');
  assert.equal(plain('No such note[^x].', 80), 'No such note[^x].');
});

test('docs markdown: web links show labels; local and cited files link to the pane through OSC 8', { skip: process.platform === 'win32' && 'POSIX paths' }, () => {
  const file = '/w/docs/notes.md';
  const r = tui.renderDoc('See [the parser](src/parse.ts:10-20), [site](https://example.com/a), <mailto:a@example.com> and [x](#top).\n\nBare notes.md#L3-L5 and [spaced](<../a b.md>), not ~/plain/path.', 200, { markdown: true, depth: '256', file });
  const rows = r.rows.map(stripSgr);
  assert.equal(rows[0], 'See the parser, site, mailto:a@example.com (mailto:a@example.com) and x (#top).');
  assert.equal(rows[2], 'Bare notes.md#L3-L5 and spaced, not ~/plain/path.');
  const at = (row, text) => ({ from: rows[row].indexOf(text), to: rows[row].indexOf(text) + text.length });
  assert.deepEqual(r.links.get(0), [
    { ...at(0, 'the parser'), url: 'file:///w/docs/src/parse.ts:10-20' },
    { ...at(0, 'site'), url: 'https://example.com/a' },
  ]);
  assert.deepEqual(r.links.get(2), [{ ...at(2, 'notes.md#L3-L5'), url: 'file:///w/docs/notes.md#L3-L5' }, { ...at(2, 'spaced'), url: 'file:///w/a%20b.md' }]);
  // The pane's file:// link handler opens each at its lines.
  const isFile = (f) => ['/w/docs/src/parse.ts', '/w/docs/notes.md', '/w/a b.md'].includes(f);
  assert.deepEqual(core.resolveDocsLink('file:///w/docs/src/parse.ts:10-20', { cwd: '/w', isFile }), { ok: true, file: '/w/docs/src/parse.ts', line: 10, endLine: 20 });
  assert.deepEqual(core.resolveDocsLink('file:///w/docs/notes.md#L3-L5', { cwd: '/w', isFile }), { ok: true, file: '/w/docs/notes.md', line: 3, endLine: 5 });
  assert.deepEqual(core.resolveDocsLink('file:///w/a%20b.md', { cwd: '/w', isFile }), { ok: true, file: '/w/a b.md' });
  // OSC 8 goes around the link's columns, past colour; only web and file targets, and nothing with a control character.
  assert.equal(tui.hyperlinks('ab\x1b[1mcd\x1b[0mef', [{ from: 1, to: 4, url: 'file:///w/a.md' }, { from: 4, to: 6, url: 'javascript:alert(1)' }, { from: 0, to: 1, url: 'https://x/\x07' }]),
    'a\x1b]8;;file:///w/a.md\x1b\\b\x1b[1mcd\x1b[0m\x1b]8;;\x1b\\ef');
  // The frame draws them.
  const v = tui.showDocsTab(tui.emptyDocsView('t', '/w', '/h'), { kind: 'file', title: 'notes.md', file });
  const frame = tui.docsFrame(v, 210, 8, r, '256').join('\n');
  assert.ok(frame.includes('\x1b]8;;https://example.com/a\x1b\\'));
  assert.ok(frame.includes('\x1b]8;;file:///w/docs/src/parse.ts:10-20\x1b\\'), JSON.stringify(frame));
  assert.equal(stripSgr(frame.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, '')).includes('See the parser, site'), true);
});

test('docs markdown: a click on a local file link opens it in the pane at its lines; a web link is herdr\'s', { skip: process.platform === 'win32' && 'POSIX paths' }, () => {
  const doc = tui.renderDoc('Read [the parser](src/parse.ts:10-20), [notes](notes.md#L3) or [site](https://example.com).', 80, { markdown: true, depth: '256', file: '/w/docs/plan.md' });
  const v = tui.showDocsTab(tui.emptyDocsView('t', '/w', '/h'), { kind: 'file', title: 'plan.md', file: '/w/docs/plan.md' });
  const layout = tui.docsLayout(v, 80, 10, doc, '256');
  const shown = layout.lines.map((l) => stripSgr(l.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, '')));
  const row = shown.findIndex((l) => l.startsWith('Read the parser'));
  assert.ok(row > 0, JSON.stringify(shown));
  const click = (text, mods = {}) => {
    const col = shown[row].indexOf(text) + 1;
    return tui.docsMouse(v, { t: 'mouse', kind: 'down', button: 0, row, col, ctrl: false, alt: false, shift: false, ...mods }, layout, doc).effect;
  };
  assert.deepEqual(click('the parser'), { t: 'show', file: '/w/docs/src/parse.ts', line: 10, endLine: 20, byHand: true });
  assert.deepEqual(click('notes', { ctrl: true }), { t: 'show', file: '/w/docs/notes.md', line: 3, byHand: true }, 'a Ctrl+click herdr passed on');
  assert.equal(click('site'), null, 'herdr opens web links');
  assert.equal(click('Read'), null);
});

test('docs markdown: a search match spans the rows a quoted line wraps onto', () => {
  const doc = tui.renderDoc('> one two three four five six', 16, { markdown: true, depth: '256' });
  assert.deepEqual(doc.rows.map(stripSgr), ['│ one two three', '│ four five six']);
  let v = tui.showDocsTab(tui.emptyDocsView('t', '/w', '/h'), { kind: 'file', title: 'q.md', file: '/w/q.md' });
  for (const k of [key('f', { ctrl: true }), ...[...'three four'].map((ch) => key(ch))]) v = tui.docsKey(v, k, 8, doc).v;
  const lines = tui.docsFrame(v, 40, 10, doc, '256').join('\n');
  assert.match(lines, /Find: three four▏  1\/1/);
  assert.match(lines, /\x1b\[1;30;43mthree/);
  assert.match(lines, /\x1b\[1;30;43mfour/);
});

test('docs markdown: a Mermaid diagram past the pane\'s limits says so, in the pane\'s words', () => {
  const nodes = Array.from({ length: 80 }, (_, i) => `  n${i} --> n${i + 1}`).join('\n');
  assert.equal(plain(`\`\`\`mermaid\nflowchart TD\n${nodes}\n\`\`\``, 200).split('\n')[0], 'This Mermaid diagram exceeds the pane’s size limits.');
});

test('docs markdown: a plain-text file is drawn as written', () => {
  const r = tui.renderDoc('# not a heading\n- not a list\n**not bold**', 80, { markdown: false, depth: '256', file: path.join('/w', 'notes.txt') });
  assert.deepEqual(r.rows, ['# not a heading', '- not a list', '**not bold**']);
});

test('docs source: rendered markdown has no gutter and retains link columns', () => {
  const file = path.join('/w', 'notes.md');
  const doc = tui.renderDoc('# Heading\n\nRead [source](./example.ts:3).', 80, { markdown: true, depth: '256', file });
  assert.equal(doc.gutter ?? 0, 0);
  const v = tui.showDocsTab(tui.emptyDocsView(), { kind: 'file', title: 'notes.md', file });
  const layout = tui.docsLayout(v, 80, 20, doc, '256');
  const hit = layout.hits.find(h => h.kind === 'link');
  assert.equal(hit.from, 5);
  assert.equal(hit.to, 11);
  assert.ok(layout.lines.some(row => stripSgr(row) === 'Heading'));
});

test('docs markdown: a header-only table too wide for the pane shows its pipes as written, backslashes and pipes escaped', () => {
  const r = tui.renderDoc('| a\\\\b | c\\|d |\n|---|---|\n', 10, { markdown: true, depth: 'none' });
  assert.deepEqual(r.rows, ['| a\\\\b |', 'c\\|d |', '|---|---|']);
});

test('docs markdown: nested quote bars repeat on wrapped lines and leave room for their text', () => {
  assert.equal(plain('>> abc def', 8), '│ │ abc\n│ │ def');
  const r = tui.renderDoc('>> one two three four', 12, { markdown: true, depth: '256' });
  assert.deepEqual(r.rows, ['one two', 'three', 'four'].map((s) => '\x1b[2m│ │ ' + s + '\x1b[0m'));
});

test('docs markdown: inline HTML styles nest, break lines and preserve source positions', () => {
  for (const [tag, code] of Object.entries({ b: 1, strong: 1, i: 3, em: 3, u: 4, s: 9, del: 9, code: '38;5;179', kbd: '38;5;179' })) {
    const r = tui.renderDoc('a <' + tag + '>word</' + tag + '> z', 8, { markdown: true, depth: '256' });
    assert.deepEqual(r.rows, ['a \x1b[' + code + 'mword\x1b[0m z'], tag);
  }
  const r = tui.renderDoc('H<sub>2</sub>O<br/><B><i>x</i></B><sup>2</sup>\nnext', 12, { markdown: true, depth: '256' });
  assert.deepEqual(r.rows, ['H₂O', '\x1b[1;3mx\x1b[0m²', 'next']);
  assert.deepEqual(r.src, [0, 2]);
  assert.equal(plain('a <b>bold</b><br>new', 12, { depth: 'none' }), 'a bold\nnew');
});

test('docs markdown: malformed, unknown and block HTML stays readable without leaking styles', () => {
  for (const raw of ['a <b>open', 'a </u>close', 'a <b>x<i>y</b>z</i>', 'a <mark>hi</mark>', 'a <a href="oops>text</a>', '<div><b>block</b></div>']) {
    const r = tui.renderDoc(raw + '\n\n<b>ok</b> end', 80, { markdown: true, depth: '256' });
    assert.deepEqual(r.rows, [raw, '', '\x1b[1mok\x1b[0m end']);
  }
});

test('docs markdown: wrapped web labels carry OSC 8 destinations on every row', () => {
  const url = 'https://example.org/path?a=1&b=2';
  for (const md of ['[one two three](' + url + ')', '<a href="https://example.org/path?a=1&amp;b=2">one two three</a>']) {
    const r = tui.renderDoc(md, 8, { markdown: true, depth: '256' });
    assert.deepEqual(r.rows, ['\x1b[4;38;5;173mone two\x1b[0m', '\x1b[4;38;5;173mthree\x1b[0m']);
    assert.deepEqual([...r.links.values()], [7, 5].map((to) => [{ from: 0, to, url }]));
  }
  assert.equal(plain('[](' + url + ')', 80), url);
});
