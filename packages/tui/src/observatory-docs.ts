/** The Observatory host: one cached docs controller per pane, following the latest pinned session. */
import type * as core from '@oak-observatory/core';
import { createDocsController, type DocsControllerOptions, type DocsSnapshot } from './docs-controller';
import { emptyDocsView } from './docs-view';
import type { ObservatorySelection } from './observatory';
import type { DashState } from './frame';
import type { KeyEvent, MouseEvent } from './input';
import { sanitizeCell } from './textwidth';

export const DOCS_REFRESH_MS = 400;
/** These are frame commands even while a docs filter/find/export prompt is typing. */
export function docsFrameKey(k: Pick<KeyEvent, 'key' | 'ctrl' | 'alt'>): boolean {
  if (k.ctrl) return ['q', 'c', 'n', 'p', 'z'].includes(k.key);
  if (k.alt) return /^[1-9]$/.test(k.key);
  return /^f\d+$/.test(k.key) || ['tab', 'backtab', '<', '>', ',', '.', '_', '[', ']', ':', '|', '-', 'H', 'J', 'K', 'L', 'v'].includes(k.key);
}
export interface DocsViewport { id: string; cols: number; rows: number }
export function createObservatoryDocs(c: typeof core, state: DashState, o: Omit<DocsControllerOptions, 'core' | 'embedded'>) {
  const panes = new Map<string, { target: string; controller: ReturnType<typeof createDocsController> }>();
  let visible = new Set<string>();
  state.docs = {};
  const empty = (message: string): DocsSnapshot => ({ view: emptyDocsView('', null), doc: null, message });
  const remove = (id: string): void => { panes.get(id)?.controller.close(); panes.delete(id); delete state.docs![id]; };
  return {
    /** Called by the host's timer and pin/input/resize events, never by its renderer. */
    sync(viewports: DocsViewport[], liveIds: ReadonlySet<string>, selected: ObservatorySelection | null = state.scopeWorker ?? null): void {
      visible = new Set(viewports.map(p => p.id));
      for (const id of panes.keys()) if (!liveIds.has(id)) remove(id);
      for (const id of Object.keys(state.docs!)) if (!liveIds.has(id)) delete state.docs![id];
      for (const p of viewports) {
        const machine = state.observatory?.machines.find(m => m.id === selected?.machineId);
        const message = !selected ? 'No session is pinned. Pin a session to read its docs.'
          : machine && !machine.local ? `Session docs are on ${sanitizeCell(machine.label)}. Run oak attach ${sanitizeCell(machine.label)}.` : '';
        if (message) {
          if (panes.has(p.id)) remove(p.id);
          if (state.docs![p.id]?.message !== message) { state.docs![p.id] = empty(message); o.changed?.(); }
          continue;
        }
        const target = JSON.stringify([selected!.machineId, selected!.session, selected!.root]);
        let entry = panes.get(p.id);
        if (!entry) {
          const controller = createDocsController({ ...o, core: c, embedded: true, changed() {
            if (panes.get(p.id)?.controller !== controller) return;
            state.docs![p.id] = controller.snapshot();
            if (visible.has(p.id)) o.changed?.();
          } });
          entry = { target: '', controller }; panes.set(p.id, entry);
        }
        entry.controller.resize(p.cols, p.rows);
        if (target !== entry.target) {
          entry.target = target;
          entry.controller.retarget({ session: selected!.session, cwd: selected!.root ?? null });
        } else entry.controller.tick();
      }
    },
    /** `oak tui --once`: the host's tick, until the visible panes' summary and git reads are in or `ms` passes. The live app
     *  paints each read as it lands; the one frame is painted once, after this. */
    async settle(ms: number): Promise<void> {
      const until = Date.now() + ms;
      for (;;) {
        const shown = [...panes].filter(([id]) => visible.has(id)).map(([, p]) => p.controller);
        for (const controller of shown) controller.tick();
        if (!shown.some(controller => controller.reading) || Date.now() >= until) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    },
    handle(id: string, ev: KeyEvent | MouseEvent): void { panes.get(id)?.controller.handle(ev); },
    takesPaste(id: string): boolean { return panes.get(id)?.controller.takesPaste() ?? false; },
    paste(id: string, text: string): void { panes.get(id)?.controller.paste(text); },
    /** OAK's Ctrl+C on a Docs pane: true when it copied the pane's selection, so the key is not OAK's quit. */
    copySelection(id: string): boolean { return panes.get(id)?.controller.copySelection() ?? false; },
    imagesChanged(): void { for (const [id, p] of panes) if (visible.has(id)) p.controller.imagesChanged(); },
    images() { return [...visible].flatMap(id => state.docs![id]?.doc?.images ?? []); },
    async ready(): Promise<void> { await Promise.all([...panes.values()].map(p => p.controller.ready())); },
    close(): void { for (const id of panes.keys()) remove(id); },
  };
}
