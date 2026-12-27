/**
 * The session docs pane's core, for the herdr plugin and the pane the terminal app draws: which markdown files a
 * session wrote, when an opener may open the pane beside an agent, what the pane does when focus moves, the lock that
 * keeps one pane per tab, and how a path selected in an agent's pane is resolved.
 *
 * Openers (the plugin's `pane.focused` hook, the capture hook on a session's first markdown write, the on-demand and
 * link actions) only ever open. The pane's own process is the one that retargets or ends it, and never while its
 * editor runs. Nothing here closes a pane by an id read from stored state.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DocsShellCall } from './docs-discovery';
import type { ConversationResult } from './conversation';
import type { DatabaseSync } from 'node:sqlite';
// The index modules are required where a listing reads them: the focus hook's opener, which loads this module, decides most
// focuses from the "no markdown" cache without them.
import { logPath } from './store';
import { editorKind, editorBin } from './prefs';
import { DOCS_EXTS, isDocFile, docFileKind } from './doc-file';

/** The narrowest agent pane an opener splits on its own: the split is always half the pane, so each half gets 60. */
export const DOCS_MIN_COLS = 120;
/** How long focus must rest on a pane before an opener opens beside it, re-read at the end. */
export const DOCS_DWELL_MS = 250;
/** The most of a file the pane reads. */
export const DOCS_MAX_BYTES = 1024 * 1024;
/** An `opening` lock whose opener has exited is the pane process starting: live this long after it was written. */
export const DOCS_OPENING_MS = 5000;
/** The plugin pane's title in herdr-plugin.toml, which herdr shows as its label (the startup hook matches it). */
export const DOCS_PANE_LABEL = 'OAK docs';

export { DOCS_EXTS, isDocFile, docFileKind };

export interface SessionDoc {
  file: string;
  /** The newest touch, ms. */
  ts: number;
  kind: ReturnType<typeof docFileKind>;
  access: 'written' | 'read';
}

const regularFile = (file: string): boolean => {
  try { return fs.statSync(file).isFile(); } catch { return false; }
};

/**
 * Local captured edits and successful transcript file actions, newest first. A write takes precedence over a read.
 * The focus opener asks for markdown writes only and never reads the transcript to decide whether to split.
 */
export function sessionDocsFrom(db: DatabaseSync, session: string, isFile: (file: string) => boolean = regularFile, markdownOnly = false): SessionDoc[] {
  const self = 'SELECT machine_id FROM machines WHERE is_self = 1';
  const rows = db.prepare(`SELECT file, MAX(ts) AS ts, MAX(written) AS written FROM (
      SELECT file, ts, 1 AS written FROM edits WHERE session_id = ? AND machine_id IN (${self})
      UNION ALL
      SELECT path_abs AS file, ts, category = 'edit' AS written FROM actions
        WHERE session_id = ? AND category IN ('edit', 'read') AND is_error = 0 AND path_abs IS NOT NULL AND machine_id IN (${self})
    ) ${markdownOnly ? "WHERE written = 1 AND (lower(file) LIKE '%.md' OR lower(file) LIKE '%.markdown')" : ''}
    GROUP BY file ORDER BY ts DESC, file ASC`).all(session, session) as { file: string; ts: number; written: number }[];
  return rows.filter((r) => path.isAbsolute(r.file) && isFile(r.file))
    .map((r) => ({ file: r.file, ts: Number(r.ts) || 0, kind: docFileKind(r.file), access: r.written ? 'written' : 'read' }));
}

/** Markdown destinations in conversation messages, including local file URLs and cited line ranges. */
export function docsCitations(text: string, cwd: string): string[] {
  const files = new Set<string>();
  for (const target of citationTargets(text)) {
    const r = resolveDocsLink(target, { cwd });
    if (r.ok) files.add(r.file);
  }
  return [...files];
}

const citationTargets = (text: string): string[] =>
  [...text.matchAll(/\]\((?:<([^<>\r\n]+)>|([^\s()]+))\)/g)].map(([, angled, plain]) => angled ?? plain);
/** A copy of `s` that shares no storage with the string it was cut from: V8 keeps a whole message alive for a short piece
 *  of it, and the evidence cache keeps the pieces. The JSON round trip keeps lone surrogates as they were. */
const ownString = (s: string): string => JSON.parse(JSON.stringify(s)) as string;

interface DocsEvidence {
  cursor: number | null;
  source?: string;
  citations: Map<string, number>;
  written: Map<string, number>;
  calls: Map<string, DocsShellCall>;
  polls: Map<string, DocsShellCall>;
  running: Map<string, DocsShellCall>;
  patches: Map<string, string[]>;
  start: number;
  end: number;
}
const newEvidence = (): DocsEvidence => ({ cursor: null, citations: new Map(), written: new Map(), calls: new Map(),
  polls: new Map(), running: new Map(), patches: new Map(), start: Infinity, end: 0 });
// Only citation targets and tool evidence survive a read. Long conversation messages are released.
const docsEvidence = new Map<string, DocsEvidence>();

function addConversationFiles(files: SessionDoc[], db: DatabaseSync, session: string, cwd: string, agent: string, sources: string[]) {
  const { conversationEvents } = require('./conversation') as typeof import('./conversation');
  const { extractPatchText, parseCodexPatch } = require('./codex') as typeof import('./codex');
  const { discoverDocs, docsShellCall, otherDocsWrites } = require('./docs-discovery') as typeof import('./docs-discovery');
  const found = new Map(files.map((f) => [f.file, f]));
  const inferred: DocsDiscoveryCache['inferred'] = [];
  const key = JSON.stringify([session, cwd, agent, sources]);
  let evidence = docsEvidence.get(key) ?? newEvidence();
  // Remove first so an interrupted fold cannot leave a partly advanced cursor in the cache.
  docsEvidence.delete(key);
  const read: ConversationResult = conversationEvents(session, { root: cwd, limit: Number.MAX_SAFE_INTEGER, fullText: true,
    includeSource: true, ...(evidence.cursor !== null ? { since: evidence.cursor, source: evidence.source } : {}) });
  if (read.reset || read.cursor === null) evidence = newEvidence();
  const { calls, polls, running, patches, citations, written } = evidence;
  let { start, end } = evidence;
  const add = (file: string, ts: number, access: SessionDoc['access']): void => {
    const have = found.get(file);
    found.set(file, { file, ts: Math.max(ts, have?.ts ?? 0), kind: docFileKind(file), access: have?.access === 'written' ? 'written' : access });
  };
  for (const { ts, update } of read.events) {
    if (ts > 0) { start = Math.min(start, ts); end = Math.max(end, ts); }
    if (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'user_prompt') {
      for (const target of citationTargets(update.content.text)) {
        const had = citations.get(target);
        citations.set(had === undefined ? ownString(target) : target, Math.max(ts, had ?? 0));
      }
    } else if (update.sessionUpdate === 'tool_call' && /^Bash(?: |$)/.test(update.title)) {
      const input = update.rawInput as { command?: unknown; workdir?: unknown; cwd?: unknown } | undefined;
      const workdir = input?.workdir ?? input?.cwd;
      const initial = typeof workdir === 'string' ? path.resolve(cwd, workdir) : cwd;
      const command = input?.command;
      if (ts > 0 && (typeof command === 'string' || (Array.isArray(command) && command.every((arg) => typeof arg === 'string')))) {
        calls.set(update.toolCallId, docsShellCall(command, initial, ts));
      }
    } else if (agent === 'codex' && update.sessionUpdate === 'tool_call' && /^write_stdin(?: |$)/.test(update.title)) {
      const id = (update.rawInput as { session_id?: unknown } | undefined)?.session_id;
      const call = running.get(String(id));
      if (call) polls.set(update.toolCallId, call);
    } else if (update.sessionUpdate === 'tool_call' && (update.title === 'apply_patch' || update.title.startsWith('apply_patch '))) {
      const patch = extractPatchText(update.rawInput);
      if (patch) patches.set(update.toolCallId, parseCodexPatch(patch).map((f) => path.resolve(cwd, f.moveTo ?? f.file)));
    } else if (update.sessionUpdate === 'tool_call_update') {
      const call = calls.get(update.toolCallId) ?? polls.get(update.toolCallId);
      if (call) {
        call.end = Math.max(call.end, ts);
        if (agent === 'codex') {
          // Read only the harness header. The command's stdout can contain arbitrary text.
          const text = update.content?.[0]?.content.text ?? '';
          const header = text.split(/^(?:Final output:|Output:)\s*$/m, 1)[0];
          const id = /^(?:Process running with session ID |Session ID: )(\d+)\s*$/m.exec(header)?.[1];
          if (id) running.set(id, call);
          else if (/^Process exited with code /m.test(header)) {
            for (const [sessionId, active] of running) if (active === call) running.delete(sessionId);
          }
        }
        polls.delete(update.toolCallId);
      }
      const patch = patches.get(update.toolCallId);
      if (patch && update.status === 'completed') for (const file of patch) written.set(file, Math.max(ts, written.get(file) ?? 0));
      patches.delete(update.toolCallId);
    }
  }
  Object.assign(evidence, { cursor: read.cursor, source: read.source, start, end });
  if (docsEvidence.size >= 32) docsEvidence.delete(docsEvidence.keys().next().value!);
  docsEvidence.set(key, evidence);
  // A cited file may appear or disappear without a transcript append. Resolve targets and shell write evidence again.
  for (const [target, ts] of citations) {
    const r = resolveDocsLink(target, { cwd });
    if (r.ok) add(r.file, ts, 'read');
  }
  for (const [file, ts] of written) if (regularFile(file)) add(file, ts, 'written');
  const behind = calls.size > 0 && discoverDocs({
    calls: [...calls.values()], workspace: cwd, written: (file) => found.get(file)?.access === 'written',
    excluded: otherDocsWrites(db, session, start, end),
    add(file, ts) {
      add(file, ts, 'written');
      inferred.push({ doc: found.get(file)!, mtime: ts });
    },
  });
  return { files: sortDocs([...found.values()]), inferred, behind, start: end ? start : 0, end };
}

const sortDocs = (files: SessionDoc[]): SessionDoc[] =>
  files.sort((a, b) => b.ts - a.ts || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));

export type DocsListing =
  | { ok: true; files: SessionDoc[]; behind: boolean; indexBehind: boolean; agent: string | null; title: string | null; cwd: string | null; sources: string[] }
  | { ok: false; reason: string };

/** When this process last caught the index up fully for a listing (on the monotonic clock: a wall clock stepped back
 *  would hold catch-ups off for as long as the step), and how long a listing of an unchanged session goes without doing
 *  so again. */
let listingCaughtUpAt = -Infinity;
const LISTING_CATCH_UP_MS = 30_000;
// Source stamps seen before this process's last completed catch-up, scoped by the session's store path. A clock step
// can leave unchanged files newer than caught_up_ms, and a new write older than another source's unchanged mtime.
const listingSources = new Map<string, string>();

/** Whether `session` is missing from the index, or one of its own files changed after the index last caught up. */
function sessionChange(db: DatabaseSync, session: string, getMeta: typeof import('./index/db').getMeta): { key: string; stamp: string; changed: boolean } | null {
  const meta = db.prepare(`SELECT transcript_path, rollout_path FROM sessions WHERE session_id = ? AND machine_id IN (SELECT machine_id FROM machines WHERE is_self = 1)`).get(session) as
    { transcript_path: string | null; rollout_path: string | null } | undefined;
  if (!meta) return null;
  const key = logPath(session);
  const sources = [meta.transcript_path, meta.rollout_path, key].filter((file): file is string => !!file);
  const stamp = stampsOf(sources), previous = listingSources.get(key);
  const caughtUp = Number(getMeta(db, 'caught_up_ms') ?? 0);
  // A catch-up dated after now: the clock has stepped back since, and a file it dates looks older than that catch-up.
  return { key, stamp, changed: previous !== undefined ? stamp !== previous : caughtUp > Date.now() || newestChange(sources) > caughtUp };
}

/** The newest change to any of `files`, ms. */
function newestChange(files: string[]): number {
  let newest = 0;
  for (const f of files) {
    try { newest = Math.max(newest, fs.statSync(f).mtimeMs); } catch { /* not there */ }
  }
  return newest;
}

/**
 * The index opens read-only unless `catchUp` is set. Full listings read the conversation and look for shell writes.
 * Focus checks only the index and cached discoveries. `behind` signals incomplete index or discovery results.
 */
export function listSessionDocs(session: string, opts: { catchUp?: boolean; budgetMs?: number; markdownOnly?: boolean } = {}): DocsListing {
  const { openIndexReadOnly, getMeta } = require('./index/db') as typeof import('./index/db');
  type Opened = ReturnType<typeof openIndexReadOnly> | ReturnType<typeof import('./index/api').useIndex>;
  let opened: Opened = openIndexReadOnly();
  const change = opened.ok ? sessionChange(opened.db, session, getMeta) : null;
  // An idle Docs pane lists its session every few seconds, and a catch-up walks every source on the machine: catch up
  // when the index cannot be read as it is, when this session's own files changed since it last caught up, or once in a
  // while for what they do not show (a subagent's transcript, a sync).
  if (opts.catchUp && (!opened.ok || performance.now() - listingCaughtUpAt >= LISTING_CATCH_UP_MS || !change || change.changed)) {
    if (opened.ok) opened.close();
    opened = (require('./index/api') as typeof import('./index/api')).useIndex({ budgetMs: opts.budgetMs, kick: true });
    if (opened.ok && (opened as { catchUp?: { caughtUp: boolean } }).catchUp?.caughtUp) {
      listingCaughtUpAt = performance.now();
      if (change) {
        listingSources.delete(change.key);
        if (listingSources.size >= 256) listingSources.delete(listingSources.keys().next().value!);
        // Remember the pre-read stamp: a write during catch-up must still trigger the next poll.
        listingSources.set(change.key, change.stamp);
      }
    }
  }
  if (!opened.ok) return { ok: false, reason: opened.reason };
  try {
    let files = sessionDocsFrom(opened.db, session, regularFile, opts.markdownOnly);
    const meta = opened.db.prepare(`SELECT agent, title, cwd, transcript_path, rollout_path FROM sessions WHERE session_id = ? AND machine_id IN (SELECT machine_id FROM machines WHERE is_self = 1)`).get(session) as
      { agent: string; title: string | null; cwd: string | null; transcript_path: string | null; rollout_path: string | null } | undefined;
    const caughtUp = (opened as { catchUp?: { caughtUp: boolean } }).catchUp?.caughtUp;
    const sources = [meta?.transcript_path, meta?.rollout_path, logPath(session)].filter((file): file is string => !!file);
    let indexBehind = caughtUp !== undefined ? !caughtUp : change?.changed ?? true;
    let behind = indexBehind;
    if (meta?.cwd && sources.length > 1) {
      const stamp = stampsOf(sources);
      if (opts.markdownOnly) {
        const cache = readDocsDiscovery(session);
        if (cache) {
          const seen = new Set(files.map((doc) => doc.file));
          const deadline = performance.now() + 15;
          if (cache.inferred.length) {
            const { otherDocsWrites } = require('./docs-discovery') as typeof import('./docs-discovery');
            const excluded = otherDocsWrites(opened.db, session, cache.start, cache.end);
            for (const { doc, mtime } of cache.inferred) {
              if (performance.now() >= deadline) { behind = true; break; }
              if (seen.has(doc.file)) continue;
              let st: fs.Stats;
              try { st = fs.statSync(doc.file); } catch { continue; }
              if (st.isFile() && st.mtimeMs === mtime && !excluded(doc.file)) files.push(doc);
            }
          }
          sortDocs(files);
          // A transcript append does not revoke a discovered write. Stale positives still need the file and exclusion
          // checks above, and cannot establish that the session has no markdown.
          behind ||= cache.behind || cache.stamp !== stamp;
        } else behind = true;
      } else {
        const discovered = addConversationFiles(files, opened.db, session, meta.cwd, meta.agent, sources);
        files = discovered.files;
        behind ||= discovered.behind;
        if (stamp === stampsOf(sources)) saveDocsDiscovery(session, { ...discovered, stamp });
        else { behind = true; indexBehind = true; }
      }
    }
    return { ok: true, files, behind, indexBehind, agent: meta?.agent ?? null, title: meta?.title ?? null, cwd: meta?.cwd ?? null, sources };
  } catch (e) {
    return { ok: false, reason: `the index could not be read: ${String((e as Error)?.message || e)}` };
  } finally {
    opened.close();
  }
}

// --- "this session has no markdown", remembered ----------------------------------------------------------------------

/** At most this many sessions are remembered (one small file each); the oldest go first. */
export const DOCS_NO_MD_CACHE = 256;

const stampsOf = (files: string[]): string => files.map((f) => {
  try { const st = fs.statSync(f); return `${f}\t${st.ino}\t${st.size}\t${st.mtimeMs}\t${st.ctimeMs}`; } catch { return `${f}\t-`; }
}).join('\n');

const noMdFile = (dir: string, session: string): string => path.join(dir, 'docs', 'no-md', safeId(session, 'session'));

interface DocsDiscoveryCache {
  stamp: string;
  inferred: { doc: SessionDoc; mtime: number }[];
  behind: boolean;
  start: number;
  end: number;
}

const docsDiscoveryFile = (dir: string, session: string): string =>
  path.join(dir, 'docs', 'discovery-v2', safeId(session, 'session'));

function readDocsDiscovery(session: string): DocsDiscoveryCache | null {
  try {
    const cached = JSON.parse(fs.readFileSync(docsDiscoveryFile(docsStateDir(), session), 'utf8')) as DocsDiscoveryCache;
    return Array.isArray(cached.inferred) ? cached : null;
  } catch { return null; }
}

function saveDocsDiscovery(session: string, { stamp, inferred, behind, start, end }: DocsDiscoveryCache): void {
  try {
    const dir = docsStateDir();
    const file = docsDiscoveryFile(dir, session);
    writeDocsCache(file, JSON.stringify({ stamp, inferred, behind, start, end }));
    if (inferred.length) fs.rmSync(noMdFile(dir, session), { force: true });
  } catch { /* a cache only */ }
}

/** The opener's shortcut: the session had no markdown file when its sources were exactly as they are now. */
export function docsNoMarkdownCached(dir: string, session: string): boolean {
  let text: string;
  try { text = fs.readFileSync(noMdFile(dir, session), 'utf8'); } catch { return false; }
  const files = text.split('\n').map((l) => l.split('\t')[0]).filter(Boolean);
  return files.length > 0 && stampsOf(files) === text;
}

/** Remember that `session` has no markdown file while `sources` are unchanged. Only for a listing that was not behind. */
export function noteDocsNoMarkdown(dir: string, session: string, sources: string[]): void {
  if (!sources.length) return;
  writeDocsCache(noMdFile(dir, session), stampsOf(sources));
}

function writeDocsCache(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
  const names = fs.readdirSync(path.dirname(file));
  if (names.length <= DOCS_NO_MD_CACHE) return;
  const aged = names.map((n) => { const f = path.join(path.dirname(file), n); try { return { f, t: fs.statSync(f).mtimeMs }; } catch { return { f, t: 0 }; } }).sort((a, b) => a.t - b.t);
  for (const { f } of aged.slice(0, names.length - DOCS_NO_MD_CACHE)) fs.rmSync(f, { force: true });
}

// --- when an opener opens ---------------------------------------------------------------------------------------------

export type DocsOpenReason = 'focus' | 'capture' | 'demand' | 'link';

export interface DocsOpenFacts {
  reason: DocsOpenReason;
  /** prefs.json's `docsAutoOpen` (absent is on). */
  autoOpen: boolean;
  /** The pane the opener is for. */
  target: string;
  /** The focused pane, read again after the dwell. */
  focused: string | null;
  /** The target is an agent pane: herdr knows its agent session. */
  agent: boolean;
  /** Its session's markdown files (a capture counts the file it just wrote). */
  files: number;
  /** A live docs pane holds this tab's lock. */
  live: boolean;
  /** The target pane's width in columns. */
  cols: number;
  zoomed: boolean;
  /** The user closed the docs pane beside this agent pane by hand. */
  handClosed: boolean;
}
export type DocsOpenDecision = { open: true } | { open: false; why: string };

/**
 * Whether an opener opens. The automatic openers (focus, capture) need every condition; the on-demand action and a link
 * open whatever auto-open, the width, the files or a hand close say. None opens a second pane in a tab.
 */
export function decideDocsOpen(f: DocsOpenFacts): DocsOpenDecision {
  const no = (why: string): DocsOpenDecision => ({ open: false, why });
  if (f.reason === 'demand' || f.reason === 'link') return f.live ? no('a docs pane is open in this tab') : { open: true };
  if (!f.autoOpen) return no('auto-open is off');
  if (f.focused !== f.target) return no('focus moved');
  if (!f.agent) return no('not an agent pane');
  if (f.files < 1) return no('no markdown files');
  if (f.live) return no('a docs pane is open in this tab');
  if (f.zoomed) return no('the tab is zoomed');
  if (f.cols < DOCS_MIN_COLS) return no(`the pane is narrower than ${DOCS_MIN_COLS} columns`);
  if (f.handClosed) return no('closed by hand');
  return { open: true };
}

// --- what the pane does when focus moves -------------------------------------------------------------------------------

export interface DocsPaneFacts {
  /** The docs pane, and the agent pane it shows. */
  self: string;
  agent: string;
  focused: string;
  focusedAgent: boolean;
  focusedFiles: number;
  /** The docs pane is the focused pane's right-hand neighbour in its tab. */
  neighbour: boolean;
  /** Its editor is running. */
  editing: boolean;
  /** Its agent pane closed. */
  agentGone?: boolean;
}
export type DocsPaneAction = 'stay' | 'retarget' | 'end' | 'defer';

export function decideDocsPane(f: DocsPaneFacts): DocsPaneAction {
  if (f.agentGone) return f.editing ? 'defer' : 'end';
  if (f.focused === f.self || f.focused === f.agent) return 'stay';
  if (f.editing) return 'defer';
  if (f.focusedAgent && f.focusedFiles > 0) return f.neighbour ? 'retarget' : 'end';
  return 'end';
}

export interface DocsPaneIo {
  /** What decideDocsPane needs to know about a newly focused pane. */
  facts(focused: string): Promise<Pick<DocsPaneFacts, 'focusedAgent' | 'focusedFiles' | 'neighbour'> & { agentGone?: boolean }>;
  editing(): boolean;
  retarget(pane: string): void;
  /** End the pane; `handoff` names an agent with files that took focus, beside which an opener may place a new one. */
  end(handoff?: string): void;
}

/**
 * The docs pane's reaction to focus: one decision at a time, on the newest focus only. A lookup that answers after a
 * newer focus arrived is dropped, so an answer that comes back out of order never moves or ends the pane. While the
 * editor runs nothing moves; the requests are coalesced and decided once, on the newest focus, when it exits.
 */
export function docsPaneController(self: string, agent: string, io: DocsPaneIo): {
  focus(pane: string, agentGone?: boolean): void; editorDone(): void; agent(): string; ended(): boolean;
} {
  let gen = 0;
  let latest: string | null = null;
  let gone = false;
  let waiting = false;
  let done = false;
  const decide = async (pane: string): Promise<void> => {
    const mine = ++gen;
    if (done) return;
    if (!gone && (pane === self || pane === agent)) {
      waiting = false;
      return;
    }
    let facts;
    try { facts = await io.facts(pane); } catch { return; /* herdr did not answer: the next focus decides */ }
    if (mine !== gen || done) return;
    if (facts.agentGone) gone = true;
    const action = decideDocsPane({ self, agent, focused: pane, editing: io.editing(), ...facts, agentGone: gone });
    if (action === 'defer') { waiting = true; return; }
    waiting = false;
    if (action === 'retarget') { agent = pane; gone = false; io.retarget(pane); }
    else if (action === 'end') { done = true; io.end(facts.focusedAgent && facts.focusedFiles > 0 && !gone ? pane : undefined); }
  };
  return {
    focus(pane, agentGone = false) {
      if (agentGone) gone = true;
      latest = pane;
      void decide(pane);
    },
    editorDone() {
      if (waiting && latest) {
        waiting = false;
        void decide(latest);
      }
    },
    agent: () => agent,
    ended: () => done,
  };
}

// --- the lock: one docs pane per tab ------------------------------------------------------------------------------------

export interface DocsLock {
  /** The pane process (`open`, `ended`) or the opener that took it (`opening`). */
  pid: number;
  state: 'opening' | 'open' | 'ended';
  /** The docs pane and its herdr terminal ('-' until the pane process claims the lock). */
  pane: string;
  terminal: string;
  /** The agent pane it shows, and that pane's terminal. */
  agent: string;
  agentTerminal: string;
  mtimeMs?: number;
}

const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const safeId = (id: string, what: string): string => {
  if (!SAFE_ID.test(id) || id === '.' || id === '..') throw new Error(`unusable ${what} id: ${JSON.stringify(id)}`);
  return id;
};

/** herdr's state directory for OAK's plugin: herdr gives it to the plugin's commands; others (the capture hook) find it as
 *  herdr places it, under XDG_STATE_HOME or ~/.local/state. */
export function docsStateDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.HERDR_PLUGIN_STATE_DIR) return env.HERDR_PLUGIN_STATE_DIR;
  const state = env.XDG_STATE_HOME || path.join(env.HOME || os.homedir(), '.local', 'state');
  return path.join(state, 'herdr', 'plugins', 'oak.observatory');
}

export function docsLockFile(dir: string, tab: string): string {
  return path.join(dir, 'docs', `${safeId(tab, 'tab')}.lock`);
}

export function readDocsLock(dir: string, tab: string): DocsLock | null {
  const file = docsLockFile(dir, tab);
  let text: string, mtimeMs: number;
  try {
    text = fs.readFileSync(file, 'utf8');
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch { return null; }
  const [pid, state, pane, terminal, agent, agentTerminal] = text.trim().split(/\s+/);
  if (!/^\d+$/.test(pid ?? '') || !['opening', 'open', 'ended'].includes(state)) return { pid: 0, state: 'ended', pane: '-', terminal: '-', agent: '-', agentTerminal: '-', mtimeMs };
  return { pid: Number(pid), state: state as DocsLock['state'], pane, terminal, agent, agentTerminal, mtimeMs };
}

const line = (l: DocsLock): string => `${l.pid} ${l.state} ${l.pane} ${l.terminal} ${l.agent} ${l.agentTerminal}\n`;

/** Replace the lock whole (the pane process claiming it, retargeting, or recording that it ended itself). */
export function writeDocsLock(dir: string, tab: string, l: DocsLock): void {
  const file = docsLockFile(dir, tab);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}`;
  fs.writeFileSync(tmp, line(l), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

const alive = (pid: number): boolean => {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
};

/** A pane holds the lock: its process is alive and has not ended itself, or an opener took it a moment ago. */
export function docsLockLive(l: DocsLock | null, now = Date.now(), isAlive: (pid: number) => boolean = alive): boolean {
  if (!l || l.state === 'ended') return false;
  if (l.state === 'opening') return isAlive(l.pid) || now - (l.mtimeMs ?? 0) < DOCS_OPENING_MS;
  return isAlive(l.pid);
}

const closedFile = (dir: string, agent: string, terminal: string): string =>
  path.join(dir, 'docs', 'closed', `${safeId(agent, 'pane')}@${safeId(terminal, 'terminal')}`);

export function docsHandClosed(dir: string, agent: string, terminal: string): boolean {
  try { return fs.existsSync(closedFile(dir, agent, terminal)); } catch { return false; }
}
export function markDocsHandClosed(dir: string, agent: string, terminal: string): void {
  const file = closedFile(dir, agent, terminal);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, '', { mode: 0o600 });
}
export function clearDocsHandClosed(dir: string, agent: string, terminal: string): void {
  try { fs.rmSync(closedFile(dir, agent, terminal), { force: true }); } catch { /* an unusable id was never marked */ }
}

/**
 * Take the tab's lock for an opener, exclusively. A lock a live pane holds refuses. A stale one is taken over: when its
 * pane had claimed it and died without recording that it ended itself, the user closed it by hand, and its agent pane is
 * marked so automatic openers leave it closed.
 */
export function takeDocsLock(dir: string, tab: string, entry: DocsLock, now = Date.now()): boolean {
  const file = docsLockFile(dir, tab);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(file, 'wx', 0o600);
      try { fs.writeSync(fd, line(entry)); } finally { fs.closeSync(fd); }
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const held = readDocsLock(dir, tab);
    if (held && docsLockLive(held, now)) return false;
    // Stale: one opener moves it aside (rename is atomic, so two cannot both), and a hand close is recorded once.
    const aside = `${file}.stale.${process.pid}.${Math.random().toString(36).slice(2)}`;
    try { fs.renameSync(file, aside); } catch { continue; }
    try {
      if (held?.state === 'open' && held.agent !== '-' && held.agentTerminal !== '-') markDocsHandClosed(dir, held.agent, held.agentTerminal);
    } catch { /* an unusable id: nothing to mark */ }
    fs.rmSync(aside, { force: true });
  }
  return false;
}

export function releaseDocsLock(dir: string, tab: string, pid = process.pid): void {
  const held = readDocsLock(dir, tab);
  if (held && held.pid === pid && held.state === 'opening') fs.rmSync(docsLockFile(dir, tab), { force: true });
}

// --- the opener -----------------------------------------------------------------------------------------------------------

export interface DocsOpenerIo {
  sleep(ms: number): Promise<void>;
  /** The pane focused now. */
  focused(): Promise<string | null>;
  /** The target pane as herdr has it. */
  target(): Promise<{ agent: boolean; session: string | null; terminal: string; tab: string; cols: number; zoomed: boolean }>;
  /** How many markdown files its session has. */
  files(session: string | null): Promise<number>;
  open(): Promise<void>;
}

/**
 * One opener run: the cheap facts first, then the dwell and a fresh read of focus, then the tab's lock, taken
 * exclusively, before the pane is opened. A failed open frees the lock. The on-demand action and a link skip the dwell
 * and clear a hand close.
 */
export async function runDocsOpener(o: { reason: DocsOpenReason; target: string; autoOpen: boolean; stateDir: string; io: DocsOpenerIo; files?: number }): Promise<DocsOpenDecision> {
  const auto = o.reason === 'focus' || o.reason === 'capture';
  if (auto && !o.autoOpen) return { open: false, why: 'auto-open is off' };
  const t = await o.io.target();
  const facts = (focused: string | null, files: number): DocsOpenFacts => ({
    reason: o.reason, autoOpen: o.autoOpen, target: o.target, focused, agent: t.agent, files, cols: t.cols, zoomed: t.zoomed,
    live: docsLockLive(readDocsLock(o.stateDir, t.tab)), handClosed: docsHandClosed(o.stateDir, o.target, t.terminal),
  });
  if (!auto) clearDocsHandClosed(o.stateDir, o.target, t.terminal);
  const files = o.files ?? (auto ? await o.io.files(t.session) : 0);
  // Everything but focus first, so a pane that will not open costs no dwell.
  let decision = decideDocsOpen(facts(o.target, files));
  if (!decision.open) return decision;
  if (auto) {
    await o.io.sleep(DOCS_DWELL_MS);
    decision = decideDocsOpen(facts(await o.io.focused(), files));
    if (!decision.open) return decision;
  }
  const entry: DocsLock = { pid: process.pid, state: 'opening', pane: '-', terminal: '-', agent: o.target, agentTerminal: t.terminal };
  if (!takeDocsLock(o.stateDir, t.tab, entry)) return { open: false, why: 'a docs pane is open in this tab' };
  try {
    // The hand-close mark a stale lock left is read again now that the lock is ours.
    if (auto && docsHandClosed(o.stateDir, o.target, t.terminal)) {
      releaseDocsLock(o.stateDir, t.tab);
      return { open: false, why: 'closed by hand' };
    }
    await o.io.open();
  } catch (e) {
    releaseDocsLock(o.stateDir, t.tab);
    throw e;
  }
  return { open: true };
}

// --- a selected path -----------------------------------------------------------------------------------------------------

export interface DocsLocation { file: string; line?: number; endLine?: number; col?: number }
export type DocsLink = ({ ok: true } & DocsLocation) | { ok: false; error: string };

function citedPath(s: string): { name: string; line: number; endLine?: number; col?: number } | null {
  const m = /^(.*?)(?::(\d+)(?:(?:-(\d+))|:(\d+))?|#L(\d+)(?:-L(\d+))?)$/.exec(s);
  if (!m?.[1]) return null;
  const line = Number(m[2] ?? m[5]);
  const endLine = Number(m[3] ?? m[6] ?? line);
  const col = Number(m[4] ?? 1);
  if (![line, endLine, col].every(Number.isSafeInteger) || line < 1 || endLine < line || col < 1) return null;
  return { name: m[1], line, ...(m[3] || m[6] ? { endLine } : {}), ...(m[4] ? { col } : {}) };
}

const unwrap = (s: string): string => {
  let t = s.trim();
  for (let i = 0; i < 4; i++) {
    const before = t;
    t = t.replace(/[.,;:!?]+$/, '');
    const pairs: Record<string, string> = { '"': '"', "'": "'", '`': '`', '(': ')', '[': ']', '<': '>', '{': '}' };
    const close = pairs[t[0]];
    if (close && t.length > 1 && t.endsWith(close)) t = t.slice(1, -1).trim();
    if (t === before) break;
  }
  return t;
};

function fromFileUrl(url: string): { file: string } | { error: string } {
  const m = /^file:\/\/([^/]*)(\/.*)$/.exec(url);
  if (!m) return { error: 'not a file link' };
  const host = m[1].toLowerCase();
  if (host && host !== 'localhost' && host !== os.hostname().toLowerCase()) return { error: `the link names a file on another machine (${m[1]})` };
  try { return { file: decodeURIComponent(m[2]) }; } catch { return { error: 'the link is not a valid file URL' }; }
}

/** `text` without the blank lines around it: the leading whitespace up to its last newline, and the trailing whitespace
 *  from its first newline. One pass each way: the regex this replaces backtracked quadratically on a selection of many
 *  newlines between two words (CodeQL js/polynomial-redos; 1.4 s at 40,000 lines). */
function withoutBlankEdges(text: string): string {
  let start = 0;
  for (let i = 0; i < text.length && /\s/.test(text[i]); i++) if (text[i] === '\n') start = i + 1;
  let end = text.length;
  for (let i = text.length - 1; i >= start && /\s/.test(text[i]); i--) if (text[i] === '\n') end = i;
  return text.slice(start, end);
}

/**
 * The file a selection names: the text as written (absolute, `~/…`, or relative to the agent pane's cwd), then without
 * surrounding quotes, backticks or brackets and trailing punctuation, then without any cited location.
 * Internal spaces are kept. Several lines, or several paths, open nothing. A URL is herdr's to open, except a file:// one
 * (a link handler's click), which must name a file on this machine.
 */
export function resolveDocsLink(text: string, o: { cwd: string; home?: string; isFile?: (file: string) => boolean; allowMissing?: boolean }): DocsLink {
  const isFile = o.isFile ?? regularFile;
  const home = o.home ?? os.homedir();
  const raw = withoutBlankEdges(text);
  if (!raw.trim()) return { ok: false, error: 'nothing selected' };
  if (raw.trim().includes('\n')) return { ok: false, error: 'select one line: the selection spans several' };
  const target = o.allowMissing || /^\s*file:\/\//i.test(raw) ? raw : unwrap(raw);
  const url = /^file:\/\//i.test(target.trim());
  let fileUrl: string | undefined;
  if (url) {
    const r = fromFileUrl(target.trim());
    if ('error' in r) return { ok: false, error: r.error };
    fileUrl = r.file;
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target.trim())) return { ok: false, error: 'a URL: herdr opens those itself' };
  const abs = (p: string): string => (p === '~' || p.startsWith('~/') ? path.join(home, p.slice(1)) : path.resolve(o.cwd, p));
  const tryOne = (p: string, allowMissing = false): DocsLink | null => {
    if (!p) return null;
    const file = abs(p);
    if (isFile(file)) return { ok: true, file };
    const citation = citedPath(p);
    if (citation) {
      const { name, ...location } = citation;
      const file = abs(name);
      if (allowMissing || isFile(file)) return { ok: true, file, ...location };
    }
    return allowMissing ? { ok: true, file } : null;
  };
  if (fileUrl) return tryOne(fileUrl, o.allowMissing) ?? { ok: false, error: `not an existing file: ${fileUrl}` };
  // As written, then trimmed, then unwrapped; each also without a line suffix.
  for (const p of [raw, raw.trim(), unwrap(raw)]) {
    const hit = tryOne(p);
    if (hit) return hit;
  }
  const tokens = raw.trim().split(/\s+/).map(unwrap).filter((p) => tryOne(p));
  if (tokens.length > 1) return { ok: false, error: 'several paths selected: select one' };
  if (o.allowMissing) return tryOne(raw, true)!;
  return { ok: false, error: `not an existing file: ${unwrap(raw)}` };
}

/**
 * The picker's choices: the whole tokens on the agent pane's screen that name an existing file (a path wrapped or clipped
 * at the edge is offered only if what is shown resolves), bottom of the screen first, then the session's own files.
 */
export function docsPickerChoices(screen: string, o: { cwd: string; home?: string; files?: string[]; isFile?: (file: string) => boolean }): DocsLocation[] {
  const out: DocsLocation[] = [];
  const seen = new Set<string>();
  const add = (location: DocsLocation): void => {
    if (seen.has(location.file)) return;
    seen.add(location.file);
    out.push(location);
  };
  const lines = screen.split('\n').reverse();
  for (const l of lines) {
    const tokens = l.match(/`[^`]+`|<[^<>]+>|"[^"]+"|'[^']+'|\S+/g) ?? [];
    for (const token of tokens) {
      if (!/[/.#:]/.test(token)) continue;
      const r = resolveDocsLink(token, o);
      if (r.ok) {
        const { ok, ...location } = r;
        add(location);
      }
    }
  }
  for (const file of o.files ?? []) add({ file });
  return out;
}

// --- the editor --------------------------------------------------------------------------------------------------------------

const VI_FAMILY = new Set(['vi', 'vim', 'nvim', 'gvim', 'view', 'vim.basic', 'vim.tiny', 'nvi', 'elvis', 'vis']);

/**
 * The terminal editor the docs pane runs: OAK's editor setting when it is a terminal editor, else $VISUAL, else $EDITOR
 * (each passed over when it names a GUI editor, which would return at once and leave the pane unable to tell when
 * editing ends), else the first of nvim, vim, vi and nano that `which` finds. Null when there is none.
 */
export function docsEditor(prefsEditor: string | undefined, env: NodeJS.ProcessEnv, which: (bin: string) => string | null): string | null {
  for (const ed of [prefsEditor, env.VISUAL, env.EDITOR]) {
    if (ed && ed.trim() && editorKind(ed) === 'tty') return ed.trim();
  }
  for (const bin of ['nvim', 'vim', 'vi', 'nano']) {
    const found = which(bin);
    if (found) return found;
  }
  return null;
}

/** The editor's arguments for `file`: `+N` first for the vi family only. */
export function docsEditorArgs(editor: string, file: string, line?: number): string[] {
  return line && VI_FAMILY.has(editorBin(editor)) ? [`+${line}`, file] : [file];
}

/** The first executable called `bin` on `PATH`. */
export function whichOnPath(bin: string, PATH = process.env.PATH ?? ''): string | null {
  for (const dir of PATH.split(path.delimiter)) {
    if (!dir) continue;
    const file = path.join(dir, bin);
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return file;
    } catch { /* not here */ }
  }
  return null;
}
