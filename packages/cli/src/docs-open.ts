/**
 * `oak docs __open`: the session docs pane's openers (herdr's focus hook and actions, the capture hook). Built into its own
 * bundle, dist/docs-open.js, which dist/index.js loads for this command alone (launch.ts), as it does the capture bundle for
 * `oak capture`: herdr runs it on each focus of an agent pane, and the full CLI and terminal app would cost most of its
 * budget just to load. So it imports core's modules one by one, never core's index.
 */
import * as fs from 'fs';
import * as os from 'os';
import { clearDocsHandClosed, docsLockFile, docsLockLive, docsNoMarkdownCached, docsStateDir, listSessionDocs, noteDocsNoMarkdown, readDocsLock, releaseDocsLock, resolveDocsLink, runDocsOpener, takeDocsLock } from '@oak-observatory/core/dist/session-docs';
import { herdrRequest } from '@oak-observatory/core/dist/herdr';
import type { HerdrApi, Method, Params, Result } from '@oak-observatory/core/dist/herdr';
import { readPrefs } from '@oak-observatory/core/dist/prefs';

export interface OpenCli {
  fail(msg: string): never;
  flag(args: string[], name: string): string | undefined;
}

export const REASONS = ['focus', 'capture', 'demand', 'link', 'click'] as const;
type Reason = (typeof REASONS)[number];

// --- the openers -------------------------------------------------------------------------------------------------------

const say = (msg: string): void => { process.stderr.write(`OAK docs: ${msg}\n`); };

export async function openDocs(args: string[], cli: OpenCli): Promise<void> {
  const reason = cli.flag(args, '--reason') as Reason | undefined;
  if (!reason || !REASONS.includes(reason)) cli.fail(`--reason ${REASONS.join('|')}`);
  let ctx: Record<string, unknown> = {};
  try { ctx = JSON.parse(process.env.HERDR_PLUGIN_CONTEXT_JSON || '{}') ?? {}; } catch { /* none */ }
  const target = cli.flag(args, '--pane') || (typeof ctx.focused_pane_id === 'string' ? ctx.focused_pane_id : '') || process.env.HERDR_PANE_ID || '';
  if (!target) cli.fail('no pane: run from OAK\'s herdr plugin, or pass --pane');
  const stateDir = docsStateDir();
  let requests = 0;
  const req = <M extends Method>(m: M, p: Params<M>): Promise<Result<M>> => { requests++; return herdrRequest(m, p, { timeoutMs: 3000 }); };

  let paneCache: Promise<HerdrApi.PaneInfo> | null = null;
  const pane = (): Promise<HerdrApi.PaneInfo> => (paneCache ??= req('pane.get', { pane_id: target }).then((r) => r.pane));
  const sessionOf = (p: HerdrApi.PaneInfo): string | null => (p.agent_session && p.agent_session.kind === 'id' ? p.agent_session.value : null);

  const open = async (env: Record<string, string>, focus: boolean): Promise<void> => {
    await req('plugin.pane.open', { plugin_id: 'oak.observatory', entrypoint: 'docs', placement: 'split', direction: 'right', target_pane_id: target, focus,
      env: { OAK_DOCS_AGENT: target, ...env } });
  };

  /** The live docs pane in the target's tab, checked against herdr (its terminal is the one that claimed the lock). */
  const livePane = async (): Promise<string | null> => {
    const tab = (await pane()).tab_id;
    const held = readDocsLock(stateDir, tab);
    if (!docsLockLive(held) || !held || held.pane === '-') return null;
    const p = await req('pane.get', { pane_id: held.pane }).then((r) => r.pane, () => null);
    return p && p.terminal_id === held.terminal ? held.pane : null;
  };

  /** Hand a request to the live pane: it polls for it. */
  const tell = async (request: Record<string, unknown>): Promise<boolean> => {
    const live = await livePane();
    if (!live) return false;
    const file = docsLockFile(stateDir, (await pane()).tab_id).replace(/\.lock$/, '.request');
    fs.writeFileSync(`${file}.tmp${process.pid}`, JSON.stringify(request), { mode: 0o600 });
    fs.renameSync(`${file}.tmp${process.pid}`, file);
    return true;
  };

  /** A refusal the user should see: a herdr toast, else a line in an open docs pane; always stderr (herdr's plugin log). */
  const notify = async (msg: string): Promise<void> => {
    say(msg);
    const shown = await req('notification.show', { title: 'OAK docs', body: msg }).then((r) => r.shown, () => false);
    if (!shown) await tell({ kind: 'message', text: msg }).catch(() => false);
  };

  /** Show `file` in the tab's docs pane, opening one when there is none. */
  const showFile = async (file: string, line?: number): Promise<void> => {
    if (await tell({ kind: 'show', file, ...(line ? { line } : {}) })) return;
    const p = await pane();
    if (!takeDocsLock(stateDir, p.tab_id, { pid: process.pid, state: 'opening', pane: '-', terminal: '-', agent: target, agentTerminal: p.terminal_id })) {
      return notify('a docs pane is opening in this tab; try again');
    }
    clearDocsHandClosed(stateDir, target, p.terminal_id);
    try { await open({ OAK_DOCS_FILE: file, ...(line ? { OAK_DOCS_LINE: String(line) } : {}) }, false); }
    catch (e) { releaseDocsLock(stateDir, p.tab_id); throw e; }
  };

  try {
    if (reason === 'link' || reason === 'click') {
      const text = reason === 'click' ? String(ctx.clicked_url ?? process.env.HERDR_PLUGIN_CLICKED_URL ?? '') : typeof ctx.selected_text === 'string' ? ctx.selected_text : '';
      if (reason === 'link' && !text.trim()) {
        // No selection: the picker of paths on the agent's screen, in a focused docs pane.
        if (await tell({ kind: 'picker' })) {
          const live = await livePane();
          if (live) await req('plugin.pane.focus', { pane_id: live }).catch(() => undefined);
          return;
        }
        const p = await pane();
        if (!takeDocsLock(stateDir, p.tab_id, { pid: process.pid, state: 'opening', pane: '-', terminal: '-', agent: target, agentTerminal: p.terminal_id })) return notify('a docs pane is opening in this tab; try again');
        clearDocsHandClosed(stateDir, target, p.terminal_id);
        try { await open({ OAK_DOCS_PICKER: '1' }, true); } catch (e) { releaseDocsLock(stateDir, p.tab_id); throw e; }
        return;
      }
      const p = await pane();
      const r = resolveDocsLink(text, { cwd: p.foreground_cwd || p.cwd || os.homedir() });
      if (!r.ok) return notify(r.error);
      return showFile(r.file, r.line);
    }
    if (reason === 'demand') {
      const live = await livePane();
      if (live) { await req('plugin.pane.focus', { pane_id: live }); return; }
    }
    const file = cli.flag(args, '--file');
    const session = reason === 'capture' ? cli.flag(args, '--session') : undefined;
    const prefs = readPrefs();
    const decision = await runDocsOpener({
      reason: reason === 'demand' ? 'demand' : reason, target, autoOpen: prefs.docsAutoOpen !== false, stateDir,
      files: reason === 'capture' && file ? 1 : undefined,
      io: {
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        focused: () => req('pane.current', {}).then((r) => r.pane.pane_id, () => null),
        async target() {
          const [p, layout] = await Promise.all([pane(), req('pane.layout', { pane_id: target }).then((r) => r.layout)]);
          const rect = layout.panes.find((x) => x.pane_id === target)?.rect;
          // The capture hook names its session: a pane running another one (a stale HERDR_PANE_ID) is not its agent.
          const agent = !!sessionOf(p) && (!session || sessionOf(p) === session);
          return { agent, session: agent ? sessionOf(p) : null, terminal: p.terminal_id, tab: p.tab_id, cols: rect?.width ?? 0, zoomed: layout.zoomed };
        },
        async files(session) {
          if (!session) return 0;
          if (docsNoMarkdownCached(stateDir, session)) return 0;
          const listed = listSessionDocs(session);
          if (!listed.ok) { say(listed.reason); return 0; }
          if (!listed.files.length && !listed.behind) { try { noteDocsNoMarkdown(stateDir, session, listed.sources); } catch { /* a cache only */ } }
          return listed.files.length;
        },
        open: () => open(reason === 'capture' && file ? { OAK_DOCS_FILE: file } : {}, reason === 'demand'),
      },
    });
    if (!decision.open && reason === 'demand') await notify(decision.why);
    // For measuring the openers: what was decided, how long since the process started, how many socket requests it made.
    if (process.env.OAK_DOCS_TRACE) say(`${reason} ${target}: ${decision.open ? 'opened' : decision.why} · ${Math.round(process.uptime() * 1000)} ms · ${requests} requests`);
  } catch (e) {
    say(String((e as Error)?.message || e));
    process.exitCode = 1;
  }
}
