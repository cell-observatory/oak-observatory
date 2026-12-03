/**
 * Whether Claude Code ran a session on this machine, not only holds a copy of its transcript (one a file sync outside OAK
 * brought): what Claude Code keeps here of each session it runs, which no sync of the transcripts copies. Its folder of
 * the session's environment (`session-env/<id>`) and of its edits' history (`file-history/<id>`), and its prompt history
 * (`history.jsonl`: a line for each prompt typed here, naming its session), which names sessions from before it kept the
 * two folders. OAK's own store of a session says the same; each caller asks that as it already knows it.
 */
import * as fs from 'fs';
import * as path from 'path';
import { claudeConfigDir } from './paths';
import { isSafeSessionId } from './store';
import { manifestKey, type SyncManifest } from './sync-state';
import { machineHostTag } from './machine-usage';

/** history.jsonl as last read: the file, its stamp then, and the sessions its lines name. */
let history: { file: string; stamp: string; ids: Set<string> } | null = null;

/** The sessions Claude Code's history.jsonl names, read again only when the file's stamp changes (one stat a call
 *  otherwise): 20 MB of it reads in about 50 ms. Each line is one JSON object with its session's id in `sessionId`, as
 *  Claude Code writes and reads it; a line with none, a line that is not JSON and a last line still being written (its id
 *  not closed) name nothing, and a missing file names none. */
export function historySessionIds(): ReadonlySet<string> {
  const file = path.join(claudeConfigDir(), 'history.jsonl');
  let stamp = 'absent';
  try {
    const st = fs.statSync(file);
    stamp = `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    /* none: no session was typed here, or Claude Code keeps no history here */
  }
  if (history?.file === file && history.stamp === stamp) return history.ids;
  const ids = new Set<string>();
  let text = '';
  try {
    if (stamp !== 'absent') text = fs.readFileSync(file, 'latin1');
  } catch {
    /* unreadable: it names none */
  }
  // The key as JSON writes it: one inside a string (a prompt that quotes a line) is escaped (\"sessionId\"), and never
  // matches. A session id is ASCII; read as latin1, no byte of another character is a quote or a backslash.
  for (const m of text.matchAll(/"sessionId":\s*"([^"\\]+)"/g)) ids.add(m[1]);
  history = { file, stamp, ids };
  return ids;
}

/** Whether Claude Code's own files here say it ran the session on this machine (above). */
export function claudeRanHere(id: string): boolean {
  if (!isSafeSessionId(id)) return false;
  const dir = claudeConfigDir();
  return fs.existsSync(path.join(dir, 'session-env', id)) || fs.existsSync(path.join(dir, 'file-history', id)) || historySessionIds().has(id);
}

/** The machine oak sync pulled a Claude transcript here from, as its manifest records it, unchanged here since it landed;
 *  null for this machine's own. What the index files such a session under (ingest.ts originOf), and lists as before. */
export function oakSyncOrigin(file: string, manifest: SyncManifest): string | null {
  const rel = path.relative(path.join(claudeConfigDir(), 'projects'), file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const e = manifest.get(manifestKey('transcripts', rel.split(path.sep).join('/')));
  if (!e?.origin || e.origin === machineHostTag()) return null;
  // A write since sync's recorded snapshot belongs here (a session resumed here).
  if (e.sha256) {
    try {
      const st = fs.statSync(file);
      if (e.size !== st.size || e.mtime !== Math.floor(st.mtimeMs)) return null;
    } catch {
      /* gone since: as it landed */
    }
  }
  return e.origin;
}
