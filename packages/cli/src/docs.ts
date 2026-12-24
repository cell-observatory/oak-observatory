/**
 * `oak docs`: the session docs pane's verbs. The listing (`oak docs --session <id> [--json]`: the files, and with --json
 * the session's subagents and side chats) and the auto-open switch
 * are for people and scripts; `__open` (the openers: herdr's focus hook and actions, the capture hook) and `__pane` (the
 * pane herdr runs) are internal, started by OAK's herdr plugin (packages/herdr-plugin).
 */
import * as core from '@oak-observatory/core';
import { openDocs } from './docs-open';

export interface DocsCli {
  fail(msg: string): never;
  json(v: unknown): void;
  flag(args: string[], name: string): string | undefined;
}

export async function cmdDocs(args: string[], cli: DocsCli): Promise<void> {
  const sub = args[0];
  if (sub === '__open') return openDocs(args.slice(1), cli);
  if (sub === '__pane') {
    // A docs pane asks a new version this before it restarts into it: `--version` loads only dist/cli.js, and the pane
    // runs the terminal app (dist/tui.js), which an interrupted install can leave missing or cut short.
    if (args[1] === '--check') {
      if (typeof require('@oak-observatory/tui').runDocsPane !== 'function') cli.fail('the terminal app has no docs pane');
      return;
    }
    return require('@oak-observatory/tui').runDocsPane({ cli: process.argv[1] });
  }
  if (sub === 'auto-open') return autoOpen(args.slice(1), cli);
  if (sub === 'open') {
    const paths = args[1] === '--' ? args.slice(2) : args.slice(1);
    if (paths.length !== 1 || !paths[0].trim()) cli.fail('oak docs open <path>[:L[-M]]');
    return openDocs([], cli, paths[0]);
  }
  if (sub && !sub.startsWith('-')) cli.fail(`unknown docs command: ${sub} (expected open, auto-open, or --session <id>)`);
  let session = cli.flag(args, '--session');
  const pane = cli.flag(args, '--pane');
  if (!session && pane) {
    const p = await core.herdrRequest('pane.get', { pane_id: pane }).then((r) => r.pane, (e) => cli.fail(`herdr: ${String(e?.message || e)}`));
    const ref = p.agent_session;
    session = ref && ref.kind === 'id' ? ref.value : undefined;
    // A Codex session on the shared server that OAK did not start or resume: found from the pane's process, and herdr told.
    if (!session && p.agent === 'codex') session = (await core.linkCodexPane(pane)) ?? undefined;
    if (!session) cli.fail(`pane ${pane} has no agent session that herdr knows of`);
  }
  if (!session) cli.fail('name a session: oak docs --session <id> (or --pane <herdr pane id>)');
  const listed = core.listSessionDocs(session, { catchUp: true });
  // The other conversations the pane lists beside the files. Text output stays one path per line, for scripts.
  const others = listed.ok ? core.listSessionTranscripts(session, { agent: listed.agent ?? '', cwd: listed.cwd }) : null;
  if (args.includes('--json')) {
    cli.json(listed.ok ? { session, files: listed.files, behind: listed.behind, subagents: others!.subagents, sideChats: others!.sideChats } : { session, error: listed.reason });
    if (!listed.ok) process.exitCode = 1;
    return;
  }
  if (!listed.ok) cli.fail(listed.reason);
  for (const f of listed.files) process.stdout.write(`${f.file}\n`);
  if (!listed.files.length) process.stderr.write('oak: no files from this session\n');
  if (listed.behind) process.stderr.write('oak: the session file listing is incomplete\n');
  const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;
  if (others!.subagents.length || others!.sideChats.length) {
    process.stderr.write(`oak: ${[others!.subagents.length ? count(others!.subagents.length, 'subagent') : '', others!.sideChats.length ? count(others!.sideChats.length, 'side chat') : ''].filter(Boolean).join(' and ')}; --json lists them\n`);
  }
}

function autoOpen(args: string[], cli: DocsCli): void {
  const want = args.find((a) => !a.startsWith('--'));
  const prefs = core.readPrefs();
  if (want === undefined) {
    const on = prefs.docsAutoOpen !== false;
    if (args.includes('--json')) cli.json({ autoOpen: on });
    else process.stdout.write(`${on ? 'on' : 'off'}\n`);
    return;
  }
  if (want !== 'on' && want !== 'off') cli.fail('oak docs auto-open on|off');
  try { core.writePrefs({ ...prefs, docsAutoOpen: want === 'on' }); } catch (e) { cli.fail(String((e as Error)?.message || e)); }
  process.stdout.write(`The session docs pane ${want === 'on' ? 'opens beside an agent pane when it takes focus' : 'no longer opens on its own; herdr\'s "Show session docs" action still opens it'}.\n`);
}

