// The docs pane's renderer beyond plain markdown: image previews and inline markdown images through the kitty graphics
// protocol, Mermaid flowcharts as text, and TeX math in Unicode. The JPEG and GIF fixtures under fixtures/images are
// synthetic: four flat quadrants (red, green, blue, yellow) written by Pillow (baseline, progressive, 4:4:4, restart
// markers, grey, EXIF orientation 6, a 4096×3072 progressive JPEG, a GIF with a transparent quadrant). PNGs are
// written here.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const tui = require('../dist');
const dec = require('../dist/doc-image-decode');
const { decodeJpeg } = require('../dist/doc-jpeg');
const img = require('../dist/doc-images');
const { renderMermaid, mermaidRows, mermaidLayout } = require('../dist/doc-mermaid');
const math = require('../dist/doc-math');
const { stripSgr, displayWidth } = require('../dist/textwidth');

const FIX = path.join(__dirname, 'fixtures/images');
const QUADS = [[220, 40, 40], [40, 200, 60], [40, 60, 220], [230, 210, 40]];
const tmp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-docs-render-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };
const pixel = (r, x, y) => [...r.data.subarray((y * r.width + x) * 4, (y * r.width + x) * 4 + 4)];
const near = (got, want, tol, what) => assert.ok(want.every((v, i) => Math.abs(got[i] - v) <= tol), `${what}: ${got} is not ${want}`);
/** The colour at the centre of each quadrant: TL, TR, BL, BR. */
const quadrants = (r) => [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]].map(([fx, fy]) => pixel(r, Math.floor(fx * r.width), Math.floor(fy * r.height)));
const caps = (o = {}) => ({ kitty: true, cell: { width: 8, height: 16 }, failed: new Set(), ...o });

test('docs source: extensions select syntax, shell commands and plain fallbacks', () => {
  const samples = { ts: 'const value = 42;', tsx: 'const value = 42;', js: 'const value = 42;', mjs: 'const value = 42;',
    py: 'def answer(): return 42', rs: 'pub fn answer() { return 42; }', go: 'func answer() { return 42 }',
    json: '{"ready": true, "count": 42}', yaml: 'ready: true # comment', yml: 'count: 42', toml: 'count = 42',
    sh: 'printf --help "hello"', bash: 'printf --help "hello"', zsh: 'printf --help "hello"' };
  for (const [ext, text] of Object.entries(samples)) for (const depth of ['16', '256', 'truecolor', 'none']) {
    const doc = tui.renderDoc(text, 80, { markdown: false, depth, file: `example.${ext.toUpperCase()}` });
    assert.equal(stripSgr(doc.rows[0]), text, `${ext}/${depth}: source survives`);
    assert.equal(/\x1b\[/.test(doc.rows[0]), depth !== 'none', `${ext}/${depth}: colour`);
  }
  assert.match(tui.renderDoc(samples.sh, 80, { markdown: false, depth: '256', file: 'example.sh' }).rows[0], /\x1b\[38;5;104mprintf/);
  assert.match(tui.renderDoc(samples.go, 80, { markdown: false, depth: '256', file: 'example.go' }).rows[0], /\x1b\[38;5;104mfunc/);
  for (const file of ['example.unknown', 'example.txt', 'example', undefined]) {
    assert.deepEqual(tui.renderDoc(samples.ts, 80, { markdown: false, depth: '256', file }).rows, [samples.ts], String(file));
  }
  for (const text of ['const x = 1;\n'.repeat(22000), 'const x = 1;\n'.repeat(10001), 'const x = "' + 'a'.repeat(17000) + '";']) {
    const doc = tui.renderDoc(text, 80, { markdown: false, depth: '256', file: 'large.ts' });
    assert.ok(doc.rows.every(row => !row.includes('\x1b')), 'large sources stay plain within the reader preview');
  }
});

test('docs source: comment state ignores delimiters in strings and line comments', () => {
  const text = ['/* block', ' * continues', ' */ const n = 7;', 'const marker = "/*";', 'const afterString = 8;',
    '// /* is a line comment', 'const afterComment = 9;'].join('\n');
  const doc = tui.renderDoc(text, 80, { markdown: false, depth: '256', file: 'example.ts' });
  assert.match(doc.rows[1], /\x1b\[38;5;245m/);
  for (const i of [2, 3, 4, 6]) assert.match(doc.rows[i], /\x1b\[38;5;104mconst/, `line ${i + 1}`);
  const unsafe = tui.renderDoc('const x = "\x1b[2J\x1b]0;title\x07safe";', 80, { markdown: false, depth: '256', file: 'example.ts' });
  assert.doesNotMatch(unsafe.rows.join(''), /\x1b\[2J|\x1b\]|\x07/);
  assert.match(stripSgr(unsafe.rows[0]), /safe/);
});

test('docs source: gutter threshold, continuation rows, blank lines and patch colours', () => {
  const text = ['    const longName = "' + '界a'.repeat(30) + '";', '', ...Array.from({ length: 8 }, () => 'return 7;')].join('\n');
  const opts = { markdown: false, depth: '256', file: 'example.ts' };
  const narrow = tui.renderDoc(text, 42, opts), wide = tui.renderDoc(text, 43, opts);
  assert.equal(narrow.gutter ?? 0, 0, 'width must exceed 40 plus the two digits');
  assert.equal(wide.gutter, 3);
  for (let row = 0; row < wide.rows.length; row++) {
    assert.ok(displayWidth(wide.rows[row]) <= 40);
    const line = wide.src.indexOf(row);
    assert.equal(wide.lineNumbers[row], line < 0 ? 0 : line + 1, 'only the first display row has a number');
  }
  assert.equal(wide.rows[wide.src[1]], '', 'blank source line survives');
  assert.equal(wide.lineNumbers[wide.src[1]], 2);
  assert.equal(tui.renderDoc('x', 41, { ...opts, file: 'notes.txt' }).gutter ?? 0, 0);
  assert.equal(tui.renderDoc('x', 42, { ...opts, file: 'notes.txt' }).gutter, 2);
  const patch = tui.renderDoc('@@ -1 +1 @@\n-old\n+new', 80, { ...opts, file: 'change.patch' });
  assert.deepEqual(patch.rows.map(stripSgr), ['@@ -1 +1 @@', '-old', '+new']);
  assert.match(patch.rows[1], /\x1b\[31m-old/);
  assert.match(patch.rows[2], /\x1b\[32m\+new/);
  assert.equal(patch.gutter, 2);
  assert.deepEqual(patch.lineNumbers, [1, 2, 3]);
  const blank = tui.renderDoc('+one\n\n', 80, { ...opts, file: 'change.diff' });
  assert.deepEqual(blank.rows.map(stripSgr), ['+one', ''], 'trailing blank patch line is retained');
  assert.deepEqual(blank.lineNumbers, [1, 2]);
});

// --- a small PNG writer: any colour type and depth, plain or Adam7-interlaced -------------------------------------------
function png(width, height, type, depth, pixelAt, o = {}) {
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[type];
  const passes = o.interlace ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [[0, 0, 1, 1]];
  const raw = [];
  for (const [x0, y0, dx, dy] of passes) {
    const pw = Math.ceil((width - x0) / dx), ph = Math.ceil((height - y0) / dy);
    if (pw <= 0 || ph <= 0) continue;
    for (let y = 0; y < ph; y++) {
      const bits = [];
      for (let x = 0; x < pw; x++) for (const v of pixelAt(x0 + x * dx, y0 + y * dy)) for (let b = depth - 1; b >= 0; b--) bits.push((v >> b) & 1);
      while (bits.length % 8) bits.push(0);
      const row = [1]; // the Sub filter, to exercise unfiltering
      const bytes = [];
      for (let i = 0; i < bits.length; i += 8) bytes.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
      const bpp = Math.max(1, (channels * depth) >> 3);
      bytes.forEach((v, i) => row.push((v - (i >= bpp ? bytes[i - bpp] : 0)) & 255));
      raw.push(...row);
    }
  }
  const chunk = (kind, body) => {
    const b = Buffer.concat([Buffer.from(kind, 'latin1'), Buffer.from(body)]);
    const len = Buffer.alloc(4); len.writeUInt32BE(body.length);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(b));
    return Buffer.concat([len, b, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = depth; ihdr[9] = type; ihdr[12] = o.interlace ? 1 : 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), ...(o.plte ? [chunk('PLTE', o.plte)] : []),
    ...(o.trns ? [chunk('tRNS', o.trns)] : []), chunk('IDAT', zlib.deflateSync(Buffer.from(raw))), chunk('IEND', [])]);
}
const quadIndex = (w, h) => (x, y) => (y < h / 2 ? 0 : 2) + (x < w / 2 ? 0 : 1);

// --- headers and decoding -------------------------------------------------------------------------------------------

test('docs render: image headers give the format and the displayed size, for every format the pane previews', () => {
  assert.deepEqual(dec.imageHeader(png(30, 20, 2, 8, () => [1, 2, 3])), { format: 'png', width: 30, height: 20 });
  assert.deepEqual(dec.imageHeader(fs.readFileSync(path.join(FIX, 'quad.jpg'))), { format: 'jpeg', width: 64, height: 48 });
  // EXIF orientation 6 stores the image turned: the header reports it as it is shown.
  assert.deepEqual(dec.imageHeader(fs.readFileSync(path.join(FIX, 'quad-orient6.jpg'))), { format: 'jpeg', width: 64, height: 48 });
  assert.deepEqual(dec.imageHeader(fs.readFileSync(path.join(FIX, 'quad.gif'))), { format: 'gif', width: 64, height: 48 });
  const riff = (chunk, body) => Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBP' + chunk + '\0\0\0\0', 'latin1'), Buffer.from(body)]);
  assert.deepEqual(dec.imageHeader(riff('VP8 ', [0, 0, 0, 0x9d, 0x01, 0x2a, 200, 0, 120, 0, 0, 0])), { format: 'webp', width: 200, height: 120 });
  const vp8l = 0x2f; const b = (199) | (119 << 14);
  assert.deepEqual(dec.imageHeader(riff('VP8L', [vp8l, b & 255, (b >> 8) & 255, (b >> 16) & 255, (b >>> 24) & 255, 0, 0, 0, 0, 0])), { format: 'webp', width: 200, height: 120 });
  assert.equal(dec.imageHeader(Buffer.from('# just markdown\n')), null);
  for (const f of ['a.png', 'b.JPG', 'c.jpeg', 'd.gif', 'e.webp']) assert.ok(dec.isImagePath(f), f);
  assert.ok(!dec.isImagePath('notes.md'));
});

test('docs render: JPEGs decode baseline, progressive, 4:4:4, grey, restart intervals and EXIF orientation', () => {
  for (const f of ['quad.jpg', 'quad-progressive.jpg', 'quad-444.jpg', 'quad-restart.jpg', 'quad-progressive-restart.jpg']) {
    const d = dec.decodeImage(fs.readFileSync(path.join(FIX, f)), { width: 1000, height: 1000 });
    assert.deepEqual([d.raster.width, d.raster.height], [64, 48], f);
    quadrants(d.raster).forEach((p, i) => near(p, [...QUADS[i], 255], 12, `${f} quadrant ${i}`));
  }
  const grey = dec.decodeImage(fs.readFileSync(path.join(FIX, 'quad-gray.jpg')), { width: 1000, height: 1000 });
  quadrants(grey.raster).forEach((p, i) => { const [r, g, b] = QUADS[i]; const l = 0.299 * r + 0.587 * g + 0.114 * b; near(p, [l, l, l, 255], 6, `grey quadrant ${i}`); });
  // Stored turned a quarter anticlockwise with orientation 6: shown upright.
  const turned = dec.decodeImage(fs.readFileSync(path.join(FIX, 'quad-orient6.jpg')), { width: 1000, height: 1000 });
  assert.deepEqual([turned.width, turned.height, turned.raster.width, turned.raster.height], [64, 48, 64, 48]);
  quadrants(turned.raster).forEach((p, i) => near(p, [...QUADS[i], 255], 14, `oriented quadrant ${i}`));
});

test('docs render: a large JPEG previews from its DC coefficients when an eighth is enough or the budget is exceeded', () => {
  const large = fs.readFileSync(path.join(FIX, 'large.jpg'));
  // 4096×3072 into 400×300: an eighth (512×384) covers it, so AC scans are skipped unread.
  const small = decodeJpeg(large, { budget: dec.IMAGE_DECODE_BUDGET, wanted: { width: 400, height: 300 } });
  assert.deepEqual([small.scale, small.source.width, small.source.height], [8, 512, 384]);
  // A full decode is held within the budget; over it, the DC image is used whatever the size wanted.
  assert.equal(decodeJpeg(large, { budget: dec.IMAGE_DECODE_BUDGET, wanted: { width: 1000, height: 750 } }).scale, 1);
  assert.equal(decodeJpeg(large, { budget: 1024 * 1024, wanted: { width: 1000, height: 750 } }).scale, 8);
  assert.throws(() => decodeJpeg(large, { budget: 1000 }), /too large to preview/);
  for (const box of [{ width: 400, height: 300 }, { width: 1000, height: 750 }]) {
    const t0 = performance.now();
    const d = dec.decodeImage(large, box);
    const ms = performance.now() - t0;
    assert.deepEqual([d.width, d.height, d.fitted.width, d.fitted.height], [4096, 3072, box.width, box.height]);
    quadrants(d.raster).forEach((p, i) => near(p, [...QUADS[i], 255], 16, `large quadrant ${i} at ${box.width}`));
    assert.ok(ms < 5000, `decoded in ${ms} ms`);
  }
});

test('docs render: PNGs decode every colour type and depth, palettes with transparency, and Adam7 interlacing', () => {
  const w = 17, h = 11, q = quadIndex(w, h);
  const cases = [
    ['RGB 8', png(w, h, 2, 8, (x, y) => QUADS[q(x, y)]), (i) => [...QUADS[i], 255]],
    ['RGBA 8', png(w, h, 6, 8, (x, y) => [...QUADS[q(x, y)], q(x, y) === 3 ? 0 : 255]), (i) => (i === 3 ? null : [...QUADS[i], 255])],
    ['RGB 16', png(w, h, 2, 16, (x, y) => QUADS[q(x, y)].map((v) => v * 257)), (i) => [...QUADS[i], 255]],
    ['grey 4', png(w, h, 0, 4, (x, y) => [q(x, y) * 5]), (i) => [i * 5 * 17, i * 5 * 17, i * 5 * 17, 255]],
    ['grey+alpha 8', png(w, h, 4, 8, (x, y) => [q(x, y) * 60, 255]), (i) => [i * 60, i * 60, i * 60, 255]],
    ['palette 2 + tRNS', png(w, h, 3, 2, (x, y) => [q(x, y)], { plte: QUADS.flat(), trns: [255, 0] }), (i) => (i === 1 ? null : [...QUADS[i], 255])],
    ['interlaced RGB', png(w, h, 2, 8, (x, y) => QUADS[q(x, y)], { interlace: true }), (i) => [...QUADS[i], 255]],
    ['interlaced palette 1', png(w, h, 3, 1, (x, y) => [q(x, y) % 2], { plte: QUADS.slice(0, 2).flat(), interlace: true }), (i) => [...QUADS[i % 2], 255]],
  ];
  for (const [what, bytes, want] of cases) {
    const d = dec.decodeImage(bytes, { width: 100, height: 100 });
    assert.deepEqual([d.raster.width, d.raster.height], [w, h], what);
    quadrants(d.raster).forEach((p, i) => (want(i) ? near(p, want(i), 1, `${what} quadrant ${i}`) : assert.equal(p[3], 0, `${what} quadrant ${i} is transparent`)));
  }
  // Grey key transparency (tRNS on a grey image).
  const keyed = dec.decodeImage(png(4, 4, 0, 8, (x) => [x < 2 ? 7 : 200], { trns: [0, 7] }), { width: 10, height: 10 });
  assert.deepEqual([pixel(keyed.raster, 0, 0)[3], pixel(keyed.raster, 3, 0)[3]], [0, 255]);
  // Scaled down to the box, proportions kept, colours averaged.
  const big = dec.decodeImage(png(400, 200, 2, 8, (x, y) => QUADS[quadIndex(400, 200)(x, y)]), { width: 100, height: 100 });
  assert.deepEqual([big.raster.width, big.raster.height, big.fitted.width, big.fitted.height], [100, 50, 100, 50]);
  quadrants(big.raster).forEach((p, i) => near(p, [...QUADS[i], 255], 1, `scaled quadrant ${i}`));
  // A PNG whose pixels would take more than the budget is refused before it is inflated.
  const header = png(1, 1, 2, 8, () => [0, 0, 0]);
  header.writeUInt32BE(30000, 16); header.writeUInt32BE(30000, 20);
  assert.throws(() => dec.decodeImage(header, { width: 100, height: 100 }), /too large to preview/);
});

test('docs render: a GIF\'s first frame decodes, its transparent colour left clear', () => {
  const d = dec.decodeImage(fs.readFileSync(path.join(FIX, 'quad.gif')), { width: 1000, height: 1000 });
  const [tl, ...rest] = quadrants(d.raster);
  assert.equal(tl[3], 0, 'the transparent index');
  rest.forEach((p, i) => near(p, [...QUADS[i + 1], 255], 2, `gif quadrant ${i + 1}`));
});

test('docs render: WebP decodes lossless, lossy and lossy with alpha; a broken or oversized one says why', () => {
  for (const [name, alpha, tol] of [['quad-lossless.webp', true, 0], ['quad-lossy.webp', false, 4], ['quad-alpha-lossy.webp', true, 4]]) {
    const bytes = fs.readFileSync(path.join(FIX, name));
    assert.deepEqual(dec.imageHeader(bytes), { format: 'webp', width: 64, height: 48 }, name);
    const d = dec.decodeImage(bytes, { width: 32, height: 1000 });
    assert.deepEqual([d.raster.width, d.raster.height], [32, 24], `${name} fitted`);
    const [tl, ...rest] = quadrants(d.raster);
    if (alpha) assert.equal(tl[3], 0, `${name}: the transparent quadrant`);
    else near(tl, [...QUADS[0], 255], tol, `${name} quadrant 0`);
    rest.forEach((p, i) => near(p, [...QUADS[i + 1], 255], tol, `${name} quadrant ${i + 1}`));
  }
  // A valid header over a broken body, and a header too large for the decode budget, are refused with a reason.
  const lossy = fs.readFileSync(path.join(FIX, 'quad-lossy.webp'));
  assert.throws(() => dec.decodeImage(lossy.subarray(0, 100), { width: 9, height: 9 }), /could not be decoded/, 'cut short');
  const huge = Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBPVP8 \0\0\0\0', 'latin1'), Buffer.from([0, 0, 0, 0x9d, 1, 0x2a, 0xff, 0x3f, 0xff, 0x3f])]);
  assert.throws(() => dec.decodeImage(huge, { width: 9, height: 9 }), /too large to preview/);
});

// --- kitty graphics --------------------------------------------------------------------------------------------------

test('docs render: the kitty probe, and the terminal\'s answers turn images on, set the cell size, and report failures', () => {
  const k = img.createKittyImages();
  assert.match(k.probe(), /^\x1b_Gi=\d+,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\\x1b\[16t$/);
  const probeId = /i=(\d+)/.exec(k.probe())[1];
  assert.equal(k.caps.kitty, false, 'nothing is drawn before the terminal answers');
  assert.equal(k.reply(`\x1b_Gi=${probeId};OK\x1b\\`), true);
  assert.equal(k.caps.kitty, true);
  assert.equal(k.reply('\x1b[6;20;10t'), true, 'a new cell size renders again');
  assert.deepEqual(k.caps.cell, { width: 10, height: 20 });
  assert.equal(k.reply('\x1b[6;20;10t'), false);
  assert.equal(k.reply('\x1b[?62;4c'), false, 'other replies are not ours');
  const other = img.createKittyImages();
  assert.equal(other.reply(`\x1b_Gi=${probeId};ENOTSUPPORTED:no\x1b\\`), false);
  assert.equal(other.caps.kitty, false);
});

test('docs render: an image is uploaded once as RGBA chunks with a virtual placement, and drawn by placeholder rows', (t) => {
  const dir = tmp(t);
  const file = path.join(dir, 'chart.png');
  fs.writeFileSync(file, png(100, 50, 2, 8, (x, y) => QUADS[quadIndex(100, 50)(x, y)]));
  const b = img.imageBlock(file, { depth: 'truecolor', caps: caps(), cols: 40, maxRows: 30, name: 'chart.png' });
  // 100×50 pixels at 8×16 cells: 13 columns (the last padded) and 4 rows (the last padded).
  assert.equal(b.rows.length, 4);
  const id = b.image.id;
  for (const [r, row] of b.rows.entries()) {
    assert.ok(row.startsWith(`\x1b[38;2;${(id >> 16) & 255};${(id >> 8) & 255};${id & 255}m\u{10EEEE}`), JSON.stringify(row));
    assert.equal([...stripSgr(row)].filter((c) => c === '\u{10EEEE}').length, 13);
    assert.equal(displayWidth(stripSgr(row).replace(/\p{M}/gu, '')), 13);
    assert.equal([...stripSgr(row)][1], String.fromCodePoint([0x0305, 0x030d, 0x030e, 0x0310][r]), 'the row diacritic');
  }
  const up = b.image.upload();
  const cmds = [...up.matchAll(/\x1b_G([^;\x1b]*)(?:;([^\x1b]*))?\x1b\\/g)].map((m) => ({ ctl: m[1], data: m[2] ?? '' }));
  assert.match(cmds[0].ctl, new RegExp(`^a=t,f=32,s=104,v=64,i=${id},t=d,q=1,m=1$`), 'padded to 13×4 cells of 8×16');
  assert.ok(cmds.slice(1, -2).every((c) => c.ctl === 'q=1,m=1') && cmds.at(-2).ctl === 'q=1,m=0');
  assert.ok(cmds.slice(0, -1).every((c) => c.data.length <= 4096));
  assert.equal(cmds.at(-1).ctl, `a=p,U=1,i=${id},c=13,r=4,q=1`);
  const pixels = Buffer.from(cmds.slice(0, -1).map((c) => c.data).join(''), 'base64');
  assert.equal(pixels.length, 104 * 64 * 4);
  near([...pixels.subarray(0, 4)], [...QUADS[0], 255], 1, 'top left');
  assert.equal(pixels[(63 * 104 + 103) * 4 + 3], 0, 'the padding is transparent');
  // The pane sends it once, deletes it when the document drops it, and sends again after the screen was left.
  const k = img.createKittyImages();
  k.reply(`\x1b_Gi=${/i=(\d+)/.exec(k.probe())[1]};OK\x1b\\`);
  assert.equal(k.flush([b.image]), up);
  assert.equal(k.flush([b.image]), '');
  assert.equal(k.flush([]), `\x1b_Ga=d,d=I,i=${id},q=2\x1b\\`);
  assert.equal(k.flush([b.image]), up);
  k.reset();
  assert.equal(k.flush([b.image]), up);
  // An error reply naming it: the next render shows the text line instead.
  assert.equal(k.reply(`\x1b_Gi=${id};ENOSPC:no room\x1b\\`), true);
  const again = img.imageBlock(file, { depth: 'truecolor', caps: k.caps, cols: 40, maxRows: 30, name: 'chart.png' });
  assert.deepEqual(again.rows, ['[image: chart.png, 100×50] (the terminal did not draw it)']);
  // 256 colours carry the id in the palette index.
  const pal = img.imageBlock(file, { depth: '256', caps: caps(), cols: 40, maxRows: 30, name: 'chart.png' });
  assert.match(pal.rows[0], /^\x1b\[38;5;\d+m\u{10EEEE}/u);
});

test('docs render: an image file fills the pane under a label; without kitty graphics or colour it is one text line', (t) => {
  const dir = tmp(t);
  const file = path.join(dir, 'wide.png');
  fs.writeFileSync(file, png(2000, 500, 2, 8, () => [9, 9, 9]));
  const r = img.renderImageDoc(file, 50, 20, { depth: 'truecolor', images: caps() });
  assert.equal(stripSgr(r.rows[0]), 'wide.png · PNG · 2000×500');
  // 50 columns × 8 = 400 pixels across; 100 down: 7 rows.
  assert.equal(r.rows.length, 1 + 7);
  assert.equal([...stripSgr(r.rows[1])].filter((c) => c === '\u{10EEEE}').length, 50);
  assert.equal(r.images.length, 1);
  // A large image in a large pane covers the cells it fits, but sends at most 1024 pixels across and down.
  const photo = path.join(dir, 'photo.png');
  fs.writeFileSync(photo, png(3000, 1500, 0, 8, (x) => [x & 255]));
  const big = img.renderImageDoc(photo, 300, 100, { depth: 'truecolor', images: caps() });
  assert.equal(big.rows.length, 1 + 75);
  assert.equal([...stripSgr(big.rows[1])].filter((c) => c === '\u{10EEEE}').length, 300);
  assert.match(big.images[0].upload(), /^\x1b_Ga=t,f=32,s=1024,v=512,/);
  assert.match(big.images[0].upload(), /a=p,U=1,i=\d+,c=300,r=75,q=1/);
  const tall = img.renderImageDoc(file, 200, 5, { depth: 'truecolor', images: caps() });
  assert.equal(tall.rows.length, 5, 'never taller than the pane');
  for (const [what, o] of [['no answer', { depth: 'truecolor', images: caps({ kitty: false }) }], ['no colour', { depth: 'none', images: caps() }], ['no caps', { depth: '256' }]]) {
    const plain = img.renderImageDoc(file, 50, 20, o);
    assert.deepEqual(plain.rows, ['[image: wide.png, 2000×500]'], what);
    assert.equal(plain.images, undefined, what);
  }
  // A large JPEG and a WebP preview like any other; a broken WebP, a missing file and an oversized file say why.
  const jpg = img.renderImageDoc(path.join(FIX, 'large.jpg'), 60, 30, { depth: 'truecolor', images: caps() });
  assert.equal(stripSgr(jpg.rows[0]), 'large.jpg · JPEG · 4096×3072');
  const shown = img.renderImageDoc(path.join(FIX, 'quad-lossless.webp'), 60, 30, { depth: 'truecolor', images: caps() });
  assert.equal(stripSgr(shown.rows[0]), 'quad-lossless.webp · WEBP · 64×48');
  assert.equal(shown.images.length, 1, 'a WebP file is drawn');
  const webp = path.join(dir, 'x.webp');
  fs.writeFileSync(webp, Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBPVP8 \0\0\0\0', 'latin1'), Buffer.from([0, 0, 0, 0x9d, 1, 0x2a, 64, 0, 32, 0])]));
  assert.deepEqual(img.renderImageDoc(webp, 50, 20, { depth: 'truecolor', images: caps() }).rows, ['[image: x.webp, 64×32] (the WebP image could not be decoded)']);
  assert.deepEqual(img.renderImageDoc(path.join(dir, 'gone.png'), 50, 20, { depth: 'truecolor', images: caps() }).rows, ['[image: gone.png] (not found)']);
  // A name with control characters in it reaches the screen without them. Windows file names cannot hold them.
  if (process.platform !== 'win32') {
    const odd = path.join(dir, 'a\x1b]0;title\x07b\x1b[31m.png');
    fs.copyFileSync(file, odd);
    for (const o of [{ depth: 'truecolor', images: caps() }, { depth: 'truecolor', images: caps({ kitty: false }) }]) {
      const rows = img.renderImageDoc(odd, 50, 20, o).rows;
      assert.ok(!rows.some((r) => /\x1b\]|\x07|\x1b\[31m/.test(r)), JSON.stringify(rows[0]));
    }
  }
  const huge = path.join(dir, 'huge.png');
  fs.writeFileSync(huge, png(1, 1, 2, 8, () => [0, 0, 0]));
  fs.truncateSync(huge, dec.IMAGE_MAX_BYTES + 1);
  assert.deepEqual(img.renderImageDoc(huge, 50, 20, { depth: 'truecolor', images: caps() }).rows, ['[image: huge.png, 1×1] (over 32 MiB, not read)']);
});

test('docs render: a local markdown image is drawn inline; a remote one shows its alt text and URL and is never fetched', (t) => {
  const dir = tmp(t);
  fs.mkdirSync(path.join(dir, 'img'));
  fs.writeFileSync(path.join(dir, 'img', 'plot one.png'), png(64, 32, 2, 8, () => [1, 2, 3]));
  const doc = path.join(dir, 'notes.md');
  const calls = [];
  const http = require('node:http'), https = require('node:https');
  const saved = [globalThis.fetch, http.get, http.request, https.get, https.request];
  globalThis.fetch = (...a) => { calls.push(a); throw new Error('fetched'); };
  for (const m of [http, https]) { m.get = (...a) => { calls.push(a); throw new Error('fetched'); }; m.request = m.get; }
  t.after(() => { [globalThis.fetch, http.get, http.request, https.get, https.request] = saved; });
  const text = ['# Results', '![The plot](<img/plot one.png>)', 'See ![plot](img/plot%20one.png "title") above.', '![remote](https://example.com/a.png)', '`![code](img/plot%20one.png)`', 'after'].join('\n');
  const r = tui.renderDoc(text, 60, { markdown: true, depth: 'truecolor', file: doc, images: caps() });
  const plain = r.rows.map(stripSgr);
  // 64×32 at 8×16: 8 columns, 2 rows, in place of the line (after the blank row that follows a heading).
  assert.equal(plain[1], '');
  assert.equal(r.src[1], 2);
  assert.equal([...plain[2]].filter((c) => c === '\u{10EEEE}').length, 8);
  assert.equal(r.src[2], 4, 'the image took two rows');
  assert.equal(plain[4], 'See [image: plot] above.');
  assert.equal([...plain[5]].filter((c) => c === '\u{10EEEE}').length, 8, 'drawn below the line that names it');
  assert.equal(plain[r.src[3]], '[image: remote] https://example.com/a.png');
  assert.match(plain[r.src[4]], /!\[code\]/, 'an image in a code span stays text');
  assert.equal(plain.at(-1), 'after');
  // The same file at the same size is one image: one id, sent once.
  assert.equal(new Set(r.images.map((i) => i.id)).size, 1);
  const k = img.createKittyImages();
  k.reply(`\x1b_Gi=${/i=(\d+)/.exec(k.probe())[1]};OK\x1b\\`);
  assert.equal(k.flush(r.images).match(/a=t,/g).length, 1);
  assert.deepEqual(calls, []);
  // Alt text and URLs are not markdown: no emphasis inside them.
  assert.equal(tui.renderDoc('See ![a_b](https://example.com/x_y_z*w*.png) and *em*', 80, { markdown: true, depth: '256' }).rows[0],
    'See [image: a_b] https://example.com/x_y_z*w*.png and \x1b[3mem\x1b[0m');
  // Without kitty graphics: the text line, sized, in place.
  const off = tui.renderDoc(text, 60, { markdown: true, depth: 'truecolor', file: doc, images: caps({ kitty: false }) }).rows.map(stripSgr);
  assert.equal(off[2], '[image: The plot, 64×32]');
  assert.equal(off[3], 'See [image: plot, 64×32] above.');
  assert.equal(tui.renderDoc('![x](missing.png)', 60, { markdown: true, depth: 'none', file: doc }).rows[0], '[image: x] (not found)');
  // The signature PR #170 shipped still renders, images as text.
  assert.equal(tui.renderDoc('![x](missing.png)', 60, { markdown: true, depth: 'none' }).rows[0], '[image: x] (not found)');
});

test('docs render: inline images take Codex\'s caps by shape; a decoded image is reused until its file changes', (t) => {
  const dir = tmp(t);
  const doc = path.join(dir, 'notes.md');
  // At most 768 pixels across for a wide image, 480 for a landscape one, 400 for the rest, and 400 down.
  for (const [w, h, cols, rows] of [[2000, 1000, 96, 24], [1500, 1000, 60, 20], [1000, 1000, 50, 25], [500, 2000, 13, 25]]) {
    fs.writeFileSync(path.join(dir, 'a.png'), png(w, h, 0, 8, () => [128]));
    fs.utimesSync(path.join(dir, 'a.png'), new Date(), new Date(Date.now() + w * 1000 + h));
    const r = tui.renderDoc('![a](a.png)', 200, { markdown: true, depth: 'truecolor', file: doc, images: caps() });
    assert.equal(r.rows.length, rows, `${w}×${h}`);
    assert.equal([...stripSgr(r.rows[0])].filter((c) => c === '\u{10EEEE}').length, cols, `${w}×${h}`);
  }
  // A file preview is not capped: it fills the pane.
  assert.equal(img.renderImageDoc(path.join(dir, 'a.png'), 200, 60, { depth: 'truecolor', images: caps() }).rows.length, 1 + 59);
  // Rewritten in place with other dimensions: decoded again, not served from the cache.
  const file = path.join(dir, 'b.png');
  fs.writeFileSync(file, png(80, 32, 2, 8, () => [1, 2, 3]));
  const first = img.imageBlock(file, { depth: 'truecolor', caps: caps(), cols: 40, maxRows: 30, name: 'b' });
  fs.writeFileSync(file, png(40, 64, 2, 8, () => [1, 2, 3]));
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  const second = img.imageBlock(file, { depth: 'truecolor', caps: caps(), cols: 40, maxRows: 30, name: 'b' });
  assert.deepEqual([first.rows.length, second.rows.length], [2, 4]);
  assert.notEqual(first.image.id, second.image.id, 'a changed file is a new image');
});

// --- Mermaid ----------------------------------------------------------------------------------------------------------

test('docs render: Mermaid families draw through the shared markdown reader', () => {
  for (const source of ['sequenceDiagram\nA->>B: hello', 'stateDiagram-v2\n[*] --> Ready\nReady --> [*]',
    'classDiagram\nclass Item {\n+int id\n}\nItem --> Store : saves', 'erDiagram\nITEM ||--o{ PART : contains']) {
    const diagram = drawn(source, 100);
    const rendered = tui.renderDoc(`\`\`\`mermaid\n${source}\n\`\`\``, 101, { markdown: true, depth: 'none' });
    assert.deepEqual(rendered.rows, diagram.text);
    assert.deepEqual(rendered.src, Array(source.split('\n').length + 2).fill(0));
  }
});

const FIXTURE_DIAGRAMS = `TD
        ┌────────┐
        │ Source │
        └┬───┬──┬┘
         │   ┆  ▲
    ┌────┘   ┆  └─┐
    │     ┌┄┄┘    │
    │one  ┆retry  │x
    │two  ┆later  │y
    │     └┄┄┄┄┄┐ │
    ▼           ▼ │
┌───┴────┐  ┌───┴─┴─┐
│ Target │  │ Other │
└────────┘  └───────┘

LR
                      ┌────────┐
           ┌──one────►┤ Target │
┌────────┐ │  two     └────────┘
│ Source ├─┘
│        │  ┌┄retry┄┐ ┌───────┐
│        ├┄┄┘ later └►┤ Other │
│        │            │       │
│        ├◄───x───────┤       │
└────────┘    y       └───────┘`;

/**
 * What a drawn flowchart shows, read back from its text alone: its boxes (by label), its frames (by title, with the
 * boxes inside) and its edges, each traced cell by cell from a port on a box's border to the ports it reaches. A wire
 * that stops, runs into a box or turns where its glyph has no arm throws. Edges come back as sorted keys
 * `A ~ B<` (`<`: an arrowhead into that box); a tree from one port is an edge from that port to each of the others.
 */
function readDiagram(rows) {
  const grid = rows.map((r) => [...r]);
  const at = (y, x) => grid[y]?.[x] ?? ' ';
  const boxes = [];
  const owner = new Map();
  for (let y = 0; y < grid.length; y++) for (let x = 0; x < grid[y].length; x++) {
    if (!'┌╭╱╲'.includes(at(y, x))) continue;
    let x2 = x + 1;
    while ('─┬┴'.includes(at(y, x2))) x2++;
    if (x2 === x + 1 || !'┐╮╲╱'.includes(at(y, x2))) continue;
    let y2 = y + 1;
    while ('│├┤'.includes(at(y2, x))) y2++;
    if (y2 === y + 1 || !'└╰╲╱'.includes(at(y2, x)) || !'┘╯╱╲'.includes(at(y2, x2))) continue;
    let closed = true;
    for (let k = x + 1; k < x2; k++) closed &&= '─┬┴'.includes(at(y2, k));
    for (let k = y + 1; k < y2; k++) closed &&= '│├┤'.includes(at(k, x2));
    if (!closed) continue;
    const lines = [];
    let cylinder = false;
    for (let k = y + 1; k < y2; k++) {
      const inner = grid[k].slice(x + 1, x2).join('');
      if (/^─+$/.test(inner)) { cylinder = true; continue; }
      if (inner.trim()) lines.push(inner.trim());
    }
    const label = lines.join(' ');
    boxes.push({ label: label.replace(/^[◇○] /, ''), mark: /^[◇○] /.test(label) ? label[0] : '', cylinder, top: y, left: x, bottom: y2, right: x2,
      corners: at(y, x) + at(y, x2) + at(y2, x) + at(y2, x2) });
    for (let k = x; k <= x2; k++) { owner.set(`${y},${k}`, boxes.length - 1); owner.set(`${y2},${k}`, boxes.length - 1); }
    for (let k = y; k <= y2; k++) { owner.set(`${k},${x}`, boxes.length - 1); owner.set(`${k},${x2}`, boxes.length - 1); }
  }
  const frames = [];
  for (let y = 0; y < grid.length; y++) for (let x = 0; x < grid[y].length; x++) {
    if (at(y, x) !== '╔') continue;
    let x2 = x + 1;
    let title = '';
    while (at(y, x2) !== '╗' && x2 < grid[y].length) { if (!'═╪'.includes(at(y, x2))) title += at(y, x2); x2++; }
    let y2 = y + 1;
    while ('║╫'.includes(at(y2, x))) y2++;
    assert.ok(at(y2, x) === '╚' && at(y2, x2) === '╝', `the frame at ${y},${x} is closed`);
    frames.push({ title: title.trim(), top: y, left: x, bottom: y2, right: x2,
      members: boxes.filter((b) => b.top > y && b.bottom < y2 && b.left > x && b.right < x2).map((b) => b.label).sort() });
  }
  const STEP = { U: [-1, 0], D: [1, 0], L: [0, -1], R: [0, 1] };
  const BACK = { U: 'D', D: 'U', L: 'R', R: 'L' };
  const ARMS = { '│': 'UD', '┆': 'UD', '─': 'LR', '┄': 'LR', '┌': 'DR', '┐': 'DL', '└': 'UR', '┘': 'UL', '├': 'UDR', '┤': 'UDL', '┬': 'DLR', '┴': 'ULR', '┼': 'UDLR' };
  const TIP = { '▲': 'U', '▼': 'D', '◄': 'L', '►': 'R' };
  const ports = [];
  boxes.forEach((b, i) => {
    for (let x = b.left + 1; x < b.right; x++) {
      if (at(b.top, x) === '┴') ports.push({ box: i, y: b.top, x, out: 'U' });
      if (at(b.bottom, x) === '┬') ports.push({ box: i, y: b.bottom, x, out: 'D' });
    }
    for (let y = b.top + 1; y < b.bottom; y++) {
      if (at(y, b.left) === '┤') ports.push({ box: i, y, x: b.left, out: 'L' });
      if (at(y, b.right) === '├') ports.push({ box: i, y, x: b.right, out: 'R' });
    }
  });
  const portAt = new Map(ports.map((p, k) => [`${p.y},${p.x}`, k]));
  const seen = new Set();
  const edges = [];
  for (let k = 0; k < ports.length; k++) {
    if (seen.has(k)) continue;
    const reached = [k];
    seen.add(k);
    const stack = [[ports[k].y, ports[k].x, ports[k].out]];
    const visited = new Set();
    while (stack.length) {
      let [y, x, dir] = stack.pop();
      y += STEP[dir][0]; x += STEP[dir][1];
      if (visited.has(`${y},${x},${dir}`)) continue;
      visited.add(`${y},${x},${dir}`);
      const ch = at(y, x);
      const p = portAt.get(`${y},${x}`);
      if (p !== undefined) {
        assert.equal(ports[p].out, BACK[dir], `a wire enters the port at ${y},${x} from its side`);
        if (!seen.has(p)) { seen.add(p); reached.push(p); }
        continue;
      }
      assert.ok(!owner.has(`${y},${x}`), `a wire runs into a box's border at ${y},${x}`);
      if ('╪╫'.includes(ch) || TIP[ch]) {
        assert.ok(!TIP[ch] || TIP[ch] === dir || TIP[ch] === BACK[dir], `an arrowhead across the wire at ${y},${x}`);
        stack.push([y, x, dir]);
        continue;
      }
      if (!ARMS[ch] && (dir === 'L' || dir === 'R') && ch !== ' ') {
        // An LR edge label is written on its line: the line goes on after it.
        while (!ARMS[at(y, x)] && !TIP[at(y, x)] && at(y, x) !== ' ') x += STEP[dir][1];
        stack.push([y, x - STEP[dir][1], dir]);
        continue;
      }
      assert.ok(ARMS[ch]?.includes(BACK[dir]), `a wire stops at ${y},${x} (${JSON.stringify(ch)}) going ${dir}`);
      for (const d of ARMS[ch]) if (d !== BACK[dir]) stack.push([y, x, d]);
    }
    const ends = reached.map((p) => {
      const q = ports[p];
      return { box: q.box, out: q.out, tip: TIP[at(q.y + STEP[q.out][0], q.x + STEP[q.out][1])] === BACK[q.out] };
    });
    assert.ok(ends.length > 1, `a wire from ${boxes[ends[0].box].label} reaches another box`);
    if (ends.length === 2) { edges.push(ends); continue; }
    const hub = ends.filter((e) => ends.filter((f) => f.out === e.out).length === 1);
    assert.equal(hub.length, 1, 'a tree has one port on its own side');
    for (const e of ends) if (e !== hub[0]) edges.push([hub[0], e]);
  }
  const key = (e) => `${boxes[e.box].label}${e.tip ? '<' : ''}`;
  return { boxes, frames, edges: edges.map(([a, b]) => [key(a), key(b)].sort().join(' ~ ')).sort(), box: (label) => boxes.find((b) => b.label === label) };
}

/** The keys readDiagram gives, for edges as a source declares them: [from, to, arrow at from, arrow at to]. */
const edgeKeys = (list) => list.map(([a, b, ta = false, tb = true]) => [`${a}${ta ? '<' : ''}`, `${b}${tb ? '<' : ''}`].sort().join(' ~ ')).sort();
const drawn = (source, width) => {
  const r = mermaidLayout(source, width);
  assert.ok('rows' in r, `drawn at ${width}: ${JSON.stringify(r)}`);
  return { ...r, text: r.rows.map((spans) => spans.map((s) => s.text).join('')) };
};

// Synthetic flowcharts of the shapes agents write.
const FAN = `flowchart LR
  S[Collect the request and its inputs] --> A[Check the first source of records] & B[Check the second source of records] & C[Check the third source of records]
  A & B & C --> M[Merge the three sets of results]
  M --> R[Review the merged results by hand] --> P[Publish the final report]`;
const FAN_EDGES = [['Collect the request and its inputs', 'Check the first source of records'], ['Collect the request and its inputs', 'Check the second source of records'],
  ['Collect the request and its inputs', 'Check the third source of records'], ['Check the first source of records', 'Merge the three sets of results'],
  ['Check the second source of records', 'Merge the three sets of results'], ['Check the third source of records', 'Merge the three sets of results'],
  ['Merge the three sets of results', 'Review the merged results by hand'], ['Review the merged results by hand', 'Publish the final report']];
const LONG = 'Read the configuration file from the working directory and check every key it names against the schema';
const WRAP = `flowchart TD\n  A[${LONG}] --> B[Done]`;
const CYCLE = 'flowchart TD\n  A[Plan] --> B[Build] --> C[Test]\n  C -->|fails| A\n  C --> D[Ship]';
const SPAN = 'flowchart TD\n  A[Start] --> B[Fetch the page] --> C[Parse the page] --> D[Store]\n  A --> D';
const BIDI = 'flowchart LR\n  A[Client] <--> B[Server]\n  B <-.-> C[Cache]\n  C -.- D[Disk]';
const SUB = `flowchart TD
  U[User] --> W
  subgraph web [Web tier]
    W[Web app] --> K[Client kit]
  end
  subgraph svc [Service tier]
    P[API] --> Q[(Orders)]
  end
  K --> P
  U --> P`;
const SHAPES = 'flowchart TD\n  A(Round) --> B((Circle)) --> C{{Hexagon}} --> D[(Database)] --> E[/Lean right/]\n  E --> F[\\Lean left\\] --> G>Flag] --> H{Decision} --> I([Stadium]) --> J[Plain]';

test('docs render: Mermaid flowcharts are laid out in ranks, edge labels on their edges, in every direction', () => {
  const source = (d) => `flowchart ${d}; A[Source] -->|"one<br/>two"| B[Target]; A -. retry<br />later .-> C[Other]; C -->|x<br>y| A`;
  const plain = (d, w = 100) => mermaidRows(source(d), w, 'none');
  assert.equal(['TD', 'LR'].map((d) => `${d}\n${plain(d).join('\n')}`).join('\n\n'), FIXTURE_DIAGRAMS);
  const want = edgeKeys([['Source', 'Target'], ['Source', 'Other'], ['Other', 'Source']]);
  for (const d of ['TD', 'TB', 'BT', 'LR', 'RL']) {
    const rows = plain(d);
    assert.deepEqual(readDiagram(rows).edges, want, d);
    const w = Math.max(...rows.map(displayWidth));
    assert.deepEqual(plain(d, w), rows, `${d} fits its own width`);
  }
  // BT and RL are TD and LR mirrored: the source last.
  const at = (d) => readDiagram(plain(d)).box('Source');
  assert.ok(at('BT').top > readDiagram(plain('BT')).box('Target').bottom, 'BT: the source below its targets');
  assert.ok(at('RL').left > readDiagram(plain('RL')).box('Other').right, 'RL: the source right of its targets');
  assert.ok(at('TD').bottom < readDiagram(plain('TD')).box('Target').top && at('LR').right < readDiagram(plain('LR')).box('Other').left);
  // Edge labels sit on their edge, beside the line in TD and on it in LR.
  assert.match(plain('TD').join('\n'), /│one +┆retry +│x\n +│two +┆later +│y/);
  assert.match(plain('LR').join('\n'), /─one─+►┤ Target/);
});

test('docs render: Mermaid fan-out and fan-in left to right is drawn top-down, with a note, when it does not fit across', () => {
  for (const width of [79, 99]) {
    const r = drawn(FAN, width);
    assert.equal(r.topDown, true, `${width}: top-down`);
    const d = readDiagram(r.text);
    assert.deepEqual(d.edges, edgeKeys(FAN_EDGES));
    const checks = ['first', 'second', 'third'].map((n) => d.box(`Check the ${n} source of records`));
    // One rank side by side, between the source above and the merge below.
    assert.equal(new Set(checks.map((b) => b.top)).size, 1, 'the three checks share a rank');
    assert.ok(checks[0].right < checks[1].left && checks[1].right < checks[2].left, 'side by side, in order');
    assert.ok(d.box('Collect the request and its inputs').bottom < checks[0].top && checks[0].bottom < d.box('Merge the three sets of results').top);
  }
  // Wide enough, it stays left to right: the checks in one column.
  const wide = drawn(FAN, 199);
  assert.equal(wide.topDown, false);
  const d = readDiagram(wide.text);
  assert.deepEqual(d.edges, edgeKeys(FAN_EDGES));
  assert.equal(new Set(['first', 'second', 'third'].map((n) => d.box(`Check the ${n} source of records`).left)).size, 1, 'one column');
  assert.ok(d.box('Collect the request and its inputs').right < d.box('Check the first source of records').left);
  // In the pane: the note, dim, on the block's first row, and every line of the block leads to it.
  const doc = ['Intro', '```mermaid', ...FAN.split('\n'), '```', 'After'].join('\n');
  const pane = tui.renderDoc(doc, 80, { markdown: true, depth: '256' });
  const note = pane.rows.slice(2, pane.rows.findIndex((l) => /[┌╭]/.test(l))).map(stripSgr);
  assert.equal(note.join(' '), 'This Mermaid diagram is drawn top to bottom because it does not fit the pane’s width from left to right.');
  assert.ok(pane.rows.slice(2, 2 + note.length).every((l) => l.startsWith('\x1b[2m')), 'dim');
  assert.deepEqual(pane.src.slice(1, 7), [2, 2, 2, 2, 2, 2]);
  assert.equal(tui.renderDoc(doc, 200, { markdown: true, depth: 'none' }).rows.filter((l) => l.includes('top to bottom')).length, 0, 'no note when it fits');
});

test('docs render: Mermaid labels wrap inside their box at word boundaries, to a width chosen from the pane\'s, never cut', () => {
  const boxAt = (width) => readDiagram(drawn(WRAP, width).text).box(LONG);
  const [narrow, wide] = [boxAt(59), boxAt(119)];
  for (const b of [narrow, wide]) {
    assert.ok(b, 'the whole label is in the box, word for word');
    assert.ok(b.bottom - b.top > 3, 'on several lines');
  }
  assert.ok(wide.right - wide.left > narrow.right - narrow.left, 'a wider pane, a wider box');
  assert.ok(narrow.right - narrow.left + 1 <= 59, 'the box fits the pane');
  assert.ok(!drawn(WRAP, 59).text.join('').includes('…'));
  // A word wider than the box breaks between its characters and stays whole.
  const word = 'x'.repeat(40);
  const d = readDiagram(drawn(`flowchart TD\n  A[${word}] --> B[Done]`, 30).text);
  assert.equal(d.boxes.find((b) => b.label.replace(/ /g, '') === word)?.label.replace(/ /g, ''), word);
});

test('docs render: Mermaid cycles, edges over several ranks, two-way arrows and self-loops reach the right boxes', () => {
  // A cycle: ranks in order, the edge back drawn with its arrow into the box it names.
  const c = readDiagram(drawn(CYCLE, 79).text);
  assert.deepEqual(c.edges, edgeKeys([['Plan', 'Build'], ['Build', 'Test'], ['Test', 'Plan'], ['Test', 'Ship']]));
  const order = ['Plan', 'Build', 'Test'].map((l) => c.box(l));
  assert.ok(order[0].bottom < order[1].top && order[1].bottom < order[2].top, 'Plan, Build, Test top to bottom');
  assert.ok(drawn(CYCLE, 79).text.some((r) => r.includes('fails')));
  // An edge over two ranks runs in a channel beside them, outside their boxes.
  const s = drawn(SPAN, 79);
  const d = readDiagram(s.text);
  assert.deepEqual(d.edges, edgeKeys([['Start', 'Fetch the page'], ['Fetch the page', 'Parse the page'], ['Parse the page', 'Store'], ['Start', 'Store']]));
  const [fetch, parse] = [d.box('Fetch the page'), d.box('Parse the page')];
  const channel = [...s.text[fetch.top + 1]].findIndex((ch, x) => ch === '│' && (x < fetch.left || x > fetch.right)
    && s.text.slice(fetch.top, parse.bottom + 1).every((row) => row[x] === '│'));
  assert.ok(channel >= 0 && (channel < parse.left || channel > parse.right), 'one straight channel beside both ranks');
  // Two-way arrows, solid and dashed, and a dashed line without arrowheads.
  const b = drawn(BIDI, 79);
  assert.deepEqual(readDiagram(b.text).edges, edgeKeys([['Client', 'Server', true, true], ['Server', 'Cache', true, true], ['Cache', 'Disk', false, false]]));
  assert.ok(b.text.join('').includes('┄'));
  // Edges from two boxes to the same two boxes cross without joining, in both directions.
  for (const dir of ['TD', 'LR']) {
    const x = drawn(`flowchart ${dir}\n  A[Alpha] & B[Beta] --> X[Xray] & Y[Yankee]`, 79);
    assert.deepEqual(readDiagram(x.text).edges, edgeKeys([['Alpha', 'Xray'], ['Alpha', 'Yankee'], ['Beta', 'Xray'], ['Beta', 'Yankee']]), dir);
    assert.ok(x.text.join('').includes('╪'), `${dir}: a crossing`);
  }
  // A self-loop on the box's side, with its label.
  const loop = drawn('flowchart TD\n  A[Retry step] -->|again| A\n  A --> B[Done]', 79);
  assert.deepEqual(readDiagram(loop.text).edges, edgeKeys([['Retry step', 'Retry step'], ['Retry step', 'Done']]));
  assert.match(loop.text.join('\n'), /├─┐ again\n.*├◄┘/);
});

test('docs render: a Mermaid subgraph is a titled frame around its nodes, in both directions', () => {
  for (const [dir, width] of [['TD', 79], ['LR', 119], ['BT', 79], ['RL', 119]]) {
    const r = drawn(SUB.replace('flowchart TD', `flowchart ${dir}`), width);
    assert.equal(r.topDown, false, dir);
    const d = readDiagram(r.text);
    assert.deepEqual(d.frames.map((f) => [f.title, f.members]).sort(), [['Service tier', ['API', 'Orders']], ['Web tier', ['Client kit', 'Web app']]], dir);
    const [f, g] = d.frames;
    assert.ok(f.right < g.left || g.right < f.left || f.bottom < g.top || g.bottom < f.top, `${dir}: the frames do not overlap`);
    assert.deepEqual(d.edges, edgeKeys([['User', 'Web app'], ['Web app', 'Client kit'], ['API', 'Orders'], ['Client kit', 'API'], ['User', 'API']]), dir);
    assert.ok(r.text.join('').match(/[╪╫]/), `${dir}: edges cross the frames`);
  }
  // A subgraph over three ranks, its members pulled apart by edges from outside: one frame, one column.
  const band = 'flowchart TD\n  O[Outside wide node here] --> B\n  subgraph g [Group]\n    A[One] --> B[Two] --> C[Three]\n  end\n  P[Other] --> C';
  for (const width of [59, 79, 119]) {
    const d = readDiagram(drawn(band, width).text);
    assert.deepEqual(d.frames.map((f) => [f.title, f.members]), [['Group', ['One', 'Three', 'Two']]], `${width}`);
    assert.deepEqual(d.edges, edgeKeys([['Outside wide node here', 'Two'], ['One', 'Two'], ['Two', 'Three'], ['Other', 'Three']]), `${width}`);
  }
  // Nested subgraphs and edges to a subgraph are not drawn.
  assert.equal(renderMermaid('flowchart TD\nsubgraph one\nsubgraph two\nA-->B\nend\nend', 200), null);
  assert.equal(renderMermaid('flowchart TD\nsubgraph one\nA-->B\nend\nC-->one', 200), null);
});

test('docs render: each Mermaid node shape is a box with its own corners or mark; styling lines are ignored', () => {
  const d = readDiagram(drawn(SHAPES, 79).text);
  const shape = (label) => { const b = d.box(label); return b.corners + b.mark + (b.cylinder ? '=' : ''); };
  assert.deepEqual(Object.fromEntries(['Round', 'Circle', 'Hexagon', 'Database', 'Lean right', 'Lean left', 'Flag', 'Decision', 'Stadium', 'Plain'].map((l) => [l, shape(l)])), {
    Round: '╭╮╰╯', Circle: '╭╮╰╯○', Hexagon: '╱╲╲╱', Database: '╭╮╰╯=', 'Lean right': '╱╱╱╱', 'Lean left': '╲╲╲╲', Flag: '╲┐╱┘', Decision: '┌┐└┘◇', Stadium: '╭╮╰╯', Plain: '┌┐└┘',
  });
  assert.equal(d.edges.length, 9);
  const styled = `${SHAPES}\n  classDef hot fill:#f96\n  class A,B hot\n  style C stroke:#333\n  linkStyle 0 stroke:#f00\n  click D callback "Tip"\n  J:::hot --> K[Last]`;
  const plain = drawn(`${SHAPES}\n  J --> K[Last]`, 79).text;
  assert.deepEqual(drawn(styled, 79).text, plain, 'styling changes nothing');
  assert.ok(mermaidRows('graph LR\nA-->B', 100, 'truecolor').some((r) => r.includes('\x1b[38;2;217;164;65m')), 'edges tinted, in OAK\'s amber');
  // Outside the subset: no diagram.
  for (const s of ['pie\n"One": 1', 'flowchart TD\nA[[sub]]-->B', 'flowchart TD\nA(((double)))-->B', 'flowchart TD\nA[/trap\\]-->B', 'flowchart TD\nA==>B',
    'flowchart XY\nA-->B', 'flowchart TD\nA["#quot;"]-->B', 'flowchart TD\nA--oB', `flowchart TD\n${Array.from({ length: 64 }, (_, i) => `N${i}-->N${i + 1}`).join('\n')}`]) {
    assert.equal(renderMermaid(s, 200), null, s);
  }
});

test('docs render: a Mermaid diagram never takes the pane\'s last column, at any width, with colour or without', () => {
  const sources = [FAN, WRAP, CYCLE, SPAN, BIDI, SUB, SHAPES, FAN.replace('LR', 'RL'), SUB.replace('TD', 'LR')];
  const tint = `\x1b[${require('../dist/glyphs').hueParams('pending', '256')}m`;
  for (const source of sources) {
    for (const width of [30, 45, 60, 80, 100, 120, 160, 200]) {
      const md = `\`\`\`mermaid\n${source}\n\`\`\``;
      const plain = tui.renderDoc(md, width, { markdown: true, depth: 'none' });
      const colour = tui.renderDoc(md, width, { markdown: true, depth: '256' });
      if (/^This Mermaid diagram (uses|does not|exceeds)/.test(plain.rows[0])) continue;
      assert.deepEqual(colour.rows.map(stripSgr), plain.rows, `${width}: the same text in colour`);
      const first = plain.rows.findIndex((l) => /[┌╭╱╲╔]/.test(l));
      assert.ok(first === 0 || /top to bottom/.test(plain.rows.slice(0, first).join(' ')), `${width}: only the note before the diagram`);
      for (const row of plain.rows.slice(first)) assert.ok(displayWidth(row) <= width - 1, `${width}: the last column stays empty: ${JSON.stringify(row)}`);
      assert.ok(!plain.rows.some((r) => r.includes('\x1b')), 'no colour at none');
      if (width >= 100) assert.ok(colour.rows.some((r) => r.includes(tint)), `${width}: edges tinted at 256`);
    }
  }
  // Drawn at these widths (top-down where it does not fit across), refused only where nothing fits.
  assert.equal(mermaidLayout(FAN, 29).failure, 'wide');
  assert.ok('rows' in mermaidLayout(FAN, 44));
});

test('docs render: a mermaid block in markdown becomes the diagram; any other says why and stays a code block', () => {
  const doc = ['Intro', '```mermaid', 'flowchart LR', '  A[One] --> B[Two]', '```', 'After', '```mermaid', 'sequenceDiagram', 'A->>+B: hi', '```', 'End'].join('\n');
  const r = tui.renderDoc(doc, 80, { markdown: true, depth: 'none' });
  const rows = r.rows.map(stripSgr);
  assert.equal(rows[0], 'Intro');
  assert.equal(rows[1], '', 'a blank row before the block, as before any code block');
  assert.equal(rows.slice(2, 5).join('\n'), '┌─────┐  ┌─────┐\n│ One ├─►┤ Two │\n└─────┘  └─────┘');
  assert.ok(!rows.slice(0, r.src[5]).some((l) => l.includes('```')), 'the fences are not drawn');
  assert.deepEqual(r.src.slice(1, 5), [2, 2, 2, 2], 'the block\'s lines all point at the diagram');
  assert.equal(rows[r.src[5]], 'After');
  // Codex's notice, then the code block; without colour its fences stay.
  assert.equal(rows[r.src[6]], 'This Mermaid diagram uses features the pane does not draw.');
  assert.deepEqual(rows.slice(r.src[6] + 1, r.src[9] + 1), ['```mermaid', 'sequenceDiagram', 'A->>+B: hi', '```']);
  assert.equal(rows.at(-1), 'End');
  assert.equal(r.src.length, doc.split('\n').length);
  // Too wide for the pane across: drawn top-down under the note.
  const narrow = tui.renderDoc(doc, 12, { markdown: true, depth: 'none' }).rows.map(stripSgr);
  assert.equal(narrow.slice(2, narrow.indexOf('┌─────┐')).join(' '), 'This Mermaid diagram is drawn top to bottom because it does not fit the pane’s width from left to right.');
  assert.deepEqual(narrow.slice(narrow.indexOf('┌─────┐'), narrow.indexOf('┌─────┐') + 7), ['┌─────┐', '│ One │', '└──┬──┘', '   ▼', '┌──┴──┐', '│ Two │', '└─────┘']);
  // Too wide top-down as well: the notice says so, then the code block.
  const wide = tui.renderDoc(['```mermaid', 'flowchart TD', '  A --> B1[Supercalifragilistic] & B2[Supercalifragilistic] & B3[Supercalifragilistic]', '```'].join('\n'), 40, { markdown: true, depth: 'none' }).rows;
  assert.equal(wide.slice(0, wide.indexOf('```mermaid')).join(' '), 'This Mermaid diagram does not fit the pane’s width.');
  // An unclosed block is a code block to the end, without a notice (Codex's rule).
  assert.deepEqual(tui.renderDoc('```mermaid\nflowchart TD\nA-->B', 80, { markdown: true, depth: 'none' }).rows, ['```mermaid', 'flowchart TD', 'A-->B']);
});

// --- Bounded Mermaid families (synthetic fixtures) --------------------------------------------------------------------

const FAMILIES = require('./fixtures/mermaid-families.json');
test('docs render: Mermaid families exact renders at wide and wrapped widths, with semantic colour', () => {
  for (const [family, { source, renders }] of Object.entries(FAMILIES)) for (const [columns, expected] of Object.entries(renders)) {
    const w = Number(columns);
    assert.deepEqual(mermaidRows(source, w, 'none'), expected, `${family} at ${w}`);
    assert.deepEqual(mermaidRows(source, w, 'truecolor').map(stripSgr), expected);
    assert.ok(mermaidRows(source, w, 'truecolor').some((r) => r.includes('\x1b[38;2;217;164;65m')));
    assert.ok(!expected.join('').includes('…'));
    assert.deepEqual(tui.renderDoc(`\`\`\`mermaid\n${source}\n\`\`\``, w + 1, { markdown: true, depth: 'none' }).rows, expected);
  }
});

/** A display-cell grid, including the continuation cell of a CJK character. */
const familyGrid = (rows) => rows.map((row) => [...row].flatMap((ch) => [ch, ...Array(displayWidth(ch) - 1).fill('')]));
function familyBoxes(rows) {
  // A wide character's continuation is not a glyph (in particular, ''.includes('') must not identify a corner).
  const grid = familyGrid(rows), at = (x, y) => grid[y]?.[x] || ' ', boxes = [];
  for (let y = 0; y < grid.length; y++) for (let x = 0; x < grid[y].length; x++) {
    if (at(x, y) !== '┌') continue;
    let right = x + 1;
    while (at(right, y) === '─') right++;
    if (at(right, y) !== '┐') continue;
    let bottom = y + 1;
    while ('│├'.includes(at(x, bottom))) bottom++;
    if (at(x, bottom) !== '└' || at(right, bottom) !== '┘') continue;
    const lines = grid.slice(y + 1, bottom).map((r) => r.slice(x + 1, right).join('').trim()).filter(Boolean);
    boxes.push({ left: x, right, top: y, bottom, lines });
  }
  return { grid, at, boxes };
}

/** Read messages from glyphs alone: senders have a tee, recipients a tip, crossed lifelines a cross.
 * Self-messages must return on the next row to that same lifeline. The label is above its message. */
function readSequence(rows) {
  const { at, boxes } = familyBoxes(rows);
  const people = boxes.filter((b) => b.top === 0), centers = people.map((b) => Math.floor((b.left + b.right + 1) / 2));
  const events = [];
  for (let y = people[0].bottom + 1; y < rows.length; y++) for (let from = 0; from < centers.length; from++) {
    const a = centers[from], tee = at(a, y);
    if (!'├┤'.includes(tee)) continue;
    const self = at(a + 4, y) === '┐';
    const step = tee === '├' ? 1 : -1;
    let b = a + step;
    if (self) {
      assert.equal(at(a + 4, y + 1), '┘');
      for (let x = a + 1; x < a + 4; x++) assert.equal(at(x, y + 1), at(x, y));
      b = a;
    } else {
      while (b >= 0 && b < rows[y].length && !centers.includes(b)) b += step;
      while (at(b, y) === '┼') {
        b += step;
        while (b >= 0 && b < rows[y].length && !centers.includes(b)) b += step;
      }
      assert.ok(centers.includes(b), `recipient missing: ${rows[y]}`);
      for (let x = Math.min(a, b) + 1; x < Math.max(a, b); x++) {
        assert.ok(centers.includes(x) ? at(x, y) === '┼' : '─┄'.includes(at(x, y)), `broken message: ${rows[y]}`);
      }
    }
    const tip = at(b, y + (self ? 1 : 0));
    assert.ok('▶◀x─┄'.includes(tip), `bad recipient: ${rows[y]}`);
    const text = rows[y - 1].match(/m\d+/)?.[0];
    assert.ok(text, `message lost its label: ${rows[y - 1]}`);
    events.push({ from, to: centers.indexOf(b), tip, dashed: at(a + (self ? 1 : step), y) === '┄', text });
    if (self) y++;
  }
  return events;
}

test('docs render: Mermaid sequence reader recovers every sender, recipient, message order, crossing and arrow style', () => {
  const source = ['sequenceDiagram', 'participant A', 'participant B', 'participant C'], expected = [];
  for (const [op, tip, dashed] of [['->>', '▶', false], ['-->>', '▶', true], ['->', '─', false], ['-->', '┄', true], ['-x', 'x', false], ['--x', 'x', true]]) {
    for (let from = 0; from < 3; from++) for (let to = 0; to < 3; to++) {
      const text = `m${expected.length}`;
      source.push(`${'ABC'[from]}${op}${'ABC'[to]}: ${text}`);
      expected.push({ from, to, tip: tip === '▶' && from >= to ? '◀' : tip, dashed, text });
    }
  }
  for (const w of [32, 120]) assert.deepEqual(readSequence(drawn(source.join('\n'), w).text), expected);
});

test('docs render: Mermaid sequence frames, branches, aliases, actor labels, notes and wrapped Unicode stay complete', () => {
  const source = `sequenceDiagram
actor A as Reader
participant B as 服务
opt outer
loop retry
critical transaction
alt yes
A->>B: m0
Note over B,A: saved
else no
B-->>A: m1
end
end
end
end
break finished
B->>B: m2
end`;
  for (const w of [46, 120]) {
    const rows = drawn(source, w).text, { at, boxes } = familyBoxes(rows);
    assert.deepEqual(readSequence(rows).map(({ from, to, text }) => [from, to, text]), [[0, 1, 'm0'], [1, 0, 'm1'], [1, 1, 'm2']]);
    const words = rows.join('\n').replace(/[│┌┐└┘├┤─┄]/g, ' ').replace(/\s+/g, ' ');
    for (const text of ['opt outer', 'loop retry', 'critical transaction', 'alt yes', 'else no', 'break finished', 'Note: saved']) assert.ok(words.includes(text), text);
    const people = boxes.filter((b) => !b.top), centers = people.map((b) => Math.floor((b.left + b.right + 1) / 2));
    assert.deepEqual(people.map((b) => b.lines.join(' ')), ['Reader (actor)', '服务']);
    const note = boxes.find((b) => b.lines.join(' ') === 'Note: saved');
    assert.equal(note.left, centers[0]); assert.ok(note.right >= centers[1]);
    const altRow = rows.findIndex((r) => r.includes('alt yes')) - 1;
    assert.equal(at(6, altRow), '┌', 'fourth frame is nested, not flattened');
    const elseRow = rows.findIndex((r) => r.includes('else no')) - 1;
    assert.equal(at(6, elseRow), '├', 'branch belongs to the same frame');
  }
  const long = '请求记录准备返回结果', text = `sequenceDiagram\nA->>B: ${long}\nparticipant A as 客户\nparticipant B as 服务`;
  const small = drawn(text, 16);
  assert.ok(small.text.every((r) => displayWidth(r) <= 16));
  assert.ok(small.rows.flat().filter((s) => s.role === 'text').map((s) => s.text).join('').includes(long), 'wide characters wrap without loss');
  for (const src of ['sequenceDiagram; A->>B: say "hello; B->>A: world"', 'sequenceDiagram; A->>B:::literal']) {
    assert.deepEqual(drawn(src, 100).rows, drawn(src.replaceAll(';', '\n'), 100).rows, 'sequence quotes remain literal');
  }
});

/** Recover every graph relationship by following its corners and lane. Labels can cover the straight
 * gutter; a crossing must continue straight. Transpose geometry for horizontal diagrams, not labels. */
function readRelations(rows, horizontal = false) {
  const { at, boxes } = familyBoxes(rows), ports = [], edges = [];
  const trans = (ch) => ({ '─': '│', '│': '─', '┄': '┆', '┆': '┄', '┐': '└', '└': '┐', '┬': '├', '▲': '◄', '△': '◁' }[ch] ?? ch);
  const get = (x, y) => horizontal ? trans(at(y, x)) : at(x, y);
  boxes.forEach((b) => {
    const cross = horizontal ? b.bottom : b.right, start = horizontal ? b.left : b.top, end = horizontal ? b.right : b.bottom;
    for (let along = start + 1; along < end; along++) if (get(cross, along) === '├') ports.push({ cross, along, name: b.lines[0], tip: get(cross + 1, along) });
  });
  const seen = new Set();
  for (const p of ports) {
    if (seen.has(p)) continue;
    let lane = p.cross + 1;
    while (!'┐┘'.includes(get(lane, p.along)) && lane < Math.max(...rows.map(displayWidth), rows.length)) lane++;
    const turn = get(lane, p.along);
    assert.ok('┐┘'.includes(turn), 'every port reaches a lane');
    const step = turn === '┐' ? 1 : -1;
    let y = p.along + step;
    while ('│┆╪'.includes(get(lane, y))) y += step;
    assert.equal(get(lane, y), step === 1 ? '┘' : '┐', 'a lane must reach its other corner');
    const q = ports.find((q) => q.along === y);
    assert.ok(q && q !== p && !seen.has(q), 'lane has exactly two independent endpoints');
    assert.equal(p.cross, q.cross);
    seen.add(p); seen.add(q);
    const dashed = Array.from({ length: Math.abs(p.along - y) - 1 }, (_, j) => get(lane, Math.min(p.along, y) + 1 + j)).includes('┆');
    edges.push({ ends: [[p.name, p.tip], [q.name, q.tip]].sort().map((p) => p.join(':')).join(' ~ '), dashed });
  }
  assert.equal(seen.size, ports.length);
  return { boxes, edges: edges.sort((a, b) => a.ends.localeCompare(b.ends)) };
}

test('docs render: Mermaid state relationship reader recovers all three-node graphs in every direction', () => {
  for (const dir of ['TD', 'BT', 'LR', 'RL']) for (let mask = 0; mask < 512; mask++) {
    const source = [`stateDiagram-v2`, `direction ${dir}`, 'A', 'B', 'C'], expected = [];
    for (let bit = 0; bit < 9; bit++) if (mask & (1 << bit)) {
      const a = 'ABC'[Math.floor(bit / 3)], b = 'ABC'[bit % 3];
      source.push(`${a} --> ${b}`);
      expected.push({ ends: [[a, '─'], [b, '◄']].sort().map((p) => p.join(':')).join(' ~ '), dashed: false });
    }
    const { boxes, edges } = readRelations(drawn(source.join('\n'), 240).text, dir === 'LR' || dir === 'RL');
    assert.deepEqual(boxes.map((b) => b.lines[0]), dir === 'BT' || dir === 'RL' ? ['C', 'B', 'A'] : ['A', 'B', 'C']);
    assert.deepEqual(edges, expected.sort((a, b) => a.ends.localeCompare(b.ends)), `${dir} graph ${mask}`);
  }
});

test('docs render: Mermaid state initial/final identity and descriptions survive later aliases and wrapping', () => {
  const source = 'stateDiagram-v2\n[*] --> S\nS --> T: next\nT --> S: retry\nS: Ready\nstate "Waiting for input" as S\nS: Last description\nT --> [*]';
  for (const w of [38, 100]) {
    const r = readRelations(drawn(source, w).text);
    assert.deepEqual(r.boxes.map((b) => b.lines[0]), ['● initial', 'Ready', 'T', '◎ final']);
    assert.deepEqual(r.boxes[1].lines.filter((s) => !/^─+$/.test(s)).join(' '), 'Ready Waiting for input Last description');
    assert.deepEqual(r.edges.map((e) => e.ends).sort(), ['Ready:◄ ~ T:─', 'Ready:◄ ~ ● initial:─', 'Ready:─ ~ T:◄', 'T:─ ~ ◎ final:◄'].sort());
  }
  assert.deepEqual(drawn(source.replace('stateDiagram-v2', 'stateDiagram'), 100).rows, drawn(source, 100).rows);
});

test('docs render: Mermaid class relationship kinds, cardinalities and members belong to the right endpoint', () => {
  const operators = [['<|--', '◁', '─'], ['*--', '◆', '─'], ['o--', '◇', '─'], ['-->', '─', '◄'], ['--', '─', '─'], ['..>', '─', '◄'], ['..|>', '─', '◁'], ['..', '─', '─'], ['<--', '◄', '─'], ['--*', '─', '◆'], ['--o', '─', '◇'], ['--|>', '─', '◁']];
  for (const dir of ['TD', 'BT', 'LR', 'RL']) for (const [op, a, b] of operators) {
    const source = `classDiagram\ndirection ${dir}\nA "one" ${op} "many" B : uses`;
    const rows = drawn(source, 160).text, r = readRelations(rows, dir === 'LR' || dir === 'RL');
    assert.deepEqual(r.edges, [{ ends: `A:${a} ~ B:${b}`, dashed: op.includes('..') }], source);
    if (dir === 'TD') {
      const ports = rows.filter((l) => l.includes('├'));
      assert.ok(ports[0].includes('(one) uses')); assert.ok(ports[1].includes('(many)'));
    }
  }
  const src = 'classDiagram\nclass A {\n+String a;b\n+get() Value\n}\nA : -hidden\nA ..orange : updates';
  const r = readRelations(drawn(src, 100).text);
  assert.deepEqual(r.boxes[0].lines, ['A', '─', '+String a;b', '+get() Value', '-hidden']);
  assert.equal(r.boxes[1].lines[0], 'orange', 'an identifier beginning with o is not an aggregation marker');
  assert.deepEqual(r.edges, [{ ends: 'A:─ ~ orange:─', dashed: true }]);
});

test('docs render: Mermaid ER all cardinality pairs and identifying styles preserve keys and comments', () => {
  for (const [left, a] of [['||', '1'], ['|o', '0..1'], ['}|', '1..many'], ['}o', '0..many']]) {
    for (const [right, b] of [['||', '1'], ['o|', '0..1'], ['|{', '1..many'], ['o{', '0..many']]) for (const line of ['--', '..']) {
      const source = `erDiagram\nA ${left}${line}${right} B : owns`, rows = drawn(source, 100).text;
      assert.deepEqual(readRelations(rows).edges, [{ ends: 'A:─ ~ B:─', dashed: line === '..' }]);
      const ports = rows.filter((l) => l.includes('├'));
      assert.ok(ports[0].includes(`(${a}) owns`)); assert.ok(ports[1].includes(`(${b})`));
    }
  }
  const source = 'erDiagram; A {; int id PK, FK "owner key"; string name UK; }; B; A ||--|| B: uses';
  assert.deepEqual(readRelations(drawn(source, 100).text).boxes[0].lines, ['A', '─', 'int id PK, FK — owner key', 'string name UK']);
});

test('docs render: Mermaid graph Unicode wraps by display cells with members and endpoints intact', () => {
  const sources = [
    ['stateDiagram-v2\nstate "请求记录准备返回结果" as A\nA --> B: 请求完成', '请求记录准备返回结果'],
    ['classDiagram\nclass A {\n+string 请求记录准备返回结果\n}\nA "一个" --> "多个" B: 查询', '+string请求记录准备返回结果'],
    ['erDiagram\nA {\nstring value "请求记录准备返回结果"\n}\nA ||--o{ B: 查询', 'stringvalue—请求记录准备返回结果'],
  ];
  for (const [source, content] of sources) for (const w of [28, 100]) {
    const rows = drawn(source, w).text, r = readRelations(rows);
    assert.equal(r.edges.length, 1);
    assert.ok(r.boxes[0].lines.filter((l) => !/^─+$/.test(l)).join('').replace(/\s/g, '').includes(content));
    assert.ok(rows.every((row) => displayWidth(row) <= w));
  }
});

const FAMILY_REFUSALS = [
  'sequenceDiagram; A->>B: hello; nonsense', 'sequenceDiagram; A->>B: hello; activate B',
  'sequenceDiagram; participant A as x; participant A as y', 'sequenceDiagram; alt ready; A->>B: hi',
  'sequenceDiagram; A->>B: hi; end', 'sequenceDiagram; loop retry; else no; end',
  'sequenceDiagram; alt one; else two; else three; end', 'sequenceDiagram; par tasks; A->>B: hi; end',
  'sequenceDiagram; A->>B: <br/>', 'sequenceDiagram; A->>B: \x1b[31m', 'sequenceDiagram; participant A as e\u0301',
  'sequenceDiagram; A->>B: \u200d', 'sequenceDiagram; A->>B: \ud800', 'sequenceDiagram; A->>B: ┌fake',
  'stateDiagram-v2; state Processing {; A-->B; }', 'stateDiagram-v2; A --> B: ok; garbage text',
  'stateDiagram-v2; accDescr: lifecycle; [*] --> Ready', 'stateDiagram; ACCDESCR: lifecycle; [*] --> Ready',
  'stateDiagram-v2; A:::highlight; A --> B', 'stateDiagram-v2; A --> B:::highlight',
  'stateDiagram-v2; [*]', 'stateDiagram-v2; [*]: description', 'stateDiagram-v2; note',
  'classDiagram; accTitle: model; class Item', 'classDiagram; class A {; +foo()', 'classDiagram; class A; A --? B',
  'classDiagram; A --> B; click A', 'classDiagram\nclass A {\nstring a;b }\n}',
  'erDiagram; A ||--o{ B', 'erDiagram; A ||--|| B: "owns"', 'erDiagram; A {; string value "x"junk"; }',
  'erDiagram; A ||--?? B : owns', 'erDiagram; A {; int x KEY; }', 'erDiagram; A {; int x PK "open comment; }',
  'erDiagram; A {; int x; }; A ||--|| B : uses; trailing junk', 'erDiagram; accDescr {; A model; }; ITEM',
  'erDiagram; ACCDESCR {; A model; }; ITEM', 'erDiagram; A ||--|| B:::highlight : owns',
  '%%{init: {}}%%\nclassDiagram; class A', 'sequenceDiagram; A->>B: &amp;',
  'stateDiagram-v2; A: #quot;', 'classDiagram\nclass A {\n+&amp;\n}', 'erDiagram; A {; string x "#123;"; }',
  ...['sequenceDiagram', 'stateDiagram-v2', 'classDiagram', 'erDiagram'],
  ...['stateDiagram-v2; A', 'classDiagram; class A', 'erDiagram; A'].map((s) => `${s}; direction LR; direction TD`),
];
test('docs render: Mermaid family unsupported syntax refuses the whole source, never a partial diagram', () => {
  for (const source of FAMILY_REFUSALS) assert.deepEqual(mermaidLayout(source, 200), { failure: 'unsupported' }, source);
  for (const source of FAMILY_REFUSALS.filter((s) => !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(s))) {
    const rows = tui.renderDoc(`\`\`\`mermaid\n${source}\n\`\`\``, 200, { markdown: true, depth: 'none' }).rows;
    assert.deepEqual(rows, ['This Mermaid diagram uses features the pane does not draw.', '```mermaid', ...source.split('\n'), '```']);
  }
});

test('docs render: Mermaid family limits are enforced at their boundaries and include UTF-8 source and canvas cells', () => {
  const atLimit = [
    ['sequenceDiagram; ', Array.from({ length: 8 }, (_, i) => `participant P${i}`).join('; '), 'participant Extra'],
    ['sequenceDiagram; ', Array(64).fill('A->>B: msg').join('; '), 'A->>B: more'],
    ['classDiagram; ', Array.from({ length: 16 }, (_, i) => `class N${i}`).join('; '), 'class Extra'],
    ['stateDiagram-v2; ', Array(24).fill('A --> B').join('; '), 'A --> B'],
    ['classDiagram; ', Array(24).fill('A --> B').join('; '), 'A --> B'],
    ['erDiagram; ', Array(24).fill('A ||--|| B: uses').join('; '), 'A ||--|| B: more'],
    ['stateDiagram-v2; ', Array(17).fill('S: Description').join('; '), 'S: more'],
    ['classDiagram; ', Array(16).fill('A: +field').join('; '), 'A: +more'],
  ];
  for (const [header, body, extra] of atLimit) {
    drawn(header + body, 1000);
    assert.deepEqual(mermaidLayout(header + body + '; ' + extra, 1000), { failure: 'limit' });
  }
  for (const [header, open, entry] of [['classDiagram', 'class A {', '+field'], ['erDiagram', 'A {', 'int id']]) {
    drawn([header, open, ...Array(16).fill(entry), '}'].join('\n'), 1000);
    assert.deepEqual(mermaidLayout([header, open, ...Array(17).fill(entry), '}'].join('\n'), 1000), { failure: 'limit' });
  }
  assert.deepEqual(mermaidLayout(`sequenceDiagram; ${'loop retry;'.repeat(5)} A->>B: msg; ${'end;'.repeat(5)}`, 1000), { failure: 'limit' });
  for (const prefix of ['sequenceDiagram; A->>B: ', 'stateDiagram-v2; A: ', 'classDiagram; A: ', 'erDiagram; A ||--|| B: ']) {
    drawn(prefix + '界'.repeat(20), 1000);
    assert.deepEqual(mermaidLayout(prefix + '界'.repeat(21), 1000), { failure: 'limit' });
  }
  const source = 'sequenceDiagram\nA->>B: hi\n%%' + '界'.repeat(5500);
  assert.ok(source.length < 16384 && Buffer.byteLength(source) > 16384);
  assert.deepEqual(mermaidLayout(source, 100), { failure: 'limit' });
  const huge = 'classDiagram\ndirection LR\n' + Array.from({ length: 16 }, (_, i) => `class N${i} {\n${('x'.repeat(40) + '\n').repeat(16)}}\n`).join('') + (`N0 --> N0: ${'x'.repeat(40)}\n`).repeat(24);
  assert.ok(Buffer.byteLength(huge) < 16384);
  assert.deepEqual(mermaidLayout(huge, 1000000), { failure: 'limit' }, 'no width bypasses the canvas allocation bound');
  const limited = 'sequenceDiagram; ' + 'A->>B: msg;'.repeat(65);
  assert.equal(tui.renderDoc(`\`\`\`mermaid\n${limited}\n\`\`\``, 100, { markdown: true, depth: 'none' }).rows[0], 'This Mermaid diagram exceeds the pane’s size limits.');
});

test('docs render: Mermaid family width bounds, source prefixes and indented fences never overflow or elide', () => {
  const sources = [...Object.values(FAMILIES).map((f) => f.source), 'sequenceDiagram; Note over A: memo', 'sequenceDiagram; A->>A: self', 'stateDiagram-v2; state "a;b" as A; A-->B: [ready]', 'erDiagram; A {; string value "a;b"; }'];
  for (const source of sources) {
    for (let w = 1; w <= 100; w++) {
      const r = mermaidLayout(source, w);
      if ('rows' in r) {
        const rows = r.rows.map((ls) => ls.map((s) => s.text).join(''));
        assert.ok(rows.every((s) => displayWidth(s) <= w && !s.includes('…')));
        assert.ok(rows.length * Math.max(...rows.map(displayWidth)) <= 65536);
      } else assert.equal(r.failure, 'wide');
      for (const depth of ['none', '256']) {
        const md = tui.renderDoc(`\`\`\`mermaid\n${source}\n\`\`\``, w + 1, { markdown: true, depth });
        if ('rows' in r) assert.ok(md.rows.every((s) => displayWidth(s) < w + 1), `${w}: ${source}`);
      }
    }
    for (let i = 0; i < source.length; i++) {
      const r = mermaidLayout(source.slice(0, i), 100);
      if ('rows' in r) assert.ok(r.rows.every((ss) => displayWidth(ss.map((s) => s.text).join('')) <= 100));
    }
    for (const prefix of ['> ', '  ']) {
      const text = `${prefix === '  ' ? '- diagram\n' : ''}${['```mermaid', ...source.split('\n'), '```'].map((s) => prefix + s).join('\n')}`;
      assert.ok(tui.renderDoc(text, 43, { markdown: true, depth: 'none' }).rows.every((s) => displayWidth(s) <= 43));
    }
    const unclosed = `\`\`\`mermaid\n${source}`;
    assert.deepEqual(tui.renderDoc(unclosed, 200, { markdown: true, depth: 'none' }).rows, unclosed.split('\n'));
  }
  const narrow = tui.renderDoc('```mermaid\nsequenceDiagram\nA->>B: hi\n```', 8, { markdown: true, depth: 'none' }).rows;
  assert.equal(narrow.slice(0, narrow.indexOf('```merma')).join(' '), 'This Mermaid diagram does not fit the pane’s width.');
});

test('docs render: Mermaid families are cached by document and width in both Docs hosts, without paint I/O', (t) => {
  const { createDocsController } = require('../dist/docs-controller');
  const module = require('../dist/doc-mermaid'), original = module.mermaidLayout;
  let layouts = 0;
  t.mock.method(module, 'mermaidLayout', (...args) => { layouts++; return original(...args); });
  const dir = tmp(t), file = path.join(dir, 'diagrams.md');
  fs.writeFileSync(file, Object.values(FAMILIES).map(({ source }) => `\`\`\`mermaid\n${source}\n\`\`\``).join('\n\n'));
  for (const embedded of [false, true]) {
    const c = createDocsController({ depth: 'none', embedded });
    c.resize(81, 100);
    c.state = tui.showDocsTab(c.state, { kind: 'file', title: 'diagrams.md', file });
    const before = layouts; c.prepare();
    assert.equal(layouts - before, 4);
    const snapshot = c.snapshot(), saved = new Map(['readFileSync', 'openSync', 'statSync', 'lstatSync', 'existsSync', 'readdirSync'].map((k) => [k, fs[k]]));
    assert.ok(!snapshot.doc.rows.some((s) => /This Mermaid|```/.test(s)), 'both hosts draw all four families');
    try {
      for (const k of saved.keys()) fs[k] = () => { throw Error(`unexpected ${k} while painting`); };
      for (let i = 0; i < 10; i++) {
        c.prepare();
        assert.equal(c.snapshot().doc, snapshot.doc, 'same width reuses the rendered object');
        const frame = tui.docsFrame(c.snapshot().view, 81, 100, c.snapshot().doc, 'none', embedded);
        assert.ok(frame.join('\n').includes('Client'));
      }
      assert.equal(layouts - before, 4, 'painting did not lay out again');
      c.resize(29, 100);
      assert.equal(layouts - before, 8, 'one new layout per fence at the new width');
      c.prepare(); assert.equal(layouts - before, 8);
      assert.ok(c.snapshot().doc.rows.every((s) => displayWidth(s) < 29));
    } finally { for (const [k, fn] of saved) fs[k] = fn; c.close(); }
  }
});

// --- math -------------------------------------------------------------------------------------------------------------

const md = (s, w = 80) => tui.renderDoc(s, w, { markdown: true, depth: 'none' }).rows.join('\n');

test('docs render: inline math draws Greek letters, scripts and symbols; prices and shell variables stay text (Codex\'s rule)', () => {
  assert.equal(md(String.raw`The spectrum is $\lambda_1 \leq \lambda_2$ on $\mathbb{R}^n$.`), 'The spectrum is λ₁ ≤ λ₂ on ℝⁿ.');
  assert.equal(md(String.raw`Inline \(\alpha^2 + \beta_{10}\), root $\sqrt{x^2+y^2}$, fraction $\frac{a}{b}$.`), 'Inline α² + β₁₀, root √(x²+y²), fraction ((a)/(b)).');
  for (const [source, want] of [
    [String.raw`Costs $5; $\alpha$ and $x^2$.`, 'Costs $5; α and x².'],
    [String.raw`$USD$+$\alpha$`, '$USD$+α'],
    [String.raw`$HOME then $\alpha$`, '$HOME then α'],
    [String.raw`Run echo $$ to print PID. Then $\alpha$`, 'Run echo $$ to print PID. Then α'],
    [String.raw`money: $5.00 and $10.00; shell: $HOME, ${'$'}{HOME}, $(echo x), $5 and $10`, 'money: $5.00 and $10.00; shell: $HOME, ${HOME}, $(echo x), $5 and $10'],
    [String.raw`Value: <$x$> and <\(\alpha\)>.`, 'Value: <x> and <α>.'],
    [String.raw`[x](https://example.com/$HOME) and $\alpha$`, 'x and α'],
    [String.raw`<https://example.com/$HOME> and $\alpha$`, 'https://example.com/$HOME and α'],
    // An escaped dollar opens nothing, and markdown drops the backslash (CommonMark, as Codex shows it).
    [String.raw`escaped \$\alpha$ stays`, String.raw`escaped $\alpha$ stays`],
    [String.raw`a $x $ b and $5$ and $0$`, 'a $x $ b and $5$ and 0'],
    [String.raw`$x$y and $\unknown{x}$`, String.raw`$x$y and $\unknown{x}$`],
  ]) assert.equal(md(source), want, source);
  // Code spans are not math; math is not emphasis.
  assert.equal(tui.renderDoc('`$\\alpha$` and $a_1 * b_2 * c$', 80, { markdown: true, depth: '256' }).rows[0], '\x1b[38;5;179m$\\alpha$\x1b[0m and a₁ * b₂ * c');
  assert.equal(md('# Energy $E=mc^2$'), 'Energy E=mc²');
  assert.equal(tui.renderDoc('$\\text{a_b_c}$ and $\\text{x*y*z}$ and *em*', 80, { markdown: true, depth: '256' }).rows[0], 'a_b_c and x*y*z and \x1b[3mem\x1b[0m');
  assert.deepEqual(math.inlineMath('$a$ and `$b$`', [[7, 12]]).map((s) => s.text), ['a']);
});

test('docs render: display math stacks fractions and limits, draws \\widetilde and labelled underbraces', () => {
  assert.equal(md('$$\nx=\\frac{-b\\pm\\sqrt{b^2-4ac}}{2a}\n$$'), '  -b±√(b²-4ac)\nx=────────────\n       2a');
  // \widetilde puts U+0303 on one grapheme, braced or not.
  assert.equal(md('$$\nI\'=\\frac{\\widetilde{I}}{\\rho}\n$$'), '   I\u0303\nI\'=─\n   ρ');
  assert.equal(md('$$\nI\'=\\frac{\\widetilde I}{\\rho}\n$$'), '   I\u0303\nI\'=─\n   ρ');
  assert.equal(md('$$\n3.8\\%\n$$'), '3.8%');
  assert.equal(md('$$\\frac{1}{2}\\frac{3}{4}$$'), '1 3\n─ ─\n2 4');
  assert.equal(md('\\[\n\\int_0^1 x^2\\,dx=\\frac{1}{3}\n\\]'), '1        1\n∫ x² dx= ─\n0        3');
  assert.equal(md('\\[\n\\varphi=\\underbrace{(x\\lor y\\lor z)}_{C_1}\\land\\underbrace{(\\neg x\\lor y)}_{C_2}\n\\]'), 'φ=(x∨ y∨ z)∧ (¬ x∨ y)\n  └───┬───┘  └──┬───┘\n      C₁        C₂');
  assert.equal(md('$$\\underbrace{x}_{\\text{term}}+\\underbrace{xy}_{C_3}+\\underbrace{x+y}_{C_4}$$'), ' x  + xy+ x+y\n ┬    └┘  └┬┘\nterm  C₃   C₄');
  assert.equal(md('$$\\underbrace{a+bc}_{\\text{total}}$$'), ' a+bc\n └┬─┘\ntotal');
  // Source lines map to the formula's first row.
  const r = tui.renderDoc('Before\n$$\nx=\\frac{1}{2}\n$$\nAfter', 80, { markdown: true, depth: 'none' });
  assert.deepEqual(r.src, [0, 1, 1, 1, 4]);
  assert.equal(r.rows[4], 'After');
});

test('docs render: display math Codex would not draw stays as written, and does not swallow what follows', () => {
  for (const source of ['$$\nx\n$$ trailing\n$$', '$$\n\\begin{matrix}a&b\\end{matrix}\n$$', '\\[x^2', '$$\\frac{a}{b}^2$$']) assert.equal(md(source), source, source);
  assert.equal(md('$$x$$ trailing and $\\alpha$'), '$$x$$ trailing and α');
  // A one-line display rejected by text after its closer ends there: a display on the next lines is its own.
  assert.equal(md('$$x$$ trailing\n$$\ny\n$$'), '$$x$$ trailing\ny');
  assert.ok(md(`$$\n${'x'.repeat(5000)}\n$$\n\nAfter $\\alpha$.`).endsWith('After α.'));
  // A layout must fit with four columns to spare (Codex's bound), or it is left as source; one row wraps like text.
  assert.equal(md('$$\\frac{abcdefgh}{k}$$', 12), 'abcdefgh\n────────\n   k');
  assert.equal(md('$$\\frac{abcdefghi}{k}$$', 12), '$$\\frac{abcd\nefghi}{k}$$');
  assert.equal(md('$$\\frac{aaaaaaaaaaaaaaaaaaaa}{b}$$', 12), '$$\\frac{aaaa\naaaaaaaaaaaa\naaaa}{b}$$');
  assert.equal(md('$$\\alpha+\\beta+\\gamma+\\delta$$', 6).split('\n').length, 2);
  // Up to three spaces of indentation mean nothing in markdown (Codex draws it flush too); inside a list item the
  // formula takes the item's indent; inside a fence nothing is math.
  assert.equal(md('  $$\\frac{1}{2}$$'), '1\n─\n2');
  assert.equal(md('- item\n\n  $$\\frac{1}{2}$$'), '• item\n\n  1\n  ─\n  2');
  assert.equal(stripSgr(tui.renderDoc('```\n$\\alpha$\n```', 80, { markdown: true, depth: 'none' }).rows[1]), '$\\alpha$');
  // Plain text files are never read as math or diagrams.
  assert.deepEqual(tui.renderDoc('$\\alpha$', 80, { markdown: false, depth: 'none' }).rows, ['$\\alpha$']);
});

// --- the pane, end to end: a PTY, a fake herdr socket, and the terminal's answers -------------------------------------

let pty;
try { pty = require('node-pty'); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
const { fakeHerdr } = require('../../core/test/fake-herdr');

test('docs render: the pane asks the terminal, then uploads before the frame that draws, and fits an image file again on resize', {
  skip: process.platform === 'win32' ? 'the session docs pane is Linux and macOS only' : !pty ? 'node-pty unavailable' : false, timeout: 60000,
}, async (t) => {
  const pane = (id) => ({ type: 'pane_info', pane: { pane_id: id, tab_id: 'tab-1', terminal_id: `term-${id}`, workspace_id: 'ws-1', cwd: '/', focused: false } });
  const fake = await fakeHerdr(t, { 'pane.get': ({ pane_id }) => pane(pane_id) });
  if (!fake) return;
  const dir = tmp(t);
  const file = path.join(dir, 'square.png');
  fs.writeFileSync(file, png(400, 400, 2, 8, (x, y) => QUADS[quadIndex(400, 400)(x, y)]));
  const env = { ...process.env, HOME: dir, XDG_CONFIG_HOME: path.join(dir, '.config'), XDG_STATE_HOME: path.join(dir, '.state'), HERDR_PLUGIN_STATE_DIR: path.join(dir, 'state'),
    HERDR_SOCKET_PATH: fake.socketPath, HERDR_PANE_ID: 'docs-pane', OAK_DOCS_AGENT: 'agent-pane', OAK_DOCS_FILE: file, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
  for (const name of ['NO_COLOR', 'TMUX', 'HERDR_PLUGIN_CONTEXT_JSON']) delete env[name];
  const child = pty.spawn(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, '../dist'))}).runDocsPane({})`], { cwd: dir, env, cols: 100, rows: 30, name: 'xterm-256color' });
  let out = '', exited = false;
  child.onData((d) => { out += d; });
  const closed = new Promise((resolve) => child.onExit(() => { exited = true; resolve(); }));
  t.after(async () => { if (!exited) child.kill(); await closed; });
  const until = async (ok, what) => {
    for (const deadline = Date.now() + 10000; Date.now() < deadline;) { if (ok()) return; assert.ok(!exited, `the pane exited waiting for ${what}: ${JSON.stringify(out.slice(-400))}`); await new Promise((r) => setTimeout(r, 25)); }
    assert.fail(`timed out waiting for ${what}: ${JSON.stringify(out.slice(-400))}`);
  };
  const probe = /\x1b_Gi=(\d+),s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\\x1b\[16t/;
  await until(() => probe.test(out) && out.includes('[image: square.png, 400×400]'), 'the probe and the text line');
  assert.ok(!out.includes('a=t,'), 'nothing is uploaded before the terminal answers');
  // The terminal answers: images on, cells 8×16. The upload comes before the placeholders that draw it.
  const from = out.length;
  child.write(`\x1b_Gi=${probe.exec(out)[1]};OK\x1b\\\x1b[6;16;8t`);
  await until(() => out.slice(from).includes('\u{10EEEE}'), 'the image');
  const after = out.slice(from);
  assert.ok(after.indexOf('\x1b_Ga=t,f=32,') < after.indexOf('\u{10EEEE}'));
  // 100×30: 26 body rows, one for the label, so 25 rows of 16 pixels: 400×400, its own size, in 50×25 cells.
  assert.match(after, /a=p,U=1,i=\d+,c=50,r=25,q=1/);
  // Shorter: deleted, fitted again (15 rows, 240 pixels: 30×15 cells) and sent again.
  const before = out.length;
  child.resize(100, 20);
  await until(() => /a=p,U=1,i=\d+,c=30,r=15,q=1/.test(out.slice(before)), 'the image fitted to the new height');
  assert.match(out.slice(before), /\x1b_Ga=d,d=I,i=\d+,q=2\x1b\\/);
});
