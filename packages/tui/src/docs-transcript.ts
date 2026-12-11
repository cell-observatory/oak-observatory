/**
 * A subagent's or side chat's transcript as the session docs pane draws it: the Observatory's conversation rows
 * (observatory-rows.ts conversationRows: the person's prompts boxed, the agent's text as markdown, each tool call a box
 * with its result, plans, folded thinking, turn ends) at the pane's width, as plain rows. The events come from core's
 * sessionTranscriptEvents.
 */
import type { ConversationEvent } from '@oak-observatory/core';
import type { DashState } from './frame';
import { glyphs as defaultGlyphs, type ColorDepth, type Glyphs } from './glyphs';
import type { ObservatoryConversation, ObservatorySelection } from './observatory';
import { conversationRows } from './observatory-rows';

/** What conversationRows reads of the dashboard's state: no fold toggled (tool calls open, thinking folded), syntax on. */
const READER = { open: new Set<string>(), syntax: true } as unknown as DashState;
const NO_PREVIEWS: Record<number, string> = {};
/** One conversation per events array, so the renderer's memo (keyed by the array and this object's fields) holds across
 *  redraws and widths. */
const details = new WeakMap<ConversationEvent[], { detail: ObservatoryConversation; from?: string }>();
/** One selection per transcript: the renderer keeps each drawn unit while the selection is the same, so after an append
 *  (a new events array holding the same event objects) only the new units are drawn. */
const selections = new Map<string, ObservatorySelection>();

/**
 * The rows of `events` at `cols` columns. `id` names the transcript (a subagent's id or a side chat's thread id): it
 * keys the rows' folds. `loadedAt` is when the events were read, the clock their times are given against. `from` names
 * the agent that sent the first prompt in `events` (a subagent's spawn prompt): its box says "From <from>", not "You".
 */
export function transcriptRows(events: ConversationEvent[], cols: number, o: { id: string; depth: ColorDepth; glyphs?: Glyphs; loadedAt?: number; from?: string }): string[] {
  let selection = selections.get(o.id);
  if (!selection) selections.set(o.id, selection = { session: o.id, root: '', label: '' });
  let held = details.get(events);
  if (!held || held.detail.selection !== selection || held.from !== o.from) {
    const spawn = o.from ? events.find((e) => e.update.sessionUpdate === 'user_prompt') : undefined;
    held = { from: o.from, detail: { selection, events, cursor: null, loadedAt: o.loadedAt ?? Date.now(), previews: NO_PREVIEWS,
      ...(spawn ? { from: { event: spawn, name: o.from! } } : {}) } };
    details.set(events, held);
  }
  return conversationRows(READER, held.detail, Math.max(8, cols), o.glyphs ?? defaultGlyphs(), o.depth).map((row) => row.cells);
}
