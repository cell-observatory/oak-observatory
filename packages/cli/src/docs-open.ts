/**
 * `oak docs __open`: the session docs pane's openers (herdr's focus hook and actions, the capture hook). Built into its own
 * bundle, dist/docs-open.js, which dist/index.js loads for this command alone (launch.ts), as it does the capture bundle for
 * `oak capture`: herdr runs it on each focus of an agent pane, and the full CLI and terminal app would cost most of its
 * budget just to load. So it imports core's modules one by one, never core's index.
 */
import * as fs from 'fs';
import * as os from 'os';
import { clearDocsHandClosed, docsLockFile, docsLockLive, docsNoMarkdownCached, docsStateDir, isDocFile, listSessionDocs, noteDocsNoMarkdown, readDocsLock, releaseDocsLock, resolveDocsLink, runDocsOpener, takeDocsLock, type DocsLocation } from '@oak-observatory/core/dist/session-docs';
import { herdrRequest } from '@oak-observatory/core/dist/herdr';
import type { HerdrApi, Method, Params, Result } from '@oak-observatory/core/dist/herdr';
import { readPrefs } from '@oak-observatory/core/dist/prefs';
import { linkCodexPane } from '@oak-observatory/core/dist/codex-server';

export interface OpenCli {
  fail(msg: string): never;
  flag(args: string[], name: string): string | undefined;
}

export const REASONS = ['focus', 'capture', 'demand', 'link', 'click'] as const;
type Reason = (typeof REASONS)[number];

// --- the openers -------------------------------------------------------------------------------------------------------

const say = (msg: string): void => { process.stderr.write(`OAK docs: ${msg}\n`); };

export async function openDocs(args: string[], cli: OpenCli, explicitPath?: string): Promise<void> {
  const reason = explicitPath === undefined ? cli.flag(args, '--reason') as Reason | undefined : 'link';
  if (!reason || !REASONS.includes(reason)) cli.fail(`--reason ${REASONS.join('|')}`);
  let ctx: Record<string, unknown> = {};
  try { ctx = JSON.parse(process.env.HERDR_PLUGIN_CONTEXT_JSON || '{}') ?? {}; } catch { /* none */ }
  const target = explicitPath === undefined
    ? cli.flag(args, '--pane') || (typeof ctx.focused_pane_id === 'string' ? ctx.focused_pane_id : '') || process.env.HERDR_PANE_ID || ''
    : process.env.HERDR_PANE_ID || '';
  if (!target && explicitPath !== undefined) cli.fail('oak docs open must run inside an agent’s herdr pane');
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
  const liveLock = async () => {
    const tab = (await pane()).tab_id;
    const held = readDocsLock(stateDir, tab);
    if (!docsLockLive(held) || !held || held.pane === '-') return null;
    const p = await req('pane.get', { pane_id: held.pane }).then((r) => r.pane, () => null);
    return p && p.terminal_id === held.terminal ? held : null;
  };
  const livePane = async (): Promise<string | null> => (await liveLock())?.pane ?? null;

  const queue = (tab: string, request: Record<string, unknown>): string => {
    const file = docsLockFile(stateDir, tab).replace(/\.lock$/, `.request.${Date.now()}-${process.pid}`);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(request), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
    return file;
  };

  /** Hand a request to the live pane: it polls for it. */
  const tell = async (request: Record<string, unknown>): Promise<boolean> => {
    const live = await liveLock();
    if (!live) return false;
    queue((await pane()).tab_id, request);
    return true;
  };

  /** A refusal the user should see: a herdr toast, else a line in an open docs pane; always stderr (herdr's plugin log). */
  const notify = async (msg: string): Promise<void> => {
    say(msg);
    const shown = await req('notification.show', { title: 'OAK docs', body: msg }).then((r) => r.shown, () => false);
    if (!shown) await tell({ kind: 'message', text: msg }).catch(() => false);
  };

  /** Show `file` in the tab's docs pane, opening one when there is none. */
  const showFile = async ({ file, line, endLine }: DocsLocation): Promise<void> => {
    const p = await pane();
    const request = { kind: 'show', file, line, endLine };
    const live = await liveLock();
    if (live && (explicitPath === undefined || live.agent === target)) {
      queue(p.tab_id, request);
      return;
    }
    if (live) {
      // There is only one docs pane per tab. Let its process yield when its editor is done.
      const pending = queue(p.tab_id, { kind: 'yield', terminal: live.terminal, agent: live.agent });
      const until = Date.now() + 4000;
      for (;;) {
        const held = readDocsLock(stateDir, p.tab_id);
        if (!docsLockLive(held)) break;
        if (held?.agent === target) { queue(p.tab_id, request); return; }
        if (Date.now() >= until) {
          fs.rmSync(pending, { force: true });
          cli.fail('the existing docs pane has not finished; try again after its editor closes');
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    if (!takeDocsLock(stateDir, p.tab_id, { pid: process.pid, state: 'opening', pane: '-', terminal: '-', agent: target, agentTerminal: p.terminal_id })) {
      const held = readDocsLock(stateDir, p.tab_id);
      if (held?.agent === target && held.state === 'opening') { queue(p.tab_id, request); return; }
      return notify('a docs pane is opening in this tab; try again');
    }
    clearDocsHandClosed(stateDir, target, p.terminal_id);
    try { await open({ OAK_DOCS_FILE: file, ...(line ? { OAK_DOCS_LINE: String(line) } : {}), ...(endLine ? { OAK_DOCS_END_LINE: String(endLine) } : {}) }, false); }
    catch (e) { releaseDocsLock(stateDir, p.tab_id); throw e; }
  };

  try {
    if (reason === 'link' || reason === 'click') {
      const text = explicitPath ?? (reason === 'click' ? String(ctx.clicked_url ?? process.env.HERDR_PLUGIN_CLICKED_URL ?? '') : typeof ctx.selected_text === 'string' ? ctx.selected_text : '');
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
      if (explicitPath !== undefined && !sessionOf(p)) cli.fail('this herdr pane has no agent session');
      const r = resolveDocsLink(text, { cwd: p.foreground_cwd || p.cwd || os.homedir(), allowMissing: explicitPath !== undefined });
      if (!r.ok) {
        if (explicitPath !== undefined) cli.fail(r.error);
        return notify(r.error);
      }
      return showFile(r);
    }
    if (reason === 'demand') {
      const live = await livePane();
      // An open pane takes focus; a hidden one is no longer there, and opens again below with its tabs (docs-pane.ts).
      if (live) { await req('plugin.pane.focus', { pane_id: live }); return; }
    }
    const suppliedFile = cli.flag(args, '--file');
    const file = suppliedFile && isDocFile(suppliedFile) ? suppliedFile : undefined;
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
          // A Codex session on the shared server that OAK did not start or resume: herdr learns it here (linkCodexPane).
          const own = sessionOf(p) ?? (p.agent === 'codex' && !session ? await linkCodexPane(target, { timeoutMs: 3000 }) : null);
          // The capture hook names its session: a pane running another one (a stale HERDR_PANE_ID) is not its agent.
          const agent = !!own && (!session || own === session);
          return { agent, session: agent ? own : null, terminal: p.terminal_id, tab: p.tab_id, cols: rect?.width ?? 0, zoomed: layout.zoomed };
        },
        async files(session) {
          if (!session) return 0;
          if (docsNoMarkdownCached(stateDir, session)) return 0;
          const listed = listSessionDocs(session, { markdownOnly: true });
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
