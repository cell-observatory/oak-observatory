/**
 * A session's tracelet as the terminal shows it, in the docs pane's Tracelet tab and over the Observatory: the five
 * sections `oak tracelet --session <id> --json` reads (core tracelet.ts), in their order, each entry on one line, in
 * time order. A section holding only its newest entries says how many older ones it left out.
 *
 * Every string comes from the session and is drawn as text: no terminal control sequence it holds reaches the screen.
 */
import type * as Core from '@oak-observatory/core';
import { compactBytes, graphemeHead, relTime } from '@oak-observatory/core';
import { traceText } from './shared-trace';

/** What `oak tracelet --session <id> --json` prints: the view, marked as a copy's when it is one oak sync fetched. */
export type TraceletJson = Core.TraceletView & { source?: { kind: string; machine?: string } };

/** How often a shown tracelet is read again, at most. */
export const TRACELET_REFRESH_MS = 2000;

/** The machine a fetched copy came from, or null for this machine's own tracelet. */
export const traceletCopy = (view: TraceletJson | null): string | null =>
  view?.sections.sync?.copy?.machine ?? (view?.source?.kind === 'replica' ? view.source.machine ?? null : null);

const cell = (text: unknown): string => traceText(String(text ?? '')).replace(/[\t\n]/g, ' ').trim();

/** The view's lines, and the line each section's heading is on, in section order. */
export function traceletLines(view: TraceletJson, now = Date.now()): { lines: string[]; heads: number[] } {
  const lines: string[] = [cell(view.dir ?? 'No tracelet folder on this machine.')];
  const heads: number[] = [];
  const s = view.sections;
  /** A list section: its heading, any note, then one line per entry with its time first. */
  const list = <T extends { ts: number }>(name: string, sec: Core.TraceletList<T> | undefined, row: (e: T) => string): void => {
    if (!sec) return;
    const shown = sec.entries.length;
    lines.push('');
    heads.push(lines.length);
    lines.push(`${name} · ${sec.truncated ? `the newest ${shown} of ${sec.total} · ${sec.truncated} older not shown` : sec.total}`);
    if (sec.note) lines.push(`  ${cell(sec.note)}`);
    if (!shown) lines.push('  None.');
    const times = sec.entries.map((e) => relTime(e.ts, now));
    const w = Math.max(0, ...times.map((t) => t.length));
    sec.entries.forEach((e, i) => lines.push(`  ${times[i].padEnd(w)}  ${row(e)}`));
  };
  list('Activity', s.activity, (e) => {
    const what = e.kind === 'prompt' ? `${e.label} ${e.promptText ?? ''}` : e.kind === 'reasoning' ? `${e.label}: ${e.reasoning ?? ''}`
      // A command whole (the Feed's `cmd`), not its one-line head, which the Feed cuts at 300 characters.
      : `${e.label}${(e.cmd ?? e.target) ? ` ${e.cmd ?? e.target}` : ''}${e.ok === false ? ' (failed)' : ''}`;
    return `${e.kind.padEnd(10)} ${cell(what)}`;
  });
  const idW = Math.max(0, ...(s.edits?.entries ?? []).map((e) => String(e.id).length));
  const toolW = Math.max(0, ...(s.edits?.entries ?? []).map((e) => cell(e.tool).length));
  list('Edits', s.edits, (e) => `#${String(e.id).padEnd(idW)}  ${cell(e.tool).padEnd(toolW)}  ${e.status.padEnd(7)}  ${cell(e.file)}`);
  list('Logs', s.logs, (e) => `${e.source.padEnd(20)}  ${cell(e.text)}`);
  list('File versions', s.versions, (v) => `${graphemeHead(cell(v.hash), 12)}  ${(v.size === null ? 'missing' : compactBytes(v.size)).padEnd(8)} ${cell(v.file)}`
    + (v.staging ? '  (staging)' : v.edit !== null ? `  (edit #${v.edit})` : ''));
  const y = s.sync;
  if (y) {
    lines.push('');
    heads.push(lines.length);
    lines.push('Sync');
    lines.push(`  ${y.copy ? `A copy oak sync fetched from ${cell(y.copy.machine)}` : 'This machine’s own'}`);
    lines.push(`  Generation   ${y.generation ? `${cell(y.generation)}  ${y.generationMarked ? '(written down)' : '(not written down by oak sync yet)'}` : '—'}`);
    lines.push(`  Last synced  ${y.lastSyncMs ? relTime(y.lastSyncMs, now) : 'never'}`);
  }
  return { lines, heads };
}
