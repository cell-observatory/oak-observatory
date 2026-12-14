/**
 * One session's tracelet, read in sections: what `oak tracelet --session <id>` shows, and what the terminal app, VS Code
 * and JetBrains read through its `--json`.
 *
 *   activity   the session's prompts, replies and tool calls: the Feed's own rows (feed.ts liveFeed)
 *   edits      the edit log (log.jsonl): file, time, tool, and its state
 *   logs       OAK's own records of the session, each labelled with the file it came from
 *   versions   the file versions in blobs/ (and staging/) that the edits refer to
 *   sync       whether it is a copy oak sync fetched from another machine, its generation, and when it last synced
 *
 * Read only: nothing in the tracelet is written (the activity rows come through the Feed, which keeps the derived caches
 * every view of a session keeps). Bounded: each list section holds the newest `limit` entries, in time order (oldest of
 * them first), and says how many older ones it left out. A copy oak sync fetched from another machine is read as it is
 * held here.
 */
import * as fs from 'fs';
import * as path from 'path';
import { readLog, storeDir, sessionReplica, sessionGeneration, rootDir, type EditStatus } from './store';
import { liveFeed, type FeedEntry } from './feed';
import { findTranscript } from './observe';
import { transcriptForSession } from './asks';
import { headCwd } from './sync';
import { readLines } from './fscache';

export const TRACELET_SECTIONS = ['activity', 'edits', 'logs', 'versions', 'sync'] as const;
export type TraceletSection = (typeof TRACELET_SECTIONS)[number];
/** How many entries a list section holds when no limit is given. */
export const TRACELET_LIMIT = 200;

/** A list section: the newest `limit` entries, oldest first; `total` is how many the tracelet holds, `truncated` how many
 *  older ones were left out. */
export interface TraceletList<T> {
  entries: T[];
  total: number;
  truncated: number;
  /** Set when the section can only be partial, and why. */
  note?: string;
}

export interface TraceletEdit {
  id: number;
  ts: number;
  tool: string;
  file: string;
  status: EditStatus;
}

export type TraceletLogSource = 'capture-events.jsonl' | 'attention-log.jsonl' | 'attention.json' | 'capture-skips' | 'log.jsonl' | 'ignore-sweep.json';

export interface TraceletLogEntry {
  ts: number;
  /** The file (or folder) of the tracelet the entry came from. */
  source: TraceletLogSource;
  kind: string;
  text: string;
}

export interface TraceletVersion {
  /** When the first edit that names it was recorded (or, in staging, when the snapshot was taken). */
  ts: number;
  file: string;
  hash: string;
  /** Its size in bytes; null when the tracelet no longer holds it. */
  size: number | null;
  /** The first edit that names it; null for one in staging, which no edit names yet. */
  edit: number | null;
  staging?: true;
}

export interface TraceletSync {
  /** The machine this copy was fetched from, when the tracelet is one oak sync fetched; null for this machine's own. */
  copy: { machine: string; host: string } | null;
  /** The folder's sync generation (store.ts sessionGeneration), and whether oak sync has written it down yet. */
  generation: string | null;
  generationMarked: boolean;
  /** When it last synced: for a copy, when oak sync last wrote into it here; for this machine's own, when oak sync last
   *  ran here. Null when it never did. */
  lastSyncMs: number | null;
}

export interface TraceletView {
  session: string;
  /** The folder read: this machine's tracelet of the session, or the copy oak sync keeps of another machine's; null
   *  when this machine holds neither. */
  dir: string | null;
  limit: number;
  sections: {
    activity?: TraceletList<FeedEntry>;
    edits?: TraceletList<TraceletEdit>;
    logs?: TraceletList<TraceletLogEntry>;
    versions?: TraceletList<TraceletVersion>;
    sync?: TraceletSync;
  };
}

/** The newest `limit` of `all` (in time order), as a section. */
function newest<T extends { ts: number }>(all: T[], limit: number, note?: string): TraceletList<T> {
  const sorted = all.every((e, i) => i === 0 || all[i - 1].ts <= e.ts) ? all : [...all].sort((a, b) => a.ts - b.ts);
  const entries = sorted.slice(Math.max(0, sorted.length - limit));
  return { entries, total: all.length, truncated: all.length - entries.length, ...(note ? { note } : {}) };
}

/** The lines of a JSONL file that hold anything: how many, and the last `limit` of them parsed. */
function jsonlTail(file: string, limit: number): { count: number; tail: unknown[] } {
  let lines: readonly string[];
  try {
    lines = readLines(file);
  } catch {
    return { count: 0, tail: [] };
  }
  const full = lines.filter((l) => l.trim());
  const tail: unknown[] = [];
  for (const l of full.slice(Math.max(0, full.length - limit))) {
    try {
      tail.push(JSON.parse(l));
    } catch {
      /* a line still being written */
    }
  }
  return { count: full.length, tail };
}

function json(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

function mtimeOf(p: string): number {
  try {
    return Math.floor(fs.statSync(p).mtimeMs);
  } catch {
    return 0;
  }
}

/** A capture event in a line: its kind and the short scalar fields of its payload. A long text (a prompt) is the activity
 *  section's to show, so it is left out here, not cut. */
function eventText(kind: string, payload: unknown): string {
  const parts = [kind];
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
      if ((typeof v === 'string' && v && v.length <= 120 && !v.includes('\n')) || typeof v === 'number' || typeof v === 'boolean') parts.push(`${k}=${v}`);
    }
  }
  return parts.join(' ');
}

function logEntries(dir: string, limit: number): TraceletList<TraceletLogEntry> {
  const all: TraceletLogEntry[] = [];
  let total = 0;
  const events = jsonlTail(path.join(dir, 'capture-events.jsonl'), limit);
  total += events.count;
  for (const v of events.tail as { ts?: unknown; kind?: unknown; payload?: unknown }[]) {
    if (!v || typeof v.ts !== 'number' || typeof v.kind !== 'string') continue;
    all.push({ ts: v.ts, source: 'capture-events.jsonl', kind: v.kind, text: eventText(v.kind, v.payload) });
  }
  const ledger = jsonlTail(path.join(dir, 'attention-log.jsonl'), limit);
  total += ledger.count;
  for (const v of ledger.tail as { ev?: unknown; kind?: unknown; t?: unknown; since?: unknown }[]) {
    if (!v || typeof v.t !== 'number' || (v.ev !== 'up' && v.ev !== 'down')) continue;
    const waited = v.ev === 'down' && typeof v.since === 'number' ? ` after ${Math.max(0, Math.round((v.t - v.since) / 1000))} s` : '';
    all.push({ ts: v.t, source: 'attention-log.jsonl', kind: `hand-${v.ev}`, text: `${String(v.kind ?? '')}${waited}` });
  }
  const hand = json(path.join(dir, 'attention.json')) as { kind?: unknown; message?: unknown; ts?: unknown } | undefined;
  if (hand && typeof hand.kind === 'string') {
    total++;
    all.push({ ts: typeof hand.ts === 'number' ? hand.ts : mtimeOf(path.join(dir, 'attention.json')), source: 'attention.json', kind: hand.kind, text: typeof hand.message === 'string' ? hand.message : '' });
  }
  // A capture that failed, as the capture wrote it beside the log while the log was busy, and in the log itself.
  let skipNames: string[] = [];
  try {
    skipNames = fs.readdirSync(path.join(dir, 'capture-skips')).filter((n) => n.endsWith('.json'));
  } catch {
    /* none */
  }
  for (const n of skipNames) {
    const op = json(path.join(dir, 'capture-skips', n)) as { op?: unknown; file?: unknown; reason?: unknown; ts?: unknown } | undefined;
    if (!op || op.op !== 'skip' || typeof op.ts !== 'number') continue;
    total++;
    all.push({ ts: op.ts, source: 'capture-skips', kind: 'skip', text: `${String(op.file ?? '')}: ${String(op.reason ?? '')}` });
  }
  let logLines: readonly string[] = [];
  try {
    logLines = readLines(path.join(dir, 'log.jsonl'));
  } catch {
    /* no log */
  }
  for (const l of logLines) {
    if (l.indexOf('"skip"') === -1) continue;
    try {
      const op = JSON.parse(l);
      if (op?.op !== 'skip' || typeof op.ts !== 'number') continue;
      total++;
      all.push({ ts: op.ts, source: 'log.jsonl', kind: 'skip', text: `${String(op.file ?? '')}: ${String(op.reason ?? '')}` });
    } catch {
      /* a line still being written */
    }
  }
  const sweep = json(path.join(dir, 'ignore-sweep.json')) as { dirs?: unknown } | undefined;
  if (sweep && typeof sweep === 'object') {
    total++;
    const n = Array.isArray(sweep.dirs) ? sweep.dirs.length : 0;
    all.push({ ts: mtimeOf(path.join(dir, 'ignore-sweep.json')), source: 'ignore-sweep.json', kind: 'ignore-sweep', text: `.observatoryignore checked across ${n} folder(s)` });
  }
  const list = newest(all, limit);
  return { ...list, total, truncated: total - list.entries.length };
}

function versionEntries(dir: string, edits: ReturnType<typeof readLog>, limit: number): TraceletList<TraceletVersion> {
  const byHash = new Map<string, TraceletVersion>();
  for (const r of edits) {
    for (const hash of [r.beforeBlob, r.afterBlob]) {
      if (hash && !byHash.has(hash)) byHash.set(hash, { ts: r.ts, file: r.file, hash, size: null, edit: r.id });
    }
  }
  const all = [...byHash.values()];
  // A snapshot taken before an edit that has not been recorded yet: a staging record names one file, a shell command's
  // manifest every file its walk found.
  let staged: string[] = [];
  try {
    staged = fs.readdirSync(path.join(dir, 'staging')).filter((n) => n.endsWith('.json'));
  } catch {
    /* nothing in flight */
  }
  for (const n of staged) {
    const s = json(path.join(dir, 'staging', n)) as { file?: unknown; beforeBlob?: unknown; afterBlob?: unknown; files?: unknown; ts?: unknown } | undefined;
    if (!s || typeof s !== 'object') continue;
    const ts = typeof s.ts === 'number' ? s.ts : mtimeOf(path.join(dir, 'staging', n));
    const pairs: [string, unknown][] = s.files && typeof s.files === 'object' ? Object.entries(s.files as Record<string, unknown>) : typeof s.file === 'string' ? [[s.file, s.beforeBlob], [s.file, s.afterBlob]] : [];
    for (const [file, hash] of pairs) {
      if (typeof hash === 'string' && hash && !byHash.has(hash)) {
        const v: TraceletVersion = { ts, file, hash, size: null, edit: null, staging: true };
        byHash.set(hash, v);
        all.push(v);
      }
    }
  }
  const list = newest(all, limit);
  // Sized for the window only: one stat each.
  list.entries = list.entries.map((v) => {
    try {
      return { ...v, size: fs.statSync(path.join(dir, 'blobs', v.hash)).size };
    } catch {
      return v;
    }
  });
  return list;
}

function syncSection(dir: string | null, copy: { machine: string; host: string } | null): TraceletSync {
  const gen = dir ? sessionGeneration(dir) : { gen: null, marked: false };
  let lastSyncMs: number | null = null;
  if (copy && dir) lastSyncMs = mtimeOf(dir) || null;
  else {
    const at = (json(path.join(rootDir(), 'sync', 'status.json')) as { at?: unknown } | undefined)?.at;
    lastSyncMs = typeof at === 'number' && at > 0 ? at : null;
  }
  return { copy, generation: gen.gen, generationMarked: gen.marked, lastSyncMs };
}

/**
 * The tracelet of `session`, in the sections asked for (all of them by default). `cwd` is where the session's transcript
 * is looked for first, as the Feed looks for it; the session's own folder, as its transcript records it, is tried next.
 */
export function traceletView(session: string, opts: { cwd?: string; sections?: readonly TraceletSection[]; limit?: number } = {}): TraceletView {
  const limit = Math.max(1, Math.floor(opts.limit ?? TRACELET_LIMIT));
  const want = new Set<TraceletSection>(opts.sections?.length ? opts.sections : TRACELET_SECTIONS);
  const own = storeDir(session);
  const replica = fs.existsSync(own) ? null : sessionReplica(session);
  const dir = replica ? replica.dir : fs.existsSync(own) ? own : null;
  const copy = replica ? { machine: replica.machine, host: replica.host } : null;
  const view: TraceletView = { session, dir, limit, sections: {} };
  if (want.has('activity')) {
    let cwd = opts.cwd ?? process.cwd();
    if (!findTranscript(cwd, session)) {
      const t = transcriptForSession(session);
      const recorded = t ? headCwd(t) : null;
      if (recorded) cwd = recorded;
    }
    const feed = liveFeed(cwd, session, { kind: 'session', id: '' }, { limit });
    view.sections.activity = { entries: feed.entries, total: feed.entries.length + feed.truncated, truncated: feed.truncated, ...(feed.note ? { note: feed.note } : {}) };
  }
  const edits = want.has('edits') || want.has('versions') ? readLog(session) : [];
  if (want.has('edits')) view.sections.edits = newest(edits.map((r) => ({ id: r.id, ts: r.ts, tool: r.tool, file: r.file, status: r.status })), limit);
  if (want.has('logs')) view.sections.logs = dir ? logEntries(dir, limit) : { entries: [], total: 0, truncated: 0 };
  if (want.has('versions')) view.sections.versions = dir ? versionEntries(dir, edits, limit) : { entries: [], total: 0, truncated: 0 };
  if (want.has('sync')) view.sections.sync = syncSection(dir, copy);
  return view;
}
