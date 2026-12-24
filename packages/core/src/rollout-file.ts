/**
 * Codex rollouts as files: a plain `.jsonl`, or the `.jsonl.zst` Codex compresses one into once it has been idle for 7
 * days. What Codex does, read in its source (codex-rs/rollout/src/compression.rs, rust-v0.166.0): a worker it starts at
 * launch compresses each rollout under `sessions` and `archived_sessions` last modified 7 or more days ago (zstd level 3,
 * one frame that states its decompressed size), gives the `.zst` the plain file's modification time, and removes the
 * plain file; a resumed session first writes the plain file back from the `.zst`, removes the `.zst`, and appends to the
 * plain one. Between the two steps of either, both files are there, and Codex reads the plain one: so does OAK.
 *
 * A compressed rollout is read whole into memory (node:zlib, Node 22.15 or later), at most COMPRESSED_ROLLOUT_MAX_BYTES,
 * or as far as it decodes when it is cut short (read like a plain rollout with a torn tail; `rolloutReadError` says so),
 * and the last ones read are kept while they total MEMO_BYTES: one listing reads a rollout's head, its turns and its
 * conversation, and decompresses it once. Nothing decompressed is written to disk: the derived transcript
 * (codex-events.ts) already keeps what the readers take from a rollout, so a copy would only double the bytes Codex
 * saved.
 */
import * as fs from 'fs';
import type * as Zlib from 'zlib';

// node:zlib, loaded when a compressed rollout is first read: the capture hook loads this file on every edit, and nearly
// every rollout it meets is plain.
let zlibModule: typeof Zlib | null = null;
const zlib = (): typeof Zlib => (zlibModule ??= require('zlib') as typeof Zlib);

const ZST = '.zst';
/** The largest rollout read compressed: it is held whole in memory while it is read. */
export const COMPRESSED_ROLLOUT_MAX_BYTES = 1 << 30;
/** The decompressed rollouts kept for the next read, by total bytes. */
const MEMO_BYTES = 64 << 20;

/** Whether `file` names a compressed rollout (`….jsonl.zst`). */
export function isCompressedRollout(file: string): boolean {
  return file.endsWith('.jsonl.zst');
}

/** The rollout's plain name: `….jsonl` for `….jsonl.zst`, any other name unchanged. */
export function plainRolloutPath(file: string): string {
  return isCompressedRollout(file) ? file.slice(0, -ZST.length) : file;
}

/** Whether a directory entry is a rollout to read: a `.jsonl`, or a `.jsonl.zst` whose plain name `has` not got. */
export function isRolloutName(name: string, has: (name: string) => boolean): boolean {
  return name.endsWith('.jsonl') || (isCompressedRollout(name) && !has(name.slice(0, -ZST.length)));
}

/** `items` without each compressed rollout whose plain one is among them. */
export function preferPlainRollouts<T>(items: T[], fileOf: (item: T) => string): T[] {
  const plain = new Set(items.map(fileOf).filter((f) => !isCompressedRollout(f)));
  return items.filter((x) => !isCompressedRollout(fileOf(x)) || !plain.has(plainRolloutPath(fileOf(x))));
}

/** The rollout a path names as it is on disk now: the plain file, else the compressed one, else null. */
export function existingRollout(file: string): string | null {
  const plain = plainRolloutPath(file);
  if (fs.existsSync(plain)) return plain;
  return fs.existsSync(plain + ZST) ? plain + ZST : null;
}

/** A rollout open for reads at byte offsets of its content: the plain file's bytes, or the compressed one's decompressed.
 *  `stat` is the file's own (its size the compressed size), which dates the content. */
export interface RolloutReader {
  size: number;
  stat: fs.Stats;
  read(buf: Buffer, position: number): number;
  close(): void;
}

/** Opens a rollout for reads; throws when it cannot be read, with the reason for a compressed one. */
export function openRollout(file: string): RolloutReader {
  if (!isCompressedRollout(file)) {
    const fd = fs.openSync(file, 'r');
    try {
      const stat = fs.fstatSync(fd);
      return { size: stat.size, stat, read: (buf, position) => fs.readSync(fd, buf, 0, buf.length, position), close: () => fs.closeSync(fd) };
    } catch (e) {
      fs.closeSync(fd);
      throw e;
    }
  }
  const stat = fs.statSync(file);
  const { bytes } = rolloutContent(file, stat);
  return {
    size: bytes.length, stat,
    read: (buf, position) => position >= bytes.length ? 0 : bytes.copy(buf, 0, position, Math.min(bytes.length, position + buf.length)),
    close: () => {},
  };
}

/**
 * A rollout's first `max` bytes of content, and whether they are all of it (it is shorter than `max`). A compressed one is
 * decoded only as far as it must be: zstd decodes a frame in order, and node:zlib decodes the start of a frame that is
 * cut short, so a prefix of the file decodes to a prefix of its content. The prefix read grows fourfold until it decodes
 * `max` bytes or is the whole file. zstd hands its output out a block at a time (at most 128 KiB of content each), so a
 * compressed rollout damaged after its first block still has a head, as a plain one with a torn tail has: the session
 * lists, and its integrity report and doctor say why the rest cannot be read. Every listing
 * reads each rollout's head (session.ts resolveSessionId): decompressing all of each cost 240 ms on 200 rollouts.
 */
export function rolloutHead(file: string, max: number): { bytes: Buffer; whole: boolean } {
  const unzstd = isCompressedRollout(file) ? zstdDecompress() : null;
  const st = unzstd ? fs.statSync(file) : null;
  const kept = st && memo.get(file);
  // One whose head would not decompress is not read again while it is unchanged: every listing reads each rollout's
  // head, and the prefix reads below grow to the whole file before they give up. One damaged after its head still has it.
  const known = st && failed.get(file);
  if (st && known?.head && sameFile(known, st)) throw new Error(known.reason);
  if (unzstd && st && !(kept && sameFile(kept, st))) {
    const fd = fs.openSync(file, 'r');
    try {
      for (let take = max >> 2; ; take *= 4) {
        const prefix = Buffer.alloc(Math.min(take, st.size));
        const n = fs.readSync(fd, prefix, 0, prefix.length, 0);
        // A short read is the file's end: one cut shorter since its stat was taken is all read here, not read again forever.
        const end = n >= st.size || n < prefix.length;
        let out: Buffer | null = null;
        try { out = unzstd(prefix.subarray(0, n), { maxOutputLength: COMPRESSED_ROLLOUT_MAX_BYTES, finishFlush: cutShortOk() }); } catch { /* the whole file says why */ }
        if (out && (out.length >= max || end)) return { bytes: out.subarray(0, max), whole: out.length < max };
        if (end) break;
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  let r: RolloutReader;
  try { r = openRollout(file); }
  catch (e) {
    // The prefix reads decoded nothing, to the whole file: its head is what will not decompress.
    const f = st && failed.get(file);
    if (f && sameFile(f, st)) f.head = true;
    throw e;
  }
  try {
    const b = Buffer.alloc(max);
    const n = r.read(b, 0);
    return { bytes: b.subarray(0, n), whole: n < max };
  } finally {
    r.close();
  }
}

/** The file a memo entry was read from: ctime too, so a file rewritten in place with its size and mtime kept is new. */
interface FileKey { ino: number; size: number; mtimeMs: number; ctimeMs: number }
const fileKey = (st: fs.Stats): FileKey => ({ ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs });
const sameFile = (x: FileKey, st: fs.Stats): boolean => x.ino === st.ino && x.size === st.size && x.mtimeMs === st.mtimeMs && x.ctimeMs === st.ctimeMs;
/** `damage`: why only the start of it decoded (`decompress`), or null when all of it did. */
const memo = new Map<string, FileKey & { bytes: Buffer; damage: string | null }>();
let memoBytes = 0;
/** The rollouts that would not decompress, with why, kept while they total FAILED_BYTES of path and reason: one is not
 *  read again while it is unchanged. */
const failed = new Map<string, FileKey & { reason: string; head?: boolean }>();
let failedBytes = 0;
const FAILED_BYTES = 1 << 20;

/** A compressed rollout's content, decompressed: from the memo while the file is unchanged. */
function rolloutContent(file: string, st: fs.Stats): { bytes: Buffer; damage: string | null } {
  const kept = memo.get(file);
  if (kept && sameFile(kept, st)) {
    memo.delete(file);
    memo.set(file, kept);
    return kept;
  }
  const known = failed.get(file);
  if (known && sameFile(known, st)) throw new Error(known.reason);
  let bytes: Buffer, damage: string | null;
  // Read outside the try: a read that fails (a passing EMFILE or EIO) is not a rollout that will not decompress.
  const raw = fs.readFileSync(file);
  try {
    ({ bytes, damage } = decompress(raw));
    forgetFailure(file);
  } catch (e) {
    const reason = (e as Error).message;
    forgetFailure(file);
    for (const k of failed.keys()) {
      if (failedBytes + file.length + reason.length <= FAILED_BYTES) break;
      forgetFailure(k);
    }
    failed.set(file, { ...fileKey(st), reason });
    failedBytes += file.length + reason.length;
    throw new Error(reason);
  }
  if (kept) { memo.delete(file); memoBytes -= kept.bytes.length; }
  if (bytes.length <= MEMO_BYTES) {
    for (const [k, v] of memo) {
      if (memoBytes + bytes.length <= MEMO_BYTES) break;
      memo.delete(k);
      memoBytes -= v.bytes.length;
    }
    memo.set(file, { ...fileKey(st), bytes, damage });
    memoBytes += bytes.length;
  }
  return { bytes, damage };
}

function forgetFailure(file: string): void {
  const f = failed.get(file);
  if (f) { failed.delete(file); failedBytes -= file.length + f.reason.length; }
}

/** Decode a frame cut short up to its last whole block instead of throwing. Node 24.22 throws "unexpected end of file"
 *  for one under the default (ZSTD_e_end), as gunzip does; Node 22.15–22.23 and 24.18 decoded it either way. */
const cutShortOk = (): number => zlib().constants.ZSTD_e_flush;

/** node:zlib's zstd decoder, or null in a Node without one (before 22.15). */
function zstdDecompress(): ((b: Buffer, o?: Zlib.ZstdOptions) => Buffer) | null {
  const unzstd = (zlib() as { zstdDecompressSync?: (b: Buffer, o?: Zlib.ZstdOptions) => Buffer }).zstdDecompressSync;
  return typeof unzstd === 'function' ? unzstd : null;
}

/** zstd-decompressed `data`, with why only its start decoded (`damage`) when it is cut short; or an error that says why
 *  none of it can be read, in words a person can act on. */
function decompress(data: Buffer): { bytes: Buffer; damage: string | null } {
  const unzstd = zstdDecompress();
  if (!unzstd) throw new Error(`Node ${process.versions.node} cannot decompress zstd (Node 22.15 or later can)`);
  let out: Buffer;
  try {
    out = unzstd(data, { maxOutputLength: COMPRESSED_ROLLOUT_MAX_BYTES, finishFlush: cutShortOk() });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    throw new Error(code === 'ERR_BUFFER_TOO_LARGE' ? `larger than ${COMPRESSED_ROLLOUT_MAX_BYTES >> 20} MiB decompressed`
      : `not valid zstd (${(e as Error).message})`);
  }
  // node:zlib decodes a frame cut short without an error, up to its last whole block, so a cut file is told by the size
  // its frame states.
  const stated = frameContentSize(data);
  return { bytes: out, damage: stated !== null && out.length < stated ? `truncated: ${out.length} of the ${stated} bytes its zstd frame states` : null };
}

/** The decompressed size the first zstd frame states in its header (RFC 8878 §3.1.1.1), or null when it states none. */
function frameContentSize(b: Buffer): number | null {
  if (b.length < 6 || b.readUInt32LE(0) !== 0xfd2fb528) return null;
  const fhd = b[4];
  const single = (fhd >> 5) & 1;
  const fcsBytes = [single ? 1 : 0, 2, 4, 8][fhd >> 6];
  if (!fcsBytes) return null;
  const at = 5 + (single ? 0 : 1) + [0, 1, 2, 4][fhd & 3];
  if (b.length < at + fcsBytes) return null;
  if (fcsBytes === 1) return b[at];
  if (fcsBytes === 2) return b.readUInt16LE(at) + 256;
  if (fcsBytes === 4) return b.readUInt32LE(at);
  const n = b.readBigUInt64LE(at);
  return n > BigInt(Number.MAX_SAFE_INTEGER) ? null : Number(n);
}

/** Why a compressed rollout cannot be read in full, or null when it can (or is not compressed). Reads it when this process
 *  has not yet. */
export function rolloutReadError(file: string): string | null {
  if (!isCompressedRollout(file)) return null;
  try {
    return rolloutContent(file, fs.statSync(file)).damage;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : (e as Error).message;
  }
}

/** A compressed rollout's content size: as its zstd frame states it, read from the frame's header alone (Codex's always
 *  states it), else decompressed; null when it cannot be read. What sync lists it at (sync.ts), the size of the plain
 *  file it stands for. A file of several frames (pzstd writes them; Codex writes one) lists at its first frame's size:
 *  what Node 24.18 and before decode of it, while Node 24.22 decodes every frame. */
export function compressedRolloutSize(file: string): number | null {
  try {
    // The longest frame header: magic number, descriptor, window, dictionary id and content size.
    const head = Buffer.alloc(18);
    const fd = fs.openSync(file, 'r');
    let n: number;
    try {
      n = fs.readSync(fd, head, 0, head.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    return frameContentSize(head.subarray(0, n)) ?? openRollout(file).size;
  } catch {
    return null;
  }
}
