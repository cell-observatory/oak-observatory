/**
 * The FULL session trace — everything the observatory recorded for one session, composed into a
 * single exportable document.
 *
 * Nothing here derives anything new: every section is the same builder a panel already renders —
 * the edit log with per-edit deltas and unified diffs, capture skips, prompts, the action timeline,
 * tasks and subagents, egress and outside-workspace writes, observations, token usage, and the
 * change-map summary — so the export can never disagree with the UI. Built in core so the CLI,
 * VS Code, and JetBrains all export the identical document.
 *
 * A section that fails to build becomes `null` and its name lands in `errors` — the `views` batch
 * precedent: one unbuildable section must not cost the reader the other nine, and a named failure is
 * loud where a silently-missing key would not be. Diffs are recomputed from the stored blobs, so a
 * big session exports in one shot at proportional cost — this runs on an explicit user action, never
 * on a refresh tick.
 */
import { EditRecord, readLog, readSkips, sessionReplica, SkipOp } from './store';
import { lineDelta, coloredDiff } from './format';
import { cachedChangeMap, ChangeMapSummary } from './changemap';
import { sessionPrompts, SessionPrompt } from './prompts';
import { parseActions, ActionRecord } from './actions';
import { allSessionTaskRows, parseSubagents, SubagentInfo } from './subagents';
import { SessionTaskRow } from './tasks';
import { buildEgressReport, EgressChannel } from './egress';
import { outsideWrites, OutsideWrite } from './risk';
import { buildObservations, findTranscript, Observations } from './observe';
import { sessionWorkspace } from './session';
import { scanTraceSecrets, TraceSecret } from './secrets';
export type { TraceSecret } from './secrets';
import { sessionUsage, SessionTokens } from './metrics';

export interface TraceEdit extends EditRecord {
  added: number;
  removed: number;
  /** Unified diff (plain, uncolored) reconstructed from the stored before/after blobs. */
  diff: string;
}

export const TRACE_MAX_BYTES = 64 * 1024 * 1024;

export interface SessionTrace {
  format: 'oak-trace';
  formatVersion: 1;
  exportedAt: string; // ISO timestamp of the export itself
  tool: string; // "oak" + the exporting front-end's version when it supplies one
  session: string;
  title: string; // human-readable session name ('' when the transcript has neither title nor prompt)
  root: string; // the workspace root paths are shown relative to
  summary: ChangeMapSummary | null;
  edits: TraceEdit[];
  skips: SkipOp[]; // captures the hook declined, with the recorded reason
  prompts: SessionPrompt[] | null;
  actions: ActionRecord[] | null; // every tool call, not just the edits
  tasks: SessionTaskRow[] | null;
  subagents: SubagentInfo[] | null;
  egress: EgressChannel[] | null;
  outsideWrites: OutsideWrite[] | null;
  observations: Observations | null;
  usage: (SessionTokens & { durationMs: number }) | null;
  errors: string[]; // unavailable sections and size omissions
  secrets: TraceSecret[];
  /** Set when the session was read from a copy oak sync fetched from another machine. */
  source?: { kind: 'replica'; machine: string; host: string };
}

export function buildSessionTrace(
  cwd: string,
  sessionId: string,
  opts: { root?: string; toolVersion?: string } = {}
): SessionTrace {
  const errors: string[] = [];
  function sec<T>(name: string, build: () => T): T | null {
    try {
      return build();
    } catch {
      errors.push(name);
      return null;
    }
  }

  const workspace = sec('session workspace', () => sessionWorkspace(sessionId));
  if (workspace && sec('transcript lookup', () => findTranscript(workspace, sessionId))) cwd = workspace;
  else if (!sec('transcript lookup', () => findTranscript(cwd, sessionId))) errors.push('transcript unavailable');
  const root = opts.root ?? workspace ?? cwd;

  const log = sec('edits', () => readLog(sessionId)) ?? [];
  const edits: TraceEdit[] = log.map((r) => {
    const d = sec(`delta #${r.id}`, () => lineDelta(sessionId, r)) ?? { added: 0, removed: 0 };
    return { ...r, added: d.added, removed: d.removed, diff: '' };
  });
  const actions = sec('actions', () => parseActions(cwd, sessionId));
  const summary = sec('summary', () => cachedChangeMap(cwd, sessionId, { root, prompts: true }).summary);

  const trace: SessionTrace = {
    format: 'oak-trace',
    formatVersion: 1,
    exportedAt: new Date().toISOString(),
    tool: 'oak' + (opts.toolVersion ? ` ${opts.toolVersion}` : ''),
    session: sessionId,
    title: summary?.title ?? '',
    root,
    summary,
    edits,
    skips: sec('skips', () => readSkips(sessionId)) ?? [],
    prompts: sec('prompts', () => sessionPrompts(cwd, sessionId)),
    actions,
    tasks: sec('tasks', () => allSessionTaskRows(cwd, sessionId)),
    subagents: sec('subagents', () => parseSubagents(cwd, sessionId)),
    egress: actions ? sec('egress', () => buildEgressReport(actions)) : null,
    outsideWrites: actions ? sec('outsideWrites', () => outsideWrites(actions, root)) : null,
    observations: sec('observations', () => buildObservations(cwd, sessionId, { root })),
    usage: sec('usage', () => sessionUsage(cwd, sessionId)),
    errors,
    secrets: [],
  };
  const copy = sessionReplica(sessionId);
  if (copy) trace.source = { kind: 'replica', machine: copy.machine, host: copy.host };
  fitTrace(trace, (edit) => coloredDiff(sessionId, edit, false));
  return trace;
}

/** Where a read-only view of a trace came from: a trace file someone exported (`oak open <file>`), or a session's trace
 *  built live from its store on this machine (`oak open --session <id>`), whose `replica` names the machine whose
 *  session it is when the store is a copy oak sync fetched. `exportedAt` is when the trace was built. */
export type TraceViewSource =
  | { kind: 'trace-file'; path: string; exportedAt: string; tool: string; session: string; title: string; root: string }
  | { kind: 'session-store'; store: string; replica: { machine: string; host: string } | null; exportedAt: string; tool: string; session: string; title: string; root: string };

/** The read-only view of a trace (`oak open --json`): the trace's files with their edits, each edit with its diff, and
 *  its prompts, actions, subagents, usage, likely secrets and errors. One definition for a trace file and a session's
 *  live trace, so the terminal app, OAK Docs and the editors render both alike. */
export function traceView(trace: SessionTrace, source: TraceViewSource) {
  const { summary, subagents, usage, secrets, errors } = trace;
  const byFile = new Map<string, { path: string; added: number; removed: number; edits: number[] }>();
  const edits = trace.edits.map((e) => {
    const entry = byFile.get(e.file) ?? { path: e.file, added: 0, removed: 0, edits: [] };
    entry.added += e.added;
    entry.removed += e.removed;
    entry.edits.push(e.id);
    byFile.set(e.file, entry);
    const op = e.afterBlob === null ? 'delete' : e.beforeBlob === null && !e.partial ? 'create' : 'modify';
    return { n: e.id, file: e.file, op, added: e.added, removed: e.removed, diff: e.diff, ts: e.ts };
  });
  const files = Array.from(byFile.values());
  return { source, summary, files, edits, prompts: trace.prompts, actions: trace.actions, subagents, usage, secrets, errors };
}
export type TraceView = ReturnType<typeof traceView>;

/** Play back the same two-space JSON as JSON.stringify(trace, null, 2), without a document-sized
 * string allocation. Split top-level arrays at row boundaries for large traces. */
export function* traceJsonChunks(trace: SessionTrace): Iterable<string> {
  yield '{';
  let separator = '\n';
  for (const [key, value] of Object.entries(trace)) {
    yield separator + '  ' + JSON.stringify(key) + ': ';
    separator = ',\n';
    if (Array.isArray(value) && value.length) {
      yield '[';
      let rowSeparator = '\n';
      for (const row of value) {
        yield rowSeparator + pretty(row, 4);
        rowSeparator = ',\n';
      }
      yield '\n  ]';
    } else {
      yield JSON.stringify(value, null, 2).replace(/\n/g, '\n  ');
    }
  }
  yield '\n}\n';
}

function pretty(row: unknown, indent: number): string {
  const pad = ' '.repeat(indent);
  return pad + JSON.stringify(row, null, 2).replace(/\n/g, '\n' + pad);
}

export function traceSizeBytes(trace: SessionTrace): number {
  let bytes = 0;
  for (const chunk of traceJsonChunks(trace)) bytes += Buffer.byteLength(chunk);
  return bytes;
}

/** What a trace holds before it is saved (`oak export --preview --json`, and VS Code's export of a session here): each
 *  section's count, null where it could not be built; the size it is written at; what the size limit left out; the likely
 *  secrets; and every error. */
export interface TracePreview {
  counts: Record<'summary' | 'edits' | 'skips' | 'prompts' | 'actions' | 'tasks' | 'subagents' | 'egress' | 'outsideWrites' | 'observations' | 'usage', number | null>;
  sizeBytes: number;
  dropped: string[];
  secrets: TraceSecret[];
  errors: string[];
}

export function tracePreview(trace: SessionTrace): TracePreview {
  const { errors, secrets } = trace;
  return {
    counts: {
      summary: trace.summary ? 1 : null,
      edits: trace.edits.length,
      skips: trace.skips.length,
      prompts: trace.prompts?.length ?? null,
      actions: trace.actions?.length ?? null,
      tasks: trace.tasks?.length ?? null,
      subagents: trace.subagents?.length ?? null,
      egress: trace.egress?.length ?? null,
      outsideWrites: trace.outsideWrites?.length ?? null,
      observations: trace.observations ? 1 : null,
      usage: trace.usage ? 1 : null,
    },
    sizeBytes: traceSizeBytes(trace),
    dropped: errors.filter((error) => error.startsWith('size limit:')),
    secrets,
    errors,
  };
}

/** The dropping order for whole sections, after all diffs have been omitted. */
const droppable = [
  'observations', 'egress', 'outsideWrites', 'subagents', 'tasks', 'actions', 'prompts',
  'skips', 'usage', 'summary', 'title', 'edits', 'root', 'tool', 'session',
] as const;

function fitTrace(trace: SessionTrace, buildDiff: (edit: TraceEdit) => string): void {
  function scan() {
    trace.secrets = [];
    for (const [section, value] of Object.entries(trace)) {
      if (section !== 'secrets') {
        for (const flag of scanTraceSecrets(section, value)) trace.secrets.push(flag);
      }
    }
  }

  const count = trace.edits.length;
  const omission = (from: number) => {
    const n = count - from;
    return `size limit: omitted ${n} diff${n === 1 ? '' : 's'} from edit #${trace.edits[from].id} onward`;
  };
  // Appending the first row expands [] with line breaks and closing indentation.
  const errorRowBytes = (message: string, hasErrors: boolean) =>
    Buffer.byteLength(pretty(message, 4)) + (hasErrors ? 2 : 4);
  scan();
  let bytes = traceSizeBytes(trace);
  const firstOmissionBytes = count ? errorRowBytes(omission(0), trace.errors.length > 0) : 0;
  if (bytes + firstOmissionBytes > TRACE_MAX_BYTES) {
    if (count) trace.errors.push(omission(0));
    for (const section of droppable) {
      const value = trace[section];
      if (value === null || value === '' || (Array.isArray(value) && value.length === 0)) continue;
      trace.errors.push(`size limit: dropped ${section}${Array.isArray(value) ? ` (${value.length} entries)` : ''}`);
      Object.assign(trace, { [section]: Array.isArray(value) && (section === 'edits' || section === 'skips') ? [] :
        typeof value === 'string' ? '' : null });
      scan();
      if (traceSizeBytes(trace) <= TRACE_MAX_BYTES) return;
    }
    // Diagnostics may themselves exceed the bound in a badly damaged session.
    const diagnostics = trace.errors.filter((e) => !e.startsWith('size limit:'));
    trace.errors = trace.errors.filter((e) => e.startsWith('size limit:'));
    trace.errors.unshift(`size limit: dropped ${diagnostics.length} build diagnostics`);
    scan();
    return;
  }

  for (const [i, edit] of trace.edits.entries()) {
    let diff = '';
    let error: string | undefined;
    try {
      diff = buildDiff(edit);
    } catch {
      error = `diff #${edit.id}`;
    }
    const hasErrors = trace.errors.length > 0;
    const errorBytes = error ? errorRowBytes(error, hasErrors) : 0;
    const nextOmissionBytes = i + 1 < count ? errorRowBytes(omission(i + 1), hasErrors || !!error) : 0;
    const diffBytes = Buffer.byteLength(JSON.stringify(diff)) - 2;
    const withDiff = bytes + diffBytes + errorBytes;
    if (withDiff + nextOmissionBytes > TRACE_MAX_BYTES) {
      trace.errors.push(omission(i));
      break;
    }
    const flags = scanTraceSecrets('edits', diff, i, 'diff');
    const flagBytes = flags.reduce((sum, flag) => sum + Buffer.byteLength(pretty(flag, 4)) + 2, 0) +
      (flags.length && !trace.secrets.length ? 4 : 0);
    if (withDiff + flagBytes + nextOmissionBytes > TRACE_MAX_BYTES) {
      trace.errors.push(omission(i));
      break;
    }
    edit.diff = diff;
    if (error) trace.errors.push(error);
    trace.secrets.push(...flags);
    bytes = withDiff + flagBytes;
  }
}
