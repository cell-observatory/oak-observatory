/**
 * Images in the docs pane, drawn with the kitty graphics protocol, which herdr renders inside a pane.
 *
 * Each image is sent once (`a=t`, raw RGBA in base64 chunks) with a virtual placement (`a=p,U=1`), and the rows of
 * the rendered document then carry Unicode placeholders: U+10EEEE in the image's id as its foreground colour, the row
 * and first column as diacritics, the rest of the row inherited. The image so lives in the text: it scrolls, clips and
 * repaints with the rows around it, and the pane's row-by-address painting needs nothing new. herdr stretches a
 * virtual placement over its cells, so the raster is padded with transparent pixels to whole cells and keeps its
 * proportions.
 *
 * Whether images can be drawn is asked, never assumed: the pane sends a kitty query and a cell-size query when it
 * starts, and draws images only after a terminal answered the query with OK. No answer (kitty graphics off in herdr,
 * a terminal that ignores them) or no colour leaves the text line `[image: name, W×H]`. An image the terminal
 * rejects later (its error reply names the image) falls back to the same line.
 */
import * as fs from 'fs';
import * as path from 'path';
import { decodeImage, IMAGE_MAX_BYTES, ImageError, readImageHeader, type ImageHeader, type Raster } from './doc-image-decode';
import { sanitizeCell, stripSgr } from './textwidth';

const PLACEHOLDER = '\u{10EEEE}';
/** The kitty protocol's row and column diacritics, in order (the first 297 combining marks it defines). */
const DIACRITICS = [
  0x0305, 0x030d, 0x030e, 0x0310, 0x0312, 0x033d, 0x033e, 0x033f, 0x0346, 0x034a, 0x034b, 0x034c, 0x0350, 0x0351, 0x0352,
  0x0357, 0x035b, 0x0363, 0x0364, 0x0365, 0x0366, 0x0367, 0x0368, 0x0369, 0x036a, 0x036b, 0x036c, 0x036d, 0x036e, 0x036f,
  0x0483, 0x0484, 0x0485, 0x0486, 0x0487, 0x0592, 0x0593, 0x0594, 0x0595, 0x0597, 0x0598, 0x0599, 0x059c, 0x059d, 0x059e,
  0x059f, 0x05a0, 0x05a1, 0x05a8, 0x05a9, 0x05ab, 0x05ac, 0x05af, 0x05c4, 0x0610, 0x0611, 0x0612, 0x0613, 0x0614, 0x0615,
  0x0616, 0x0617, 0x0657, 0x0658, 0x0659, 0x065a, 0x065b, 0x065d, 0x065e, 0x06d6, 0x06d7, 0x06d8, 0x06d9, 0x06da, 0x06db,
  0x06dc, 0x06df, 0x06e0, 0x06e1, 0x06e2, 0x06e4, 0x06e7, 0x06e8, 0x06eb, 0x06ec, 0x0730, 0x0732, 0x0733, 0x0735, 0x0736,
  0x073a, 0x073d, 0x073f, 0x0740, 0x0741, 0x0743, 0x0745, 0x0747, 0x0749, 0x074a, 0x07eb, 0x07ec, 0x07ed, 0x07ee, 0x07ef,
  0x07f0, 0x07f1, 0x07f3, 0x0816, 0x0817, 0x0818, 0x0819, 0x081b, 0x081c, 0x081d, 0x081e, 0x081f, 0x0820, 0x0821, 0x0822,
  0x0823, 0x0825, 0x0826, 0x0827, 0x0829, 0x082a, 0x082b, 0x082c, 0x082d, 0x0951, 0x0953, 0x0954, 0x0f82, 0x0f83, 0x0f86,
  0x0f87, 0x135d, 0x135e, 0x135f, 0x17dd, 0x193a, 0x1a17, 0x1a75, 0x1a76, 0x1a77, 0x1a78, 0x1a79, 0x1a7a, 0x1a7b, 0x1a7c,
  0x1b6b, 0x1b6d, 0x1b6e, 0x1b6f, 0x1b70, 0x1b71, 0x1b72, 0x1b73, 0x1cd0, 0x1cd1, 0x1cd2, 0x1cda, 0x1cdb, 0x1ce0, 0x1dc0,
  0x1dc1, 0x1dc3, 0x1dc4, 0x1dc5, 0x1dc6, 0x1dc7, 0x1dc8, 0x1dc9, 0x1dcb, 0x1dcc, 0x1dd1, 0x1dd2, 0x1dd3, 0x1dd4, 0x1dd5,
  0x1dd6, 0x1dd7, 0x1dd8, 0x1dd9, 0x1dda, 0x1ddb, 0x1ddc, 0x1ddd, 0x1dde, 0x1ddf, 0x1de0, 0x1de1, 0x1de2, 0x1de3, 0x1de4,
  0x1de5, 0x1de6, 0x1dfe, 0x20d0, 0x20d1, 0x20d4, 0x20d5, 0x20d6, 0x20d7, 0x20db, 0x20dc, 0x20e1, 0x20e7, 0x20e9, 0x20f0,
  0x2cef, 0x2cf0, 0x2cf1, 0x2de0, 0x2de1, 0x2de2, 0x2de3, 0x2de4, 0x2de5, 0x2de6, 0x2de7, 0x2de8, 0x2de9, 0x2dea, 0x2deb,
  0x2dec, 0x2ded, 0x2dee, 0x2def, 0x2df0, 0x2df1, 0x2df2, 0x2df3, 0x2df4, 0x2df5, 0x2df6, 0x2df7, 0x2df8, 0x2df9, 0x2dfa,
  0x2dfb, 0x2dfc, 0x2dfd, 0x2dfe, 0x2dff, 0xa66f, 0xa67c, 0xa67d, 0xa6f0, 0xa6f1, 0xa8e0, 0xa8e1, 0xa8e2, 0xa8e3, 0xa8e4,
  0xa8e5, 0xa8e6, 0xa8e7, 0xa8e8, 0xa8e9, 0xa8ea, 0xa8eb, 0xa8ec, 0xa8ed, 0xa8ee, 0xa8ef, 0xa8f0, 0xa8f1, 0xaab0, 0xaab2,
  0xaab3, 0xaab7, 0xaab8, 0xaabe, 0xaabf, 0xaac1, 0xfe20, 0xfe21, 0xfe22, 0xfe23, 0xfe24, 0xfe25, 0xfe26, 0x10a0f, 0x10a38,
  0x1d185, 0x1d186, 0x1d187, 0x1d188, 0x1d189, 0x1d1aa, 0x1d1ab, 0x1d1ac, 0x1d1ad, 0x1d242, 0x1d243, 0x1d244,
].map((c) => String.fromCodePoint(c));
export const IMAGE_MAX_ROWS = DIACRITICS.length;

/** The id the pane's support query uses: outside the 24 bits images use. */
const PROBE_ID = 0x7fff0001;
/** When the terminal has not said, cells are taken to be 8 by 16 pixels, as Codex does. */
const DEFAULT_CELL = { width: 8, height: 16 };

/** What the terminal said it can do. */
export interface ImageCaps {
  /** A kitty graphics query was answered with OK. */
  kitty: boolean;
  /** The cell size in pixels, from `CSI 16 t`. */
  cell: { width: number; height: number } | null;
  /** Images the terminal rejected, by key: they show as text. */
  failed: ReadonlySet<string>;
}

/** An image a rendered document shows: its upload (once per pane), drawn by the placeholders in the rows. */
export interface DocImage {
  id: number;
  key: string;
  upload: () => string;
}

const apc = (control: string, payload = ''): string => `\x1b_G${control}${payload ? ';' + payload : ''}\x1b\\`;

/** The queries a pane sends when it starts: kitty graphics support, and the cell size. */
export function imageProbe(): string {
  return apc(`i=${PROBE_ID},s=1,v=1,a=q,t=d,f=24`, 'AAAA') + '\x1b[16t';
}

// --- ids and caches (per process: one pane, one terminal) ---------------------------------------------------------

let nextId = 1;
const ids = new Map<string, number>();

function idFor(key: string, depth: string): number {
  let id = ids.get(key);
  if (id !== undefined) return id;
  // 256 colours carry ids 1–255: they are reused, and the pane deletes an image before its id is drawn again.
  id = depth === 'truecolor' ? nextId++ : ((nextId++ - 1) % 255) + 1;
  for (const [k, v] of ids) if (v === id) ids.delete(k);
  ids.set(key, id);
  return id;
}

/**
 * The most pixels an image sends across or down: 4 MiB of RGBA at most, well inside herdr's image store, however large
 * the pane; the terminal scales it to the cells it covers.
 */
export const IMAGE_MAX_EDGE = 1024;

/** Decoded rasters by file, stamp and box: a re-render (a width change, the terminal's answer) does not decode again. */
const rasterCache = new Map<string, { head: ImageHeader; fitted: { width: number; height: number }; raster: Raster } | { error: string; head: ImageHeader | null }>();

function stampOf(file: string): string {
  try { const st = fs.statSync(file); return `${st.ino}:${st.size}:${st.mtimeMs}`; } catch { return ''; }
}

function decodeFile(file: string, stamp: string, box: { width: number; height: number }) {
  const key = `${file}\0${stamp}\0${box.width}x${box.height}`;
  const hit = rasterCache.get(key);
  if (hit) return hit;
  let result: { head: ImageHeader; fitted: { width: number; height: number }; raster: Raster } | { error: string; head: ImageHeader | null };
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) throw new ImageError('not a regular file');
    if (st.size > IMAGE_MAX_BYTES) throw new ImageError(`over ${IMAGE_MAX_BYTES / (1024 * 1024)} MiB, not read`);
    const d = decodeImage(fs.readFileSync(file), box, IMAGE_MAX_EDGE);
    result = { head: d, fitted: d.fitted, raster: d.raster };
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    result = { error: e instanceof ImageError ? e.message : String(err.code || err.message || e), head: readImageHeader(file) };
  }
  if (rasterCache.size >= 16) rasterCache.delete(rasterCache.keys().next().value!);
  rasterCache.set(key, result);
  return result;
}

// --- drawing ----------------------------------------------------------------------------------------------------------

const dim = (s: string, depth: string): string => (depth === 'none' ? s : `\x1b[2m${s}\x1b[22m`);

/** `[image: name, W×H]`, and why it is not drawn when that is not just the terminal. */
export function imageTextLine(name: string, head: { width: number; height: number } | null, reason = ''): string {
  return `[image: ${name}${head ? `, ${head.width}×${head.height}` : ''}]${reason ? ` ${reason}` : ''}`;
}

/** The raster padded with transparent pixels to whole cells of the size it is drawn at. */
function padToCells(r: Raster, drawn: { width: number; height: number }, cols: number, rows: number, cell: { width: number; height: number }): Raster {
  const k = r.width / drawn.width;
  const width = Math.max(r.width, Math.round(cols * cell.width * k));
  const height = Math.max(r.height, Math.round(rows * cell.height * k));
  if (width === r.width && height === r.height) return r;
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < r.height; y++) data.set(r.data.subarray(y * r.width * 4, (y + 1) * r.width * 4), y * width * 4);
  return { width, height, data };
}

function uploadOf(id: number, r: Raster, cols: number, rows: number): string {
  const b64 = Buffer.from(r.data.buffer, r.data.byteOffset, r.data.byteLength).toString('base64');
  const parts: string[] = [];
  for (let i = 0; i < b64.length; i += 4096) {
    const more = i + 4096 < b64.length ? 1 : 0;
    parts.push(i === 0 ? apc(`a=t,f=32,s=${r.width},v=${r.height},i=${id},t=d,q=1,m=${more}`, b64.slice(i, i + 4096)) : apc(`q=1,m=${more}`, b64.slice(i, i + 4096)));
  }
  return parts.join('') + apc(`a=p,U=1,i=${id},c=${cols},r=${rows},q=1`);
}

/** The placeholder rows of image `id`: `cols` cells across, `rows` down. */
export function placeholderRows(id: number, cols: number, rows: number, depth: string): string[] {
  const fg = depth === 'truecolor' ? `\x1b[38;2;${(id >> 16) & 255};${(id >> 8) & 255};${id & 255}m` : `\x1b[38;5;${id & 255}m`;
  const rest = PLACEHOLDER.repeat(Math.max(0, cols - 1));
  return Array.from({ length: rows }, (_, r) => `${fg}${PLACEHOLDER}${DIACRITICS[r]}${DIACRITICS[0]}${rest}\x1b[39m`);
}

export interface ImageBlockOptions {
  depth: string;
  caps: ImageCaps | null | undefined;
  /** The columns the block may use. */
  cols: number;
  /** The most rows (a file preview: the pane's height). */
  maxRows: number;
  /** What the text line calls it. */
  name: string;
  /** A dim line above the image naming it (a file preview). */
  label?: boolean;
  /** An image inside a document: at most 400 pixels tall and 400 to 768 across by its shape, as Codex draws them. */
  inline?: boolean;
}

/** An image file as rows: placeholders when the terminal draws images, the text line otherwise. */
export function imageBlock(file: string, o: ImageBlockOptions): { rows: string[]; image?: DocImage } {
  const caps = o.caps;
  const drawable = !!caps?.kitty && o.depth !== 'none';
  if (!drawable) {
    const head = readImageHeader(file);
    if (!head && !fs.existsSync(file)) return { rows: [imageTextLine(o.name, null, '(not found)')] };
    return { rows: [imageTextLine(o.name, head, head ? '' : '(not an image this pane can read)')] };
  }
  const cell = caps!.cell ?? DEFAULT_CELL;
  const labelRows = o.label ? 1 : 0;
  const maxRows = Math.max(1, Math.min(IMAGE_MAX_ROWS, o.maxRows - labelRows));
  const cols = Math.max(1, o.cols);
  const box = { width: cols * cell.width, height: maxRows * cell.height };
  if (o.inline) {
    const head = readImageHeader(file);
    const ratio = head && head.height ? head.width / head.height : 1;
    box.width = Math.min(box.width, ratio >= 2 ? 768 : ratio >= 1.01 ? 480 : 400);
    box.height = Math.min(box.height, 400);
  }
  const stamp = stampOf(file);
  const d = decodeFile(file, stamp, box);
  if ('error' in d) {
    if (!d.head && !fs.existsSync(file)) return { rows: [imageTextLine(o.name, null, '(not found)')] };
    return { rows: [imageTextLine(o.name, d.head, `(${d.error})`)] };
  }
  const c = Math.min(cols, Math.max(1, Math.ceil(d.fitted.width / cell.width)));
  const r = Math.min(maxRows, Math.max(1, Math.ceil(d.fitted.height / cell.height)));
  const key = `${file}\0${stamp}\0${c}x${r}\0${cell.width}x${cell.height}`;
  if (caps!.failed.has(key)) return { rows: [imageTextLine(o.name, d.head, '(the terminal did not draw it)')] };
  const id = idFor(key, o.depth);
  const rows = placeholderRows(id, c, r, o.depth);
  if (o.label) rows.unshift(dim(`${o.name} · ${d.head.format.toUpperCase()} · ${d.head.width}×${d.head.height}`, o.depth));
  let upload: string | null = null;
  return { rows, image: { id, key, upload: () => (upload ??= uploadOf(id, padToCells(d.raster, d.fitted, c, r, cell), c, r)) } };
}

/** An image file opened in the pane: fitted to the pane, with a label line above it. */
export function renderImageDoc(file: string, cols: number, rows: number, o: { depth: string; images?: ImageCaps | null }): { rows: string[]; src: number[]; images?: DocImage[] } {
  // A file's name may hold control characters: never let them reach the terminal.
  const b = imageBlock(file, { depth: o.depth, caps: o.images, cols: Math.max(4, cols), maxRows: Math.max(2, rows), name: sanitizeCell(stripSgr(path.basename(file))), label: true });
  return { rows: b.rows, src: [0], ...(b.image ? { images: [b.image] } : {}) };
}

// --- the pane's side: answers, uploads and deletions ------------------------------------------------------------------

export interface KittyImages {
  caps: ImageCaps;
  /** The queries to send (again after the screen was left, as for the editor). */
  probe(): string;
  /** A reply from the terminal. True when what can be drawn changed: render again. */
  reply(raw: string): boolean;
  /** What to write before a frame: the uploads it needs that were not sent, and deletions of images it dropped. */
  flush(images: readonly DocImage[] | undefined): string;
  /** The screen was left and entered again (an editor ran): send everything again. */
  reset(): void;
}

export function createKittyImages(): KittyImages {
  const failed = new Set<string>();
  const caps: ImageCaps = { kitty: false, cell: null, failed };
  const sent = new Map<number, string>();
  return {
    caps,
    probe: imageProbe,
    reply(raw) {
      const cell = /^\x1b\[6;(\d+);(\d+)t$/.exec(raw);
      if (cell) {
        const next = { width: Number(cell[2]), height: Number(cell[1]) };
        if (!next.width || !next.height || next.width > 1000 || next.height > 1000) return false;
        const changed = caps.cell?.width !== next.width || caps.cell?.height !== next.height;
        caps.cell = next;
        return changed && caps.kitty;
      }
      const g = /^\x1b_G([^;\x1b]*);([^\x1b]*)\x1b\\$/.exec(raw);
      if (!g) return false;
      const id = Number(/(?:^|,)i=(\d+)/.exec(g[1])?.[1] ?? NaN);
      const ok = g[2] === 'OK';
      if (id === PROBE_ID) {
        const changed = caps.kitty !== ok;
        caps.kitty = ok;
        return changed;
      }
      const key = sent.get(id);
      if (ok || !key || failed.has(key)) return false;
      failed.add(key);
      return true;
    },
    flush(images) {
      let out = '';
      const keep = new Set((images ?? []).map((i) => i.id));
      for (const [id, key] of sent) {
        if (keep.has(id) && ids.get(key) === id) continue;
        out += apc(`a=d,d=I,i=${id},q=2`);
        sent.delete(id);
      }
      for (const img of images ?? []) {
        if (sent.has(img.id) || failed.has(img.key)) continue;
        out += img.upload();
        sent.set(img.id, img.key);
      }
      return out;
    },
    reset() {
      sent.clear();
    },
  };
}
