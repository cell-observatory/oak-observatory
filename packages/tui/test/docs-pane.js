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

test('docs pane: the dashboard\'s markdown line renderer is exported and reused', () => {
  assert.equal(typeof tui.mdAnsiLine, 'function');
  assert.equal(tui.mdAnsiLine('# Title', '256'), '\x1b[1mTitle\x1b[22m');
  const r = tui.renderDoc('# Title\n- item **bold**', 80, { markdown: true, depth: '256' });
  assert.equal(r.rows[0], tui.mdAnsiLine('# Title', '256'));
  assert.equal(r.rows[1], tui.mdAnsiLine('- item **bold**', '256'));
});

test('docs pane: a fenced block is a block: its body is not read as markdown', () => {
  const text = ['Intro', '```sh', '# not a heading', '- not a bullet', '```', '# Heading'].join('\n');
  const r = tui.renderDoc(text, 80, { markdown: true, depth: '256' });
  assert.equal(stripSgr(r.rows[2]), '  # not a heading');
  assert.equal(stripSgr(r.rows[3]), '  - not a bullet');
  assert.equal(r.rows[5], '\x1b[1mHeading\x1b[22m', 'markdown again after the closing fence');
  // Indentation survives wrapping: a code line's own, and a nested list's.
  const code = tui.renderDoc('```\n    deeply indented code that is long enough to wrap\n```\n  - nested item that is long enough to wrap', 24, { markdown: true, depth: 'none' });
  assert.ok(code.rows.slice(1, 3).every((row) => row.startsWith('      ')), JSON.stringify(code.rows));
  assert.ok(code.rows.slice(code.src[3]).every((row) => row.startsWith('  ')), JSON.stringify(code.rows));
  assert.deepEqual(r.src, [0, 1, 2, 3, 4, 5]);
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
  const r = tui.readDoc(big, 1000);
  assert.deepEqual([r.kind, r.text.length, r.truncated, r.size], ['text', 1000, true, 5000]);
  const bin = path.join(dir, 'bin.md');
  fs.writeFileSync(bin, Buffer.from([0x23, 0x00, 0x01]));
  assert.equal(tui.readDoc(bin).kind, 'binary');
  assert.equal(tui.readDoc(path.join(dir, 'missing.md')).kind, 'error');
  assert.equal(tui.readDoc(dir).kind, 'error');
  // An atomic replace (write a new file, rename it over) changes the stamp the pane polls.
  const doc = path.join(dir, 'doc.md');
  fs.writeFileSync(doc, 'one');
  const before = tui.docStamp(doc);
  fs.writeFileSync(`${doc}.tmp`, 'two');
  fs.renameSync(`${doc}.tmp`, doc);
  assert.notEqual(tui.docStamp(doc), before);
});

function view(files) {
  const v = tui.emptyDocsView('claude · Plan the parser · 0d0c0000', '/w', '/h');
  v.entries = files.map((file, i) => ({ file, ts: 100 - i }));
  return v;
}

test('docs pane: type to filter the list, enter to read, next and previous from the file view', () => {
  let v = view(['/w/docs/plan.md', '/w/notes/todo.md', '/w/README.md']);
  const press = (k, mods) => { const r = tui.docsKey(v, key(k, mods), 10, 50); v = r.v; return r.effect; };
  for (const ch of 'todo') press(ch);
  assert.deepEqual(tui.visibleEntries(v).map((e) => e.file), ['/w/notes/todo.md']);
  press('backspace'); press('backspace'); press('backspace'); press('backspace');
  assert.equal(tui.visibleEntries(v).length, 3);
  press('down');
  assert.deepEqual(press('enter'), { t: 'show', file: '/w/notes/todo.md' });
  v = { ...v, mode: 'file', shown: '/w/notes/todo.md' };
  assert.deepEqual(press('n'), { t: 'show', file: '/w/README.md' });
  v = { ...v, shown: '/w/README.md' };
  assert.deepEqual(press('n'), { t: 'show', file: '/w/docs/plan.md' }, 'wraps around');
  v = { ...v, shown: '/w/docs/plan.md' };
  assert.deepEqual(press('p'), { t: 'show', file: '/w/README.md' });
  assert.deepEqual(press('e'), { t: 'edit' });
  press('G');
  assert.equal(v.scroll, 40);
  press('q');
  assert.equal(v.mode, 'list');
  assert.deepEqual(press('c', { ctrl: true }), { t: 'quit' });
});

test('docs pane: the picker filters, opens a choice by hand, and esc cancels', () => {
  let v = view(['/w/docs/plan.md']);
  v = { ...v, mode: 'picker', picker: { choices: [{ file: '/w/src/app.ts', line: 7 }, { file: '/w/docs/plan.md' }], filter: '', cursor: 0, back: 'list' } };
  const press = (k) => { const r = tui.docsKey(v, key(k), 10, 0); v = r.v; return r.effect; };
  for (const ch of 'plan') press(ch);
  assert.deepEqual(press('enter'), { t: 'show', file: '/w/docs/plan.md', line: undefined, byHand: true });
  v = { ...v, mode: 'picker', picker: { choices: [{ file: '/w/src/app.ts', line: 7 }], filter: '', cursor: 0, back: 'file' } };
  press('escape');
  assert.equal(v.mode, 'file');
  assert.equal(v.picker, null);
});

test('docs pane: the frame names the agent and session, fills the pane, and never runs past its width', { skip: process.platform === 'win32' && 'the session docs pane is Linux and macOS only' }, () => {
  const v = view(['/w/docs/a-very-long-file-name-that-will-not-fit-in-a-narrow-pane.md', '/h/elsewhere/todo.md']);
  v.notice = 'The index is catching up; files written in the last moments may be missing.';
  const lines = tui.docsFrame(v, 28, 12, null, '256');
  assert.equal(lines.length, 12);
  assert.match(stripSgr(lines.join('\n')), /OAK docs · claude · Plan/);
  assert.match(stripSgr(lines.join('')), /0d0c0000/);
  for (const l of lines) assert.ok(displayWidth(l) <= 28, JSON.stringify(l));
  assert.match(stripSgr(lines.join('')), /~\/elsewhere\/todo\.md/);
  assert.match(stripSgr(lines.join('')).replace(/\s+/g, ''), /narrow-pane\.md/, 'wrapped, not cut');
  const file = tui.docsFrame({ ...v, mode: 'file', shown: '/w/docs/x.md', scroll: 1 }, 40, 8, { rows: ['r0', 'r1', 'r2'], src: [0, 1, 2] }, 'none');
  assert.ok(file.includes('r1') && !file.includes('r0'), 'scrolled');
  // The way out is on screen in both views: the list takes letters as its filter, so `q` cannot close it.
  for (const [mode, w] of [[tui.docsFrame(v, 120, 12, null, 'none'), 'list'], [tui.docsFrame({ ...v, mode: 'file', shown: '/w/docs/x.md' }, 120, 8, { rows: ['r0'], src: [0] }, 'none'), 'file']]) {
    assert.match(stripSgr(mode.at(-1)), /ctrl\+q close/, w);
  }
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
