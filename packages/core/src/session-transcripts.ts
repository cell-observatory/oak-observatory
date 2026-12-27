/**
 * The other conversations a session holds, which the session docs pane lists beside its files: the session's subagents,
 * each with its status and transcript, and a Codex session's saved side chats.
 *
 * Where each agent keeps them:
 *   - Claude Code writes a subagent's turns to `<project>/<session>/subagents/agent-<id>.jsonl` (subagents.ts reads them
 *     for the Workers list; its digests are reused here, phase and all).
 *   - Codex gives a subagent a thread and a rollout of its own. Its session_meta names the thread that spawned it
 *     (`source.subagent.thread_spawn.parent_thread_id`), its nickname, role and agent path; a subagent can spawn its own.
 *     A forked subagent's rollout starts with the history it inherited, up to `subagent_history_start_ordinal`.
 *   - A Codex side chat (0.168 and later, saved across restarts since 0.169) is a fork of its main thread with a rollout of
 *     its own: session_meta has `attached_thread: true` and `forked_from_id` = the main thread, and `thread_source` is
 *     `tui_side_chat`. Its own records follow a user-role boundary message whose first line is "Side conversation
 *     boundary."; anything before it is the main thread's history.
 * Read in Codex's source at rust-v0.174.0: protocol/src/protocol.rs (SessionMeta, SubAgentSource), rollout/src/list.rs
 * (attached_to_thread_id), context-fragments/src/side_conversation.rs, tui/src/app/sidebar_subagents.rs and
 * sidebar_agent_status.rs.
 */
import * as fs from 'fs';
import * as path from 'path';
import { codexHome, codexRolloutHead, codexThreadNames, recentCodexRollouts } from './codex';
import { codexPromptText, codexTranscriptFile } from './codex-events';
import { conversationEvents, type ConversationOptions, type ConversationResult } from './conversation';
import { graphemeHead } from './graphemes';
import { isCompressedRollout, openRollout } from './rollout-file';
import { isMirroredTranscript } from './session';
import { isSafeSessionId } from './store';
import { findSubagentsDir, subagentDigests } from './subagents';

export type SessionTranscriptKind = 'subagent' | 'side-chat';
/** Codex's sidebar words, lower case: a turn at work (or not started yet), the last turn done, failed, or stopped. */
export type SessionTranscriptStatus = 'running' | 'done' | 'failed' | 'stopped';

export interface SessionTranscript {
  kind: SessionTranscriptKind;
  agent: 'claude' | 'codex';
  /** Claude Code's agentId, or the Codex thread's id. */
  id: string;
  /** Claude Code: the spawn's description, else its agent type. Codex: the agent path, else nickname and role, as
   *  Codex's sidebar names a subagent; a side chat's name, else its first prompt. */
  title: string;
  status: SessionTranscriptStatus;
  /** When it was spawned or opened, ms. */
  ts: number;
  /** Its own file: the subagent's transcript, or the Codex thread's rollout. */
  file: string;
  /** The thread that spawned it (for a nested Codex subagent, another subagent), or the one a side chat belongs to. */
  parent: string;
  /** 1 for the session's own subagents and side chats, 2 for theirs, and so on. */
  depth: number;
}

/** The first line of the boundary between a side chat's inherited history and its own turns. */
export const SIDE_CHAT_BOUNDARY = 'Side conversation boundary.';

/** Running first, then the rest, each in the order they started: the order of Codex's sidebar chooser. */
const byActivity = (list: SessionTranscript[]): SessionTranscript[] =>
  list.map((t, i) => ({ t, i })).sort((a, b) => Number(b.t.status === 'running') - Number(a.t.status === 'running') || a.i - b.i).map((x) => x.t);

/**
 * The subagents and side chats of `session`, on this machine. Claude Code sessions have subagents only; side chats are
 * Codex's. Subagents come running first, then in spawn order; side chats oldest first and without archived ones, as
 * Codex lists them.
 */
export function listSessionTranscripts(session: string, o: { agent: string; cwd: string | null }): { subagents: SessionTranscript[]; sideChats: SessionTranscript[] } {
  if (o.agent === 'codex') return codexTranscripts(session);
  if (!o.cwd) return { subagents: [], sideChats: [] };
  const subagents = subagentDigests(o.cwd, session).map((d, i, all): SessionTranscript => ({
    kind: 'subagent', agent: 'claude', id: d.agentId,
    title: (d.description || d.agentType || d.agentId).replace(/\s+/g, ' ').trim(),
    status: d.running ? 'running' : d.phase === 'errored' ? 'failed' : 'done',
    ts: d.ts ?? 0,
    file: claudeAgentFile(o.cwd!, session, d.agentId) ?? '',
    parent: session, depth: 1,
  })).filter((t) => t.file);
  return { subagents: byActivity(subagents.sort((a, b) => a.ts - b.ts || a.id.localeCompare(b.id))), sideChats: [] };
}

function claudeAgentFile(cwd: string, session: string, agentId: string): string | null {
  const dir = findSubagentsDir(cwd, session);
  return dir ? path.join(dir, `agent-${agentId}.jsonl`) : null;
}

interface ChildMeta {
  id?: unknown; timestamp?: unknown; forked_from_id?: unknown; attached_thread?: unknown; agent_nickname?: unknown; agent_role?: unknown;
  agent_path?: unknown; subagent_history_start_ordinal?: unknown;
  source?: { subagent?: { thread_spawn?: { parent_thread_id?: unknown; agent_nickname?: unknown; agent_role?: unknown; agent_type?: unknown; agent_path?: unknown } } } | unknown;
}

const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/** Codex's name for a subagent (tui/src/app/sidebar_subagents.rs): its agent path without `/root/`, else
 *  `nickname [role]`, else its id. */
function codexAgentName(m: ChildMeta, id: string): string {
  const spawn = (m.source as { subagent?: { thread_spawn?: Record<string, unknown> } } | undefined)?.subagent?.thread_spawn ?? {};
  const agentPath = str(m.agent_path) || str(spawn.agent_path);
  if (agentPath) return agentPath.startsWith('/root/') ? agentPath.slice('/root/'.length) : agentPath;
  const nick = str(m.agent_nickname) || str(spawn.agent_nickname);
  const role = str(m.agent_role) || str(spawn.agent_role) || str(spawn.agent_type);
  return nick && role ? `${nick} [${role}]` : nick || (role ? `[${role}]` : id);
}

/** Only the current home's file stamps and parent/name facts, not rollout text. Entries go when their files do.
 *  Keeping this inventory together avoids evicting the next head needed by a listing of more than 1,024 rollouts. */
let childHome = '';
interface ChildHead { stamp: string; meta: ChildMeta | null; provenance?: ReturnType<typeof isMirroredTranscript>; cwdExists?: boolean }
let childHeads = new Map<string, ChildHead>();

function codexChildren(): Map<string, ChildHead> {
  const home = codexHome();
  if (home !== childHome) { childHome = home; childHeads.clear(); }
  const current: typeof childHeads = new Map();
  for (const file of recentCodexRollouts(Number.MAX_SAFE_INTEGER)) {
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch { continue; }
    const stamp = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    const cached = childHeads.get(file);
    if (cached?.stamp === stamp) { current.set(file, cached); continue; }
    // A head that could not be read (a passing EMFILE or EIO) is not kept: a finished subagent's file never changes again,
    // so it would stay out of the list for good. The next listing reads it again.
    const head = codexRolloutHead(file, true);
    if (!head) continue;
    const m = head.meta as ChildMeta | null | undefined;
    const spawn = (m?.source as { subagent?: { thread_spawn?: Record<string, unknown> } } | undefined)?.subagent?.thread_spawn;
    // Retain just the fields the chooser needs, including a null for an unreadable or unrelated head.
    const meta: ChildMeta | null = m && (str(spawn?.parent_thread_id) || m.attached_thread === true) ? { id: str(m.id), timestamp: str(m.timestamp),
      forked_from_id: str(m.forked_from_id), attached_thread: m.attached_thread === true,
      agent_path: str(m.agent_path), agent_nickname: str(m.agent_nickname), agent_role: str(m.agent_role),
      subagent_history_start_ordinal: typeof m.subagent_history_start_ordinal === 'number' ? m.subagent_history_start_ordinal : undefined,
      source: { subagent: { thread_spawn: { parent_thread_id: str(spawn?.parent_thread_id),
        agent_path: str(spawn?.agent_path), agent_nickname: str(spawn?.agent_nickname),
        agent_role: str(spawn?.agent_role), agent_type: str(spawn?.agent_type) } } } } : null;
    current.set(file, { stamp, meta });
  }
  childHeads = current;
  return current;
}

function codexTranscripts(session: string): { subagents: SessionTranscript[]; sideChats: SessionTranscript[] } {
  const children = new Map<string, { id: string; file: string; meta: ChildMeta }[]>();
  const side: { id: string; file: string; meta: ChildMeta }[] = [];
  const archive = path.join(codexHome(), 'archived_sessions') + path.sep;
  const ids = new Set<string>([session]);
  for (const [file, head] of codexChildren()) {
    const meta = head.meta;
    const id = str(meta?.id);
    if (!meta || ids.has(id) || !isSafeSessionId(id)) continue;
    const spawn = (meta.source as { subagent?: { thread_spawn?: { parent_thread_id?: unknown } } } | undefined)?.subagent?.thread_spawn;
    const parent = str(spawn?.parent_thread_id);
    const sideChat = !parent && meta.attached_thread === true && meta.forked_from_id === session && !file.startsWith(archive);
    if (!parent && !sideChat) continue;
    const cwdExists = !!head.provenance?.recordedCwd && fs.existsSync(head.provenance.recordedCwd);
    if (!head.provenance || head.cwdExists !== cwdExists) {
      head.provenance = isMirroredTranscript(file);
      head.cwdExists = !!head.provenance.recordedCwd && fs.existsSync(head.provenance.recordedCwd);
    }
    if (head.provenance.mirrored) continue;
    ids.add(id);
    if (sideChat) side.push({ id, file, meta });
    else children.set(parent, [...(children.get(parent) ?? []), { id, file, meta }]);
  }
  const started = (m: ChildMeta): number => Date.parse(str(m.timestamp)) || 0;
  const subagents: SessionTranscript[] = [];
  // The spawn tree, depth first; `seen` guards against a cycle in damaged metadata.
  const seen = new Set<string>([session]);
  const walk = (parent: string, depth: number): void => {
    for (const c of (children.get(parent) ?? []).sort((a, b) => started(a.meta) - started(b.meta) || a.id.localeCompare(b.id))) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      const facts = codexThreadFacts(c.file, ownStartOf(c.meta, 'subagent'));
      subagents.push({ kind: 'subagent', agent: 'codex', id: c.id, title: codexAgentName(c.meta, c.id), status: facts.status ?? 'running',
        ts: started(c.meta), file: c.file, parent, depth });
      walk(c.id, depth + 1);
    }
  };
  walk(session, 1);
  const names = side.length ? codexThreadNames() : new Map<string, string>();
  const sideChats = side.sort((a, b) => started(a.meta) - started(b.meta) || a.id.localeCompare(b.id)).map((c): SessionTranscript => {
    const facts = codexThreadFacts(c.file, ownStartOf(c.meta, 'side-chat'));
    // A fork copies its main thread's name; only a name of its own (a /rename) names the side chat.
    const name = names.get(c.id);
    const own = name && name !== names.get(session) ? name : '';
    return { kind: 'side-chat', agent: 'codex', id: c.id, title: own || facts.prompt || 'Side chat', status: facts.status ?? 'done',
      ts: started(c.meta), file: c.file, parent: session, depth: 1 };
  });
  return { subagents: byActivity(subagents), sideChats };
}

// --- a Codex thread's own history, read from its rollout ------------------------------------------------------------------

/** Where a thread's own records start: at an ordinal (a forked subagent), after the side-chat boundary, or at the top. */
type OwnStart = { ordinal: number } | { boundary: true } | null;

function ownStartOf(m: ChildMeta, kind: SessionTranscriptKind): OwnStart {
  if (kind === 'side-chat') return { boundary: true };
  const n = m.subagent_history_start_ordinal;
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? { ordinal: n } : null;
}

interface ThreadFacts {
  /** The byte offset in the rollout where its own records start; -1 until found. */
  start: number;
  /** The last turn's state, from its own task_started / task_complete / turn_aborted; null before its first turn. */
  status: SessionTranscriptStatus | null;
  /** Its first own prompt's first line, at most PROMPT_CHARS. */
  prompt: string;
}

interface ThreadScan extends ThreadFacts { ino: number; size: number; mtimeMs: number; offset: number; key: string; stamp: string; tail: Buffer }

const threadStamp = (st: fs.Stats): string => `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;

/** The bytes just before where a scan stopped (at most TAIL_BYTES): a rollout that grew is read on from there only while
 *  they are as the scan left them. Codex only appends; another tool can rewrite a rollout in place, on the same inode,
 *  longer than it was, and the scan read on from inside that new text, with the facts of the old. */
const TAIL_BYTES = 256;
function tailBefore(r: ReturnType<typeof openRollout>, offset: number): Buffer {
  const b = Buffer.alloc(Math.min(TAIL_BYTES, offset));
  return b.subarray(0, b.length ? r.read(b, offset - b.length) : 0);
}

/** Rollouts scanned, each with where its scan stopped: a growing rollout is read on from there. Entries are small
 *  (offsets, a status and a prompt of at most PROMPT_CHARS UTF-16 units), so a count bounds the bytes. */
const scans = new Map<string, ThreadScan>();
const SCANS_MAX = 512;
const PROMPT_CHARS = 120;
const LIFECYCLE = /"type":"(?:task_started|turn_started|task_complete|turn_complete|turn_aborted)"/;

function inputText(p: { content?: unknown; message?: unknown }): string {
  if (typeof p.message === 'string') return p.message;
  return (Array.isArray(p.content) ? p.content : []).map((b: { text?: unknown }) => (typeof b?.text === 'string' ? b.text : '')).filter(Boolean).join('\n');
}

/**
 * A Codex thread's state from its rollout: where its own records start, its last turn's state and its first own prompt.
 * One forward pass, kept per file and continued from where it stopped while the rollout only grows. A side chat's own
 * records start after its first boundary message: Codex writes it before the side chat's first turn, and deletes a
 * saved side chat whose boundary it could not write (tui/src/app_server_session.rs), so until it is read nothing is.
 */
function codexThreadFacts(file: string, own: OwnStart): ThreadFacts {
  const key = JSON.stringify(own);
  // Opening a compressed rollout can decode it all. The derived facts outlive that decoded-byte cache.
  let scan = scans.get(file);
  try {
    if (scan?.key === key && scan.stamp === threadStamp(fs.statSync(file))) {
      scans.delete(file); scans.set(file, scan);
      return { start: scan.start, status: scan.status, prompt: scan.prompt };
    }
  } catch { return { start: -1, status: null, prompt: '' }; }
  let r: ReturnType<typeof openRollout>;
  try { r = openRollout(file); } catch { return { start: -1, status: null, prompt: '' }; }
  try {
    const st = r.stat;
    if (!scan || scan.key !== key || isCompressedRollout(file) || scan.ino !== st.ino || r.size < scan.size || (r.size === scan.size && scan.stamp !== threadStamp(st))
      || !tailBefore(r, scan.offset).equals(scan.tail)) {
      scan = { key, ino: st.ino, size: 0, mtimeMs: 0, stamp: '', offset: 0, start: own ? -1 : 0, status: null, prompt: '', tail: Buffer.alloc(0) };
    }
    const chunk = Buffer.alloc(1 << 20);
    let carry = Buffer.alloc(0);
    let at = scan.offset;
    let lineAt = scan.offset;
    while (at < r.size) {
      const n = r.read(chunk, at);
      if (!n) break;
      at += n;
      carry = carry.length ? Buffer.concat([carry, chunk.subarray(0, n)]) : Buffer.from(chunk.subarray(0, n));
      let from = 0, nl: number;
      while ((nl = carry.indexOf(10, from)) >= 0) {
        const line = carry.toString('utf8', from, nl);
        const pos = lineAt;
        lineAt += nl + 1 - from;
        from = nl + 1;
        if (scan.start < 0) {
          // Still in the inherited history: only where it ends is wanted.
          if (own && 'ordinal' in own) {
            // The record's own ordinal comes before its payload, and one inside a string is escaped (\"ordinal\").
            const m = /"ordinal":(\d+)/.exec(line);
            if (m && Number(m[1]) >= own.ordinal) scan.start = pos;
            else continue;
          } else {
            if (line.includes(SIDE_CHAT_BOUNDARY)) {
              try {
                const o = JSON.parse(line); const p = o?.payload ?? {};
                if (o?.type === 'response_item' && p.type === 'message' && p.role === 'user' && inputText(p).split('\n')[0].trim() === SIDE_CHAT_BOUNDARY) scan.start = lineAt;
              } catch { /* a torn line is not the boundary */ }
            }
            continue;
          }
        }
        if (LIFECYCLE.test(line)) {
          try {
            const o = JSON.parse(line); const p = o?.payload ?? {};
            if (o?.type === 'event_msg') {
              if (p.type === 'task_started' || p.type === 'turn_started') scan.status = 'running';
              else if (p.type === 'task_complete' || p.type === 'turn_complete') scan.status = p.error ? 'failed' : 'done';
              else if (p.type === 'turn_aborted') scan.status = 'stopped';
            }
          } catch { /* a torn line */ }
        } else if (!scan.prompt && (line.includes('"role":"user"') || line.includes('"user_message"'))) {
          try {
            const o = JSON.parse(line); const p = o?.payload ?? {};
            const user = (o?.type === 'response_item' && p.type === 'message' && p.role === 'user') || (o?.type === 'event_msg' && p.type === 'user_message');
            const text = user ? codexPromptText(inputText(p)) : null;
            if (text) scan.prompt = graphemeHead(text.split('\n')[0].trim(), PROMPT_CHARS);
          } catch { /* a torn line */ }
        }
      }
      carry = carry.subarray(from);
    }
    scan.offset = lineAt;
    scan.tail = tailBefore(r, lineAt);
    scan.size = r.size;
    scan.mtimeMs = st.mtimeMs;
    scan.stamp = threadStamp(st);
    scans.delete(file);
    if (scans.size >= SCANS_MAX) scans.delete(scans.keys().next().value!);
    scans.set(file, scan);
    return { start: scan.start, status: scan.status, prompt: scan.prompt };
  } finally {
    r.close();
  }
}

/** Where the first record of OAK's converted transcript (codex-events.ts) that came from `rawStart` or later in the
 *  rollout starts: each record carries the rollout offset it came from (`sourceOffset`). Read from the top until it is
 *  found, so only the inherited history is read; the file's size when no record is that late yet. */
function derivedFrom(derived: string, rawStart: number): number {
  if (rawStart <= 0) return 0;
  const fd = fs.openSync(derived, 'r');
  try {
    const chunk = Buffer.alloc(1 << 20);
    let carry = Buffer.alloc(0), at = 0, lineAt = 0, n: number;
    while ((n = fs.readSync(fd, chunk, 0, chunk.length, at)) > 0) {
      at += n;
      carry = Buffer.concat([carry, chunk.subarray(0, n)]);
      let from = 0, nl: number;
      while ((nl = carry.indexOf(10, from)) >= 0) {
        const m = /"sourceOffset":(\d+)/.exec(carry.toString('utf8', from, nl));
        if (m && Number(m[1]) >= rawStart) return lineAt;
        lineAt += nl + 1 - from;
        from = nl + 1;
      }
      carry = carry.subarray(from);
    }
    return lineAt;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * A subagent's or side chat's transcript as conversation events (conversation.ts), the shape the Observatory's
 * conversation rows draw: its own records only, from its own file. `opts` takes the conversation reader's turn window
 * (`limit`) and an incremental cursor (`since`).
 */
export function sessionTranscriptEvents(t: SessionTranscript, opts: Pick<ConversationOptions, 'limit' | 'since'> = {}): ConversationResult {
  if (t.agent === 'claude') return conversationEvents(t.id, { ...opts, transcript: { file: t.file, agent: 'claude' } });
  const derived = codexTranscriptFile(t.file);
  if (!derived) return { events: [], turns: 0, agent: 'codex', transcriptPath: null, cursor: null, truncated: 0 };
  const facts = codexThreadFacts(t.file, ownStartOf((codexRolloutHead(t.file)?.meta ?? {}) as ChildMeta, t.kind));
  // Not found yet (a side chat whose boundary is still being written): nothing of its own to show.
  const from = facts.start < 0 ? fs.statSync(derived).size : derivedFrom(derived, facts.start);
  return conversationEvents(t.id, { ...opts, transcript: { file: derived, agent: 'codex', from } });
}
