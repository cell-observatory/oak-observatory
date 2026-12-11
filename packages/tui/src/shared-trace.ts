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
  source: { kind: 'trace-file'; path: string; title: string; exportedAt: string; tool: string };
  files: { path: string; added: number; removed: number; edits: number[] }[];
  edits: { n: number; op: string; added: number; removed: number; diff: string }[];
  prompts: { index: number; text: string }[] | null;
  actions: { tool: string; cmd?: string; target: string }[] | null;
  secrets: Secret[];
  errors: string[];
};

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
    this.heading = cell(`Read from a file · ${trace.source.title || 'Session trace'}`);
    this.lines.push(cell(`Exported ${trace.source.exportedAt} · ${trace.source.tool}`), cell(trace.source.path));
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
