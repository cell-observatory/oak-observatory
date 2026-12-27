// The session docs pane's other conversations: a session's subagents (Claude Code's and Codex's), each with its status and
// transcript, and a Codex session's saved side chats. Every transcript here is synthetic, written into a temp home in the
// formats Claude Code and Codex 0.174 write.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const core = require('../dist');
const { indexFixture } = require('./fixtures/index-fixture.cjs');

const CLI = path.resolve(__dirname, '../../cli/dist/index.js');
const at = (s) => `2026-10-01T10:00:${String(s).padStart(2, '0')}.000Z`;
const id = (n) => `0d0c0000-0000-4000-8000-0000000000${n}`;
const lines = (records) => records.map((r) => JSON.stringify(r)).join('\n') + '\n';
const updates = (r) => r.events.map((e) => e.update);
const texts = (r, kind) => updates(r).filter((u) => u.sessionUpdate === kind).map((u) => u.content.text);

// --- Claude Code ------------------------------------------------------------------------------------------------------

const CLAUDE = id('a1');
const DONE = 'a000000000000001', RUNNING = 'b000000000000002', FAILED = 'c000000000000003';

/** A Claude session that spawned three subagents: one finished in the foreground, one still at work in the background, and
 *  one whose background run failed (its completion notice says so). */
function claudeSession(f) {
  const proj = core.projectDir(f.work);
  const spawn = (key, description, type, s, background) => ({ type: 'assistant', timestamp: at(s), message: { id: `m-${key}`, role: 'assistant', content: [
    { type: 'tool_use', id: `tu-${key}`, name: 'Agent', input: { description, subagent_type: type, prompt: 'go', ...(background ? { run_in_background: true } : {}) } }] } });
  const result = (key, agentId, status, s) => ({ type: 'user', timestamp: at(s), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `tu-${key}`, content: 'ok' }] }, toolUseResult: { agentId, status } });
  f.claude(CLAUDE, f.work, [
    { type: 'user', timestamp: at(1), message: { role: 'user', content: 'Ship the parser' } },
    spawn('a', 'Review the plan', 'reviewer', 2), result('a', DONE, 'completed', 9),
    spawn('b', 'Build the lexer', 'builder', 10, true), result('b', RUNNING, 'async_launched', 11),
    spawn('c', 'Build the printer', 'builder', 12, true), result('c', FAILED, 'async_launched', 13),
    { type: 'queue-operation', operation: 'enqueue', timestamp: at(20), content: `<task-notification><task-id>${FAILED}</task-id><status>failed</status><summary>x</summary></task-notification>` },
  ]);
  const agent = (agentId, records) => f.write(path.join(proj, CLAUDE, 'subagents', `agent-${agentId}.jsonl`),
    records.map((r) => ({ isSidechain: true, agentId, sessionId: CLAUDE, cwd: f.work, ...r })));
  const notes = path.join(f.work, 'notes.md');
  agent(DONE, [
    { type: 'user', timestamp: at(3), message: { role: 'user', content: 'Check the plan for gaps' } },
    { type: 'assistant', timestamp: at(4), message: { id: 's1', role: 'assistant', content: [{ type: 'text', text: 'Reading it.' }, { type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: notes, content: '# n' } }] } },
    { type: 'user', timestamp: at(5), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'w1', content: 'written' }] } },
    { type: 'assistant', timestamp: at(6), message: { id: 's2', role: 'assistant', content: [{ type: 'text', text: 'The plan has no gaps.' }], stop_reason: 'end_turn' } },
  ]);
  // Still at work: a call written just now that has no result yet.
  agent(RUNNING, [
    { type: 'user', timestamp: at(10), message: { role: 'user', content: 'Build the lexer' } },
    { type: 'assistant', timestamp: new Date().toISOString(), message: { id: 's3', role: 'assistant', content: [{ type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'npm test' } }] } },
  ]);
  agent(FAILED, [
    { type: 'user', timestamp: at(12), message: { role: 'user', content: 'Build the printer' } },
    { type: 'assistant', timestamp: at(14), message: { id: 's4', role: 'assistant', content: [{ type: 'text', text: 'Stuck.' }] } },
  ]);
  return { notes };
}

test('session transcripts: a Claude session\'s subagents, each with its title, status and own transcript file, running first', (t) => {
  const f = indexFixture(t, core);
  claudeSession(f);
  const { subagents, sideChats } = core.listSessionTranscripts(CLAUDE, { agent: 'claude', cwd: f.work });
  assert.deepEqual(sideChats, [], 'side chats are Codex\'s');
  assert.deepEqual(subagents.map((s) => [s.id, s.title, s.status, s.kind, s.agent, s.depth, s.parent]), [
    [RUNNING, 'Build the lexer', 'running', 'subagent', 'claude', 1, CLAUDE],
    [DONE, 'Review the plan', 'done', 'subagent', 'claude', 1, CLAUDE],
    [FAILED, 'Build the printer', 'failed', 'subagent', 'claude', 1, CLAUDE],
  ]);
  for (const s of subagents) assert.equal(s.file, path.join(core.projectDir(f.work), CLAUDE, 'subagents', `agent-${s.id}.jsonl`));
  assert.ok(subagents.every((s) => s.ts > 0), 'each carries its spawn time');
});

test('session transcripts: a Claude subagent\'s transcript is its own sidechain records; no store\'s edits, permissions or checkpoint apply', (t) => {
  const f = indexFixture(t, core);
  const { notes } = claudeSession(f);
  // State filed under the id the reader is given, inside the subagent's turn: a store edit and an answered permission.
  // A transcript read is not that session's conversation, so none of it applies, and it writes no checkpoint there.
  f.store(DONE, f.work, [['notes.md', null, '# n', Date.parse(at(5))]]);
  fs.appendFileSync(core.captureEventsPath(DONE), lines([
    { ts: Date.parse(at(4)) + 100, kind: 'permission_request', payload: { toolCall: { toolCallId: 'p1', title: 'Write' }, options: [{ optionId: 'allow', name: 'Allow once' }] } },
    { ts: Date.parse(at(4)) + 200, kind: 'permission_outcome', payload: { toolCallId: 'p1', optionId: 'allow' } }]));
  const done = core.listSessionTranscripts(CLAUDE, { agent: 'claude', cwd: f.work }).subagents.find((s) => s.id === DONE);
  const r = core.sessionTranscriptEvents(done);
  assert.equal(r.agent, 'claude');
  assert.equal(r.transcriptPath, done.file);
  assert.deepEqual(updates(r).map((u) => u.sessionUpdate), ['user_prompt', 'agent_message_chunk', 'tool_call', 'tool_call_update', 'agent_message_chunk', 'turn_end']);
  assert.deepEqual(updates(r).filter((u) => u.sessionUpdate === 'user_prompt').map((u) => u.content.text), ['Check the plan for gaps']);
  assert.deepEqual(texts(r, 'agent_message_chunk'), ['Reading it.', 'The plan has no gaps.']);
  const call = updates(r).find((u) => u.sessionUpdate === 'tool_call');
  assert.equal(call.title, `Write ${notes}`);
  assert.equal(updates(r).find((u) => u.sessionUpdate === 'tool_call_update').status, 'completed');
  // Its turn counts the edit calls it made; no store record is its.
  const end = updates(r).find((u) => u.sessionUpdate === 'turn_end');
  assert.equal(end.edits, 1);
  assert.deepEqual(end.records, []);
  assert.ok(!fs.existsSync(path.join(core.rootDir(), 'changemap-cache', DONE, 'conversation.json')), 'no checkpoint is written for it');
  // The session's own conversation is unchanged by it: its one ask.
  const main = core.conversationEvents(CLAUDE, { root: f.work });
  assert.deepEqual(updates(main).filter((u) => u.sessionUpdate === 'user_prompt').map((u) => u.content.text), ['Ship the parser']);
});

test('session transcripts: a subagent\'s transcript reads on from its cursor, and its turn window counts its own turns', (t) => {
  const f = indexFixture(t, core);
  claudeSession(f);
  const done = core.listSessionTranscripts(CLAUDE, { agent: 'claude', cwd: f.work }).subagents.find((s) => s.id === DONE);
  const r = core.sessionTranscriptEvents(done);
  assert.equal(r.truncated, 0);
  const firstTurns = fs.statSync(done.file).size;
  // An incremental read from the cursor it returned answers what was appended, and nothing else.
  fs.appendFileSync(done.file, lines([
    { isSidechain: true, agentId: DONE, sessionId: CLAUDE, type: 'user', timestamp: at(30), message: { role: 'user', content: 'One more check' } },
    { isSidechain: true, agentId: DONE, sessionId: CLAUDE, type: 'assistant', timestamp: at(31), message: { id: 's9', role: 'assistant', content: [{ type: 'text', text: 'Checked.' }], stop_reason: 'end_turn' } },
  ]));
  const more = core.sessionTranscriptEvents(done, { since: r.cursor });
  assert.deepEqual(updates(more).filter((u) => u.sessionUpdate === 'user_prompt').map((u) => u.content.text), ['One more check']);
  assert.deepEqual(texts(more, 'agent_message_chunk'), ['Checked.']);
  const last = core.sessionTranscriptEvents(done, { limit: 1 });
  assert.deepEqual(updates(last).filter((u) => u.sessionUpdate === 'user_prompt').map((u) => u.content.text), ['One more check']);
  assert.equal(last.truncated, firstTurns, 'reading starts at its last turn: the earlier ones are not read');
});

// --- Codex -------------------------------------------------------------------------------------------------------------

const ROOT = id('c0'), EUCLID = id('c1'), TESTS = id('c2'), FORKED = id('c3'), GUARDIAN = id('c4'), ABORTED = id('c5');
const SIDE1 = id('d1'), SIDE2 = id('d2'), PLAIN_FORK = id('e1'), OTHER = id('f0'), OTHER_SIDE = id('f1');

/** A rollout as Codex 0.174 writes one (paginated history: each record has an ordinal). */
function codexRollout(f, threadId, meta, body, s) {
  let ordinal = 0;
  const rec = (type, payload, sec = s) => ({ timestamp: at(sec), ordinal: ordinal++, type, payload });
  const h = {
    user: (text, sec) => rec('response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }, sec),
    said: (text, sec) => rec('response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }, sec),
    dev: (text, sec) => rec('response_item', { type: 'message', role: 'developer', content: [{ type: 'input_text', text }] }, sec),
    event: (type, extra = {}, sec) => rec('event_msg', { type, turn_id: `turn-${sec}`, ...extra }, sec),
  };
  const head = rec('session_meta', { id: threadId, session_id: ROOT, timestamp: at(s), cwd: f.work, originator: 'codex_cli_rs', cli_version: '0.174.0', history_mode: 'paginated', ...meta });
  const file = path.join(process.env.CODEX_HOME, 'sessions', '2026', '10', '01', `rollout-2026-10-01T10-00-${String(s).padStart(2, '0')}-${threadId}.jsonl`);
  f.write(file, [head, ...body(h)]);
  return file;
}
const spawned = (parent, extra = {}) => ({ source: { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1, ...extra } } }, parent_thread_id: parent, thread_source: 'subagent' });
const sideChat = (parent) => ({ source: 'cli', thread_source: 'tui_side_chat', forked_from_id: parent, attached_thread: true });
const BOUNDARY = 'Side conversation boundary.\n\nEverything before this boundary is inherited history from the parent thread.';

for (const compressed of [false, true]) test(`session transcripts: warm parent inventory reads only changed heads beyond the cache cap (${compressed ? 'zstd' : 'plain'})`, t => {
  const f = indexFixture(t, core), zlib = require('node:zlib');
  const files = [];
  for (let i = 0; i < 1100; i++) {
    const id = `aa000000-0000-4000-8000-${String(i).padStart(12, '0')}`;
    let file = f.rollout(id, f.work, [{ type: 'event_msg', payload: { type: 'task_complete' } }],
      i === 0 ? { ...spawned(ROOT), timestamp: at(1), agent_nickname: 'Selected child' } : {});
    if (compressed) { fs.writeFileSync(file + '.zst', zlib.zstdCompressSync(fs.readFileSync(file))); fs.unlinkSync(file); file += '.zst'; }
    files.push(file);
  }
  const codex = require('../dist/codex'), head = codex.codexRolloutHead;
  let heads = [];
  t.mock.method(codex, 'codexRolloutHead', (file, ...args) => { heads.push(file); return head(file, ...args); });
  const list = () => core.listSessionTranscripts(ROOT, { agent: 'codex', cwd: f.work });
  const initial = list();
  assert.equal(initial.subagents.length, 1); assert.equal(initial.subagents[0].title, 'Selected child');
  assert.equal(initial.subagents[0].status, 'done');
  heads = [];
  assert.deepEqual(list(), initial);
  assert.deepEqual(heads, [], 'an unchanged inventory must not revisit every head after cache eviction');
  const child = files[0];
  const more = Buffer.from(lines([{ type: 'event_msg', payload: { type: 'turn_aborted' } }]));
  if (compressed) fs.writeFileSync(child, zlib.zstdCompressSync(Buffer.concat([zlib.zstdDecompressSync(fs.readFileSync(child)), more])));
  else fs.appendFileSync(child, more);
  assert.equal(list().subagents[0].status, 'stopped');
  assert.ok(heads.length > 0); assert.ok(heads.every(file => file === child), 'only the changed child needs its head');
  fs.unlinkSync(child); assert.equal(list().subagents.length, 0, 'deleted heads leave the inventory');
});

// A finished subagent's file never changes again: a head that one listing could not read (a passing EMFILE or EIO) is read
// again by the next, or the subagent stays out of the list for good (0.13.0 release review, round 2).
test('session transcripts: a child whose head could not be read once is read again by the next listing, its file unchanged', t => {
  const f = indexFixture(t, core);
  const file = f.rollout('aa000000-0000-4000-8000-00000000f001', f.work, [{ type: 'event_msg', payload: { type: 'task_complete' } }],
    { ...spawned(ROOT), timestamp: at(1), agent_nickname: 'Passing failure' });
  const codex = require('../dist/codex'), head = codex.codexRolloutHead;
  let fail = true;
  t.mock.method(codex, 'codexRolloutHead', (read, ...args) => { if (fail && read === file) { fail = false; return null; } return head(read, ...args); });
  const list = () => core.listSessionTranscripts(ROOT, { agent: 'codex', cwd: f.work }).subagents.map(x => x.title);
  assert.deepEqual(list(), [], 'control: the failed read leaves it out');
  assert.equal(fail, false, 'control: its head was asked for');
  assert.deepEqual(list(), ['Passing failure']);
});

test('session transcripts: unchanged compressed child facts survive decoded-byte eviction', t => {
  const f = indexFixture(t, core), zlib = require('node:zlib');
  // Four files exceed the decoded cache together. Small records avoid making one giant JSON line the workload.
  const padding = lines([{ type: 'response_item', payload: { type: 'function_call_output', output: 'synthetic '.repeat(120) } }]).repeat(17000);
  const files = [];
  for (let i = 0; i < 4; i++) {
    const file = f.rollout(id(`b${i}`), f.work, [], { ...spawned(ROOT), timestamp: at(i + 1) });
    const bytes = Buffer.concat([fs.readFileSync(file), Buffer.from(padding), Buffer.from(lines([{ type: 'event_msg', payload: { type: 'task_complete' } }]))]);
    assert.ok(bytes.length > 16 * 1024 * 1024);
    fs.writeFileSync(file + '.zst', zlib.zstdCompressSync(bytes)); fs.unlinkSync(file); files.push(file + '.zst');
  }
  let decompressions = 0;
  const unzip = zlib.zstdDecompressSync;
  t.mock.method(zlib, 'zstdDecompressSync', (...args) => { decompressions++; return unzip(...args); });
  const list = () => core.listSessionTranscripts(ROOT, { agent: 'codex', cwd: f.work });
  const initial = list(); assert.equal(initial.subagents.length, 4); assert.ok(initial.subagents.every(s => s.status === 'done'));
  for (let i = 0; i < 2; i++) {
    decompressions = 0; assert.deepEqual(list(), initial);
    assert.equal(decompressions, 0, 'unchanged derived facts must be checked before opening compressed bytes');
  }
  const file = files[0];
  fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.concat([unzip(fs.readFileSync(file)), Buffer.from(lines([{ type: 'event_msg', payload: { type: 'turn_aborted' } }]))])));
  decompressions = 0;
  assert.equal(list().subagents.find(s => s.file === file).status, 'stopped');
  assert.ok(decompressions > 0, 'a changed compressed child is read again');
  decompressions = 0; list(); assert.equal(decompressions, 0);
});

/** A Codex session with a spawn tree (a nested subagent, a forked one, a guardian reviewer that is not one), and side chats
 *  (one that copied its main thread's history and name, one renamed), next to a plain fork and another session's side chat. */
function codexSession(f) {
  const files = {};
  files.root = codexRollout(f, ROOT, { source: 'cli', thread_source: 'user' }, (h) => [h.event('task_started', {}, 1), h.user('Build the parser', 1), h.said('Spawning helpers.', 2), h.event('task_complete', {}, 2)], 0);
  files.euclid = codexRollout(f, EUCLID, spawned(ROOT, { agent_nickname: 'Euclid', agent_role: 'explorer' }), (h) => [h.event('task_started', {}, 3), h.user('Map the modules', 3), h.said('Working on it', 4)], 3);
  files.tests = codexRollout(f, TESTS, spawned(EUCLID, { agent_path: '/root/euclid/tests' }), (h) => [h.event('task_started', {}, 5), h.user('Write tests', 5), h.said('Tests written', 6), h.event('task_complete', {}, 6)], 5);
  files.forked = codexRollout(f, FORKED, { ...spawned(ROOT, { agent_role: 'fixer' }), subagent_history_start_ordinal: 3 },
    (h) => [h.user('INHERITED parent prompt', 1), h.said('INHERITED parent reply', 2), h.event('task_started', {}, 7), h.user('Fix the lint', 7), h.event('task_complete', { error: { message: 'model error' } }, 8)], 7);
  files.aborted = codexRollout(f, ABORTED, spawned(ROOT, { agent_nickname: 'Noether' }), (h) => [h.event('task_started', {}, 8), h.user('Profile it', 8), h.event('turn_aborted', { reason: 'interrupted' }, 9)], 8);
  codexRollout(f, GUARDIAN, { source: { subagent: { other: 'guardian' } }, parent_thread_id: ROOT, thread_source: 'guardian_review' }, (h) => [h.user('Assess this action', 9)], 9);
  files.side1 = codexRollout(f, SIDE1, sideChat(ROOT), (h) => [
    h.event('task_started', {}, 1), h.user('INHERITED Build the parser', 1), h.said('INHERITED Spawning helpers.', 2), h.event('task_complete', {}, 2),
    h.dev('<side_conversation>policy</side_conversation>', 10), h.user(BOUNDARY, 10),
    h.event('task_started', {}, 11), h.user('What does the tokenizer return?', 11), h.said('A list of tokens.', 12), h.event('task_complete', {}, 12),
    h.event('task_started', {}, 13), h.user('And on bad input?', 13), h.said('An error token.', 14), h.event('task_complete', {}, 14)], 10);
  files.side2 = codexRollout(f, SIDE2, sideChat(ROOT), (h) => [h.dev('<side_conversation>policy</side_conversation>', 15), h.user(BOUNDARY, 15),
    h.event('task_started', {}, 16), h.user('Second question', 16), h.said('Thinking about it', 17)], 15);
  codexRollout(f, PLAIN_FORK, { source: 'cli', forked_from_id: ROOT }, (h) => [h.user('A plain fork', 18)], 18);
  codexRollout(f, OTHER, { source: 'cli' }, (h) => [h.user('Another session', 19)], 19);
  codexRollout(f, OTHER_SIDE, sideChat(OTHER), (h) => [h.user(BOUNDARY, 20), h.user('Not this session\'s', 20)], 20);
  // A fork copies its main thread's name; a /rename gives the side chat its own.
  fs.writeFileSync(path.join(process.env.CODEX_HOME, 'session_index.jsonl'), lines([
    { id: ROOT, thread_name: 'Parser work' }, { id: SIDE1, thread_name: 'Parser work' }, { id: SIDE2, thread_name: 'Retry question' }]));
  return files;
}

test('session transcripts: a Codex session\'s spawn tree with Codex\'s names and statuses; reviewers and plain forks are not subagents', (t) => {
  const f = indexFixture(t, core);
  const files = codexSession(f);
  const { subagents } = core.listSessionTranscripts(ROOT, { agent: 'codex', cwd: f.work });
  assert.deepEqual(subagents.map((s) => [s.id, s.title, s.status, s.parent, s.depth]), [
    [EUCLID, 'Euclid [explorer]', 'running', ROOT, 1],
    [TESTS, 'euclid/tests', 'done', EUCLID, 2],
    [FORKED, '[fixer]', 'failed', ROOT, 1],
    [ABORTED, 'Noether', 'stopped', ROOT, 1],
  ]);
  assert.equal(subagents[0].file, files.euclid);
  assert.ok(subagents.every((s) => s.kind === 'subagent' && s.agent === 'codex' && s.ts > 0));
  // A copy of another machine's rollout (its workspace is another OS's home, absent here) is that machine's, not this one's.
  const foreign = process.platform === 'darwin' ? '/home/user/fixture-foreign-workspace' : '/Users/you/fixture-foreign-workspace';
  const mirror = codexRollout(f, id('c9'), { ...spawned(ROOT, { agent_nickname: 'Mirror' }), cwd: foreign }, (h) => [h.user('Elsewhere', 21)], 21);
  const mirrorSide = codexRollout(f, id('d9'), { ...sideChat(ROOT), cwd: foreign }, (h) => [h.user(BOUNDARY, 22), h.user('Elsewhere', 22)], 22);
  assert.ok(core.isMirroredTranscript(mirror).mirrored && core.isMirroredTranscript(mirrorSide).mirrored);
  core.forgetCodexSources();
  const again = core.listSessionTranscripts(ROOT, { agent: 'codex', cwd: f.work });
  assert.deepEqual(again.subagents.map((s) => s.id), [EUCLID, TESTS, FORKED, ABORTED]);
  assert.deepEqual(again.sideChats.map((s) => s.id), [SIDE1, SIDE2]);
  // A Claude listing of the same id looks for no Codex threads.
  assert.deepEqual(core.listSessionTranscripts(ROOT, { agent: 'claude', cwd: f.work }).subagents, []);
});

test('session transcripts: a Codex session\'s saved side chats, oldest first, named by their own name or first prompt', (t) => {
  const f = indexFixture(t, core);
  const files = codexSession(f);
  const { sideChats } = core.listSessionTranscripts(ROOT, { agent: 'codex', cwd: f.work });
  assert.deepEqual(sideChats.map((s) => [s.id, s.title, s.status, s.kind, s.parent, s.file]), [
    [SIDE1, 'What does the tokenizer return?', 'done', 'side-chat', ROOT, files.side1],
    [SIDE2, 'Retry question', 'running', 'side-chat', ROOT, files.side2],
  ]);
  assert.deepEqual(core.listSessionTranscripts(OTHER, { agent: 'codex', cwd: f.work }).sideChats.map((s) => s.id), [OTHER_SIDE]);
  // An archived side chat is gone from Codex's list (thread/list with archived: false), and from this one.
  const archived = path.join(process.env.CODEX_HOME, 'archived_sessions', path.basename(files.side2));
  fs.mkdirSync(path.dirname(archived), { recursive: true });
  fs.renameSync(files.side2, archived);
  core.forgetCodexSources();
  assert.ok(core.codexSessionSources().some((s) => s.id === SIDE2 && s.archived), 'it is still found, as archived');
  assert.deepEqual(core.listSessionTranscripts(ROOT, { agent: 'codex', cwd: f.work }).sideChats.map((s) => s.id), [SIDE1]);
});

test('session transcripts: a Codex transcript is its own history only: past a forked subagent\'s start and a side chat\'s boundary', (t) => {
  const f = indexFixture(t, core);
  codexSession(f);
  const { subagents, sideChats } = core.listSessionTranscripts(ROOT, { agent: 'codex', cwd: f.work });
  const prompts = (r) => updates(r).filter((u) => u.sessionUpdate === 'user_prompt').map((u) => u.content.text);
  const forked = core.sessionTranscriptEvents(subagents.find((s) => s.id === FORKED));
  assert.equal(forked.agent, 'codex');
  assert.deepEqual(prompts(forked), ['Fix the lint']);
  const side = core.sessionTranscriptEvents(sideChats.find((s) => s.id === SIDE1));
  assert.deepEqual(prompts(side), ['What does the tokenizer return?', 'And on bad input?']);
  assert.deepEqual(texts(side, 'agent_message_chunk'), ['A list of tokens.', 'An error token.']);
  assert.ok(!JSON.stringify(side.events).includes('INHERITED') && !JSON.stringify(side.events).includes('boundary'), 'nothing before the boundary');
  // The turn window counts its own turns and never reaches back past the boundary.
  assert.deepEqual(prompts(core.sessionTranscriptEvents(sideChats.find((s) => s.id === SIDE1), { limit: 1 })), ['And on bad input?']);
  assert.deepEqual(prompts(core.sessionTranscriptEvents(sideChats.find((s) => s.id === SIDE1), { limit: 50 })), ['What does the tokenizer return?', 'And on bad input?']);
  // An unforked subagent reads from its top.
  assert.deepEqual(prompts(core.sessionTranscriptEvents(subagents.find((s) => s.id === EUCLID))), ['Map the modules']);
});

test('session transcripts: a growing rollout is read on from where its scan stopped; a rewritten one is read again', (t) => {
  const f = indexFixture(t, core);
  const files = codexSession(f);
  const status = () => core.listSessionTranscripts(ROOT, { agent: 'codex', cwd: f.work }).subagents.find((s) => s.id === EUCLID).status;
  assert.equal(status(), 'running');
  fs.appendFileSync(files.euclid, lines([{ timestamp: at(30), ordinal: 9, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-3' } }]));
  assert.equal(status(), 'done', 'the appended task_complete is read');
  // Replaced by a shorter file (a rewrite, not an append): read from the top again.
  const head = fs.readFileSync(files.euclid, 'utf8').split('\n')[0];
  fs.writeFileSync(files.euclid, `${head}\n${JSON.stringify({ timestamp: at(31), ordinal: 1, type: 'event_msg', payload: { type: 'task_started', turn_id: 'x' } })}\n${JSON.stringify({ timestamp: at(31), ordinal: 2, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Again' }] } })}\n`);
  assert.equal(status(), 'running');
  // Read on, not again: a grown rollout's scanned part is not read twice. An in-place change to a scanned line (which
  // Codex never makes) shows which: the side chat keeps the first prompt its first scan read.
  const title = () => core.listSessionTranscripts(ROOT, { agent: 'codex', cwd: f.work }).sideChats.find((s) => s.id === SIDE1).title;
  assert.equal(title(), 'What does the tokenizer return?');
  const before = fs.readFileSync(files.side1, 'utf8');
  fs.writeFileSync(files.side1, before.replace('What does the tokenizer return?', 'What does the tokenizer RETURN?') + lines([{ timestamp: at(40), ordinal: 99, type: 'event_msg', payload: { type: 'task_started', turn_id: 'z' } }]));
  assert.equal(title(), 'What does the tokenizer return?');
  assert.equal(core.listSessionTranscripts(ROOT, { agent: 'codex', cwd: f.work }).sideChats.find((s) => s.id === SIDE1).status, 'running', 'the appended record is read');
});

test('session transcripts: an unchanged saved side chat rechecks its recorded folder when it appears or disappears', t => {
  const f = indexFixture(t, core);
  // A foreign home can be mounted later. Model only that folder's availability; no real home is read or written.
  const cwd = process.platform === 'darwin' ? '/home/synthetic-session/work' : '/Users/synthetic-session/work';
  const exists = fs.existsSync;
  let mounted = false;
  t.mock.method(fs, 'existsSync', file => file === cwd ? mounted : exists(file));
  const file = codexRollout(f, SIDE1, { ...sideChat(ROOT), cwd }, h => [h.user(BOUNDARY, 1), h.user('Saved question', 2)], 1);
  const before = fs.statSync(file);
  const list = () => core.listSessionTranscripts(ROOT, { agent: 'codex', cwd: f.work }).sideChats;
  assert.deepEqual(list(), [], 'the absent foreign workspace leaves the saved chat out');
  mounted = true;
  const shown = list();
  assert.deepEqual(shown.map(s => [s.id, s.title]), [[SIDE1, 'Saved question']], 'the unchanged saved chat appears once its folder is available');
  mounted = false;
  assert.deepEqual(list(), [], 'the unchanged saved chat leaves the listing when its folder disappears');
  mounted = true;
  assert.deepEqual(list(), shown, 'it can return again without rewriting its rollout');
  assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs);
  assert.equal(fs.statSync(file).size, before.size);
});

test('session transcripts: a compressed rollout changed during its scan restarts from the top on the next listing', t => {
  const f = indexFixture(t, core), zlib = require('node:zlib');
  const plain = codexRollout(f, SIDE1, sideChat(ROOT), h => [h.user(BOUNDARY, 1), h.user('First question', 2), h.event('task_complete', {}, 3)], 1);
  const before = fs.readFileSync(plain, 'utf8');
  const after = before.replace('First question', 'Replacement question') + lines([
    { type: 'response_item', payload: { type: 'function_call_output', output: 'Synthetic padding. '.repeat(100) } },
    { type: 'event_msg', payload: { type: 'task_started' } },
  ]);
  const file = plain + '.zst';
  fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(before))); fs.unlinkSync(plain);
  const rollout = require('../dist/rollout-file'), open = rollout.openRollout;
  let changed = false;
  const starts = [];
  t.mock.method(rollout, 'openRollout', (...args) => {
    const r = open(...args);
    if (args[0] !== file) return r;
    let first = true;
    return { ...r, read(buf, pos) {
      if (first) { starts.push(pos); first = false; }
      const n = r.read(buf, pos);
      if (!changed) {
        changed = true;
        fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(after)));
        const stamp = new Date(r.stat.mtimeMs + 2000); fs.utimesSync(file, stamp, stamp);
        assert.equal(fs.statSync(file).ino, r.stat.ino, 'the rewrite keeps its inode');
        assert.ok(Buffer.byteLength(after) > r.size, 'the decoded rollout grew: size and inode cannot force a reset');
      }
      return n;
    } };
  });
  const list = () => core.listSessionTranscripts(ROOT, { agent: 'codex', cwd: f.work }).sideChats.map(s => [s.title, s.status]);
  assert.deepEqual(list(), [['First question', 'done']], 'the first scan finishes the snapshot it opened');
  assert.equal(changed, true, 'the file changed while the reader was scanning it');
  assert.deepEqual(list(), [['Replacement question', 'running']], 'the next scan replaces the old prompt and status');
  assert.deepEqual(starts, [0, 0], 'compressed byte offsets are never continued after a change');
  assert.deepEqual(list(), [['Replacement question', 'running']]);
  assert.deepEqual(starts, [0, 0], 'the unchanged third listing reuses the new facts');
});

// Codex only appends to a rollout, but another tool can rewrite one in place, on the same inode, longer than it was: the
// scan read on from where it stopped, inside the new text, and kept the old facts (0.13.0 release review, round 2 #8).
// An append is still read on: of the rollout's old bytes, a listing reads the bytes just before the append, and the head
// and end other readers take, never the whole.
test('session transcripts: a rollout rewritten in place longer is read again; an append reads only its new bytes', (t) => {
  const f = indexFixture(t, core);
  const files = codexSession(f);
  const euclid = () => core.listSessionTranscripts(ROOT, { agent: 'codex', cwd: f.work }).subagents.find((s) => s.id === EUCLID);
  const status = () => euclid().status;
  const asked = () => updates(core.sessionTranscriptEvents(euclid())).filter((u) => u.sessionUpdate === 'user_prompt').map((u) => u.content.text);
  const said = (i) => ({ timestamp: at(30), ordinal: 100 + i, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `step ${i} `.repeat(40) }] } });
  fs.appendFileSync(files.euclid, lines(Array.from({ length: 4000 }, (_, i) => said(i))));
  assert.equal(status(), 'running');
  assert.deepEqual(asked(), ['Map the modules'], 'control: its prompt');
  // Each read of the rollout, by where in it, while a listing runs.
  const reads = (fn) => {
    const fds = new Set(), got = [];
    const { openSync, readSync, closeSync } = fs;
    fs.openSync = (p, ...a) => { const fd = openSync(p, ...a); if (path.resolve(String(p)) === files.euclid) fds.add(fd); return fd; };
    fs.readSync = (fd, buf, off, len, pos, ...a) => { const n = readSync(fd, buf, off, len, pos, ...a); if (fds.has(fd)) got.push([pos, n]); return n; };
    fs.closeSync = (fd) => { fds.delete(fd); return closeSync(fd); };
    try { fn(); } finally { Object.assign(fs, { openSync, readSync, closeSync }); }
    return got;
  };
  const was = fs.statSync(files.euclid).size;
  const done = lines([{ timestamp: at(31), ordinal: 9, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-3' } }]);
  fs.appendFileSync(files.euclid, done);
  let st;
  const got = reads(() => { st = status(); });
  assert.equal(st, 'done', 'the append is read');
  const sum = (xs) => xs.reduce((n, [, len]) => n + len, 0);
  assert.equal(sum(got.filter(([pos]) => pos >= was)), Buffer.byteLength(done), 'its new bytes, once');
  const old = sum(got.filter(([pos]) => pos < was));
  // The heads and the end other readers take (at most 64 KiB each), and the bytes just before the append: never the rest.
  assert.ok(got.every(([pos, len]) => pos >= was || len <= 65536) && old < was / 10, `of the ${was} old bytes, ${old} read: ${JSON.stringify(got)}`);
  // Rewritten in place, longer: its last turn was stopped, and what follows is no turn's.
  const [head] = fs.readFileSync(files.euclid, 'utf8').split('\n');
  const ino = fs.statSync(files.euclid).ino;
  fs.writeFileSync(files.euclid, `${head}\n${lines([{ timestamp: at(32), ordinal: 1, type: 'event_msg', payload: { type: 'task_started', turn_id: 'y' } },
    { timestamp: at(32), ordinal: 2, type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'y', reason: 'interrupted' } }, ...Array.from({ length: 4100 }, (_, i) => said(i))])}`);
  assert.ok(fs.statSync(files.euclid).ino === ino && fs.statSync(files.euclid).size > was + done.length, 'control: the same inode, longer');
  assert.equal(status(), 'stopped', 'read again from its top');
  // Its conversation too (codex-events.ts checks the bytes before where it stopped as well): the old prompt is gone.
  assert.deepEqual(asked(), []);
});

test('session transcripts: a side chat whose boundary is not written yet has nothing of its own to show', (t) => {
  const f = indexFixture(t, core);
  codexRollout(f, ROOT, { source: 'cli' }, (h) => [h.user('Main', 1)], 0);
  codexRollout(f, SIDE1, sideChat(ROOT), (h) => [h.user('INHERITED only', 1), h.said('INHERITED reply', 2)], 5);
  const [side] = core.listSessionTranscripts(ROOT, { agent: 'codex', cwd: f.work }).sideChats;
  assert.equal(side.title, 'Side chat');
  assert.deepEqual(core.sessionTranscriptEvents(side).events, []);
});

test('session transcripts: a Codex subagent just started, with no prompt in its rollout yet, is listed as running', (t) => {
  const f = indexFixture(t, core);
  codexRollout(f, ROOT, { source: 'cli' }, (h) => [h.user('Main', 1)], 0);
  codexRollout(f, EUCLID, spawned(ROOT, { agent_nickname: 'Euclid' }), () => [], 3);
  assert.deepEqual(core.codexSessionSources().map((s) => s.id), [ROOT], 'the session list leaves such a stub out');
  assert.deepEqual(core.listSessionTranscripts(ROOT, { agent: 'codex', cwd: f.work }).subagents.map((s) => [s.id, s.title, s.status]), [[EUCLID, 'Euclid', 'running']]);
});

test('session transcripts: a side chat titled by its first prompt gets that prompt\'s first line, cut where a character ends', (t) => {
  const f = indexFixture(t, core);
  codexRollout(f, ROOT, { source: 'cli' }, (h) => [h.user('Main', 1)], 0);
  const long = `${'a'.repeat(118)}\u{1F44D}\u{1F3FD} and more`;
  codexRollout(f, SIDE1, sideChat(ROOT), (h) => [h.user(BOUNDARY, 5), h.event('task_started', {}, 6), h.user(`${long}\nsecond line`, 6)], 5);
  const [side] = core.listSessionTranscripts(ROOT, { agent: 'codex', cwd: f.work }).sideChats;
  assert.equal(side.title, 'a'.repeat(118), 'a skin-toned emoji is not split');
  assert.equal(side.status, 'running');
});

// --- the CLI -------------------------------------------------------------------------------------------------------------

test('cli: `oak docs --session --json` lists the subagents and side chats beside the files; text output stays paths', { skip: !core.indexRuntime().ok && 'no node:sqlite' }, (t) => {
  const f = indexFixture(t, core);
  codexSession(f);
  const env = { ...process.env, HOME: f.dir, USERPROFILE: f.dir, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME,
    XDG_CONFIG_HOME: path.join(f.dir, 'xdg'), HERDR_BIN: path.join(f.dir, 'absent-herdr'), HERDR_SOCKET_PATH: path.join(f.dir, 'no-socket'), OAK_NO_BACKGROUND: '1' };
  delete env.OAK_INDEX;
  const run = (args) => cp.spawnSync(process.execPath, [CLI, ...args], { cwd: f.work, env, encoding: 'utf8', timeout: 60_000 });
  const r = run(['docs', '--session', ROOT, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(out), ['session', 'files', 'behind', 'subagents', 'sideChats']);
  assert.deepEqual(out.subagents.map((s) => [s.id, s.status]), [[EUCLID, 'running'], [TESTS, 'done'], [FORKED, 'failed'], [ABORTED, 'stopped']]);
  assert.deepEqual(out.sideChats.map((s) => [s.id, s.title]), [[SIDE1, 'What does the tokenizer return?'], [SIDE2, 'Retry question']]);
  const text = run(['docs', '--session', ROOT]);
  assert.equal(text.status, 0, text.stderr);
  assert.equal(text.stdout, '', 'no markdown files: stdout lists files only');
  assert.match(text.stderr, /4 subagents and 2 side chats; --json lists them/);
});

// --- the docs pane -----------------------------------------------------------------------------------------------------

test('docs pane: lists the subagents and side chats, opens one in a tab, shows what is appended and follows its end, and re-lists statuses', {
  skip: (process.platform === 'win32' && 'the session docs pane is Linux and macOS only') || (!core.indexRuntime().ok && 'no node:sqlite'), timeout: 60000,
}, async (t) => {
  const { displayWidth, stripSgr } = require('../../tui/dist/textwidth');
  const f = indexFixture(t, core);
  const files = codexSession(f);
  // A subagent with more turns than the pane reads at first (50), and a side chat whose boundary is not written yet.
  codexRollout(f, id('c6'), spawned(ROOT, { agent_nickname: 'Gauss' }), (h) => Array.from({ length: 51 }, (_, i) =>
    [h.event('task_started', {}, 40), h.user(`Ask number ${i}`, 40), h.said(`Answer ${i}`, 40), h.event('task_complete', {}, 40)]).flat(), 40);
  codexRollout(f, id('d3'), sideChat(ROOT), (h) => [h.user('INHERITED only', 41)], 41);
  // A scripted herdr inside the pane process: the agent beside it runs the Codex session. No socket is opened.
  const fake = path.join(f.dir, 'fake-herdr.cjs');
  fs.writeFileSync(fake, `
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const net = require('node:net');
net.createConnection = () => {
  const socket = new EventEmitter();
  socket.setEncoding = () => {};
  socket.destroy = () => {};
  socket.end = () => {};
  socket.write = (bytes) => {
    const q = JSON.parse(bytes);
    let result;
    if (q.method === 'pane.get') result = { type: 'pane', pane: { pane_id: q.params.pane_id, tab_id: 'w1:t1', terminal_id: q.params.pane_id === 'w1:p2' ? 't-docs' : 't-agent',
      foreground_cwd: ${JSON.stringify(f.work)}, agent: 'codex', agent_session: { kind: 'id', value: ${JSON.stringify(ROOT)} } } };
    if (q.method === 'events.subscribe') result = { type: 'subscription_started' };
    if (!result) throw new Error('unexpected fake herdr request: ' + q.method);
    queueMicrotask(() => socket.emit('data', JSON.stringify({ id: q.id, result }) + '\\n'));
  };
  queueMicrotask(() => socket.emit('connect'));
  return socket;
};
setInterval(() => {
  const file = process.env.FIXTURE_INPUT;
  if (!fs.existsSync(file)) return;
  const input = fs.readFileSync(file);
  fs.unlinkSync(file);
  process.stdin.emit('data', input);
}, 40);
`);
  const output = path.join(f.dir, 'frames');
  const input = path.join(f.dir, 'input');
  const fd = fs.openSync(output, 'w');
  const env = { ...process.env, HERDR_PANE_ID: 'w1:p2', OAK_DOCS_AGENT: 'w1:p1', HERDR_PLUGIN_STATE_DIR: path.join(f.dir, 'plugin-state'),
    HERDR_SOCKET_PATH: path.join(f.dir, 'no-socket'), HERDR_BIN: path.join(f.dir, 'absent-herdr'), XDG_CONFIG_HOME: path.join(f.dir, 'xdg'),
    OAK_NO_BACKGROUND: '1', FIXTURE_INPUT: input };
  delete env.OAK_INDEX;
  const pane = cp.spawn(process.execPath, ['--require', fake, CLI, 'docs', '__pane'], { env, stdio: ['ignore', fd, fd] });
  fs.closeSync(fd);
  const exited = require('node:events').once(pane, 'exit');
  t.after(() => { if (pane.exitCode === null) pane.kill(); });
  // Every frame is painted row by row, each row by its address; the last frame's rows, as text.
  const frames = () => fs.readFileSync(output, 'utf8').split('\x1b[1;1H').slice(1)
    .map((frame) => frame.split(/\x1b\[\d+;1H/).map((row) => stripSgr(row.replace(/\x1b\[K/g, ''))));
  const screen = () => (frames().at(-1) ?? []).join('\n');
  const seen = async (...markers) => {
    for (let i = 0; i < 250; i++) {
      if (markers.every((m) => screen().includes(m))) return;
      if (pane.exitCode !== null) break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.fail(`the pane did not show ${JSON.stringify(markers)}. Last frame:\n${screen()}`);
  };
  // Keys as the terminal sends them, each write taken by the pane before the next is made.
  const type = async (bytes) => {
    fs.writeFileSync(input, bytes);
    for (let i = 0; i < 250 && fs.existsSync(input); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  };

  await seen('Subagents  5', '› ● Euclid [explorer]  running', '    ○ euclid/tests  done', '  ! [fixer]  failed', '  ○ Noether  stopped',
    'Side chats  3', '  ○ What does the tokenizer return?  done', '  ● Retry question  running');
  const list = screen().split('\n');
  assert.ok(list.indexOf('Subagents  5') < list.indexOf('Side chats  3'));
  await type('\r');
  await seen('Euclid [explorer] ×', 'Subagent · running', '┌─ From codex', 'Map the modules', 'Working on it');
  // An append shows on a later tick, and the tab, which was at its end, follows it past the page.
  const long = Array.from({ length: 40 }, (_, i) => `appended line ${i}`).join('\n\n') + '\n\nEND-OF-APPEND';
  fs.appendFileSync(files.euclid, lines([{ timestamp: at(31), ordinal: 10, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: long }] } }]));
  await seen('END-OF-APPEND');
  assert.doesNotMatch(screen(), /From codex/, 'scrolled to the end, past the first prompt');
  // Its turn ends: the next listing moves its status, in the tab's header and in the list.
  fs.appendFileSync(files.euclid, lines([{ timestamp: at(32), ordinal: 11, type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-3' } }]));
  await seen('Subagent · done');
  await type('q');
  await seen('› ○ Euclid [explorer]  done');
  // The cursor stays on its row when a new listing moves it: Noether starts a turn and goes to the top, running.
  await type('\x1b[B\x1b[B\x1b[B');
  await seen('› ○ Noether  stopped');
  fs.appendFileSync(files.aborted, lines([{ timestamp: at(50), ordinal: 20, type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-50' } }]));
  await seen('› ● Noether  running');
  assert.match(screen(), /Subagents {2}5\n\n› ● Noether {2}running *\n {2}○ Euclid/);
  // A read that starts after the spawn prompt (the turn window) does not say the first prompt it shows came from the parent.
  await type('Gauss');
  await seen('Filter: Gauss');
  await type('\r');
  await seen('Answer 50');
  await type('g');
  await seen('┌─ You', '│Ask number 1 ');
  assert.doesNotMatch(screen(), /From codex|Ask number 0 /);
  // A side chat with nothing of its own yet says so.
  await type('q');
  await seen('Filter: Gauss');
  await type('\x7f'.repeat(5) + 'Side chat');
  await seen('Filter: Side chat');
  await type('\r');
  await seen('Side chat ×', 'Side chat · done', 'Nothing in this transcript yet.');
  // No row of any frame ran past the pane's width (80 columns when stdout is not a terminal).
  for (const frame of frames()) for (const row of frame) assert.ok(displayWidth(row) <= 80, JSON.stringify(row));
  await type('\x03');
  assert.deepEqual(await exited, [0, null]);
});
