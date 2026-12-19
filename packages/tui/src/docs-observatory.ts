/** Pure projections of the Observatory's session facts; no reads or subprocesses on the paint path. */
import type { DocsSessionSummary, SessionTranscript } from '@oak-observatory/core';
import { renderDoc, type RenderedDoc } from './docs-content';
import { sanitizeCell } from './textwidth';

/** Also used by git rows: precomputed compact text, wrapped (never ellipsized) in list order in the herdr rail. */
export interface DocsRail { text: string; tone?: 'ok' | 'busy' | 'warn' | 'bad' }
export interface DocsJump { session: string; tab: 'observatory' | 'review'; agentId?: string; machine?: string }
export type SummaryAction = { t: 'pending'; file: string; ids: number[] }
  | { t: 'transcript'; id: string } | { t: 'agent'; jump: DocsJump; file: string | null };
export interface SummaryRow {
  id: string; label: string; rail?: DocsRail; jump: DocsJump;
  lines: string[]; items: { label: string; action: SummaryAction }[];
}
export const compactCount = (n: number): string => n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}k` : String(n);

export function observatoryRows(s: DocsSessionSummary, transcripts: SessionTranscript[]): SummaryRow[] {
  const jump: DocsJump = { session: s.session, tab: 'observatory' };
  const waiting = s.attention && ['permission', 'question', 'input'].includes(s.attention.kind) ? 1 : 0;
  const open = s.tasks.filter(t => t.status !== 'completed').length;
  const running = s.processes.filter(p => p.running).length;
  const phase = waiting ? 'blocked' : s.phase === 'awaiting-input' ? 'waiting' : s.phase;
  const rows: SummaryRow[] = [{ id: 'session', label: `Session · ${phase} · ${waiting} waiting on you · ${open} tasks open · ${running} processes running`,
    rail: { text: `⚑ ${waiting}\n☑ ${open}\n▶ ${running}`, tone: waiting ? 'warn' : phase === 'working' ? 'busy' : 'ok' }, jump,
    lines: [`State: ${phase}`, `Waiting on you: ${waiting}${waiting ? ` · ${s.attention!.kind}: ${s.attention!.message}` : ''}`,
      '', ...s.tasks.map(t => `Task · ${t.status} · ${t.title}`), ...s.processes.map(p => `Process · ${p.running ? 'running' : 'finished'} · ${p.title}`)], items: [] }];
  const files = new Map<string, number[]>();
  for (const e of s.edits) files.set(e.file, [...(files.get(e.file) ?? []), e.id]);
  rows.push({ id: 'pending', label: `Pending edits · ${s.edits.length} in ${files.size} files`,
    rail: { text: `✎ ${s.edits.length}`, tone: s.edits.length ? 'warn' : 'ok' }, jump: { ...jump, tab: 'review' },
    lines: ['OAK edits awaiting review. Enter or click a file to read its captured diffs.', ...(files.size ? [] : ['None.'])],
    items: [...files].map(([file, ids]) => ({ label: `${file} · ${ids.length} pending`, action: { t: 'pending', file, ids } })) });
  const u = s.usage;
  rows.push({ id: 'usage', label: `Usage · ${u.available === false ? 'unavailable' : `${compactCount(u.total)} tokens`} · ${u.cost === null ? 'price unavailable' : `~$${u.cost.toFixed(2)}`}`,
    rail: { text: `◔ ${u.available === false ? '?' : compactCount(u.total)}`, tone: 'ok' }, jump,
    lines: [`Tokens: ${u.total}`, `Input: ${u.input}`, `Output: ${u.output}`, `Cache creation: ${u.cacheCreation}`,
      `Cache reads (separate): ${u.cacheRead}`, `List-price estimate: ${u.cost === null ? 'unavailable or index catching up' : `~$${u.cost.toFixed(4)}`}`,
      'Tokens = input + output + cache creation. Cache reads are excluded.', 'Session turns only; subagent usage is shown in the Observatory.'], items: [] });
  const items: SummaryRow['items'] = s.agents.map(a => ({ label: `${a.title} · ${a.state}${a.machine ? ` · ${a.machine}` : ''}`,
    action: { t: 'agent', file: a.file, jump: { ...jump, session: a.session ?? s.session, ...(a.machine ? { machine: a.machine } : {}) } } }));
  // Codex subagents already represented as delegated sessions appear only once. Side chats keep their existing section.
  const subs = transcripts.filter(t => t.kind === 'subagent' && !s.agents.some(a => a.session === t.id));
  items.push(...subs.map(t => ({ label: `${t.title} · ${t.status}`, action: { t: 'transcript' as const, id: t.id } })));
  const active = s.agents.filter(a => ['working', 'starting', 'queued'].includes(a.state)).length + subs.filter(t => t.status === 'running').length;
  rows.push({ id: 'agents', label: `Agents · ${items.length} · ${active} working`, rail: { text: `⚙ ${active}`, tone: active ? 'busy' : 'ok' }, jump,
    lines: ['Enter or click an agent to read its transcript or report.', 'Alt+o on an agent pins it in the Observatory.', ...(items.length ? [] : ['None.'])], items });
  return rows;
}

export function summaryDocument(row: SummaryRow, width: number): RenderedDoc {
  const lines = [...row.lines, ...(row.items.length ? [''] : []), ...row.items.map(i => i.label)].map(sanitizeCell);
  const doc = renderDoc(lines.join('\n'), width, { markdown: false, depth: 'none' });
  const offset = row.lines.length + (row.items.length ? 1 : 0);
  doc.actions = new Map(row.items.map((item, i) => [offset + i, item.action]));
  return doc;
}
