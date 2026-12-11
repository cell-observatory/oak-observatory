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
const { renderMermaid, mermaidRows } = require('../dist/doc-mermaid');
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

const CODEX_MULTILINE = `TD
┌────────┐
│ Source │
│        ├──one─────┐
│        │  two     │
│        ├─┄retry┄┄┄╪┄┐
│        │  later   │ ┆
│        ├◄─────────╪─╪─┐
└────────┘          │ ┆ │
                    │ ┆ │
                    │ ┆ │
┌────────┐          │ ┆ │
│ Target │          │ ┆ │
│        ├◄─────────┘ ┆ │
└────────┘            ┆ │
                      ┆ │
                      ┆ │
┌────────┐            ┆ │
│ Other  │            ┆ │
│        ├◄┄┄┄┄┄┄┄┄┄┄┄┘ │
│        ├──x───────────┘
│        │  y
└────────┘

LR
┌─────────────────────┐  ┌────────┐  ┌──────────────┐
│ Source              │  │ Target │  │ Other        │
└┬──────┬──────┬──────┘  └┬───────┘  └┬──────┬──────┘
 │      │      ▲          ▲           ▲      │
 │one   ┆retry │          │           ┆      │x
 │two   ┆later │          │           ┆      │y
 │      ┆      │          │           ┆      │
 │      ┆      │          │           ┆      │
 └──────╪──────╪──────────┘           ┆      │
        ┆      │                      ┆      │
        └┄┄┄┄┄┄╪┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┘      │
               │                             │
               └─────────────────────────────┘`;

test('docs render: Mermaid flowcharts draw as Codex draws them, multiline edge labels included, in all four directions', () => {
  const source = (d) => `flowchart ${d}; A[Source] -->|"one<br/>two"| B[Target]; A -. retry<br />later .-> C[Other]; C -->|x<br>y| A`;
  const plain = (d, w = 100) => mermaidRows(source(d), w, 'none');
  assert.equal(['TD', 'LR'].map((d) => `${d}\n${plain(d).join('\n')}`).join('\n\n'), CODEX_MULTILINE);
  for (const d of ['TD', 'TB', 'BT', 'LR', 'RL']) {
    const rows = plain(d);
    const w = Math.max(...rows.map(displayWidth));
    assert.deepEqual(plain(d, w), rows, `${d} fits its own width`);
    assert.equal(plain(d, w - 1), null, `${d} one column narrower`);
  }
  // BT and RL are TD and LR in reverse order.
  assert.match(plain('BT')[1], /Other/);
  assert.match(plain('RL')[1], /^│ Other/);
  // Shapes: decisions and stadiums; chains, & groups and arrowless and two-way edges.
  const shapes = mermaidRows('graph TD\nS([Start]) --> D{Ready?}\nD -- yes --> E[Done] & F[Log]\nE --- F\nF <--> S', 100, 'none').join('\n');
  assert.match(shapes, /^╭─+╮\n│ Start +│/);
  assert.match(shapes, /│ ◇ Ready\? │/);
  assert.equal(shapes.match(/yes/g).length, 2, 'one edge to each of an & group');
  assert.ok(mermaidRows('graph LR\nA-->B', 100, 'truecolor').some((r) => r.includes('\x1b[36m')), 'edges tinted');
  // Outside the subset: no diagram.
  for (const s of ['sequenceDiagram\nA->>B: hi', 'flowchart TD\nsubgraph one\nA-->B\nend', 'flowchart TD\nA((round))-->B', 'flowchart TD\nA==>B', 'flowchart TD\nA-->B\nstyle A fill:#f9f',
    'flowchart XY\nA-->B', 'flowchart TD\nA["#quot;"]-->B', `flowchart TD\n${Array.from({ length: 17 }, (_, i) => `N${i}-->N${i + 1}`).join('\n')}`]) {
    assert.equal(renderMermaid(s, 200), null, s);
  }
});

test('docs render: a mermaid block in markdown becomes the diagram; any other says why and stays a code block', () => {
  const doc = ['Intro', '```mermaid', 'flowchart LR', '  A[One] --> B[Two]', '```', 'After', '```mermaid', 'sequenceDiagram', 'A->>B: hi', '```', 'End'].join('\n');
  const r = tui.renderDoc(doc, 80, { markdown: true, depth: 'none' });
  const rows = r.rows.map(stripSgr);
  assert.equal(rows[0], 'Intro');
  assert.equal(rows[1], '', 'a blank row before the block, as before any code block');
  assert.match(rows[2], /^┌─────┐  ┌─────┐$/);
  assert.ok(!rows.slice(0, r.src[5]).some((l) => l.includes('```')), 'the fences are not drawn');
  assert.deepEqual(r.src.slice(1, 5), [2, 2, 2, 2], 'the block\'s lines all point at the diagram');
  assert.equal(rows[r.src[5]], 'After');
  // Codex's notice, then the code block; without colour its fences stay.
  assert.equal(rows[r.src[6]], 'This Mermaid diagram uses features the pane does not draw.');
  assert.deepEqual(rows.slice(r.src[6] + 1, r.src[9] + 1), ['```mermaid', 'sequenceDiagram', 'A->>B: hi', '```']);
  assert.equal(rows.at(-1), 'End');
  assert.equal(r.src.length, doc.split('\n').length);
  // Too wide for the pane: the notice says so, then the code block.
  const narrow = tui.renderDoc(doc, 12, { markdown: true, depth: 'none' }).rows.map(stripSgr);
  assert.equal(narrow.slice(2, 7).join(' '), 'This Mermaid diagram does not fit the pane’s width.');
  assert.equal(narrow[7], '```mermaid');
  // An unclosed block is a code block to the end, without a notice (Codex's rule).
  assert.deepEqual(tui.renderDoc('```mermaid\nflowchart TD\nA-->B', 80, { markdown: true, depth: 'none' }).rows, ['```mermaid', 'flowchart TD', 'A-->B']);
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
    [String.raw`[x](https://example.com/$HOME) and $\alpha$`, 'x (https://example.com/$HOME) and α'],
    [String.raw`<https://example.com/$HOME> and $\alpha$`, 'https://example.com/$HOME (https://example.com/$HOME) and α'],
    // An escaped dollar opens nothing, and markdown drops the backslash (CommonMark, as Codex shows it).
    [String.raw`escaped \$\alpha$ stays`, String.raw`escaped $\alpha$ stays`],
    [String.raw`a $x $ b and $5$ and $0$`, 'a $x $ b and $5$ and 0'],
    [String.raw`$x$y and $\unknown{x}$`, String.raw`$x$y and $\unknown{x}$`],
  ]) assert.equal(md(source), want, source);
  // Code spans are not math; math is not emphasis.
  assert.equal(tui.renderDoc('`$\\alpha$` and $a_1 * b_2 * c$', 80, { markdown: true, depth: '256' }).rows[0], '\x1b[36m$\\alpha$\x1b[0m and a₁ * b₂ * c');
  assert.equal(md('# Energy $E=mc^2$'), '# Energy E=mc²');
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
  // 100×30: 25 body rows, one for the label, so 24 rows of 16 pixels: 384×384 in 48×24 cells.
  assert.match(after, /a=p,U=1,i=\d+,c=48,r=24,q=1/);
  // Shorter: deleted, fitted again (14 rows, 224 pixels: 28×14 cells) and sent again.
  const before = out.length;
  child.resize(100, 20);
  await until(() => /a=p,U=1,i=\d+,c=28,r=14,q=1/.test(out.slice(before)), 'the image fitted to the new height');
  assert.match(out.slice(before), /\x1b_Ga=d,d=I,i=\d+,q=2\x1b\\/);
});
