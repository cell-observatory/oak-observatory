/**
 * The ONE clipboard door, moved here from the terminal app (app.ts) so the session docs pane (docs-pane.ts) copies
 * through it too: OSC 52 within its ceiling, tmux's own buffer inside tmux, the platform's tools past the ceiling on a
 * local terminal, and a loud refusal where none can work (frame.ts clipboardPlan decides; this runs it).
 */
import type { ChildProcess, SpawnOptions } from 'child_process';
import { StringDecoder } from 'string_decoder';
import { graphemeHeadBytes } from '@oak-observatory/core';
import { clipboardPlan } from './frame';

/** A runaway clipboard must not wrap megabytes into a prompt on every paint. */
export const PASTE_MAX = 512 * 1024;
export interface ClipboardPaste { text: string; cut: boolean }

/** The cap is bytes of UTF-8, ending on a whole character, for tool reads and terminal replies alike. */
export function clipboardPaste(text: string): ClipboardPaste {
  const cut = Buffer.byteLength(text) > PASTE_MAX;
  return { text: cut ? graphemeHeadBytes(text, PASTE_MAX) : text, cut };
}

/** Try the clipboard tools in order, decoding split UTF-8 reads together. The host keeps its paste destination and
 *  messages. Docs stops a stalled read after two seconds and delivers at the cap; the app waits for the tool's exit. */
export function readClipboard(tools: readonly (readonly [string, readonly string[]])[], o: {
  spawn: ClipboardOptions['spawn'];
  done(result: ClipboardPaste | null): void;
  alive?: () => boolean;
  timeoutMs?: number;
  stopAtLimit?: boolean;
  finishOn?: 'exit' | 'close';
}): () => void {
  let cancelled = false;
  let stop: (() => void) | null = null;
  const read = (i: number): void => {
    if (cancelled) return;
    if (o.alive?.() === false || i >= tools.length) return o.done(null);
    const [file, args] = tools[i];
    let child: ChildProcess;
    try { child = o.spawn(file, args, { stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { return read(i + 1); }
    let text = '', bytes = 0, settled = false;
    const utf8 = new StringDecoder('utf8');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: number | null): void => {
      if (settled || cancelled) return;
      settled = true;
      clearTimeout(timer);
      stop = null;
      if (code !== 0) return read(i + 1);
      o.done(clipboardPaste(text + utf8.end()));
    };
    if (o.timeoutMs) timer = setTimeout(() => { finish(null); child.kill(); }, o.timeoutMs);
    stop = () => { settled = true; clearTimeout(timer); child.kill(); };
    child.stdout!.on('data', (part: Buffer) => {
      if (settled || cancelled) return;
      if (text.length <= PASTE_MAX) {
        const decoded = utf8.write(part);
        text += decoded; bytes += Buffer.byteLength(decoded);
      }
      if (o.stopAtLimit && bytes > PASTE_MAX) {
        const result = clipboardPaste(text);
        stop?.(); stop = null;
        o.done(result);
      }
    });
    child.on('error', () => finish(null));
    child.on(o.finishOn ?? 'close', finish);
  };
  read(0);
  return () => { cancelled = true; stop?.(); stop = null; };
}

/** Whether this terminal's clipboard is somewhere OSC 52 can't be beaten: over SSH/WSL the native tools write the REMOTE
 *  machine's clipboard — the wrong one — so the escape stays the only honest path there and oversize stays a refusal. */
export const remoteClipboard = (env: NodeJS.ProcessEnv): boolean => !!(env.SSH_CONNECTION || env.SSH_TTY || env.WSL_DISTRO_NAME || env.WSLENV);

export interface ClipboardOptions {
  /** Writes to the terminal the program draws on (the OSC 52 escape). */
  write(text: string): void;
  /** What a copy did (its `doneMsg`, and the path past the escape), and why nothing was copied. */
  toast(text: string): void;
  refused(text: string): void;
  /** core.spawnTool, the one way OAK starts a tool. */
  spawn(file: string, args: readonly string[], options: SpawnOptions): ChildProcess;
  /** Over SSH or in WSL: this machine's tools would write the wrong clipboard. */
  remote: boolean;
  /** Inside tmux: its own buffer is the door (clipboardPlan). */
  tmux(): boolean;
  platform: NodeJS.Platform;
}

/** The door: `copyText(text, doneMsg, refuseTail)`. An empty `doneMsg` is a copy herdr made (see below). */
export function createClipboard(o: ClipboardOptions): (text: string, doneMsg: string, refuseTail?: string) => void {
  /** One copy process at a time on each path, tmux's buffer and the system's tools: while one runs the newest copy
   *  waits, and an older one waiting is dropped, since only the newest would stay on the clipboard. A program in herdr's
   *  pane that writes the clipboard on every change started a process for every write. A process that has not finished
   *  in ten seconds holds its path no longer: it is stopped (`stop`, which a copy sets for the process it runs), a toast
   *  says that nothing was copied, and what it does after is not heard. Failing late, it ran the next tool with its older
   *  text after a newer copy. */
  const copying: Record<'tmux' | 'tools', { busy: boolean; next: ((done: () => void) => void) | null; stop: (() => void) | null }> = {
    tmux: { busy: false, next: null, stop: null },
    tools: { busy: false, next: null, stop: null },
  };
  const oneCopyAtATime = (via: 'tmux' | 'tools', run: (done: () => void) => void): void => {
    const lane = copying[via];
    if (lane.busy) {
      lane.next = run;
      return;
    }
    lane.busy = true;
    let finished = false;
    const done = (): void => {
      if (finished) return;
      finished = true;
      clearTimeout(stuck);
      lane.busy = false;
      const next = lane.next;
      lane.next = null;
      if (next) oneCopyAtATime(via, next);
    };
    const stuck = setTimeout(() => {
      lane.stop?.();
      done();
    }, 10_000);
    stuck.unref?.();
    run(done);
  };
  /** What a copy says when the ten-second release stopped its process: nothing reached the clipboard. herdr said that it
   *  copied, so a copy of herdr's is named. */
  const copyStopped = (cmd: string, doneMsg: string, refuseTail: string): void =>
    o.refused(`${doneMsg ? 'nothing copied' : "herdr's copy did not reach the clipboard"}: ${cmd} did not finish in 10 s${refuseTail}`);
  /**
   * The ONE clipboard door (adopted from herdr). Within the OSC 52 ceiling: the escape,
   * which works locally and remotely alike. Past it, on a LOCAL terminal: pipe to the platform's
   * own tool (wl-copy → xclip → pbcopy — first present wins), because the ceiling exists only for
   * the escape. Past it remotely, or with no tool: the same loud refusal as ever — never truncate.
   * An empty `doneMsg` is a copy herdr made: herdr says so itself, so OAK adds no toast, and a refusal names herdr's copy.
   */
  const copyText = (text: string, doneMsg: string, refuseTail = ''): void => {
    const payload = Buffer.from(text, 'utf8').toString('base64');
    const plan = clipboardPlan(payload.length, { remote: o.remote, platform: o.platform, tmux: o.tmux() });
    if (plan.via !== 'tmux') return copyVia(plan, text, payload, doneMsg, refuseTail);
    // THROUGH tmux, never past it: under the default `set-clipboard external` tmux IGNORES an
    // inner application's OSC 52 — the escape died in tmux while the toast said "copied"
    // (verified live). `load-buffer -w` is tmux's own door: the paste buffer gets
    // the text unconditionally (prefix ] pastes), and tmux forwards it to the outer terminal's
    // clipboard — its OWN copies are exactly what `external` permits. A failed spawn (a tmux too
    // old for `-w`) falls back to the ordinary ladder.
    oneCopyAtATime('tmux', (done) => {
      const fallback = (): void => {
        const p = clipboardPlan(payload.length, { remote: o.remote, platform: o.platform });
        if (p.via !== 'tmux') copyVia(p, text, payload, doneMsg, refuseTail); // tmux can't recur: the flag is off
        done();
      };
      let child;
      try {
        child = o.spawn('tmux', ['load-buffer', '-w', '-'], { stdio: ['pipe', 'ignore', 'ignore'] });
      } catch {
        return fallback();
      }
      // A failed spawn can report both an error and an exit: the first decides. Stopped, it decides nothing.
      let settled = false;
      copying.tmux.stop = () => {
        settled = true;
        child.kill();
        copyStopped('tmux', doneMsg, refuseTail);
      };
      child.on('error', () => {
        if (settled) return;
        settled = true;
        fallback();
      });
      child.stdin!.on('error', () => { /* the exit code decides; a dead pipe is not news */ });
      child.on('exit', (code: number | null) => {
        if (settled) return;
        settled = true;
        if (code !== 0) return fallback();
        o.toast(doneMsg && `${doneMsg} via tmux`);
        done();
      });
      child.stdin!.end(text);
    });
  };

  /** The non-tmux rungs of the one clipboard door — the escape within its ceiling, the platform's
   *  own tools past it locally, the loud refusal where neither can work. Split from copyText so the
   *  tmux rung can fall through here without recursing into its own detection. */
  const copyVia = (
    plan: Exclude<ReturnType<typeof clipboardPlan>, { via: 'tmux' }>,
    text: string,
    payload: string,
    doneMsg: string,
    refuseTail = ''
  ): void => {
    if (plan.via === 'osc52') {
      o.write(`\x1b]52;c;${payload}\x07`);
      return o.toast(doneMsg);
    }
    // Too large for OSC 52. herdr's copy is named: nothing OAK selected was.
    const tooLarge = `${doneMsg ? 'too large to copy through the terminal' : "herdr's copy is too large for the terminal"} (${Math.round(payload.length / 1024)}KB, limit ~73KB)`;
    if (plan.via === 'tools') {
      const tools = plan.tools;
      return oneCopyAtATime('tools', (done) => {
        // The tools that ran and failed (with no display to copy to, say) are named: installing one would not help. One
        // that is not installed is named to install (on X11, xclip where wl-copy has no Wayland display); pbcopy is macOS's.
        const failed: string[] = [], missing: string[] = [];
        const tryTool = (i: number): void => {
          if (i >= tools.length) {
            o.refused(`${tooLarge}${failed.length ? `, and ${failed.join(' and ')} failed` : ''}${missing.length ? ` — install ${missing.join(' or ')} for big copies` : ''}${refuseTail}`);
            return done();
          }
          const [cmd, args] = tools[i];
          const absent = (): void => {
            if (cmd !== 'pbcopy') missing.push(cmd);
            tryTool(i + 1);
          };
          let child;
          try {
            child = o.spawn(cmd, args, { stdio: ['pipe', 'ignore', 'ignore'] });
          } catch {
            return absent();
          }
          let settled = false;
          copying.tools.stop = () => {
            settled = true;
            child.kill();
            copyStopped(cmd, doneMsg, refuseTail);
          };
          child.on('error', () => {
            if (settled) return;
            settled = true;
            absent();
          });
          // A fast-exiting tool (wl-copy with no Wayland session) EPIPEs the pending write — an
          // unhandled stream error is an uncaughtException that kills the whole review (proven by
          // the re-review's positive control). The exit handler already advances the ladder.
          child.stdin!.on('error', () => { /* the exit code decides; a dead pipe is not news */ });
          child.on('exit', (code: number | null) => {
            if (settled) return;
            settled = true;
            if (code !== 0) {
              failed.push(cmd);
              return tryTool(i + 1);
            }
            o.toast(doneMsg && `${doneMsg} via ${cmd}`);
            done();
          });
          child.stdin!.end(text);
        };
        tryTool(0);
      });
    }
    o.refused(`${tooLarge}${doneMsg ? ' — select less' : ''}${refuseTail}`);
  };
  return copyText;
}
