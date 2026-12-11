import * as fs from 'node:fs';
import * as path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { HIDDEN_SOURCE } from '@oak-observatory/core/dist/hidden';
import { TRACE_MAX_BYTES, traceJsonChunks, traceView, type SessionTrace, type TraceViewSource } from '@oak-observatory/core/dist/trace';

type Row = Record<string, unknown>;
const record = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v);
const strings = (row: Row, fields: string[]) => fields.every((f) => typeof row[f] === 'string');
const numbers = (row: Row, fields: string[]) => fields.every((f) => Number.isFinite(row[f]));
const rows = (value: unknown, check: (row: Row) => boolean = () => true) =>
  Array.isArray(value) && value.every((row) => record(row) && check(row));
const action = (a: Row) => strings(a, ['tool', 'category', 'target']) && numbers(a, ['ts']) &&
  (a.cmd === undefined || typeof a.cmd === 'string') && typeof a.ok === 'boolean' && typeof a.isError === 'boolean';

function validate(value: unknown): SessionTrace {
  if (!record(value)) throw new Error('invalid OAK trace shape');
  const legacy = !('format' in value) && !('formatVersion' in value);
  if (!legacy && (value.format !== 'oak-trace' || value.formatVersion !== 1))
    throw new Error('unsupported trace format (expected oak-trace version 1)');
  if (!strings(value, ['exportedAt', 'tool', 'session', 'title', 'root']) ||
      !Number.isFinite(Date.parse(value.exportedAt as string)) ||
      !rows(value.edits, (e) => strings(e, ['file', 'tool', 'diff']) &&
        numbers(e, ['id', 'added', 'removed', 'ts']) && Number.isSafeInteger(e.id) &&
        ['beforeBlob', 'afterBlob'].every((k) => e[k] === null || typeof e[k] === 'string') &&
        typeof e.status === 'string' && ['pending', 'kept', 'undone'].includes(e.status)) ||
      !rows(value.skips) ||
      !(value.prompts === null || rows(value.prompts, (p) =>
        strings(p, ['id', 'text', 'title']) && numbers(p, ['index', 'ts']))) ||
      !(value.actions === null || rows(value.actions, action)) ||
      !(value.subagents === null || rows(value.subagents, (s) =>
        strings(s, ['agentId']) && numbers(s, ['ts']) && rows(s.actions, action))) ||
      !['tasks', 'egress', 'outsideWrites'].every((key) => value[key] === null || rows(value[key])) ||
      !(value.observations === null || record(value.observations)) ||
      !(value.usage === null || (record(value.usage) &&
        numbers(value.usage, ['total', 'input', 'output', 'cacheRead', 'cacheCreation', 'durationMs']))) ||
      !(value.summary === null || (record(value.summary) && strings(value.summary, ['session', 'root']) &&
        numbers(value.summary, ['units', 'rawEdits', 'pending', 'kept', 'undone', 'added', 'removed', 'actions']))) ||
      !Array.isArray(value.errors) || !value.errors.every((e) => typeof e === 'string'))
    throw new Error('invalid OAK trace shape');
  if (legacy && value.secrets === undefined) value.secrets = [];
  if (!rows(value.secrets, (s) => strings(s, ['kind', 'section', 'field', 'preview']) &&
      (s.index === null || (Number.isSafeInteger(s.index) && (s.index as number) >= 0)) &&
      /^[\w.\-]{0,3}…$/.test(s.preview as string)))
    throw new Error('invalid OAK trace secret flags');
  return value as unknown as SessionTrace;
}

const csi = /(?:\x1b\[|\x9b)[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g;
const controlString = /(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?|(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c)?/g;
const hidden = new RegExp(HIDDEN_SOURCE, 'gu');

export function cleanTraceText(text: string): string {
  // Strip strings and CSI (including colon-delimited SGR) as units. Keep tabs and line breaks.
  return stripVTControlCharacters(text.replace(controlString, '').replace(csi, ''))
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ' ')
    .replace(hidden, '');
}

/** Clean JSON too, so consumers receive plain text when they decode it. */
function cleanStrings(root: object): void {
  const pending: object[] = [root];
  while (pending.length) {
    const item = pending.pop()! as Row;
    for (const [key, value] of Object.entries(item)) {
      const safeKey = cleanTraceText(key);
      const safeValue = typeof value === 'string' ? cleanTraceText(value) : value;
      if (safeValue && typeof safeValue === 'object') pending.push(safeValue);
      if (safeKey !== key) {
        delete item[key];
        if (Object.hasOwn(item, safeKey)) continue;
      }
      if (safeKey === key && safeValue === value) continue;
      Object.defineProperty(item, safeKey, { value: safeValue, enumerable: true, configurable: true, writable: true });
    }
  }
}

function readTrace(file: string): SessionTrace {
  // Open only the user-supplied path. Nonblocking open allows fstat to reject pipes without waiting.
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  let body: Buffer;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('expected a regular trace file');
    if (st.size > TRACE_MAX_BYTES) throw new Error('trace file exceeds the 64 MiB size limit');
    body = Buffer.allocUnsafe(st.size + 1);
    let bytes = 0;
    while (bytes < body.length) {
      const n = fs.readSync(fd, body, bytes, body.length - bytes, null);
      if (!n) break;
      bytes += n;
    }
    if (bytes !== st.size) throw new Error('trace file changed while reading');
    body = body.subarray(0, bytes);
  } finally {
    fs.closeSync(fd);
  }
  let value: unknown;
  try {
    value = JSON.parse(body.toString('utf8'));
  } catch {
    // JSON.parse may quote raw input in its error message.
    throw new Error('invalid JSON in trace file');
  }
  return validate(value);
}

/** A session's trace built live from its store on this machine, for `oak open --session <id>`: the CLI resolves the id and
 *  refuses one this machine holds nothing of (index.ts). */
export type LiveTrace = (session: string) => { trace: SessionTrace; store: string; replica: { machine: string; host: string } | null };

export function cmdOpen(args: string[], json: (value: unknown) => void, live?: LiveTrace): void {
  let file: string | undefined;
  let session: string | undefined;
  let editId: number | undefined;
  let prompts = false;
  let actions = false;
  let asJson = false;
  let raw = false;
  const sessionUsage = 'usage: oak open --session <id> [--json | --raw] [--edit N] [--prompts] [--actions]';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json') asJson = true;
    else if (arg === '--raw') raw = true;
    else if (arg === '--prompts') prompts = true;
    else if (arg === '--actions') actions = true;
    else if (arg === '--edit' || arg.startsWith('--edit=')) {
      const n = arg === '--edit' ? args[++i] : arg.slice('--edit='.length);
      if (!/^\d+$/.test(n ?? '') || !Number.isSafeInteger(Number(n))) throw new Error('expected an edit number after --edit');
      editId = Number(n);
    } else if ((arg === '--session' || arg.startsWith('--session=')) && session === undefined) {
      session = arg === '--session' ? args[++i] ?? '' : arg.slice('--session='.length);
      if (!session || session.startsWith('-')) throw new Error('`--session` requires a session id');
    } else if (arg === '--' && !file && i + 2 === args.length) file = args[++i];
    else if (!arg.startsWith('-') && !file) file = arg;
    else throw new Error(session === undefined ? 'usage: oak open <file> [--json] [--edit N] [--prompts] [--actions]' : sessionUsage);
  }
  if (session !== undefined && (file || !live)) throw new Error(sessionUsage);
  if (!file && session === undefined) throw new Error('usage: oak open <file> [--json] [--edit N] [--prompts] [--actions]');
  if (raw && (asJson || editId !== undefined || prompts || actions))
    throw new Error('--raw prints the whole trace: give it without --json, --edit, --prompts and --actions');

  let trace: SessionTrace;
  let source: TraceViewSource;
  if (session !== undefined) {
    const built = live!(session);
    trace = built.trace;
    const { exportedAt, tool, title, root } = trace;
    source = { kind: 'session-store', store: built.store, replica: built.replica, exportedAt, tool, session: trace.session, title, root };
  } else {
    trace = readTrace(file!);
    const { exportedAt, tool, session, title, root } = trace;
    source = { kind: 'trace-file', path: path.resolve(file!), exportedAt, tool, session, title, root };
  }
  if (raw) {
    // The document itself, as `oak export` writes it, with its text cleaned as the view's is.
    cleanStrings(trace);
    for (const chunk of traceJsonChunks(trace)) process.stdout.write(chunk);
    return;
  }
  const view = traceView(trace, source);
  cleanStrings(view);
  if (asJson) {
    json(view);
    return;
  }
  const { files, edits, subagents, secrets, errors } = view;
  const print = (s: string) => process.stdout.write(s + '\n');
  if (editId !== undefined) {
    const edit = edits.find((e) => e.n === editId);
    if (!edit) throw new Error(`trace has no edit #${editId}`);
    print(edit.diff ? edit.diff.replace(/\n$/, '') : `Edit #${editId} has no diff.`);
  }
  if (prompts) {
    print(trace.prompts ? `Prompts (${trace.prompts.length})` : 'Prompts unavailable');
    for (const p of trace.prompts ?? []) print(`  ${p.index}. ${p.text}`);
  }
  if (actions) {
    print(trace.actions ? `Actions (${trace.actions.length})` : 'Actions unavailable');
    for (const a of trace.actions ?? []) print(`  ${a.tool}  ${a.cmd ?? a.target}`);
  }
  if (editId === undefined && !prompts && !actions) {
    const s = view.source;
    const from = s.kind === 'trace-file' ? `Exported ${s.exportedAt} by ${s.tool}`
      : `Built ${s.exportedAt} by ${s.tool} from ${s.replica ? `the copy of ${s.replica.machine}'s session at ` : ''}${s.store}`;
    print(s.title || 'Session trace');
    print(`Session ${s.session}\n${from}\nRoot ${s.root}\n`);
    print(`${edits.length} edits · ${files.length} files · ${trace.prompts?.length ?? '—'} prompts · ` +
      `${trace.actions?.length ?? '—'} actions · ${subagents?.length ?? '—'} subagents`);
    for (const f of files) print(`  ${f.path}  +${f.added} −${f.removed}`);
    for (const flag of secrets) print(`  Likely secret · ${formatSecretFlag(flag)}`);
    for (const error of errors) print(`  Trace warning · ${error}`);
  }
}

export function formatSecretFlag(flag: SessionTrace['secrets'][number]): string {
  const at = flag.index === null ? flag.section : `${flag.section}[${flag.index}]`;
  return `${flag.kind} in ${at}.${flag.field} (${flag.preview})`;
}
