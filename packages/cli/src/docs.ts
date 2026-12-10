/**
 * `oak docs`: the session docs pane's verbs. The listing (`oak docs --session <id> [--json]`) and the auto-open switch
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
  if (sub === '__pane') return require('@oak-observatory/tui').runDocsPane({ cli: process.argv[1] });
  if (sub === 'auto-open') return autoOpen(args.slice(1), cli);
  if (sub && !sub.startsWith('-')) cli.fail(`unknown docs command: ${sub} (expected auto-open, or --session <id>)`);
  let session = cli.flag(args, '--session');
  const pane = cli.flag(args, '--pane');
  if (!session && pane) {
    const p = await core.herdrRequest('pane.get', { pane_id: pane }).then((r) => r.pane, (e) => cli.fail(`herdr: ${String(e?.message || e)}`));
    const ref = p.agent_session;
    session = ref && ref.kind === 'id' ? ref.value : undefined;
    if (!session) cli.fail(`pane ${pane} has no agent session that herdr knows of`);
  }
  if (!session) cli.fail('name a session: oak docs --session <id> (or --pane <herdr pane id>)');
  const listed = core.listSessionDocs(session, { catchUp: true });
  if (args.includes('--json')) {
    cli.json(listed.ok ? { session, files: listed.files, behind: listed.behind } : { session, error: listed.reason });
    if (!listed.ok) process.exitCode = 1;
    return;
  }
  if (!listed.ok) cli.fail(listed.reason);
  for (const f of listed.files) process.stdout.write(`${f.file}\n`);
  if (!listed.files.length) process.stderr.write('oak: no markdown files from this session\n');
  if (listed.behind) process.stderr.write('oak: the index is still catching up; recent files may be missing\n');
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

