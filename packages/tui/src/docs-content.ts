/** File reads and document rendering shared by both session docs hosts. */
import * as fs from 'fs';
import { isUtf8 } from 'node:buffer';
import * as path from 'path';
import * as core from '@oak-observatory/core';
import { sanitizeCell, stripSgr, wrapVisible } from './textwidth';
import { isImagePath } from './doc-image-decode';
import { renderMarkdown, type DocLink } from './doc-markdown';
import type { DocImage, ImageCaps } from './doc-images';

export type DocContent =
  | { kind: 'text'; text: string; size: number; truncated: boolean; stamp: string }
  | { kind: 'binary'; size: number; stamp: string }
  /** An image OAK decodes: doc-images.ts reads it, under its own size limit. */
  | { kind: 'image'; size: number; stamp: string }
  | { kind: 'error'; message: string; stamp: string };

const stampOf = (st: fs.Stats): string => `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;

/** A file's change stamp, or '' when it cannot be read: a replaced file (an editor's atomic save) gets a new inode. */
export function docStamp(file: string): string {
  try { return stampOf(fs.statSync(file)); } catch { return ''; }
}

/** Refuse oversized files before opening them, and check the open descriptor in case the path changed. */
export function readDoc(file: string, max: number = core.DOCS_MAX_BYTES): DocContent {
  let fd: number | undefined;
  let stamp = '';
  try {
    const previewError = (st: fs.Stats): DocContent | null => {
      stamp = stampOf(st);
      if (!st.isFile()) return { kind: 'error', message: 'This path is not a regular file.', stamp };
      if (isImagePath(file)) return { kind: 'image', size: st.size, stamp };
      if (st.size > max) return { kind: 'error', message: `This file is too large to preview (${st.size} bytes, limit ${max}).`, stamp };
      return null;
    };
    const refusal = previewError(fs.statSync(file));
    if (refusal) return refusal;
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    const changed = previewError(st);
    if (changed) return changed;
    if (core.docFileKind(file) === 'image') return { kind: 'error', message: 'Image preview not available yet.', stamp };
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < buf.length) {
      const n = fs.readSync(fd, buf, got, buf.length - got, got);
      if (!n) break;
      got += n;
    }
    const bytes = buf.subarray(0, got);
    if (bytes.includes(0) || !isUtf8(bytes)) return { kind: 'binary', size: st.size, stamp };
    return { kind: 'text', text: bytes.toString('utf8'), size: st.size, truncated: false, stamp };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    const message = code === 'ENOENT' || code === 'ENOTDIR' ? 'This file is missing.'
      : code === 'EACCES' || code === 'EPERM' ? 'This file cannot be read (permission denied).'
      : `This file cannot be read${code ? ` (${code})` : ''}.`;
    return { kind: 'error', message, stamp };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const expandTabs = (s: string): string => {
  if (!s.includes('\t')) return s;
  let out = '';
  for (const ch of s) out += ch === '\t' ? ' '.repeat(4 - (out.length % 4)) : ch;
  return out;
};

/** Whether `file` is a trace `oak export` wrote: a `.json` file whose first key is `"format": "oak-trace"`, read from its
 *  first 4 KiB alone (a trace may be far larger than the pane reads a file; `oak open` reads it, under its own bound).
 *  A trace whose keys another tool wrote in another order is read whole within the pane's bound, and counts when its
 *  top level has `"format": "oak-trace"` and a `formatVersion` number. */
export function isTraceFile(file: string): boolean {
  if (path.extname(file).toLowerCase() !== '.json') return false;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return false;
    const head = Buffer.alloc(4096);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    if (/^\uFEFF?\s*\{\s*"format"\s*:\s*"oak-trace"/.test(head.subarray(0, n).toString('utf8'))) return true;
    if (st.size <= n || st.size > core.DOCS_MAX_BYTES) return false;
    const all = Buffer.alloc(st.size);
    let read = 0;
    for (let got = 1; read < all.length && got > 0; read += got) got = fs.readSync(fd, all, read, all.length - read, read);
    const text = all.subarray(0, read);
    if (!text.includes('"oak-trace"')) return false;
    const value = JSON.parse(text.toString('utf8').replace(/^\uFEFF/, '')) as unknown;
    return !!value && typeof value === 'object' && !Array.isArray(value)
      && (value as { format?: unknown }).format === 'oak-trace' && typeof (value as { formatVersion?: unknown }).formatVersion === 'number';
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The most text a JSON file is pretty-printed to; a larger result is drawn as written. */
export const PRETTY_JSON_MAX = 4 * core.DOCS_MAX_BYTES;

/** A JSON file's text pretty-printed, or as written when it does not parse or would come out too large. */
export function prettyJson(text: string): string {
  try {
    const pretty = JSON.stringify(JSON.parse(text), null, 2);
    return typeof pretty === 'string' && pretty.length <= PRETTY_JSON_MAX ? pretty : text;
  } catch {
    return text; // not JSON, or nested past what JSON.stringify can walk
  }
}

/** One line of a file as the pane may draw it: every terminal control sequence and control character removed. */
export function cleanLine(s: string): string {
  return sanitizeCell(stripSgr(expandTabs(s)));
}

export interface RenderedDoc {
  rows: string[];
  /** The first row of each source line. */
  src: number[];
  /** Each source line's unwrapped text, which find searches across display row boundaries. */
  logicalRows?: string[];
  /** Each row's continuation prefix (its list or quote indentation), which is not part of its line's text. */
  indents?: number[];
  /** The links on each row, drawn as OSC 8 hyperlinks (docs-view.ts). */
  links?: Map<number, DocLink[]>;
  /** The images the rows draw: the pane uploads each once (doc-images.ts). */
  images?: DocImage[];
  /** A trace tab's header line: where the trace came from and when it was built. */
  status?: string;
  /** A trace's edit lines: the edit each one shows, by its source line. */
  edits?: Map<number, number>;
}

/**
 * The file's rows at `cols`. Markdown is laid out as Codex's sidebar lays it out (doc-markdown.ts): headings, lists
 * and task items, tables fitted to the width, code in colour, links with their targets, footnotes, and Mermaid
 * flowcharts, math and local images drawn (`images`: what the terminal can draw; a remote image shows its alt text and
 * URL and is never fetched). Any other text is plain, each line wrapped to the width with its indentation kept.
 */
export function renderDoc(text: string, cols: number, o: { markdown: boolean; depth: 'none' | string; file?: string; images?: ImageCaps | null }): RenderedDoc {
  const width = Math.max(4, cols);
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n').map(cleanLine);
  if (o.markdown) {
    const r = renderMarkdown(lines, width, { depth: o.depth, file: o.file, images: o.images });
    return { rows: r.rows, src: r.src, logicalRows: r.logicalRows, indents: r.indents, ...(r.links.size ? { links: r.links } : {}), ...(r.images.length ? { images: r.images } : {}) };
  }
  const rows: string[] = [];
  const src: number[] = [];
  const indents: number[] = [];
  for (const line of lines) {
    src.push(rows.length);
    // The line's own indentation is kept on every row it wraps to; wrapVisible starts each row bare.
    const lead = /^ */.exec(line)![0];
    const indent = lead.length > width - 8 ? lead.slice(0, Math.max(0, width - 8)) : lead;
    const body = line.slice(lead.length);
    (body ? wrapVisible(body, width - indent.length) : ['']).forEach((part, k) => { rows.push(indent + part); indents.push(k ? indent.length : 0); });
  }
  return { rows, src, logicalRows: lines, indents };
}

