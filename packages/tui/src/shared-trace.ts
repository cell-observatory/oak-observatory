import * as fs from 'node:fs';
import * as path from 'node:path';
import { emitKeypressEvents } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';
import type * as Core from '@oak-observatory/core';
import { fitVisible } from './textwidth';
import { renderRichDiff } from './richdiff';
import { glyphs } from './glyphs';

type Secret = { kind: string; section: string; index: number | null; field: string; preview: string };
export type ExportPreview = { counts: Record<string, number | null>; sizeBytes: number; dropped: string[]; errors: string[]; secrets: Secret[] };
type Trace = {
  source: { title: string; exportedAt: string; tool: string } & ({ kind: 'trace-file'; path: string }
    | { kind: 'session-store'; store: string; replica: { machine: string } | null });
  files: { path: string; added: number; removed: number; edits: number[] }[];
  edits: { n: number; op: string; added: number; removed: number; diff: string }[];
  prompts: { index: number; text: string }[] | null;
  actions: { tool: string; cmd?: string; target: string }[] | null;
  secrets: Secret[];
  errors: string[];
};

/** Open a session's tracelet folder in the file manager (open, xdg-open or explorer), detached. Each caller words what
 *  happened and shows the path, which is the feedback that always arrives: a box over SSH has no file manager. */
export function revealStoreFolder(core: typeof Core, session: string, files: Pick<typeof fs, 'statSync'> = fs): { dir: string; state: 'shown' | 'missing' | 'unreadable'; error?: unknown } {
  const dir = core.storeDir(session);
  try {
    if (!files.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return { dir, state: 'missing' };
  } catch (error) {
    return { dir, state: 'unreadable', error };
  }
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
  try {
    // windowsHide: false — the launcher hides a child's window on Windows, and this one is a window to show.
    const child = core.spawnTool(cmd, [dir], { stdio: 'ignore', detached: true, windowsHide: false });
    child.on('error', () => { /* no file manager: the path still shows */ });
    child.unref();
  } catch { /* no file manager: the path still shows */ }
  return { dir, state: 'shown' };
}

export const traceText = (text: string): string =>
  stripVTControlCharacters(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, ' ');
const cell = (text: string): string => traceText(text).replace(/[\t\n]/g, ' ');
const secretRows = (secrets: Secret[]): string[] => secrets.map(s =>
  cell(`Likely secret · ${s.kind} · ${s.section}${s.index === null ? '' : `[${s.index}]`}.${s.field} · ${s.preview}`));

export function previewRows(preview: ExportPreview): string[] {
  return [
    `Trace size · ${preview.sizeBytes} bytes`,
    ...secretRows(preview.secrets),
    ...Object.entries(preview.counts).map(([section, count]) => `${section} · ${count ?? 'unavailable'}`),
    ...new Set([...preview.dropped, ...preview.errors].map(error => cell(`Trace warning · ${error}`))),
  ];
}

export class TraceViewer {
  readonly heading: string;
  readonly lines: string[] = [];
  readonly edits = new Map<number, Trace['edits'][number]>();

  constructor(json: string) {
    const trace = JSON.parse(json) as Trace;
    const source = trace.source;
    // A trace file says it was read from a file; a session's trace, built live, names its tracelet (`oak open --session`).
    const from = source.kind === 'trace-file' ? 'Read from a file'
      : source.replica ? `Copy from ${source.replica.machine} · built from its tracelet` : 'Built from the session\'s tracelet';
    this.heading = cell(`${from} · ${source.title || 'Session trace'}`);
    this.lines.push(cell(`${source.kind === 'trace-file' ? 'Exported' : 'Built'} ${source.exportedAt} · ${source.tool}`),
      cell(source.kind === 'trace-file' ? source.path : source.store));
    for (const line of secretRows(trace.secrets)) this.lines.push(line);
    for (const error of trace.errors) this.lines.push(cell(`Trace warning · ${error}`));
    this.lines.push('', 'Files and edits');
    const edits = new Map(trace.edits.map(edit => [edit.n, edit]));
    for (const file of trace.files) {
      this.lines.push(cell(`${file.path}  +${file.added} −${file.removed}`));
      for (const id of file.edits) {
        const edit = edits.get(id);
        if (!edit) continue;
        this.edits.set(this.lines.length, edit);
        this.lines.push(`  #${edit.n} ${cell(edit.op)}  +${edit.added} −${edit.removed}`);
      }
    }
    this.lines.push('', trace.prompts ? `Prompts (${trace.prompts.length})` : 'Prompts unavailable');
    for (const prompt of trace.prompts ?? []) {
      for (const line of traceText(`${prompt.index}. ${prompt.text}`).split('\n')) this.lines.push(line);
    }
    this.lines.push('', trace.actions ? `Actions (${trace.actions.length})` : 'Actions unavailable');
    for (const action of trace.actions ?? []) {
      for (const line of traceText(`${action.tool} · ${action.cmd ?? action.target}`).split('\n')) this.lines.push(line);
    }
  }
}

export function openTraceArgs(file: string): string[] {
  return ['open', path.resolve(file), '--json'];
}

/** Startup file mode is independent of the session dashboard and its live integrations. */
export function runTraceFile(core: typeof Core, file: string, once: boolean): void {
  const child = core.spawnTool(process.execPath, [process.argv[1], ...openTraceArgs(file)], { stdio: ['ignore', 'pipe', 'pipe'] });
  const stdout: Buffer[] = [], stderr: Buffer[] = [];
  child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
  const fail = (message: string): void => {
    process.stderr.write(traceText(message).trimEnd() + '\n');
    process.exitCode = 1;
  };
  child.on('error', error => fail(error.message));
  child.on('close', code => {
    if (code !== 0) {
      if (code !== null) fail(Buffer.concat(stderr).toString() || `oak open exited ${code}`);
      return;
    }
    let view: TraceViewer;
    try { view = new TraceViewer(Buffer.concat(stdout).toString()); }
    catch (error) { return fail(String((error as Error).message)); }
    if (once || !process.stdin.isTTY || !process.stdout.isTTY) {
      process.stdout.write([view.heading, ...view.lines].join('\n') + '\n');
      return;
    }
    const input = process.stdin, output = process.stdout;
    let cursor = 0, scroll = 0, inDiff = false, diffScroll = 0;
    let diffCache: { edit: number; width: number; lines: string[] } | undefined;
    const paint = (): void => {
      const width = output.columns || 80;
      const height = Math.max(1, (output.rows || 24) - 3);
      const edit = view.edits.get(cursor);
      const title = inDiff ? `Diff · edit #${edit!.n} · Read-only` : view.heading;
      let body: string[];
      if (inDiff) {
        if (diffCache?.width !== width || diffCache.edit !== edit!.n) {
          const lines = edit!.diff ? renderRichDiff(edit!.diff, { cols: width, color: 'none', glyphs: glyphs('ascii'), header: false }) : ['No diff recorded.'];
          diffCache = { edit: edit!.n, width, lines };
        }
        const { lines } = diffCache;
        diffScroll = Math.max(0, Math.min(diffScroll, lines.length - height));
        body = lines.slice(diffScroll, diffScroll + height);
      } else {
        scroll = Math.min(Math.max(scroll, cursor - height + 1), cursor);
        body = view.lines.slice(scroll, scroll + height).map((line, i) => `${scroll + i === cursor ? '> ' : '  '}${line}`);
      }
      output.write('\x1b[H\x1b[2J' + [title, ...body, inDiff ? '↑↓ scroll · Esc back' : '↑↓ browse · Enter opens the selected edit’s Diff · Esc closes']
        .map(line => fitVisible(line, width)).join('\r\n'));
    };
    const close = (): void => {
      output.off('resize', paint);
      input.off('keypress', keypress);
      input.setRawMode(false);
      input.pause();
      output.write('\x1b[?25h\x1b[?1049l');
      process.off('exit', close);
    };
    function keypress(_text: string, key: { name: string; ctrl?: boolean }): void {
      if (key.ctrl && key.name === 'c' || key.name === 'q') return close();
      if (key.name === 'escape') {
        if (!inDiff) return close();
        inDiff = false;
      } else if (key.name === 'return' && view.edits.has(cursor)) {
        inDiff = true;
        diffScroll = 0;
      } else {
        const step = ({ up: -1, down: 1, pageup: -10, pagedown: 10 } as Record<string, number>)[key.name] ?? 0;
        if (inDiff) diffScroll += step;
        else cursor = Math.min(view.lines.length - 1, Math.max(0, cursor + step));
      }
      paint();
    }
    emitKeypressEvents(input);
    input.setRawMode(true);
    input.on('keypress', keypress);
    output.on('resize', paint);
    process.once('exit', close);
    output.write('\x1b[?1049h\x1b[?25l');
    paint();
  });
}
