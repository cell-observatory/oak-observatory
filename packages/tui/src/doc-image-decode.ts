/**
 * Image files for the docs pane's previews: what a file is and how large (from its header alone), and its pixels
 * scaled down to the size the pane will draw. PNG, JPEG and GIF (its first frame) decode here, with Node's zlib for
 * PNG's deflate; WebP decodes with libwebp built to WebAssembly (@jsquash/webp). Every decode is bounded: a file over the byte cap is
 * refused before it is read, and a decode that would hold more than the memory budget is refused (a JPEG falls back to
 * its eighth-size DC image first). Nothing is ever held at full size as RGBA: decoders hand over rows, which are
 * averaged into the smaller raster as they arrive.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { decodeJpeg, jpegHeader, JpegError } from './doc-jpeg';

/** Files larger than this are not previewed (Codex's cap). */
export const IMAGE_MAX_BYTES = 32 * 1024 * 1024;
/** The most a decode may hold. */
export const IMAGE_DECODE_BUDGET = 64 * 1024 * 1024;

export type ImageFormat = 'png' | 'jpeg' | 'gif' | 'webp';

export const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'];

export function isImagePath(file: string): boolean {
  const dot = file.lastIndexOf('.');
  return dot >= 0 && IMAGE_EXTS.includes(file.slice(dot).toLowerCase());
}

/** Rows of RGBA pixels, read in order from the top. */
export interface RowSource {
  width: number;
  height: number;
  row(y: number, out: Uint8Array): void;
}

export interface Raster { width: number; height: number; data: Uint8Array }

export interface ImageHeader {
  format: ImageFormat;
  /** As displayed: a JPEG's EXIF orientation applied. */
  width: number;
  height: number;
}

export class ImageError extends Error {}

const ascii = (d: Uint8Array, at: number, n: number): string => String.fromCharCode(...d.subarray(at, at + n));
const be32 = (d: Uint8Array, p: number): number => d[p] * 0x1000000 + ((d[p + 1] << 16) | (d[p + 2] << 8) | d[p + 3]);
const le16 = (d: Uint8Array, p: number): number => d[p] | (d[p + 1] << 8);
const le24 = (d: Uint8Array, p: number): number => d[p] | (d[p + 1] << 8) | (d[p + 2] << 16);

/** The format and size from the first bytes of a file (a JPEG may need more, up to its frame header). */
export function imageHeader(d: Uint8Array): ImageHeader | null {
  if (d.length >= 24 && d[0] === 0x89 && ascii(d, 1, 3) === 'PNG' && ascii(d, 12, 4) === 'IHDR') return { format: 'png', width: be32(d, 16), height: be32(d, 20) };
  if (d.length >= 10 && (ascii(d, 0, 6) === 'GIF87a' || ascii(d, 0, 6) === 'GIF89a')) return { format: 'gif', width: le16(d, 6), height: le16(d, 8) };
  if (d.length >= 30 && ascii(d, 0, 4) === 'RIFF' && ascii(d, 8, 4) === 'WEBP') {
    const chunk = ascii(d, 12, 4);
    if (chunk === 'VP8 ' && d[23] === 0x9d && d[24] === 0x01 && d[25] === 0x2a) return { format: 'webp', width: le16(d, 26) & 0x3fff, height: le16(d, 28) & 0x3fff };
    if (chunk === 'VP8L' && d[20] === 0x2f) {
      const b = d[21] | (d[22] << 8) | (d[23] << 16) | (d[24] << 24);
      return { format: 'webp', width: (b & 0x3fff) + 1, height: ((b >>> 14) & 0x3fff) + 1 };
    }
    if (chunk === 'VP8X') return { format: 'webp', width: le24(d, 24) + 1, height: le24(d, 27) + 1 };
    return null;
  }
  const j = jpegHeader(d);
  if (j) return { format: 'jpeg', width: j.orientation >= 5 ? j.height : j.width, height: j.orientation >= 5 ? j.width : j.height };
  return null;
}

// --- PNG ------------------------------------------------------------------------------------------------------------

function decodePng(d: Uint8Array): RowSource {
  const width = be32(d, 16), height = be32(d, 20);
  const depth = d[24], type = d[25], interlace = d[28];
  const channels = ({ 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 } as Record<number, number>)[type];
  if (!channels || ![1, 2, 4, 8, 16].includes(depth) || (type !== 0 && type !== 3 && depth < 8) || (type === 3 && depth > 8)) throw new ImageError('the PNG header is invalid');
  if (!width || !height) throw new ImageError('the image has no size');
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  for (let p = 8; p + 8 <= d.length; ) {
    const len = be32(d, p);
    const kind = ascii(d, p + 4, 4);
    const body = d.subarray(p + 8, p + 8 + len);
    if (kind === 'PLTE') palette = body;
    else if (kind === 'tRNS') trns = body;
    else if (kind === 'IDAT') idat.push(body);
    else if (kind === 'IEND') break;
    p += 12 + len;
  }
  if (type === 3 && !palette) throw new ImageError('the PNG has no palette');
  const bitsPerPixel = channels * depth;
  const bpp = Math.max(1, bitsPerPixel >> 3);
  const passes = interlace
    ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]]
    : [[0, 0, 1, 1]];
  const shapes = passes.map(([x0, y0, dx, dy]) => ({ x0, y0, dx, dy, w: Math.ceil((width - x0) / dx), h: Math.ceil((height - y0) / dy) }));
  const rowBytes = (w: number): number => Math.ceil((w * bitsPerPixel) / 8);
  const rawSize = shapes.reduce((n, s) => n + (s.w > 0 && s.h > 0 ? s.h * (1 + rowBytes(s.w)) : 0), 0);
  // An interlaced image is assembled whole; a plain one is read row by row from the inflated data.
  const held = rawSize + (interlace ? height * rowBytes(width) : 0);
  if (held > IMAGE_DECODE_BUDGET) throw new ImageError('too large to preview');
  let raw: Buffer;
  try { raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: Math.max(1, rawSize) }); }
  catch { throw new ImageError('the PNG data is corrupt'); }
  if (raw.length < rawSize) throw new ImageError('the PNG data is truncated');
  // Undo the filters in place, pass by pass.
  let at = 0;
  const passRows: { start: number; w: number; h: number }[] = [];
  for (const s of shapes) {
    if (s.w <= 0 || s.h <= 0) { passRows.push({ start: at, w: 0, h: 0 }); continue; }
    const n = rowBytes(s.w);
    passRows.push({ start: at, w: s.w, h: s.h });
    for (let y = 0; y < s.h; y++) {
      const f = raw[at];
      const row = at + 1, prev = row - (n + 1);
      for (let i = 0; i < n; i++) {
        const a = i >= bpp ? raw[row + i - bpp] : 0;
        const b = y > 0 ? raw[prev + i] : 0;
        const c = i >= bpp && y > 0 ? raw[prev + i - bpp] : 0;
        let v = raw[row + i];
        if (f === 1) v += a;
        else if (f === 2) v += b;
        else if (f === 3) v += (a + b) >> 1;
        else if (f === 4) {
          const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        } else if (f !== 0) throw new ImageError('the PNG data is corrupt');
        raw[row + i] = v;
      }
      at += n + 1;
    }
  }
  const max = (1 << depth) - 1;
  const sample = (row: Uint8Array | Buffer, off: number, x: number, ch: number): number => {
    if (depth === 8) return row[off + x * channels + ch];
    if (depth === 16) return row[off + (x * channels + ch) * 2];
    const bit = (x * channels + ch) * depth;
    return (row[off + (bit >> 3)] >> (8 - depth - (bit & 7))) & max;
  };
  const key = trns && (type === 0 || type === 2) ? Array.from({ length: type === 0 ? 1 : 3 }, (_, i) => (trns![i * 2] << 8) | trns![i * 2 + 1]) : null;
  const sample16 = (row: Uint8Array | Buffer, off: number, x: number, ch: number): number =>
    depth === 16 ? (row[off + (x * channels + ch) * 2] << 8) | row[off + (x * channels + ch) * 2 + 1] : sample(row, off, x, ch);
  const toRgba = (row: Uint8Array | Buffer, off: number, x: number, out: Uint8Array, o: number): void => {
    const scale = depth < 8 && type !== 3 ? 255 / max : 1;
    if (type === 3) {
      const i = sample(row, off, x, 0);
      out[o] = palette![i * 3] ?? 0; out[o + 1] = palette![i * 3 + 1] ?? 0; out[o + 2] = palette![i * 3 + 2] ?? 0;
      out[o + 3] = trns && i < trns.length ? trns[i] : 255;
      return;
    }
    const g = Math.round(sample(row, off, x, 0) * scale);
    if (type === 0 || type === 4) { out[o] = g; out[o + 1] = g; out[o + 2] = g; }
    else { out[o] = g; out[o + 1] = sample(row, off, x, 1); out[o + 2] = sample(row, off, x, 2); }
    out[o + 3] = type === 4 ? sample(row, off, x, 1) : type === 6 ? sample(row, off, x, 3) : 255;
    if (key && (type === 0 ? sample16(row, off, x, 0) === key[0] : sample16(row, off, x, 0) === key[0] && sample16(row, off, x, 1) === key[1] && sample16(row, off, x, 2) === key[2])) out[o + 3] = 0;
  };
  if (!interlace) {
    const n = rowBytes(width);
    return { width, height, row: (y, out) => { for (let x = 0; x < width; x++) toRgba(raw, y * (n + 1) + 1, x, out, x * 4); } };
  }
  // Interlaced: every pass's pixels into one RGBA canvas, held within the budget.
  if (width * height * 4 > IMAGE_DECODE_BUDGET) throw new ImageError('too large to preview');
  const canvas = new Uint8Array(width * height * 4);
  shapes.forEach((s, i) => {
    const pr = passRows[i];
    const n = rowBytes(pr.w);
    for (let y = 0; y < pr.h; y++) for (let x = 0; x < pr.w; x++) toRgba(raw, pr.start + y * (n + 1) + 1, x, canvas, ((s.y0 + y * s.dy) * width + s.x0 + x * s.dx) * 4);
  });
  return { width, height, row: (y, out) => out.set(canvas.subarray(y * width * 4, (y + 1) * width * 4)) };
}

// --- GIF ------------------------------------------------------------------------------------------------------------

function decodeGif(d: Uint8Array): RowSource {
  const width = le16(d, 6), height = le16(d, 8);
  if (!width || !height) throw new ImageError('the image has no size');
  if (width * height * 4 > IMAGE_DECODE_BUDGET) throw new ImageError('too large to preview');
  const flags = d[10];
  let p = 13;
  let global: Uint8Array | null = null;
  if (flags & 0x80) { const n = 3 << ((flags & 7) + 1); global = d.subarray(p, p + n); p += n; }
  let transparent = -1;
  const canvas = new Uint8Array(width * height * 4);
  for (;;) {
    if (p >= d.length) throw new ImageError('the GIF has no image');
    const b = d[p++];
    if (b === 0x3b) throw new ImageError('the GIF has no image');
    if (b === 0x21) {
      const label = d[p++];
      if (label === 0xf9 && d[p] >= 4 && (d[p + 1] & 1)) transparent = d[p + 4];
      while (p < d.length && d[p]) p += d[p] + 1;
      p++;
      continue;
    }
    if (b !== 0x2c) throw new ImageError('the GIF data is corrupt');
    const ix = le16(d, p), iy = le16(d, p + 2), iw = le16(d, p + 4), ih = le16(d, p + 6), f = d[p + 8];
    p += 9;
    let table = global;
    if (f & 0x80) { const n = 3 << ((f & 7) + 1); table = d.subarray(p, p + n); p += n; }
    if (!table) throw new ImageError('the GIF has no colour table');
    const minSize = d[p++];
    if (minSize < 2 || minSize > 8) throw new ImageError('the GIF data is corrupt');
    const chunks: Uint8Array[] = [];
    while (p < d.length && d[p]) { chunks.push(d.subarray(p + 1, p + 1 + d[p])); p += d[p] + 1; }
    const indices = lzw(Buffer.concat(chunks), minSize, iw * ih);
    const rows = Array.from({ length: ih }, (_, i) => i);
    if (f & 0x40) {
      // Interlaced rows arrive in four passes.
      rows.length = 0;
      for (const [start, step] of [[0, 8], [4, 8], [2, 4], [1, 2]]) for (let y = start; y < ih; y += step) rows.push(y);
    }
    rows.forEach((y, i) => {
      const cy = iy + y;
      if (cy >= height) return;
      for (let x = 0; x < iw; x++) {
        const cx = ix + x;
        const k = indices[i * iw + x];
        if (cx >= width || k === transparent || k * 3 + 2 >= table!.length) continue;
        const o = (cy * width + cx) * 4;
        canvas[o] = table![k * 3]; canvas[o + 1] = table![k * 3 + 1]; canvas[o + 2] = table![k * 3 + 2]; canvas[o + 3] = 255;
      }
    });
    return { width, height, row: (y, out) => out.set(canvas.subarray(y * width * 4, (y + 1) * width * 4)) };
  }
}

/** GIF's variable-width LZW: at most `count` indices. */
function lzw(data: Uint8Array, minSize: number, count: number): Uint8Array {
  const out = new Uint8Array(count);
  const clear = 1 << minSize, eoi = clear + 1;
  const prefix = new Int16Array(4096), suffix = new Uint8Array(4096);
  for (let i = 0; i < clear; i++) { suffix[i] = i; prefix[i] = -1; }
  let size = minSize + 1, next = eoi + 1, prev = -1, n = 0;
  let bits = 0, nbits = 0, p = 0;
  const stack = new Uint8Array(4096);
  while (n < count) {
    while (nbits < size && p < data.length) { bits |= data[p++] << nbits; nbits += 8; }
    if (nbits < size) break;
    const code = bits & ((1 << size) - 1);
    bits >>>= size;
    nbits -= size;
    if (code === clear) { size = minSize + 1; next = eoi + 1; prev = -1; continue; }
    if (code === eoi) break;
    let c = code;
    if (code >= next) {
      if (prev < 0 || code > next) break;
      c = prev;
    }
    let sp = 0;
    while (c >= 0 && sp < 4096) { stack[sp++] = suffix[c]; c = prefix[c]; }
    const first = stack[sp - 1];
    while (sp > 0 && n < count) out[n++] = stack[--sp];
    if (code >= next && n < count) out[n++] = first;
    if (prev >= 0 && next < 4096) {
      prefix[next] = prev; suffix[next] = first;
      next++;
      if (next === 1 << size && size < 12) size++;
    }
    prev = code;
  }
  return out;
}

// --- scaling ----------------------------------------------------------------------------------------------------------

/** `src` averaged down to `width` × `height` (never up). */
export function downscale(src: RowSource, width: number, height: number): Raster {
  const tw = Math.max(1, Math.min(width, src.width)), th = Math.max(1, Math.min(height, src.height));
  const acc = new Float64Array(tw * th * 4);
  const count = new Uint32Array(tw * th);
  const line = new Uint8Array(src.width * 4);
  const xs = Uint32Array.from({ length: src.width }, (_, x) => Math.floor((x * tw) / src.width));
  for (let y = 0; y < src.height; y++) {
    src.row(y, line);
    const base = Math.floor((y * th) / src.height) * tw;
    for (let x = 0; x < src.width; x++) {
      const t = base + xs[x];
      // Colours weighted by their alpha, so a transparent pixel's colour does not tint its neighbours.
      const a = line[x * 4 + 3];
      acc[t * 4] += line[x * 4] * a; acc[t * 4 + 1] += line[x * 4 + 1] * a; acc[t * 4 + 2] += line[x * 4 + 2] * a; acc[t * 4 + 3] += a;
      count[t]++;
    }
  }
  const data = new Uint8Array(tw * th * 4);
  for (let t = 0; t < tw * th; t++) {
    const a = acc[t * 4 + 3];
    if (a > 0) for (let c = 0; c < 3; c++) data[t * 4 + c] = Math.round(acc[t * 4 + c] / a);
    data[t * 4 + 3] = count[t] ? Math.round(a / count[t]) : 0;
  }
  return { width: tw, height: th, data };
}

/** An EXIF orientation (2–8) applied to a raster. */
export function orient(r: Raster, orientation: number): Raster {
  if (orientation <= 1 || orientation > 8) return r;
  const swap = orientation >= 5;
  const w = swap ? r.height : r.width, h = swap ? r.width : r.height;
  const data = new Uint8Array(r.data.length);
  for (let y = 0; y < r.height; y++) {
    for (let x = 0; x < r.width; x++) {
      let ox = x, oy = y;
      switch (orientation) {
        case 2: ox = r.width - 1 - x; break;
        case 3: ox = r.width - 1 - x; oy = r.height - 1 - y; break;
        case 4: oy = r.height - 1 - y; break;
        case 5: ox = y; oy = x; break;
        case 6: ox = r.height - 1 - y; oy = x; break;
        case 7: ox = r.height - 1 - y; oy = r.width - 1 - x; break;
        case 8: ox = y; oy = r.width - 1 - x; break;
      }
      data.set(r.data.subarray((y * r.width + x) * 4, (y * r.width + x) * 4 + 4), (oy * w + ox) * 4);
    }
  }
  return { width: w, height: h, data };
}

export interface DecodedImage extends ImageHeader {
  /** The size to draw it at: inside the box asked for, never enlarged, its proportions kept. */
  fitted: { width: number; height: number };
  /** At most `fitted`, and at most `maxEdge` across and down: the terminal scales it to the cells it is drawn in. */
  raster: Raster;
}

/**
 * The image in `bytes` fitted inside `box` pixels (never enlarged), its raster at most `maxEdge` pixels across and down.
 * Throws ImageError with a reason a person can read when it cannot be shown.
 */
export function decodeImage(bytes: Uint8Array, box: { width: number; height: number }, maxEdge = Infinity): DecodedImage {
  const head = imageHeader(bytes);
  if (!head) throw new ImageError('not an image this pane can read');
  const fit = (w: number, h: number): { width: number; height: number } => {
    const s = Math.min(1, box.width / w, box.height / h);
    return { width: Math.max(1, Math.round(w * s)), height: Math.max(1, Math.round(h * s)) };
  };
  const t = fit(head.width, head.height);
  const k = Math.min(1, maxEdge / Math.max(t.width, t.height));
  const r = { width: Math.max(1, Math.round(t.width * k)), height: Math.max(1, Math.round(t.height * k)) };
  if (head.format === 'webp') return { ...head, fitted: t, raster: downscale(decodeWebp(bytes, head), r.width, r.height) };
  if (head.format === 'png') return { ...head, fitted: t, raster: downscale(decodePng(bytes), r.width, r.height) };
  if (head.format === 'gif') return { ...head, fitted: t, raster: downscale(decodeGif(bytes), r.width, r.height) };
  try {
    // A JPEG's box is in its stored orientation; the target is the displayed size, turned back.
    const swap = (jpegHeader(bytes)?.orientation ?? 1) >= 5;
    const wanted = swap ? { width: r.height, height: r.width } : r;
    const j = decodeJpeg(bytes, { budget: IMAGE_DECODE_BUDGET, wanted });
    const raster = downscale(j.source, wanted.width, wanted.height);
    return { ...head, fitted: t, raster: orient(raster, j.orientation) };
  } catch (e) {
    if (e instanceof JpegError) throw new ImageError(e.message);
    throw e;
  }
}

type WebpModule = { decode(bytes: Uint8Array): { width: number; height: number; data: Uint8ClampedArray } | null };
let webp: WebpModule | undefined;
/** The part of the WebAssembly global this uses (the project's libs leave it out). */
const Wasm = (globalThis as unknown as { WebAssembly: {
  Module: new (bytes: Uint8Array) => object;
  Instance: new (module: object, imports: object) => { exports: object };
} }).WebAssembly;

/**
 * libwebp's decoder, started on the first WebP. The CLI bundle ships its wasm beside itself; elsewhere it is the
 * package's. Given a compiled module, Emscripten instantiates and starts synchronously, so `decode` is there as soon as
 * the factory returns and the pane's drawing stays synchronous.
 */
function webpDecoder(): WebpModule {
  if (webp) return webp;
  let wasm: object;
  let factory: (m: object) => Promise<unknown>;
  try {
    const beside = path.join(__dirname, 'webp_dec.wasm');
    wasm = new Wasm.Module(fs.readFileSync(fs.existsSync(beside) ? beside : require.resolve('@jsquash/webp/codec/dec/webp_dec.wasm')));
    factory = require('@jsquash/webp/codec/dec/webp_dec.js').default;
  } catch {
    throw new ImageError('the WebP decoder is missing from this install');
  }
  const m: Record<string, unknown> = {
    noInitialRun: true,
    instantiateWasm: (imports: object, done: (i: object) => void) => {
      const instance = new Wasm.Instance(wasm, imports);
      done(instance);
      return instance.exports;
    },
  };
  factory(m).catch(() => undefined);
  if (typeof m.decode !== 'function') throw new ImageError('the WebP decoder did not start');
  return (webp = m as unknown as WebpModule);
}

function decodeWebp(bytes: Uint8Array, head: ImageHeader): RowSource {
  // libwebp hands back the whole image as RGBA: refuse what the budget cannot hold before it is decoded.
  if (head.width * head.height * 4 > IMAGE_DECODE_BUDGET) throw new ImageError('too large to preview');
  const img = webpDecoder().decode(bytes);
  if (!img || !img.width || !img.height) throw new ImageError('the WebP image could not be decoded');
  const { width, height } = img;
  const data = new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength);
  return { width, height, row: (y, out) => out.set(data.subarray(y * width * 4, (y + 1) * width * 4)) };
}

/** A file's header, read without reading the whole file: enough bytes for a JPEG's markers up to its frame. */
export function readImageHeader(file: string): ImageHeader | null {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(256 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return imageHeader(buf.subarray(0, n));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
