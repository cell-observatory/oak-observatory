// A subagent's or side chat's transcript as the docs pane draws it: the Observatory's conversation rows at a width.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const tui = require('../dist');
const { stripSgr, displayWidth } = require('../dist/textwidth');

const T0 = Date.parse('2026-10-01T10:00:00.000Z');
const ev = (s, update) => ({ ts: T0 + s * 1000, update });
const EVENTS = [
  ev(1, { sessionUpdate: 'user_prompt', content: { type: 'text', text: 'Check the plan for gaps and say what is missing from the rollout section' } }),
  ev(2, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'SECRET-THOUGHT the plan reads fine' } }),
  ev(3, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reading **the plan**.' } }),
  ev(4, { sessionUpdate: 'tool_call', toolCallId: 'b1', title: 'Bash npm test', kind: 'execute', status: 'pending', rawInput: { command: 'npm test' } }),
  ev(5, { sessionUpdate: 'tool_call_update', toolCallId: 'b1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '12 passing' } }] }),
  ev(6, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'No gaps.' } }),
  ev(7, { sessionUpdate: 'turn_end', stopReason: 'end_turn', edits: 0, ts: T0 + 7000, records: [] }),
];

test('docs transcript: the conversation rows at the pane\'s width: the ask boxed, the reply, each call with its result, the turn\'s end', () => {
  const rows = tui.transcriptRows(EVENTS, 60, { id: 'agent-1', depth: 'none', loadedAt: T0 + 8000 });
  const text = rows.join('\n');
  assert.match(rows[0], /^┌─ You /, 'the ask is boxed, as in the Observatory');
  assert.match(text, /Check the plan for gaps/);
  assert.match(text, /Reading \*\*the plan\*\*\./);
  assert.match(text, /\$ npm test/, 'a shell call is drawn as one');
  assert.match(text, /12 passing/, 'a call\'s result shows: calls are open');
  assert.match(text, /thinking/);
  assert.doesNotMatch(text, /SECRET-THOUGHT/, 'thinking is folded');
  assert.match(text, /turn ended · end_turn · 0 edits/);
  assert.ok(rows.every((r) => !r.includes('\x1b')), 'no colour without colour depth');
});

test('docs transcript: no row runs past the width, and nothing is lost when it is narrow', () => {
  for (const cols of [20, 33, 48, 100]) {
    const rows = tui.transcriptRows(EVENTS, cols, { id: 'agent-1', depth: '256', loadedAt: T0 + 8000 });
    for (const r of rows) assert.ok(displayWidth(stripSgr(r)) <= cols, `${cols} cols: ${JSON.stringify(stripSgr(r))}`);
    const flat = rows.map((r) => stripSgr(r).replace(/[│┌┐└┘─]/g, '').trim()).join(' ').replace(/\s+/g, ' ');
    for (const word of ['missing', 'rollout', 'section', 'passing', 'gaps.']) assert.ok(flat.includes(word), `${cols} cols lost "${word}": ${flat}`);
  }
});

test('docs transcript: a redraw of the same events at the same width is served from the renderer\'s memo', () => {
  const a = tui.transcriptRows(EVENTS, 72, { id: 'agent-2', depth: 'none', loadedAt: T0 });
  const b = tui.transcriptRows(EVENTS, 72, { id: 'agent-2', depth: 'none', loadedAt: T0 });
  assert.deepEqual(a, b);
  const events = [...EVENTS];
  let calls = 0;
  const spy = new Proxy(events, { get(target, key, receiver) { if (key === 'length') calls++; return Reflect.get(target, key, receiver); } });
  tui.transcriptRows(spy, 72, { id: 'agent-3', depth: 'none', loadedAt: T0 });
  const first = calls;
  tui.transcriptRows(spy, 72, { id: 'agent-3', depth: 'none', loadedAt: T0 });
  assert.equal(calls, first, 'the second draw walked no events');
});

test('docs transcript: a subagent\'s spawn prompt is boxed as from the agent that sent it; a later prompt is the person\'s', () => {
  const later = ev(8, { sessionUpdate: 'user_prompt', content: { type: 'text', text: 'One more check' } });
  const events = [...EVENTS, later];
  const rows = tui.transcriptRows(events, 60, { id: 'agent-from', depth: 'none', loadedAt: T0 + 9000, from: 'Euclid [explorer]' });
  const boxes = rows.filter((r) => /^┌─ (From|You) /.test(r));
  assert.equal(boxes.length, 2);
  assert.match(boxes[0], /^┌─ From Euclid \[explorer\] /);
  assert.match(boxes[1], /^┌─ You /, 'the second prompt');
  // Without a sender (a side chat, or a read that does not start at the transcript's top) it is the person's.
  assert.match(tui.transcriptRows(events, 60, { id: 'agent-from', depth: 'none', loadedAt: T0 + 9000 })[0], /^┌─ You /);
  // A sender wider than the box is fit to its edge: no row runs past the width.
  for (const r of tui.transcriptRows(events, 24, { id: 'agent-from', depth: '256', loadedAt: T0 + 9000, from: 'a-very-long-parent-agent-name' })) {
    assert.ok(displayWidth(stripSgr(r)) <= 24, JSON.stringify(stripSgr(r)));
  }
});

test('docs transcript: after an append, the rows already drawn are reused and only the new events are drawn', () => {
  const events = EVENTS.map((e) => ({ ...e, update: { ...e.update } }));
  events[2].update.content = { ...events[2].update.content };
  const first = tui.transcriptRows(events, 60, { id: 'agent-append', depth: 'none', loadedAt: T0 + 8000 });
  assert.ok(first.join('\n').includes('Reading **the plan**.'));
  // A delivered event is never rewritten (the reader's contract); changing one in place shows whether it is drawn again.
  events[2].update.content.text = 'REDRAWN';
  const appended = [...events, ev(9, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Appended reply.' } })];
  const rows = tui.transcriptRows(appended, 60, { id: 'agent-append', depth: 'none', loadedAt: T0 + 10000 }).join('\n');
  assert.match(rows, /Appended reply\./);
  assert.doesNotMatch(rows, /REDRAWN/, 'the earlier unit came from the memo');
});
