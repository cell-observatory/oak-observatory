import { processKey, plainProcessOutput } from '@oak-observatory/core';
/** Conversation rows reuse the Agent's text and action renderer; all inputs are plain values. */
import * as path from 'path';
import { agentWorktreeSummary, compactTokens, compactDuration, graphemes, relTime, agentKindLabel, realSessionTitle, paneAgentState, UNKNOWN_WORKSPACE, type ConversationEvent, type HerdrApi } from '@oak-observatory/core';
import { agentBlob, agentTextRows, animGlyph, boxAround, type DashState, type DashRow } from './frame';
import { agentStateFace, agentStateOf, currentTheme, promptGround, tint, type AgentState, type Glyphs, type ColorDepth, type StateKey } from './glyphs';
import { displayWidth, fuzzyMatch, sanitizeCell, sliceVisible, stripSgr, wrapVisible } from './textwidth';
import { observatoryReplica, replicaMachine, hasActiveWorker, observatoryReply, observatorySessions, syncBackupLine, syncInUse, syncLocalText, syncMachineText, type ObservatoryConversation, type ObservatoryMachine, type ObservatorySession } from './observatory';

/** Preserve ANSI and all content even when a single colored word exceeds the pane width. */
function wrapRows(value: string, width: number): string[] {
  const cols = Math.max(1, width);
  return value.split('\n').flatMap(line => {
    const rows: string[] = [];
    // Colour escapes and whole characters: a row never breaks inside an emoji sequence or between a letter and its accent.
    let tokens: string[] = sanitizeCell(line).split(/(\x1b\[[0-9;:]*m)/).flatMap((part, i) => (i % 2 ? [part] : graphemes(part)));
    let style = '';
    while (tokens.length) {
      let used = 0, end = 0, space = -1;
      for (; end < tokens.length; end++) {
        const token = tokens[end];
        const w = displayWidth(token);
        if (used + w > cols && used > 0) break;
        if (token === ' ' && used > 0) space = end;
        used += w;
      }
      const cut = end < tokens.length && space > 0 ? space : end;
      const part = tokens.slice(0, cut).join('');
      rows.push(style + part + (style || part.includes('\x1b[') ? '\x1b[0m' : ''));
      const consumed = cut === space ? cut + 1 : cut;
      for (const token of tokens.slice(0, consumed)) {
        if (token.startsWith('\x1b[')) style = /^\x1b\[(?:0)?m$/.test(token) ? '' : style + token;
      }
      tokens = tokens.slice(consumed);
    }
    return rows.length ? rows : [''];
  });
}

/** A live pane's state as core reads it: herdr's word, or working with a question waiting (paneAgentState). */
const paneState = (s: ObservatorySession, at: number) => (s.pane ? paneAgentState(s.pane, s.meta, at) : undefined);

/** What a working pane adds while a question it asked waits: the waiting state's own glyph and tint (blocked's
 *  face, `?` in every glyph tier) and the word Codex's footer uses for it ("? 1 question"). */
function questionMark(g: Glyphs, depth: ColorDepth): string {
  const face = agentStateFace('blocked', g);
  return tint(`${face.glyph} question`, face.key, depth);
}

/** A session's state as its row says it: a live pane is authoritative, including explicit unknown/done. OAK's age
 *  heuristic belongs only to un-paned sessions; agentStateOf would otherwise turn herdr's done into idle. */
function sessionStatus(s: ObservatorySession, at: number): AgentState {
  if (s.fleet.state) return DELEGATED_FACE[s.fleet.state] ?? 'unknown';
  return paneState(s, at)?.status ?? agentStateOf(s.fleet.phase || s.meta.phase || '', {
    active: s.meta.active, waiting: s.meta.attention && s.meta.attention.kind !== 'idle-done',
  });
}

function chip(s: ObservatorySession, g: Glyphs, depth: ColorDepth, at: number, now?: number): string {
  const pane = paneState(s, at);
  const status = sessionStatus(s, at);
  const face = { ...agentStateFace(status, g), ...(s.fleet.state ? { label: s.fleet.state } : {}) };
  const question = pane?.question ? ` · ${questionMark(g, depth)}` : '';
  return (now === undefined ? tint(`${face.glyph} ${face.label}`, face.key, depth)
    : `${animGlyph(status, now, g, depth)} ${tint(face.label, face.key, depth)}`) + question;
}

/** Stand-ins for the spinners of live sessions: one cell wide, as the glyphs are, and put in when the
 *  frame is drawn. */
const SPIN = { working: '\uE000', blocked: '\uE001' } as const;
/** A session's worker group lists its workers by state in this order: a person is needed first, then running. Each
 *  state reads as the session rows and herdr say it: a worker waiting on a person is `blocked`. */
const WORKER_STATES = ['blocked', 'working'] as const;
/** A delegated agent's state (core delegated.ts) drawn with the face of the session state it reads as. */
const DELEGATED_FACE: Record<string, AgentState> = { queued: 'idle', starting: 'unknown', working: 'working', waiting: 'idle', blocked: 'blocked', errored: 'errored', done: 'done', gone: 'unknown' };
const masterMemo = new Map<string, { inputs: unknown[]; rows: DashRow[]; live: [number, keyof typeof SPIN][] }>();

/**
 * The master, rebuilt only when what it shows changes — a pane, a session's facts, a fold, the filter,
 * the selection, the day — and never for an animation frame, which moves only the live sessions'
 * spinners. It was built twice a frame, every 150 ms while any pane worked: 20 ms a frame with Show
 * archived and its folds open.
 */
export function observatoryMasterRows(state: DashState, cols: number, g: Glyphs, depth: ColorDepth): DashRow[] {
  const views = state.views as { sessions?: { sessions?: unknown }; multitask?: { agents?: unknown; delegated?: unknown; findings?: unknown } } | null | undefined;
  const inputs = [state.observatory?.machines, state.observatory?.owners, state.observatory?.machineError, views?.sessions, views?.sessions?.sessions,
    views?.multitask?.agents, views?.multitask?.delegated, views?.multitask?.findings, state.open, state.filter, state.allSessions, state.scopeWorker, state.observatoryFold, Object.values(state.observatory?.details ?? {}).map(d => `${d.selection.machineId}:${d.selection.session}`).join('\0'), new Date(state.now).toDateString(), state.sync];
  const key = `${cols}\u001f${depth}\u001f${currentTheme()}\u001f${JSON.stringify(g)}`;
  let memo = masterMemo.get(key);
  if (!memo || memo.inputs.some((v, i) => v !== inputs[i])) {
    if (masterMemo.size > 8) masterMemo.clear();
    masterMemo.set(key, memo = { inputs, ...buildMasterRows(state, cols, g, depth) });
  }
  if (!memo.live.length) return memo.rows;
  const rows = memo.rows.slice();
  for (const [at, status] of memo.live) rows[at] = { ...rows[at], cells: rows[at].cells.replace(SPIN[status], animGlyph(status, state.now, g, depth)) };
  return rows;
}

function buildMasterRows(state: DashState, cols: number, g: Glyphs, depth: ColorDepth): { rows: DashRow[]; live: [number, keyof typeof SPIN][] } {
  const rows: DashRow[] = [];
  const live: [number, keyof typeof SPIN][] = [];
  const machines = state.observatory?.machines ?? [];
  // WHICH WORKSPACE a session belongs to: the herdr workspace its pane lives in, named as herdr's own sidebar and
  // agents list name it. A paneless session (an agent run in a plain terminal) has no herdr workspace;
  // it goes under its project — its directory's name, else the project label OAK's session pickers
  // show — and a session with neither says so rather than borrowing a name.
  const paneWorkspace = (machine: ObservatoryMachine | undefined, pane: HerdrApi.PaneInfo) => {
    const ws = machine?.snapshot?.workspaces?.find(w => w.workspace_id === pane.workspace_id);
    return { id: `herdr:${pane.workspace_id}`, label: ws?.label || pane.workspace_id || UNKNOWN_WORKSPACE, number: ws?.number ?? Infinity };
  };
  // One key, whatever the payload holds: the project directory's name — from the fleet's worktree when
  // it has one, else from the path core's session row gives (`~/src/app`) — or core's own label for an
  // unknown one. The two sources used to name one project twice (`app` and `~/src/app`), and a made-up
  // "no workspace" stood in for core's label.
  const projectOf = (s: ObservatorySession): string => path.basename(s.root || s.meta.workspace || '') || UNKNOWN_WORKSPACE;
  const workspaceLabel = (s: ObservatorySession): string =>
    s.pane ? paneWorkspace(machines.find(m => m.id === s.machineId), s.pane).label : projectOf(s);
  const sessions = observatorySessions(state).filter(s => !state.filter
    || fuzzyMatch(`${s.label} ${s.session} ${s.machine} ${workspaceLabel(s)} ${s.agent}`, state.filter));
  const add = (key: string, cells: string, extra: Partial<DashRow> = {}) => {
    const prefix = cells.match(/^ */)![0];
    const indent = prefix.slice(0, Math.max(0, cols - 2));
    wrapRows(cells.slice(prefix.length), cols - indent.length).forEach((line, i) => rows.push({
      ids: [], key: i ? `${key}:wrap:${i}` : key, cells: indent + line, ...extra, ...(i ? { cont: true } : {}),
    }));
  };
  // A session's live status: a herdr pane is authoritative; a paneless (store-only) session earns it
  // from its own phase. WORKING or BLOCKED — or the one the reader has pinned — is surfaced; everything
  // else folds, so a machine's live agents are not lost among hundreds of quiet-but-unresolved sessions.
  const statusOf = (s: ObservatorySession): string => sessionStatus(s, state.now);
  const byRecency = (a: ObservatorySession, b: ObservatorySession) => (b.meta.lastActiveMs || 0) - (a.meta.lastActiveMs || 0);
  const doneKey = (s: ObservatorySession): string => `done:${s.machineId === 'unresolved' ? machines.find(m => m.local)?.id : s.machineId}`;
  const picked = (s: ObservatorySession): boolean => [state.scopeWorker, ...Object.values(state.observatory?.details ?? {}).map(d => d.selection)]
    .some(p => p?.session === s.session && (!p.machineId || p.machineId === s.machineId));
  // Completion is the row's status: a done session folds even with edits left to review (the fold row counts them).
  // Picks, the watched session and sessions with active workers stay visible; searching reveals matches. Only this
  // machine's `current` is the watched session: another machine's listing marks the newest session of ITS launch folder.
  const thisMachine = (s: ObservatorySession): boolean => s.machineId === 'unresolved' || machines.some(m => m.id === s.machineId && m.local);
  // Finished: its row says done, or, with no herdr pane to say otherwise, its hooks recorded a finished turn (the rule the
  // editors' lists fold by). A live pane keeps its own state: looking at a running agent does not fold it away.
  const finished = (s: ObservatorySession): boolean => statusOf(s) === 'done' || (!s.pane && s.meta.attention?.kind === 'idle-done' && !s.meta.active);
  const done = new Set(sessions.filter(s => finished(s) && !state.filter
    && !hasActiveWorker(s.meta) && !(s.meta.current && thisMachine(s)) && (!picked(s) || state.open.has(doneKey(s)))));
  const storeOnly = sessions.filter(s => !s.pane);
  const surfaced = (s: ObservatorySession): boolean => {
    const st = statusOf(s);
    // The session OAK is watching right now (`current`) always shows under its machine, even between
    // turns when its phase reads idle — otherwise the running session vanishes into the fold below.
    // The reader's selection shows there too, unless its fold is open and already lists it: pulling it
    // out of the open fold moved it away from under the arrows that picked it. A session with a worker still
    // at it is live whatever its own turn reads, and its workers' rows show under it.
    return machines.some(m => m.id === s.machineId && !m.local) || st === 'working' || st === 'blocked' || s.meta.current === true || workerGroupOf(s) !== undefined
      || (state.scopeWorker?.session === s.session && !state.open.has(s.meta.pending > 0 ? 'earlier' : 'archived'));
  };
  // Post-pivot every store-only session is on this machine (remote session gather was retired), so a
  // live paneless session belongs under the local node.
  const liveLocal = storeOnly.filter(s => surfaced(s) || done.has(s) || (finished(s) && (picked(s) || !!state.filter))).sort(byRecency);
  // Newest first, with a LIVE agent counted as now: a working workspace rises and a quiet one sinks.
  // Two live agents tie and keep herdr's own order, so the list does not reshuffle under the pointer
  // while both write.
  type Entry = { pane?: HerdrApi.PaneInfo; session?: ObservatorySession };
  type Group = { id: string; label: string; number: number; entries: Entry[] };
  const desc = (a: number, b: number): number => (b > a ? 1 : b < a ? -1 : 0);
  const activity = ({ session: s }: Entry): number => {
    const st = s && statusOf(s);
    return !s ? 0 : st === 'working' || st === 'blocked' ? Infinity : s.meta.lastActiveMs || 0;
  };
  const newest = (group: Group): number => Math.max(...group.entries.map(activity));
  const watched = (group: Group): number => (group.entries.some(e => e.session?.meta.current === true) ? 1 : 0);
  // What oak sync last did, under each machine while sync is in use here: this machine's run and its backup, and what
  // the run pulled from each saved machine or why it could not, in the CLI's words. Continuations of the machine's row.
  const syncRows = (machine: ObservatoryMachine): void => {
    const sync = state.sync;
    if (!syncInUse(sync)) return;
    const label = (word: string, bad: boolean) => tint(word, bad ? 'risk' : 'undone', depth);
    if (machine.local) {
      const t = syncLocalText(sync, state.now);
      const failed = syncBackupLine(sync);
      add(`machine:${machine.id}:sync`, `  ${label('sync', !!sync.last?.error || sync.conflicts.length > 0)} · ${t.run}`, { cont: true });
      add(`machine:${machine.id}:backup`, `  ${label('backup', !!failed && failed.status !== 'ok')} · ${t.backup}`, { cont: true });
      return;
    }
    const said = syncMachineText(sync, machine.label, state.now);
    if (said) add(`machine:${machine.id}:sync`, `  ${label('sync', said.failed)} · ${said.text}`, { cont: true });
  };
  const windowTarget = (entries: ObservatorySession[]): ObservatorySession | undefined => {
    const roots = entries.map(s => s.meta.workspacePath || s.root);
    if (!roots.length || roots.some(root => !root || !path.isAbsolute(root)) || new Set(roots).size !== 1) return;
    return { ...entries[0], root: roots[0] };
  };
  const windowRow = (key: string, cells: string, entries: ObservatorySession[]): void => {
    const target = windowTarget(entries);
    const button = ' [W window]';
    if (target && displayWidth(cells) + button.length > cols) {
      add(key, cells, { workspaceWindow: target });
      add(`${key}:window`, '  ' + button.trim(), { workspaceWindow: target, cont: true,
        buttons: [{ action: 'workspace-window', x: 2, w: button.length - 1 }] });
    } else add(key, cells + (target ? button : ''), target ? { workspaceWindow: target,
      buttons: [{ action: 'workspace-window', x: displayWidth(cells) + 1, w: button.length - 1 }] } : {});
  };
  for (const machine of machines) {
    const error = `  not reachable · ${machine.error}`;
    const compactError = machine.error && displayWidth(error) > cols;
    windowRow(`machine:${machine.id}`, tint(`${machine.label}${compactError ? ' ✗' : ''}`, 'accent', depth),
      sessions.filter(s => s.machineId === machine.id || (machine.local && s.machineId === 'unresolved')));
    if (machine.error) { if (!compactError) add(`machine:${machine.id}:error`, error); }
    else if (!machine.snapshot) { add(`machine:${machine.id}:loading`, '  connecting…'); }
    syncRows(machine);
    for (const w of machine.sessions?.workers ?? []) if (w.state === 'queued') {
      add(`queued:${w.key}`, `  ${w.title}`);
      add(`queued:${w.key}:state`, `    queued · waiting on ${(w.after ?? []).join(', ')}`, { cont: true });
    }
    // A saved machine's sessions read from this machine's index (oak sync brought its records), not from it: said, with
    // when that run read it.
    const fromRecords = !machine.local && machine.sessions?.fromIndex === true && typeof machine.sessions.syncedAt === 'number' ? machine.sessions.syncedAt : null;
    if (fromRecords !== null) add(`machine:${machine.id}:records`, `  ${tint('sessions', 'undone', depth)} · from its records, synced ${relTime(fromRecords, state.now)}`, { cont: true });
    const groups: Group[] = [];
    const join = (id: string, label: string, number: number, entry: Entry): void => {
      const group = groups.find(x => x.id === id);
      if (group) group.entries.push(entry);
      else groups.push({ id, label, number, entries: [entry] });
    };
    if (!machine.error) for (const pane of machine.snapshot?.panes ?? []) {
      if (!pane.agent && !pane.agent_session) continue;
      const ws = paneWorkspace(machine, pane);
      const session = sessions.find(s => s.machineId === machine.id && s.paneId === pane.pane_id);
      if (state.filter && !session) continue;
      join(ws.id, ws.label, ws.number, { pane, session });
    }
    // This machine's LIVE agents that are not in a herdr pane — a claude/codex the user ran in a plain
    // terminal still shows under its machine, even while herdr is connecting or unreachable (store-only
    // sessions do not depend on the herdr snapshot), never buried in the fold below. A project that
    // shares a herdr workspace's name joins that workspace rather than repeating its header.
    for (const s of liveLocal.filter(s => machine.local ? s.machineId === machine.id || s.machineId === 'unresolved' : s.machineId === machine.id)) {
      const label = projectOf(s);
      join(groups.find(x => x.label === label)?.id ?? `project:${label}`, label, Infinity, { session: s });
    }
    // The workspace of the session OAK is watching comes first on its machine.
    groups.sort((a, b) => watched(b) - watched(a) || desc(newest(a), newest(b)) || desc(b.number, a.number));
    const doneGroups = groups.map(group => ({ ...group, entries: group.entries.filter(e => e.session && done.has(e.session)) })).filter(group => group.entries.length);
    drawGroups(groups.map(group => ({ ...group, entries: group.entries.filter(e => !e.session || !done.has(e.session)) })).filter(group => group.entries.length));
    const count = doneGroups.reduce((n, group) => n + group.entries.length, 0);
    if (count) {
      const fold = `done:${machine.id}`;
      const pending = doneGroups.reduce((n, group) => n + group.entries.reduce((m, e) => m + (e.session?.meta.pending || 0), 0), 0);
      add(fold, ` ${state.observatoryFold === fold ? '>' : ' '} ${tint(`${state.open.has(fold) ? g.open : g.closed} ${count} done${pending ? ` · ${pending} pending` : ''}`, 'undone', depth)}`, { openPath: fold });
      if (state.open.has(fold)) drawGroups(doneGroups, true);
    }
    function drawGroups(list: Group[], folded = false): void {
      const indent = folded ? '  ' : '';
      for (const group of list) {
        windowRow(`workspace:${machine.id}:${group.id}${folded ? ':done' : ''}`, `${indent}  ${tint(group.label, 'agent', depth)}`,
          group.entries.every(e => e.session) ? group.entries.map(e => e.session!) : []);
        for (const { pane, session } of group.entries.sort((a, b) => desc(activity(a), activity(b)))) {
          if (!pane) { renderSession(session!, indent + '    '); continue; }
          // The pane line is part of its session's entry: a click on it pins that session too.
          add(`pane:${machine.id}:${pane.pane_id}`, `${indent}    ${g.open} ${agentKindLabel(pane.agent_session?.agent || pane.agent || 'unknown')} · ${pane.pane_id}`,
            session ? { scope: session } : {});
          if (session) renderSession(session, indent + '      ');
          else if (!pane.agent_session) add(`pane:${machine.id}:${pane.pane_id}:identity`,
            indent + (cols >= 25 ? '      waiting for session' : '      no session yet'));
        }
      }
    }
  }
  if (!state.observatory?.machines.length) add('machine:loading', 'herdr · connecting…');
  if (state.observatory?.machineError) add('machines:error', 'machines ✗');
  delegatedRows();
  const findings = (state.views as { multitask?: { findings?: { count: number | null } } } | null)?.multitask?.findings;
  if (findings) add('findings', tint(`findings · ${findings.count ?? 'unavailable'} · oak finding list`, 'accent', depth));
  // Everything else with pending edits — quiet, waiting to be reviewed — folds into one collapsed row.
  // Never a session already drawn under its machine (a pinned or filtered finished one): it was listed, and counted, twice.
  const drawnLocal = new Set(liveLocal);
  const earlier = storeOnly.filter(s => !done.has(s) && !drawnLocal.has(s) && !surfaced(s) && s.meta.pending > 0).sort(byRecency);
  const foldGroup = (fold: string, label: string, group: ObservatorySession[], accent: 'accent' | 'undone') => {
    if (!group.length) return;
    const openGlyph = state.open.has(fold) ? g.open : g.closed;
    add(fold, tint(`${openGlyph} ${label} · ${group.length}`, accent, depth), { openPath: fold });
    if (state.open.has(fold)) group.forEach(s => renderSession(s, '  '));
  };
  foldGroup('earlier', 'earlier', earlier, 'accent');
  // Resolved sessions (nothing pending) only exist here under Show archived; they fold too. One with a worker still at it
  // is listed under its machine, not archived.
  foldGroup('archived', 'archived', storeOnly.filter(s => !done.has(s) && statusOf(s) !== 'done' && !(s.meta.pending > 0) && !hasActiveWorker(s.meta)).sort(byRecency), 'undone');
  return { rows, live };

  function renderSession(s: ObservatorySession, indent: string): void {
    const key = `session:${s.machineId}:${s.paneId || ''}:${s.session}`;
    const group = workerGroupOf(s);
    // The mark sits on the session's row, or on the row of its worker group the reader picked while that row is
    // drawn (a worker that has finished since, or a closed group, leaves it on the session).
    const ofThis = state.scopeWorker?.session === s.session && (!state.scopeWorker.machineId || state.scopeWorker.machineId === s.machineId);
    const pick = ofThis && group ? pickIn(group) : undefined;
    const copy = replicaMachine(s.meta) || observatoryReplica(state, s);
    add(key, `${indent}${ofThis && !pick ? '>' : ' '} ${copy ? `Copy from ${copy} · ` : ''}${s.label}`, { scope: s });
    // The rich stat line the flat sessions list used to carry: a status, the model, the edit count and diffstat, the
    // token total, pending, and when it was last active — each tinted so the row reads at a glance. A
    // LIVE session shows its animated status word; a quiet one shows just a coloured dot, so the list is
    // not a column of "unknown" for every session whose agent is not running right now.
    const m = s.meta;
    const pane = paneState(s, state.now);
    const status = sessionStatus(s, state.now);
    const face = { ...agentStateFace(status, g), ...(s.fleet.state ? { label: s.fleet.state } : {}) };
    const spinning = status === 'working' || status === 'blocked';
    // Show the status WORD when a pane vouches for it or the agent is live; a paneless quiet session
    // shows just its coloured dot, so an unknown phase does not print "unknown" on every row.
    const statusCell = spinning ? `${SPIN[status]} ${tint(face.label, face.key, depth)}`
      : s.pane || s.fleet.state ? tint(`${face.glyph} ${face.label}`, face.key, depth)
      : depth === 'none' ? face.glyph : tint(face.glyph, face.key, depth);
    // The spinner is the first cell after the indent, so it lands on the first of the rows this adds.
    if (spinning) live.push([rows.length, status]);
    add(`${key}:state`, `${indent}  ${[statusCell, ...(pane?.question ? [questionMark(g, depth)] : []), ...stats(m)].join(' · ')}`, { scope: s, cont: true });
    if (group) workerRows(s, key, indent, group, pick);
  }

  // A session's workers that are still at it (core's `activeWorkers`: working, or waiting on a person), grouped
  // under it so they never flood the list: one summary row counting them by state, collapsed by default, which →,
  // Enter or a click opens and ←, Enter or a second click closes. Open, a sub-group per state, waiting first, each
  // worker two rows as a session is: its title, then its stat row. A finished worker is never listed: the pinned
  // detail's Workers keeps it. The fold is remembered per session (`state.open`) for the life of the app.
  type WorkerGroup = { fold: string; open: boolean; count: number; byState: [typeof WORKER_STATES[number], Record<string, any>[]][] };
  function workerGroupOf(s: ObservatorySession): WorkerGroup | undefined {
    const workers: Record<string, any>[] = Array.isArray(s.meta.activeWorkers) ? s.meta.activeWorkers : [];
    const byState = WORKER_STATES.map(st => [st, workers.filter(w => agentStateOf(String(w.phase ?? '')) === st)] as [typeof st, Record<string, any>[]])
      .filter(([, list]) => list.length);
    const count = byState.reduce((n, [, list]) => n + list.length, 0);
    const fold = `workers:${s.machineId}:${s.session}`;
    return count ? { fold, open: state.open.has(fold), count, byState } : undefined;
  }
  /** The row of the group the reader picked, while it is drawn: `all` (the summary), a state's header, or a worker. */
  function pickIn(group: WorkerGroup): string | undefined {
    const { workers, agentId } = state.scopeWorker ?? {};
    if (workers === 'all') return 'all';
    if (!group.open) return undefined;
    if (workers && group.byState.some(([st]) => st === workers)) return workers;
    return agentId && group.byState.some(([, list]) => list.some(w => String(w.agentId) === agentId)) ? `agent:${agentId}` : undefined;
  }
  function workerRows(s: ObservatorySession, key: string, indent: string, group: WorkerGroup, pick: string | undefined): void {
    const mark = (item: string): string => (pick === item ? '>' : ' ');
    // A state's cell, as a session's status cell draws it: the spinner, then its word in the state's colour.
    const cell = (st: typeof WORKER_STATES[number], text: string): string => `${SPIN[st]} ${tint(text, agentStateFace(st, g).key, depth)}`;
    const counts = [...group.byState].reverse().map(([st, list]) => cell(st, `${list.length} ${agentStateFace(st, g).label}`));
    addLive(group.fold, `${indent}${mark('all')} ${group.open ? g.open : g.closed} ${group.count} worker${group.count === 1 ? '' : 's'} · ${counts.join(' · ')}`,
      { scope: { ...s, workers: 'all' }, openPath: group.fold });
    if (!group.open) return;
    for (const [st, list] of group.byState) {
      addLive(`${group.fold}:${st}`, `${indent}  ${mark(st)} ${cell(st, agentStateFace(st, g).label)} (${list.length})`, { scope: { ...s, workers: st } });
      for (const w of list) {
        const agentId = String(w.agentId);
        // Its rows scope to the worker, as a Workers row in the detail does: picking it previews and pins its session.
        const scope = { ...s, agentId };
        add(`${key}:worker:${agentId}`, `${indent}    ${mark(`agent:${agentId}`)} ${String(w.title || agentId)}`, { scope });
        // A phase no transcript record states is a guess, marked `~` as the editors' Workers lists mark it: a wait that
        // only a call left unanswered suggests (a permission prompt, or a long command) in a session no OAK hook records,
        // or a quiet background worker.
        const word = `${agentStateFace(st, g).label}${w.phaseConfidence === 'heuristic' ? '~' : ''}`;
        addLive(`${key}:worker:${agentId}:state`, `${indent}        ${[cell(st, word), ...stats(w)].join(' · ')}`, { scope, cont: true });
      }
    }
  }
  // The agents OAK started from a brief (`oak agent start --brief`, the multitask view's `delegated`), each with OAK's own
  // state and when it began, the error it stopped on, and its workers still at it. A row whose agent has a session
  // previews and pins it, as a session's row does, and `t` (↗ herdr) opens its tab, on its machine.
  function delegatedRows(): void {
    const list = ((state.views as { multitask?: { delegated?: unknown } } | null | undefined)?.multitask?.delegated ?? []) as Record<string, any>[];
    if (!Array.isArray(list) || !list.length) return;
    add('delegated', tint(`agents · ${list.length}`, 'accent', depth));
    for (const a of list) {
      if (a.state === 'queued' && machines.some(m => m.sessions?.workers?.some(w => w.key.endsWith(`:delegated:${a.id}`)))) continue;
      const machine = a.machine ? machines.find(m => m.label === a.machine) : machines.find(m => m.local);
      const scope = typeof a.session === 'string' && a.session
        ? { session: a.session, root: String(a.cwd || ''), label: String(a.title || a.id), machineId: machine?.id, paneId: a.pane || undefined } : undefined;
      add(`delegated:${a.id}`, `  ${a.id} · ${a.title}`, scope ? { scope } : {});
      const face = agentStateFace(DELEGATED_FACE[a.state] ?? 'unknown', g);
      const bits = [tint(`${face.glyph} ${a.state}`, face.key, depth), `since ${relTime(a.since, state.now)}`, a.kind, [a.model, a.effort].filter(Boolean).join(' '),
        a.state === 'queued' ? `waiting on ${(a.after ?? []).join(', ')}` : '', a.machine ? `on ${a.machine}` : '', a.tab ? `tab ${a.remoteId ?? a.id}` : '', a.tokens ? tint(`${compactTokens(a.tokens)} tok`, 'undone', depth) : '',
        a.cost ? `$${Number(a.cost).toFixed(2)}` : ''].filter(Boolean);
      const tree = agentWorktreeSummary(a.worktree);
      if (tree) bits.push(tree);
      add(`delegated:${a.id}:state`, `    ${bits.join(' · ')}`, { ...(scope ? { scope } : {}), cont: true });
      if (a.error) add(`delegated:${a.id}:error`, `    ${tint(String(a.error), 'risk', depth)}`, { ...(scope ? { scope } : {}), cont: true });
      for (const w of Array.isArray(a.workers) ? a.workers : []) {
        add(`delegated:${a.id}:worker:${w.id}`, `    └ ${w.title} · ${w.state}${w.model ? ` · ${w.model}` : ''}`, scope ? { scope: { ...scope, agentId: String(w.id) } } : {});
      }
    }
  }

  /** `add`, registering each spinner stand-in on the row it wrapped onto. */
  function addLive(key: string, cells: string, extra: Partial<DashRow> = {}): void {
    const from = rows.length;
    add(key, cells, extra);
    for (let i = from; i < rows.length; i++) for (const st of WORKER_STATES) if (rows[i].cells.includes(SPIN[st])) live.push([i, st]);
  }

  // The stats a session's row and its workers' rows carry after their status, each tinted so a row reads at a
  // glance: the model, the edit count and diffstat, the token total, pending, and when it was last active.
  function stats(m: Record<string, any>): string[] {
    const bits: string[] = [];
    if (m.model) bits.push(tint(String(m.model), 'agent', depth));
    if (m.edits) bits.push(`${m.edits} edit${m.edits === 1 ? '' : 's'}`);
    if (m.added || m.removed) bits.push(`${tint(`+${compactTokens(m.added || 0)}`, 'kept', depth)} ${tint(`−${compactTokens(m.removed || 0)}`, 'risk', depth)}`);
    if (m.tokens) bits.push(tint(`${compactTokens(m.tokens)} tok`, 'undone', depth));
    bits.push(`${m.pending ?? 0} pending`);
    // The clock time, as every other list shows it — never an age (0.10.0: "Timestamps now show the
    // exact time, not an age").
    if (m.lastActiveMs) bits.push(tint(relTime(m.lastActiveMs, state.now), 'undone', depth));
    return bits;
  }
}

// The transcript cache is distinct from the header cache. Moving an unpinned master selection
// changes its header only; pinned leaves retain both. No now bucket or views identity participates.
const detailMemo = new Map<string, { signature: string; detail?: ObservatoryConversation; open: ReadonlySet<string>; rows: DashRow[] }>();
const bodyMemo = new WeakMap<ConversationEvent[], Map<string, { open: ReadonlySet<string>; detail: ObservatoryConversation; rows: DashRow[] }>>();

/** Draft/caret/focus changes repaint only the reply row, not thousands of transcript rows. */
function sameBody(a: ObservatoryConversation | undefined, b: ObservatoryConversation | undefined): boolean {
  return a?.processes === b?.processes && a?.processError === b?.processError && a?.feed === b?.feed && a?.events === b?.events && a?.previews === b?.previews && a?.optimistic === b?.optimistic
    && a?.selection === b?.selection && a?.cursor === b?.cursor && a?.loadedAt === b?.loadedAt && a?.from === b?.from;
}

/** Fixed one-line input. A horizontal caret window retains the entire editable draft. */
export function observatoryReplyRow(state: DashState, paneId: string, cols: number, depth: ColorDepth): string | undefined {
  const { detail, reason } = observatoryReply(state, paneId);
  if (!detail || (reason && reason !== 'Sending…')) return undefined;
  const budget = Math.max(1, cols);
  const tier = (labels: string[]) => labels.find(s => displayWidth(s) <= budget) || labels.at(-1)!;
  if (reason) return tint(tier(['Sending…', 'Sending']), 'undone', depth);
  const reply = detail.reply;
  if (!reply?.focused) return tint(tier(['c reply · Enter sends · esc leaves', 'c reply · esc leaves', 'c reply']), 'undone', depth);
  const text = sanitizeCell(reply.text);
  const caret = displayWidth(sanitizeCell(reply.text.slice(0, reply.caret)));
  const room = Math.max(1, budget - 2);
  const start = Math.max(0, caret - room + 1);
  const before = sliceVisible(text, start, caret - start);
  const after = sliceVisible(text, caret, Math.max(0, room - displayWidth(before) - 1));
  return `> ${before}_${after}`;
}

/** A row of an agent blob's "+N lines · click here for the full diff" hint, which wraps over `moreRows` rows. */
const isMoreRow = (blob: { moreRow?: number; moreRows?: number }, n: number): boolean =>
  blob.moreRow !== undefined && n >= blob.moreRow && n < blob.moreRow + (blob.moreRows ?? 1);

export function observatoryDetailRows(state: DashState, cols: number, g: Glyphs, depth: ColorDepth): DashRow[] {
  const paneId = state.observatoryPane || 'obs-detail';
  const detail = state.observatory?.details[paneId];
  const selection = detail?.selection ?? state.scopeWorker;
  const sessions = observatorySessions({ ...state, allSessions: true });
  const session = sessions.find(s => s.session === selection?.session && (!selection.machineId || s.machineId === selection.machineId))
    ?? sessions.find(s => s.session === selection?.session && !s.pane);
  const meta = session?.meta ?? {};
  const fleet = detail?.fleet ?? session?.fleet ?? {};
  const title = realSessionTitle(meta.title) || selection?.label || 'Select a session';
  const machine = session?.machine || state.observatory?.machines.find(m => m.id === selection?.machineId)?.label || 'local';
  const copy = replicaMachine(meta) || (selection && observatoryReplica(state, selection));
  const local = session?.machineId === 'unresolved' || state.observatory?.machines.some(m => m.local && m.id === selection?.machineId);
  const status = session ? chip(session, g, depth, state.now) : '';
  const errors = (state.observatory?.machines || []).filter(m => m.error).map(m => `${m.label} · not reachable · ${m.error}`);
  if (state.observatory?.machineError) errors.push(`machines · not reachable · ${state.observatory.machineError}`);
  const signature = JSON.stringify([selection?.session, selection?.machineId, title, machine, copy, local, status, meta.model, meta.tokens, meta.pending,
    fleet.subagents, fleet.todos, detail?.cursor, detail?.error, detail?.loading, detail?.reply?.error, errors]);
  // The theme is in the key: the rows carry its colours, and a theme saved from the options screen
  // must repaint a conversation that has not moved since.
  const key = `${paneId}\u001f${cols}\u001f${depth}\u001f${currentTheme()}\u001f${JSON.stringify(g)}`;
  const hit = detailMemo.get(key);
  if (hit?.signature === signature && sameBody(hit.detail, detail) && hit.open === state.open) return hit.rows;
  const rows: DashRow[] = [];
  // A wrapped row keeps its indent on every continuation, as the master's rows do, so a long worker or
  // task stays inside its list instead of running back to the pane's edge.
  const add = (key: string, cells: string, extra: Partial<DashRow> = {}) => {
    const prefix = cells.match(/^ */)![0];
    const indent = prefix.slice(0, Math.max(0, cols - 2));
    wrapRows(cells.slice(prefix.length), cols - indent.length).forEach((line, i) =>
      rows.push({ ids: [], key: i ? `${key}:wrap:${i}` : key, cells: indent + line, ...extra, ...(i ? { cont: true } : {}) }));
  };
  const processRows = (): void => {
    const view = detail?.processes;
    const processes = view?.processes ?? [];
    const list = selection?.agentId ? processes.filter(p => p.workerId === selection.agentId) : processes;
    section('Processes', list, p => ({ key: p.running ? 'live' : p.exitCode ? 'risk' : 'kept', active: p.running }), 'running', 'finished', (p, face, key) => {
      const id = processKey(p as import('@oak-observatory/core').BackgroundProcess);
      add(key, `  ${plainProcessOutput(p.description || p.command)} · ${p.running ? 'running' : p.status} · ${compactDuration(p.runtimeMs)}${p.exitCode === null ? '' : ` · exit ${p.exitCode}`}${p.workerId ? ` · worker ${p.workerId}` : ''}`,
        { scope: { ...selection!, agentId: undefined, processId: id } });
      if (view?.previews?.[id]) add(`${key}:preview`, '    ' + view.previews[id].replace(/\n/g, '\n    '), { cont: true });
    });
    if (detail?.processError) add('process:error', `Processes unavailable: ${detail.processError}`);
    else if (!view) add('process:loading', '  Reading shells…');
    else if (!list.length) add('process:empty', '  No shells in this session');
  };
  if (selection?.processId) {
    add('process:header', `${selection.label} · ${machine} · process output`);
    processRows();
    const snapshot = detail?.processes?.selected;
    if (snapshot) {
      add('process:command', plainProcessOutput(snapshot.process.command));
      if (snapshot.note) add('process:note', snapshot.note);
      snapshot.outputTail.split('\n').forEach((line, i) => add(`process:output:${i}`, plainProcessOutput(line)));
    } else if (!detail?.processError) add('process:loading', 'Loading process output…');
    detailMemo.set(key, { signature, detail, open: state.open, rows });
    return rows;
  }
  if (selection?.agentId) {
    const feed = detail?.feed;
    add('worker:header', `${feed?.title || selection.agentId} · ${copy ? `Copy from ${copy}` : machine} · worker log`);
    if (detail?.error) add('worker:error', detail.error);
    else if (!feed) add('worker:loading', detail ? 'Loading worker log…' : 'Click or press Enter to open this worker’s log.');
    if (feed) {
      if (feed.note) add('worker:status', feed.note);
      if (feed.truncated) add('worker:earlier', `… ${feed.truncated} earlier entries not shown · oak feed --kind agent --id ${selection.agentId} --session ${selection.session} --limit <n>`);
      feed.entries.forEach((entry, i) => {
        const at = entry.ts ? new Date(entry.ts).toISOString() + ' ' : '';
        add(`worker:${i}`, `${at}${entry.ok === false ? 'failed · ' : ''}${entry.label}${entry.target ? ' · ' + entry.target : ''}`);
        if (entry.reasoning) add(`worker:${i}:text`, entry.reasoning);
        if (entry.cmd) add(`worker:${i}:cmd`, entry.cmd);
        if (entry.note) add(`worker:${i}:note`, entry.note);
      });
      if (!feed.entries.length) add('worker:empty', 'Nothing recorded yet.');
    }
    processRows();
    detailMemo.set(key, { signature, detail, open: state.open, rows });
    return rows;
  }
  const header = [title, copy ? `Copy from ${copy}` : machine, status, meta.model, `${compactTokens(meta.tokens || 0)} tokens`, `${meta.pending || 0} pending`].filter(Boolean).join(' · ');
  wrapVisible(header, Math.max(8, cols)).forEach((line, i) => add(`detail:header:${i}`, line));
  errors.forEach((error, i) => add(`detail:machine-error:${i}`, error));
  // The session's buttons; resolve and stop ask first (R and X from the keyboard). A narrow pane breaks them
  // across rows between buttons, each row with its own buttons' offsets: wrapped as one line, every row
  // carried the first row's, so a click on a button carried to the next row fired the one drawn above it.
  if (selection) {
    const labels: [string, string][] = [['review', '⌕ review']];
    if (!copy) {
      labels.unshift(['herdr', '↗ herdr']);
      labels.push(['resolve', '⚑ resolve'], ['kill', '■ stop']);
    }
    // Export reads, so a copy oak sync fetched and another machine's session offer it too.
    labels.push(['export', '↓ export']);
    // The tracelet reads, so a copy oak sync fetched offers it too; another machine's session is read there.
    if (local) labels.push(['tracelet', '↗ tracelet']);
    let line = '';
    let buttons: { action: string; x: number; w: number }[] = [];
    let n = 0;
    const flush = (): void => {
      rows.push({ ids: [], key: n ? `detail:jumps:${n}` : 'detail:jumps', cells: line, scope: selection, buttons, ...(n ? { cont: true } : {}) });
      n++;
    };
    for (const [action, text] of labels) {
      const w = displayWidth(text);
      if (line && displayWidth(line) + 3 + w > cols) { flush(); line = ''; buttons = []; }
      buttons.push({ action, x: line ? displayWidth(line) + 3 : 0, w });
      line = line ? `${line}   ${text}` : text;
    }
    flush();
  }
  if (!detail) add('detail:preview', tint('A click or Enter pins this conversation · ↑↓ previews it here and in Review', 'undone', depth));
  else {
    if (detail.loading) add('detail:loading', 'loading conversation…');
    else if (detail.error) add('detail:error', detail.error);
    else if (!detail.events.length && !detail.optimistic?.length) add('detail:empty', 'No conversation events yet.');
    if (detail.reply?.error) add('detail:reply-error', `Draft retained: ${detail.reply.error}`);
    // A loop, not a spread: a long conversation's rows outnumber what one call may take as arguments.
    // A call with no result yet is the one the session waits on while it waits on a person (blocked), and is running
    // otherwise.
    for (const row of conversationRows(state, detail, cols, g, depth, !!session && sessionStatus(session, state.now) === 'blocked')) rows.push(row);
  }
  if (selection) sections();
  if (detailMemo.size > 64) detailMemo.clear();
  detailMemo.set(key, { signature, detail, open: state.open, rows });
  return rows;

  // Workers and Tasks list what is still going on and fold the rest. The header counts active/total; the fold
  // row under the listed entries opens to the rest in one click. Each entry wears its state's glyph and
  // colour: a worker's phase reads as both editors read it (working blue, waiting on a person orange,
  // errored red, done green, anything else grey), and ACTIVE is working or waiting, the editors'
  // Active-only rule. A task reads as the Tasks board reads it: in progress blue, pending amber, done
  // green; pending and in-progress tasks stay listed.
  function sections(): void {
    const workers = [...(fleet.subagents ?? [])].sort((a, b) => (b.ts || 0) - (a.ts || 0));
    const workerFace = (entry: Record<string, any>) => {
      const st = entry.phase === 'done' ? 'done' : agentStateOf(entry.phase || '');
      return { ...agentStateFace(st, g), word: entry.phase || 'unknown', active: st === 'working' || st === 'blocked' };
    };
    const taskFace = (entry: Record<string, any>): { glyph: string; word: string; key: StateKey; active: boolean } =>
      entry.status === 'completed' ? { glyph: g.kept, word: 'done', key: 'kept', active: false }
        : entry.status === 'in_progress' ? { glyph: g.open, word: 'in progress', key: 'live', active: true }
        : { glyph: g.closed, word: 'pending', key: 'pending', active: true };
    section('Workers', workers, workerFace, 'active', 'finished', (entry, face, key) => {
      add(key, `  ${tint(face.glyph, face.key, depth)} ${entry.agentType || 'worker'} · ${entry.description || entry.currentTask || entry.agentId} · ${tint(face.word, face.key, depth)}`,
        { scope: { ...selection!, agentId: entry.agentId } });
      // Its stats wear the colours the session list's stats wear, one per kind, not its state's:
      // the diffstat green and red, the model and effort the agent colour, the clock, tokens
      // and duration grey, the edit count plain. Its state is the glyph and the word on the line above.
      const cost = [
        entry.model ? tint(String(entry.model), 'agent', depth) : '',
        entry.effort ? tint(String(entry.effort), 'agent', depth) : '',
        entry.ts ? tint(relTime(entry.ts, detail?.loadedAt ?? state.now), 'undone', depth) : '',
        `${entry.edits || 0} edit${entry.edits === 1 ? '' : 's'}`,
        tint(`↑${compactTokens(entry.tokensIn || 0)} ↓${compactTokens(entry.tokensOut || 0)} ↺${compactTokens(entry.tokensCacheRead || 0)}`, 'undone', depth),
        entry.durationMs ? tint(compactDuration(entry.durationMs), 'undone', depth) : '',
      ].filter(Boolean).join(' · ');
      add(`${key}:cost`, `    ${tint(`+${entry.added || 0}`, 'kept', depth)} ${tint(`−${entry.removed || 0}`, 'risk', depth)} · ${cost}`, { cont: true });
    });
    processRows();
    section('Tasks', fleet.todos ?? [], taskFace, 'open', 'done', (entry, face, key) =>
      add(key, `  ${tint(face.glyph, face.key, depth)} ${entry.content} · ${tint(face.word, face.key, depth)}`));
  }

  function section<F extends { key: StateKey; active: boolean }>(name: string, entries: Record<string, any>[], faceOf: (entry: Record<string, any>) => F,
    activeWord: string, restWord: string, render: (entry: Record<string, any>, face: F, key: string) => void): void {
    const fold = `detail:${paneId}:${selection?.session}:${name}`;
    const all = entries.map((entry, i) => ({ entry, face: faceOf(entry), key: `${fold}:${entry.agentId || i}` }));
    const active = all.filter(e => e.face.active);
    const rest = all.filter(e => !e.face.active);
    add(`${fold}:head`, all.length ? `${name} · ${active.length}/${all.length} ${activeWord}` : `${name} · 0`);
    active.forEach(e => render(e.entry, e.face, e.key));
    if (!rest.length) return;
    const open = state.open.has(fold);
    add(fold, `  ${tint(`${open ? g.open : g.closed} ${rest.length} ${restWord}`, 'undone', depth)}`, { openPath: fold });
    if (open) rest.forEach(e => render(e.entry, e.face, e.key));
  }
}

/** One rendered unit of a conversation — a prompt, a run of text or thought chunks, a plan, a tool call
 *  with every update merged into it, a turn's end — and the inputs it was drawn from. */
interface UnitRows {
  parts: number;
  open: boolean;
  previews: (string | undefined)[];
  day: string;
  syntax: boolean;
  selection: ObservatoryConversation['selection'];
  /** Who a prompt's box names: "You", or the agent that sent it. */
  who: string;
  rows: DashRow[];
}
/**
 * Units by their first event, per width/depth/theme/glyphs. A delivered event is never rewritten — a tail
 * appends new objects, a reset replaces them all — so a unit whose inputs match draws the same rows, and
 * an append re-renders only what it touched. Every tail used to rebuild every row of the window on the
 * paint thread: 0.5 s a frame at 3,000 events, 1.6 s near the 10,000 that reloads it.
 */
const unitMemo = new Map<string, WeakMap<ConversationEvent, UnitRows>>();

/** Native transcript events share toolCallId updates; merge completions into their action box.
 * Adjacent text chunks join before line styling, preserving streamed markdown and tables. */
export function conversationRows(state: DashState, detail: ObservatoryConversation, cols: number, g: Glyphs, depth: ColorDepth, waiting = false): DashRow[] {
  let cache = bodyMemo.get(detail.events);
  if (!cache) bodyMemo.set(detail.events, cache = new Map());
  // Whether the session waits on a person draws its unsettled calls, and moves without a new event: part of the key.
  const key = `${cols}\u001f${depth}\u001f${currentTheme()}\u001f${JSON.stringify(g)}\u001f${waiting}`;
  const hit = cache.get(key);
  if (hit && hit.open === state.open && sameBody(hit.detail, detail)) return hit.rows;
  let units = unitMemo.get(key);
  if (!units) {
    if (unitMemo.size > 8) unitMemo.clear();
    unitMemo.set(key, units = new WeakMap());
  }
  // Each merged action remembers the event that opened it and how many fed it: the pair names its unit
  // and says whether an update has arrived since it was drawn.
  const tools = new Map<string, { clone: any; parts: number }>();
  const events: { event: ConversationEvent; first: ConversationEvent }[] = [];
  for (const event of [...detail.events, ...(detail.optimistic || []).map(p => p.event)]) {
    const u = event.update;
    if (u.sessionUpdate === 'tool_call') {
      const tool = { clone: { ...u }, parts: 1 };
      tools.set(u.toolCallId, tool);
      events.push({ event: { ...event, update: tool.clone }, first: event });
    } else if (u.sessionUpdate === 'tool_call_update' && tools.has(u.toolCallId)) {
      const tool = tools.get(u.toolCallId)!;
      Object.assign(tool.clone, u, { sessionUpdate: 'tool_call' });
      tool.parts++;
    } else events.push({ event, first: event });
  }
  const rows: DashRow[] = [];
  const blobState = { ...state, now: detail.loadedAt, editPreviews: detail.previews };
  // What the rows read besides their events: the day (a clock time loses its date on the day it was
  // taken) and the syntax colouring of previews.
  const day = new Date(detail.loadedAt).toDateString();
  const syntax = state.syntax !== false;
  const width = Math.max(8, cols);
  const ground = promptGround(depth);
  for (let i = 0; i < events.length; i++) {
    const start = i;
    const { event: { update: u, ts }, first } = events[i];
    // A run of text (or of thought) is one unit: the chunks join before their lines are styled.
    if (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk')
      while (events[i + 1]?.event.update.sessionUpdate === u.sessionUpdate) i++;
    const tool = u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update' ? u as any : undefined;
    const parts = u.sessionUpdate === 'tool_call' ? tools.get((u as any).toolCallId)!.parts : i - start + 1;
    const fold = u.sessionUpdate === 'agent_thought_chunk' ? `thought:${detail.selection.session}:${ts}:${i}`
      : tool ? `conversation-tool:${detail.selection.session}:${tool.toolCallId}` : '';
    const open = fold !== '' && state.open.has(fold);
    const previews = tool ? [detail.previews[tool.editId]]
      : u.sessionUpdate === 'turn_end' ? u.records.slice(0, 8).map(r => detail.previews[r.id]) : [];
    const who = detail.from?.event === first ? `From ${detail.from.name}` : 'You';
    const memo = units.get(first);
    if (memo && memo.parts === parts && memo.open === open && memo.day === day && memo.syntax === syntax && memo.who === who
      && memo.selection === detail.selection && memo.previews.length === previews.length && memo.previews.every((p, n) => p === previews[n])) {
      for (const row of memo.rows) rows.push(row);
      continue;
    }
    const unit: DashRow[] = [];
    let sequence = 0;
    const add = (cells: string, extra: Partial<DashRow> = {}) => unit.push({ ids: [], key: `conversation:${detail.selection.session}:${start}:${sequence++}`, cells, ...extra });
    const text = (value: string) => value.split('\n').forEach(line => agentTextRows(line, cols, depth).forEach(styled =>
      wrapVisible(styled, Math.max(8, cols)).forEach(part => add(part))));
    if (u.sessionUpdate === 'user_prompt') {
      // The user's ask in the same box as the calls and edits around it:
      // who on the top edge, when on its right where every blob's time
      // rides, and inside, each of the ask's own lines wrapped, never cut, on the grey ground the claude
      // and codex CLIs paint behind a user's turn, a dim grey background across the entire
      // row. With no colour the box and its title carry the ask. The time gives way before the title
      // does. A drag copies the words, not the box (`copy`).
      const inner = width - 2;
      const at = ts ? relTime(ts, detail.loadedAt) : '';
      const stamp = at && displayWidth(`${g.box.tl}${g.box.h} ${who}  ${at} ${g.box.tr}`) <= width ? at : '';
      const words = wrapRows(stripSgr(u.content.text), inner).map(line =>
        ground ? `${ground}${line}${' '.repeat(Math.max(0, inner - displayWidth(line)))}\x1b[0m` : line);
      const box = boxAround(tint(sanitizeCell(who), 'accent', depth), words, width, false, g, depth,
        stamp && depth !== 'none' ? `\x1b[2m${stamp}\x1b[0m` : stamp, true);
      box.forEach((line, n) => add(line, { copy: n === 0 || n === box.length - 1 ? null : [1, inner] }));
    } else if (u.sessionUpdate === 'agent_message_chunk' || u.sessionUpdate === 'agent_thought_chunk') {
      let value = '';
      for (let n = start; n <= i; n++) {
        const chunk = events[n].event.update as typeof u;
        if (chunk.content.type === 'text') value += chunk.content.text;
      }
      if (u.sessionUpdate === 'agent_message_chunk') text(value);
      else {
        add(tint(`${open ? g.open : g.closed} thinking`, 'undone', depth), { openPath: fold });
        if (open) value.split('\n').forEach(line => text(`\u0002${line}`));
      }
    } else if (u.sessionUpdate === 'plan') {
      add(tint('Plan', 'accent', depth));
      u.entries.forEach(entry => text(`  ${entry.status === 'completed' ? g.kept : entry.status === 'in_progress' ? g.open : g.closed} ${entry.content}`));
    } else if (tool) {
      const input = tool.rawInput ?? {};
      const rawCommand = input.command || input.cmd || '';
      const command = Array.isArray(rawCommand) ? rawCommand.join(' ') : String(rawCommand);
      const content = (tool.content ?? []).map((c: any) => c.type === 'content' && c.content?.type === 'text' ? c.content.text : c.type === 'diff' ? c.path : '').filter(Boolean).join('\n');
      const target = command || input.file_path || input.path || '';
      const title = String(tool.title || tool.toolCallId);
      const label = target && title.endsWith(` ${target}`) ? title.slice(0, -target.length).trimEnd() : title;
      const entry = { kind: input.permission ? 'permission' : 'action', label, target,
        category: tool.kind === 'execute' ? 'exec' : tool.kind, detail: content, ts, editId: tool.editId,
        ok: tool.status === 'completed' ? true : tool.status === 'failed' ? false : undefined, waiting };
      const blob = agentBlob(blobState, entry, { g, depth, width: Math.max(8, cols), open: !open, box: true });
      blob.rows.forEach((line, n) => add(line, {
        ...(n === 0 ? { openPath: fold } : { cont: true }),
        ...(isMoreRow(blob, n) && tool.editId ? { scope: detail.selection, buttons: [{ action: `conversation-diff:${tool.editId}`, x: 0, w: displayWidth(line) }] } : {}),
      }));
    } else if (u.sessionUpdate === 'turn_end') {
      text(`— turn ended · ${u.stopReason} · ${u.edits} edit${u.edits === 1 ? '' : 's'}`);
      for (const record of u.records.slice(0, 8)) {
        const blob = agentBlob(blobState, { kind: 'action', label: `Edit #${record.id}${record.partial ? ' partial' : ''}`, target: record.file,
          editId: record.id, ok: true }, { g, depth, width: Math.max(8, cols), open: true, box: true });
        blob.rows.forEach((line, n) => add(line, isMoreRow(blob, n) ? {
          scope: detail.selection, buttons: [{ action: `conversation-diff:${record.id}`, x: 0, w: displayWidth(line) }],
        } : {}));
      }
      const more = u.records.length - 8;
      if (more > 0) text(`${more} more edit${more === 1 ? '' : 's'} · ⌕ review shows all`);
    }
    units.set(first, { parts, open, previews, day, syntax, selection: detail.selection, who, rows: unit });
    for (const row of unit) rows.push(row);
  }
  cache.set(key, { open: state.open, detail, rows });
  return rows;
}
