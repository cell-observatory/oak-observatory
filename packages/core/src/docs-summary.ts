/** Session-scoped facts for Docs. Called in the views worker, never by a terminal renderer. */
import { findTranscript, withPendingQuestion } from './observe';
import { agentPhaseDetail } from './actions';
import { readAttention } from './capture';
import { reviewEdits } from './groups';
import { sessionUsage } from './metrics';
import { sessionTaskRows } from './tasks';
import { sessionProcesses } from './processes';
import { listDelegatedRecords } from './delegated';
import { openIndex } from './index/db';
import { catchUpUsage } from './index/ingest';
import { findCodexRollout } from './codex';
import { priceUsage } from './pricing';

export function docsSessionSummary(cwd: string, session: string) {
  const transcript = findTranscript(cwd, session);
  const usage = sessionUsage(cwd, session, transcript ?? undefined);
  const waiting = readAttention(session);
  const attention = waiting ? withPendingQuestion(waiting, transcript) : null;
  const tasks = sessionTaskRows(cwd, session).map(t => ({ title: t.subject, status: t.status }));
  const processes = sessionProcesses(cwd, session).map(p => ({ title: p.command, running: p.running }));
  const records = listDelegatedRecords();
  const parents = new Set([session, ...records.filter(r => r.session === session).map(r => r.id)]);
  const agents = records.filter(r => r.parent && parents.has(r.parent)).map(r => ({
    id: r.id, session: r.session, title: r.title, state: r.state, machine: r.machine,
    // Remote paths must never be opened as local files.
    file: r.machine ? null : r.report,
  }));
  const edits = reviewEdits(session).filter(e => e.status === 'pending').map(e => ({ id: e.id, file: e.file }));
  // The same per-message list prices as oak usage, preserving model changes, cache lifetime and fast mode.
  // Refuse a stale/partial price rather than pairing it with a newer token count from the usage cursor.
  let cost: number | null = null;
  const ix = openIndex();
  if (ix.ok) try {
    catchUpUsage(ix.db, { session, transcript, rollout: findCodexRollout(session) });
    const rows = ix.db.prepare("SELECT model, provider, input, output, cache_create, cache_read, cost FROM usage_messages WHERE session_id = ? AND worker = ''")
      .all(session) as { model: string; provider: string | null; input: number; output: number; cache_create: number; cache_read: number; cost: number }[];
    const total = rows.reduce((n, r) => n + r.input + r.output + r.cache_create, 0);
    const reads = rows.reduce((n, r) => n + r.cache_read, 0);
    const known = rows.every(r => ['ollama', 'lmstudio', 'ollama-launch'].includes(r.provider ?? '') || priceUsage(
      r.provider && r.provider !== 'openai' ? `provider:${r.provider}/${r.model}` : r.model,
      { input: r.input, output: r.output, cacheWrite: r.cache_create, cacheRead: r.cache_read }).known);
    if (rows.length && known && total === usage.total && reads === usage.cacheRead) cost = rows.reduce((n, r) => n + r.cost, 0);
  } catch { /* Unavailable price does not erase the other session facts. */ } finally { ix.close(); }
  return { session, phase: transcript ? agentPhaseDetail(transcript, session).phase : 'unknown', attention,
    tasks, processes, agents, edits, usage: { ...usage, cost } };
}

export type DocsSessionSummary = ReturnType<typeof docsSessionSummary>;
