/**
 * Running the reader's editor from a terminal app: the dashboard's `e` (app.ts) and the session docs pane
 * (docs-pane.ts) both start it here, so the two behave alike.
 */
import * as core from '@oak-observatory/core';

export interface EditorHost {
  /** The working directory the editor starts in. */
  cwd: string;
  /** Hand the terminal to a child, and take it back. */
  suspend(): void;
  resume(): void;
  /** A status line for the reader. */
  status(line: string): void;
  /** A terminal editor exited, or never started (`ok` false). Not called for a GUI editor, which is not waited on. */
  exited?(ok: boolean): void;
  /** The core the caller runs on (the dashboard's is injected, and tests replace it); this module's own by default. */
  core?: Pick<typeof core, 'editorKind' | 'spawnTool'>;
}

/**
 * Run the reader's editor here on `targets`. A GUI editor opens its own window and returns. Suspending this terminal
 * for a fork-and-return child is one full flash of the alternate screen for nothing — so it is spawned DETACHED, the
 * dashboard never blinks, and the status row says where the files went. Terminal editors get the real terminal,
 * inherited, and this process waits (below). Returns whether a terminal editor was started and is being waited on.
 */
export function launchEditorHere(ed: string, targets: string[], host: EditorHost): boolean {
  // Split on whitespace so `EDITOR="code -w"` works. No shell: a path with a space in it must not
  // become two arguments, and these come from the store rather than from the reader.
  const parts = ed.split(/\s+/).filter(Boolean);
  const { editorKind, spawnTool } = host.core ?? core;
  if (editorKind(ed) === 'gui') {
    let win;
    try {
      // windowsHide: false — the editor's window is the point; the launcher would start it hidden on Windows.
      win = spawnTool(parts[0], [...parts.slice(1), ...targets], { stdio: 'ignore', cwd: host.cwd, detached: true, windowsHide: false });
    } catch (e) {
      host.status(`could not run $EDITOR (${ed}): ${String((e as Error)?.message || e)}`);
      return false;
    }
    // ENOENT arrives async on 'error'. The success line below is already on screen by then, and
    // this replaces it — the honest order for a spawn we deliberately do not wait on.
    win.on('error', (e: Error) => host.status(`could not run $EDITOR (${ed}): ${e.message}`));
    win.unref();
    host.status(`opened in ${parts[0]}`);
    return false;
  }
  host.suspend();
  let child;
  try {
    // windowsHide: false — an editor not known to be a GUI one is run here and waited on, and may still be one
    // (notepad): started hidden on Windows, it would hold the app with no window to close.
    child = spawnTool(parts[0], [...parts.slice(1), ...targets], { stdio: 'inherit', cwd: host.cwd, windowsHide: false });
  } catch (e) {
    host.resume();
    host.status(`could not run $EDITOR (${ed}): ${String((e as Error)?.message || e)}`);
    host.exited?.(false);
    return false;
  }
  // Node emits BOTH 'error' and 'close' for a spawn that never started, and 'close' arrived last —
  // so the ENOENT was written to `state.error` and then the close handler overwrote the line with
  // "back from code", reporting success for an editor that does not exist. Remember the failure and
  // let it win.
  let failed = '';
  child.on('error', (e: Error) => {
    failed = `could not run $EDITOR (${ed}): ${e.message}`;
    host.resume();
    host.status(failed);
  });
  child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
    host.resume();
    if (failed) {
      host.status(failed); // the spawn never happened; 'close' says nothing about it
    } else if (code || signal) {
      // A non-zero exit is not a crash of ours, but it is not "back from" either — the reader's
      // editor refused, and the file may be unsaved. Nor is one that ctrl+c stopped (the app stays).
      host.status(`${parts[0]} ${signal ? `was stopped (${signal})` : `exited ${code}`}`);
    } else {
      host.status(`back from ${parts[0]}`);
    }
    host.exited?.(!failed);
  });
  return true;
}
