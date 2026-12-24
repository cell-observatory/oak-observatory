/**
 * OAK's own folders in the Claude config folder, and their move from the names they had before 0.13.0:
 *
 *   oak/         the default tracelets folder, which holds prefs.json   (was claude-observatory/)
 *   oak-index/   the local index                                         (was claude-observatory-index/)
 *   oak-move/    where a move of the tracelets folder is coordinated     (was claude-observatory-move/)
 *
 * The first OAK process that finds a folder at its old name as a real directory and none at the new name renames it, and
 * leaves a link at the old name (a symlink; a junction on Windows), so an older OAK still running (an open editor, a
 * daemon, a machine not yet updated) goes on reading and writing the same folder through it. The link is made first,
 * beside the old name, and put in its place right after the rename: a process sees the folder at one name or the other,
 * never half of it, and a rename is one step, so there is no partial move. Several processes starting at once (capture
 * hooks run on every tool call) each try; one rename succeeds, and the others find the folder at its new name.
 *
 * Open files keep working across the rename on Linux and macOS (SQLite's database and write-ahead log, an appended log):
 * they are held by their inode. On Windows a folder with files open in it cannot be renamed: the rename fails whole, the
 * folder stays where it is, this process uses it there, and a later start tries again. A link that cannot be made moves
 * nothing either, since an older OAK would then make the old folder again, empty. A folder at both names (an older OAK
 * made the old one again, or a person copied one back) is never merged: the new one is used, and `oak doctor` names the
 * old one (strandedOakFolders).
 *
 * Only these default locations are renamed. A tracelets folder moved elsewhere (`oak tracelet --move`, or prefs.json's
 * `storeDir`, which OAK mirrors as `traceletsDir`; parsePrefs) keeps its own place and name; the folder renamed is the
 * default one, which holds prefs.json.
 */
import * as fs from 'fs';
import * as path from 'path';
import { claudeConfigDir } from './paths';

/** Each of OAK's folders in the Claude config folder: its name, and the name it had before 0.13.0. */
export const OAK_FOLDERS = {
  data: { name: 'oak', legacy: 'claude-observatory' },
  index: { name: 'oak-index', legacy: 'claude-observatory-index' },
  move: { name: 'oak-move', legacy: 'claude-observatory-move' },
} as const;
export type OakFolder = keyof typeof OAK_FOLDERS;

/** Per config folder and kind, the folder this process settled on. Nothing at either name is not settled: the next call
 *  looks again, so a folder an older OAK makes meanwhile is still moved. */
const settled = new Map<string, string>();

/** Whether `p` is a directory, following a link. */
function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The folder of this kind in `under` (the Claude config folder) that OAK uses, after moving it from its old name when
 * that is due. One stat once settled; at most once a process, the move.
 */
export function oakFolder(kind: OakFolder = 'data', under: string = claudeConfigDir()): string {
  const key = `${kind}\0${under}`;
  const known = settled.get(key);
  if (known !== undefined) return known;
  const { name, legacy } = OAK_FOLDERS[kind];
  const next = path.join(under, name);
  const dir = settleFolder(next, path.join(under, legacy), kind === 'data' ? path.join(oakFolder('move', under), 'lock') : null);
  if (dir !== null) settled.set(key, dir);
  return dir ?? next;
}

/** Forget what this process settled, for a test that removes a folder it made. */
export function forgetOakFolders(): void {
  settled.clear();
}

/** Where the folder is (`next` once moved), or null when neither name holds one yet. `moveLock`: a move of the tracelets
 *  folder in progress holds it, and renames the default folder itself, so the folder is not renamed under it. */
function settleFolder(next: string, old: string, moveLock: string | null): string | null {
  if (isDir(next)) return next;
  let st: fs.Stats;
  try {
    st = fs.lstatSync(old);
  } catch {
    return null; // a new install: the new name, made by the first write
  }
  // A link at the old name: one left by a move whose folder was since removed (it leads nowhere, and the new folder is made
  // again where it leads), or a person's own link to a folder elsewhere, which stays as they made it.
  if (!st.isDirectory()) return isDir(old) ? old : null;
  if (moveLock && fs.existsSync(moveLock)) return old; // a later start moves it
  const tmp = `${old}.link-${process.pid}-${Math.random().toString(16).slice(2, 10)}`;
  try {
    // Named in full (a junction must be): an older OAK that moves the tracelets folder away from the default renames the
    // link it finds there, and a relative link would then lead nowhere from its new place.
    fs.symlinkSync(next, tmp, 'junction');
  } catch {
    return old; // no link can be made here, so nothing moves
  }
  try {
    fs.renameSync(old, next);
  } catch {
    removeLink(tmp);
    // Another process moved it first, or (Windows) files are open in it and it stays where it is until a later start.
    return isDir(next) ? next : old;
  }
  try {
    fs.renameSync(tmp, old);
  } catch {
    removeLink(tmp); // an older OAK made the old folder again in the moment between: both are there, and the new one is used
  }
  return next;
}

function removeLink(p: string): void {
  try {
    fs.unlinkSync(p);
  } catch {
    try {
      fs.rmdirSync(p); // a junction, on a Node that does not unlink one
    } catch {
      /* left beside the config folder's other files; nothing reads it */
    }
  }
}

/** A folder at an old name that is a real directory beside one at the new name, which OAK uses: what `oak doctor` names.
 *  Nothing is merged or removed for it. */
export interface StrandedOakFolder {
  kind: OakFolder;
  /** The old folder, which OAK no longer reads. */
  path: string;
  /** The folder OAK uses. */
  current: string;
}

export function strandedOakFolders(under: string = claudeConfigDir()): StrandedOakFolder[] {
  const out: StrandedOakFolder[] = [];
  for (const kind of Object.keys(OAK_FOLDERS) as OakFolder[]) {
    const old = path.join(under, OAK_FOLDERS[kind].legacy);
    const current = oakFolder(kind, under);
    if (current === old) continue;
    try {
      if (fs.lstatSync(old).isDirectory()) out.push({ kind, path: old, current });
    } catch {
      /* none, or the link to the new one */
    }
  }
  return out;
}

/** The links at the old names that lead to OAK's folders (what a rename left for older OAK versions), with the folders
 *  still at an old name: what `oak uninstall` names for removal. */
export function legacyOakPaths(under: string = claudeConfigDir()): string[] {
  const out: string[] = [];
  for (const kind of Object.keys(OAK_FOLDERS) as OakFolder[]) {
    const old = path.join(under, OAK_FOLDERS[kind].legacy);
    try {
      fs.lstatSync(old);
      if (oakFolder(kind, under) !== old) out.push(old);
    } catch {
      /* nothing there */
    }
  }
  return out;
}
