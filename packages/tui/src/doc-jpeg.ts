/**
 * A JPEG decoder for the docs pane's image previews: baseline and progressive Huffman JPEGs, 8-bit, grey, YCbCr,
 * RGB and Adobe CMYK, restart intervals, chroma subsampling, and the EXIF orientation.
 *
 * It decodes in one of two ways. In full, every block is inverse-transformed. When that would take more memory than
 * the budget, or when a preview an eighth of the size is still large enough, it keeps only each block's DC coefficient,
 * the block's average, which gives the image at an eighth of its size for a fraction of the memory: progressive scans
 * that refine only AC coefficients are then skipped unread. This is how a JPEG of any size still previews (as Codex's
 * sidebar does since #65007). Nothing is ever allocated at the image's full size as RGBA: rows are converted as the
 * caller reads them.
 */
import type { RowSource } from './doc-image-decode';

export class JpegError extends Error {}

const ZIGZAG = Uint8Array.from([
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55,
  62, 63,
]);

/** T[x * 8 + u] = C(u) cos((2x + 1) u π / 16) / 2: the 1-D inverse transform, applied to rows and then columns. */
const IDCT = (() => {
  const t = new Float32Array(64);
  for (let x = 0; x < 8; x++) for (let u = 0; u < 8; u++) t[x * 8 + u] = (u === 0 ? Math.SQRT1_2 : 1) * Math.cos(((2 * x + 1) * u * Math.PI) / 16) / 2;
  return t;
})();

interface Huffman { fast: Int32Array; maxcode: Int32Array; valptr: Int32Array; values: Uint8Array }

function huffman(counts: Uint8Array, values: Uint8Array): Huffman {
  const fast = new Int32Array(512).fill(-1);
  const maxcode = new Int32Array(18).fill(-1);
  const valptr = new Int32Array(17);
  let code = 0, k = 0;
  for (let len = 1; len <= 16; len++) {
    valptr[len] = k - code;
    for (let i = 0; i < counts[len - 1]; i++, k++, code++) {
      if (len <= 9) for (let f = code << (9 - len), end = (code + 1) << (9 - len); f < end; f++) fast[f] = (len << 8) | values[k];
    }
    maxcode[len] = code - 1;
    if (code > 1 << len) throw new JpegError('a Huffman table is malformed');
    code <<= 1;
  }
  maxcode[17] = 0x7fffffff;
  return { fast, maxcode, valptr, values };
}

interface Component {
  id: number; h: number; v: number; tq: number;
  /** Blocks across and down the component itself, and in the MCU-padded grid. */
  bw: number; bh: number; mw: number; mh: number;
  dc?: Huffman; ac?: Huffman; pred: number;
  /** Full: the coefficients (progressive) or nothing (sequential); dc: one value per block. */
  coef: Int16Array | null;
  /** Full: the samples, mw * 8 across. DC only: one sample per block, mw across. */
  plane: Uint8Array;
}

/** The EXIF orientation (1–8) in an APP1 segment, or 1. */
function exifOrientation(d: Uint8Array, start: number, end: number): number {
  if (end - start < 14 || String.fromCharCode(...d.subarray(start, start + 4)) !== 'Exif') return 1;
  const t = start + 6;
  const le = d[t] === 0x49;
  const u16 = (o: number): number => (o + 2 > end ? 0 : le ? d[o] | (d[o + 1] << 8) : (d[o] << 8) | d[o + 1]);
  const u32 = (o: number): number => (o + 4 > end ? 0 : le ? (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16)) + d[o + 3] * 0x1000000 : d[o] * 0x1000000 + ((d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3]));
  if (u16(t + 2) !== 42) return 1;
  const ifd = t + u32(t + 4);
  const n = u16(ifd);
  for (let i = 0; i < n && ifd + 2 + i * 12 + 12 <= end; i++) {
    const e = ifd + 2 + i * 12;
    if (u16(e) === 0x0112) {
      const o = u16(e + 8);
      return o >= 1 && o <= 8 ? o : 1;
    }
  }
  return 1;
}

export interface JpegHeader { width: number; height: number; components: number; progressive: boolean; orientation: number }

export interface DecodedJpeg extends JpegHeader {
  /** The raster's rows, at full size or an eighth of it, before orientation. */
  source: RowSource;
  scale: 1 | 8;
}

/**
 * Decode `d`. `budget` bounds the bytes a full decode may hold; `wanted` is the largest raster the caller will draw
 * (before orientation): when an eighth of the image covers it, only DC coefficients are read.
 */
export function decodeJpeg(d: Uint8Array, o: { budget: number; wanted?: { width: number; height: number } }): DecodedJpeg {
  if (d[0] !== 0xff || d[1] !== 0xd8) throw new JpegError('not a JPEG');
  const qt: Int32Array[] = [];
  const dcTables: Huffman[] = [];
  const acTables: Huffman[] = [];
  let comps: Component[] = [];
  let width = 0, height = 0, progressive = false, hmax = 1, vmax = 1, mcusX = 0, mcusY = 0;
  let restart = 0, adobe = -1, orientation = 1;
  let dcOnly = false;
  let framed = false;
  let pos = 2;
  const u16 = (p: number): number => (d[p] << 8) | d[p + 1];

  const setup = (): void => {
    for (const c of comps) if (!qt[c.tq]) throw new JpegError('a quantization table is missing');
    const fullBytes = comps.reduce((n, c) => n + c.mw * c.mh * 64 * (progressive ? 3 : 1), 0);
    const w = o.wanted;
    const eighthIsEnough = !!w && Math.ceil(width / 8) >= w.width && Math.ceil(height / 8) >= w.height;
    dcOnly = fullBytes > o.budget || eighthIsEnough;
    const dcBytes = comps.reduce((n, c) => n + c.mw * c.mh * 3, 0);
    if (dcOnly && dcBytes > o.budget) throw new JpegError('too large to preview');
    for (const c of comps) {
      c.coef = dcOnly ? new Int16Array(c.mw * c.mh) : progressive ? new Int16Array(c.mw * c.mh * 64) : null;
      c.plane = new Uint8Array(dcOnly ? c.mw * c.mh : c.mw * c.mh * 64);
    }
  };

  // --- the entropy-coded data
  let bp = 0, bits = 0, nbits = 0, atMarker = false;
  const fill = (): void => {
    while (nbits <= 24) {
      let b = 0;
      if (!atMarker && bp < d.length) {
        b = d[bp];
        if (b === 0xff) {
          const n = d[bp + 1];
          if (n === 0) bp += 2;
          else { atMarker = true; b = 0; }
        } else bp++;
      }
      bits = ((bits << 8) | b) >>> 0;
      nbits += 8;
    }
  };
  const getBits = (n: number): number => {
    if (n === 0) return 0;
    if (nbits < n) fill();
    nbits -= n;
    const v = (bits >>> nbits) & ((1 << n) - 1);
    bits &= nbits >= 32 ? 0xffffffff : (1 << nbits) - 1;
    return v;
  };
  const extend = (v: number, s: number): number => (v < 1 << (s - 1) ? v - (1 << s) + 1 : v);
  const receive = (s: number): number => (s === 0 ? 0 : extend(getBits(s), s));
  const decode = (h: Huffman): number => {
    if (nbits < 16) fill();
    const f = h.fast[(bits >>> (nbits - 9)) & 511];
    if (f >= 0) {
      nbits -= f >> 8;
      bits &= (1 << nbits) - 1;
      return f & 255;
    }
    let code = 0;
    for (let len = 1; len <= 16; len++) {
      code = (code << 1) | ((bits >>> (nbits - len)) & 1);
      if (code <= h.maxcode[len]) {
        nbits -= len;
        bits &= (1 << nbits) - 1;
        return h.values[h.valptr[len] + code];
      }
    }
    throw new JpegError('the entropy-coded data is corrupt');
  };
  /** At a restart interval's end: drop the padding bits and step over the RSTn marker. */
  const reset = (): void => {
    bits = 0; nbits = 0; atMarker = false;
    let p = bp;
    while (p + 1 < d.length && !(d[p] === 0xff && d[p + 1] !== 0)) p++;
    bp = p + 1 < d.length && d[p + 1] >= 0xd0 && d[p + 1] <= 0xd7 ? p + 2 : p;
  };

  /** The next marker at or after `p`: entropy-coded data is skipped unread. */
  const nextMarker = (p: number): number => {
    for (; p + 1 < d.length; p++) if (d[p] === 0xff && d[p + 1] !== 0 && d[p + 1] !== 0xff && !(d[p + 1] >= 0xd0 && d[p + 1] <= 0xd7)) return p;
    return d.length;
  };

  const block = new Int16Array(64);
  const deq = new Float32Array(64);
  const tmp = new Float32Array(64);
  /** The block's samples into the component's plane at block (bx, by): dequantize and inverse-transform. */
  const idctInto = (c: Component, coef: Int16Array, at: number, bx: number, by: number): void => {
    const q = qt[c.tq];
    for (let i = 0; i < 64; i++) deq[i] = coef[at + i] * q[i];
    for (let r = 0; r < 64; r += 8) {
      if (!deq[r + 1] && !deq[r + 2] && !deq[r + 3] && !deq[r + 4] && !deq[r + 5] && !deq[r + 6] && !deq[r + 7]) {
        tmp.fill(deq[r] * IDCT[0], r, r + 8);
        continue;
      }
      for (let x = 0; x < 8; x++) {
        let s = 0;
        for (let u = 0; u < 8; u++) s += deq[r + u] * IDCT[x * 8 + u];
        tmp[r + x] = s;
      }
    }
    const stride = c.mw * 8;
    const base = by * 8 * stride + bx * 8;
    for (let x = 0; x < 8; x++) {
      for (let y = 0; y < 8; y++) {
        let s = 0;
        for (let v = 0; v < 8; v++) s += tmp[v * 8 + x] * IDCT[y * 8 + v];
        const p = Math.round(s + 128);
        c.plane[base + y * stride + x] = p < 0 ? 0 : p > 255 ? 255 : p;
      }
    }
  };

  let eobrun = 0;
  /** One scan: `ss`..`se` of the components listed, successive approximation `ah`/`al`. */
  const scan = (list: Component[], ss: number, se: number, ah: number, al: number): void => {
    // Scans that refine only AC coefficients add nothing to DC averages: skip them unread.
    if (dcOnly && progressive && ss > 0) { pos = nextMarker(bp); return; }
    bits = 0; nbits = 0; atMarker = false; eobrun = 0;
    for (const c of list) c.pred = 0;
    const p1 = 1 << al, m1 = -1 << al;
    const decodeBlock = (c: Component, row: number, col: number): void => {
      const idx = row * c.mw + col;
      if (!progressive) {
        block.fill(0);
        const t = decode(c.dc!);
        c.pred += receive(t);
        block[0] = c.pred;
        for (let k = 1; k < 64; k++) {
          const rs = decode(c.ac!);
          const s = rs & 15, r = rs >> 4;
          if (s === 0) { if (r < 15) break; k += 15; continue; }
          k += r;
          const v = receive(s);
          if (k < 64) block[ZIGZAG[k]] = v;
        }
        if (dcOnly) c.coef![idx] = block[0];
        else idctInto(c, block, 0, col, row);
        return;
      }
      const coef = c.coef!;
      const at = dcOnly ? idx : idx * 64;
      if (ss === 0) {
        if (ah === 0) { c.pred += receive(decode(c.dc!)); coef[at] = c.pred * p1; }
        else if (getBits(1)) coef[at] |= p1;
        return;
      }
      if (ah === 0) {
        if (eobrun > 0) { eobrun--; return; }
        for (let k = ss; k <= se; ) {
          const rs = decode(c.ac!);
          const s = rs & 15, r = rs >> 4;
          if (s === 0) {
            if (r < 15) { eobrun = (1 << r) - 1 + getBits(r); break; }
            k += 16;
            continue;
          }
          k += r;
          if (k > 63) throw new JpegError('the entropy-coded data is corrupt');
          coef[at + ZIGZAG[k]] = receive(s) * p1;
          k++;
        }
        return;
      }
      // Refinement of AC coefficients (ITU T.81 G.1.2.3, as libjpeg reads it).
      let k = ss;
      const refine = (z: number): void => {
        if (getBits(1) && (coef[z] & p1) === 0) coef[z] += coef[z] >= 0 ? p1 : m1;
      };
      if (eobrun <= 0) {
        for (; k <= se; k++) {
          const rs = decode(c.ac!);
          let r = rs >> 4;
          let s = rs & 15;
          if (s) s = getBits(1) ? p1 : m1;
          else if (r !== 15) { eobrun = (1 << r) + getBits(r); break; }
          for (; k <= se; k++) {
            const z = at + ZIGZAG[k];
            if (coef[z] !== 0) refine(z);
            else if (--r < 0) break;
          }
          if (s && k <= se) coef[at + ZIGZAG[k]] = s;
        }
      }
      if (eobrun > 0) {
        for (; k <= se; k++) {
          const z = at + ZIGZAG[k];
          if (coef[z] !== 0) refine(z);
        }
        eobrun--;
      }
    };
    let todo = restart;
    const tick = (): void => {
      if (!restart) return;
      if (--todo > 0) return;
      todo = restart;
      reset();
      eobrun = 0;
      for (const c of list) c.pred = 0;
    };
    if (list.length === 1) {
      const c = list[0];
      for (let row = 0; row < c.bh; row++) for (let col = 0; col < c.bw; col++) { decodeBlock(c, row, col); tick(); }
    } else {
      for (let my = 0; my < mcusY; my++) {
        for (let mx = 0; mx < mcusX; mx++) {
          for (const c of list) for (let v = 0; v < c.v; v++) for (let h = 0; h < c.h; h++) decodeBlock(c, my * c.v + v, mx * c.h + h);
          tick();
        }
      }
    }
    pos = nextMarker(bp);
  };

  for (;;) {
    if (pos + 4 > d.length) break;
    if (d[pos] !== 0xff) { pos = nextMarker(pos); continue; }
    const m = d[pos + 1];
    if (m === 0xff) { pos++; continue; }
    if (m === 0xd9) break;
    if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { pos += 2; continue; }
    const len = u16(pos + 2);
    const s = pos + 4, end = pos + 2 + len;
    if (len < 2 || end > d.length) throw new JpegError('the file is truncated');
    if (m === 0xc0 || m === 0xc1 || m === 0xc2) {
      if (framed) throw new JpegError('more than one frame');
      if (d[s] !== 8) throw new JpegError(`${d[s]}-bit JPEGs are not supported`);
      progressive = m === 0xc2;
      height = u16(s + 1);
      width = u16(s + 3);
      const n = d[s + 5];
      if (!width || !height) throw new JpegError('the image has no size');
      if (n !== 1 && n !== 3 && n !== 4) throw new JpegError(`${n} colour components are not supported`);
      comps = [];
      for (let i = 0; i < n; i++) {
        const p = s + 6 + i * 3;
        const h = d[p + 1] >> 4, v = d[p + 1] & 15;
        if (h < 1 || h > 4 || v < 1 || v > 4) throw new JpegError('the sampling factors are invalid');
        comps.push({ id: d[p], h, v, tq: d[p + 2] & 3, bw: 0, bh: 0, mw: 0, mh: 0, pred: 0, coef: null, plane: new Uint8Array(0) });
      }
      hmax = Math.max(...comps.map((c) => c.h));
      vmax = Math.max(...comps.map((c) => c.v));
      mcusX = Math.ceil(width / (8 * hmax));
      mcusY = Math.ceil(height / (8 * vmax));
      for (const c of comps) {
        c.bw = Math.ceil(Math.ceil((width * c.h) / hmax) / 8);
        c.bh = Math.ceil(Math.ceil((height * c.v) / vmax) / 8);
        c.mw = mcusX * c.h;
        c.mh = mcusY * c.v;
      }
      framed = true;
    } else if ((m >= 0xc3 && m <= 0xcf) && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      throw new JpegError('lossless, hierarchical and arithmetic-coded JPEGs are not supported');
    } else if (m === 0xc4) {
      for (let p = s; p < end; ) {
        const tc = d[p] >> 4, th = d[p] & 3;
        const counts = d.subarray(p + 1, p + 17);
        const total = counts.reduce((a, b) => a + b, 0);
        if (p + 17 + total > end) throw new JpegError('a Huffman table is truncated');
        const table = huffman(counts, d.subarray(p + 17, p + 17 + total));
        (tc === 0 ? dcTables : acTables)[th] = table;
        p += 17 + total;
      }
    } else if (m === 0xdb) {
      for (let p = s; p < end; ) {
        const pq = d[p] >> 4, tq = d[p] & 3;
        const q = new Int32Array(64);
        for (let i = 0; i < 64; i++) q[ZIGZAG[i]] = pq ? u16(p + 1 + i * 2) : d[p + 1 + i];
        qt[tq] = q;
        p += 1 + 64 * (pq ? 2 : 1);
      }
    } else if (m === 0xdd) {
      restart = u16(s);
    } else if (m === 0xe1) {
      if (orientation === 1) orientation = exifOrientation(d, s, end);
    } else if (m === 0xee) {
      if (end - s >= 12 && String.fromCharCode(...d.subarray(s, s + 5)) === 'Adobe') adobe = d[s + 11];
    } else if (m === 0xda) {
      if (!framed) throw new JpegError('a scan comes before the frame');
      if (!comps[0].plane.length) setup();
      const n = d[s];
      const list: Component[] = [];
      for (let i = 0; i < n; i++) {
        const c = comps.find((x) => x.id === d[s + 1 + i * 2]);
        if (!c) throw new JpegError('a scan names an unknown component');
        c.dc = dcTables[d[s + 2 + i * 2] >> 4];
        c.ac = acTables[d[s + 2 + i * 2] & 15];
        list.push(c);
      }
      const p = s + 1 + n * 2;
      const ss = d[p], se = d[p + 1], ah = d[p + 2] >> 4, al = d[p + 2] & 15;
      if (ss > se || se > 63 || (progressive && ss === 0 && se !== 0)) throw new JpegError('a scan is malformed');
      for (const c of list) {
        if ((!progressive || ss === 0) && ah === 0 && !c.dc) throw new JpegError('a Huffman table is missing');
        if ((!progressive || ss > 0) && !(dcOnly && progressive) && !c.ac) throw new JpegError('a Huffman table is missing');
      }
      bp = end;
      scan(list, ss, se, ah, al);
      continue;
    }
    pos = end;
  }
  if (!framed || !comps[0].plane.length) throw new JpegError('the image has no scan');

  // Progressive full decodes transform once every scan has refined the coefficients; DC-only ones fill their planes.
  for (const c of comps) {
    if (dcOnly) {
      const q0 = qt[c.tq][0];
      for (let i = 0; i < c.coef!.length; i++) {
        const p = Math.round((c.coef![i] * q0) / 8 + 128);
        c.plane[i] = p < 0 ? 0 : p > 255 ? 255 : p;
      }
    } else if (progressive) {
      for (let row = 0; row < c.mh; row++) for (let col = 0; col < c.mw; col++) idctInto(c, c.coef!, (row * c.mw + col) * 64, col, row);
    }
    c.coef = null;
  }

  const scale: 1 | 8 = dcOnly ? 8 : 1;
  const ow = Math.ceil(width / scale), oh = Math.ceil(height / scale);
  const stride = comps.map((c) => (dcOnly ? c.mw : c.mw * 8));
  const xs = comps.map((c) => Uint32Array.from({ length: ow }, (_, x) => Math.floor((x * c.h) / hmax)));
  const rgbTransform = comps.length === 3 && (adobe === 0 || (adobe < 0 && comps[0].id === 0x52 && comps[1].id === 0x47 && comps[2].id === 0x42));
  const row = (y: number, out: Uint8Array): void => {
    const rows = comps.map((c, i) => Math.floor((y * c.v) / vmax) * stride[i]);
    const p0 = comps[0].plane, x0 = xs[0], r0 = rows[0];
    if (comps.length === 1) {
      for (let x = 0; x < ow; x++) {
        const g = p0[r0 + x0[x]];
        out[x * 4] = g; out[x * 4 + 1] = g; out[x * 4 + 2] = g; out[x * 4 + 3] = 255;
      }
      return;
    }
    const p1 = comps[1].plane, p2 = comps[2].plane, x1 = xs[1], x2 = xs[2], r1 = rows[1], r2 = rows[2];
    const p3 = comps[3]?.plane, x3 = xs[3], r3 = rows[3];
    for (let x = 0; x < ow; x++) {
      let r: number, g: number, b: number;
      const a = p0[r0 + x0[x]], cb = p1[r1 + x1[x]], cr = p2[r2 + x2[x]];
      if (rgbTransform || (comps.length === 4 && adobe !== 2)) { r = a; g = cb; b = cr; }
      else {
        r = a + 1.402 * (cr - 128);
        g = a - 0.344136 * (cb - 128) - 0.714136 * (cr - 128);
        b = a + 1.772 * (cb - 128);
      }
      if (comps.length === 4) {
        // CMYK: Adobe's files hold it inverted (255 is no ink), and YCCK is that CMY as YCbCr of its complement.
        const k = p3![r3 + x3[x]];
        if (adobe === 2) { r = 255 - clamp(r); g = 255 - clamp(g); b = 255 - clamp(b); }
        if (adobe >= 0) { r = (r * k) / 255; g = (g * k) / 255; b = (b * k) / 255; }
        else { r = ((255 - r) * (255 - k)) / 255; g = ((255 - g) * (255 - k)) / 255; b = ((255 - b) * (255 - k)) / 255; }
      }
      out[x * 4] = clamp(r); out[x * 4 + 1] = clamp(g); out[x * 4 + 2] = clamp(b); out[x * 4 + 3] = 255;
    }
  };
  return { width, height, components: comps.length, progressive, orientation, scale, source: { width: ow, height: oh, row } };
}

const clamp = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));

/** The frame's size, components and orientation, read from the markers alone. */
export function jpegHeader(d: Uint8Array): JpegHeader | null {
  if (d[0] !== 0xff || d[1] !== 0xd8) return null;
  let orientation = 1;
  for (let p = 2; p + 4 <= d.length; ) {
    if (d[p] !== 0xff) return null;
    const m = d[p + 1];
    if (m === 0xff) { p++; continue; }
    if (m === 0xd8 || (m >= 0xd0 && m <= 0xd7) || m === 0x01) { p += 2; continue; }
    const len = (d[p + 2] << 8) | d[p + 3];
    if (m === 0xe1 && orientation === 1) orientation = exifOrientation(d, p + 4, Math.min(d.length, p + 2 + len));
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) {
      if (p + 10 > d.length) return null;
      return { height: (d[p + 5] << 8) | d[p + 6], width: (d[p + 7] << 8) | d[p + 8], components: d[p + 9], progressive: m === 0xc2, orientation };
    }
    if (m === 0xda || m === 0xd9) return null;
    p += 2 + len;
  }
  return null;
}
