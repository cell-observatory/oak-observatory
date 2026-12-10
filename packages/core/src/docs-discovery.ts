import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DatabaseSync } from 'node:sqlite';
import { spawnToolSync } from './spawn';
import { isDocFile } from './doc-file';

const SKIP_FOLDERS = new Set(['.git', '.hg', '.svn', 'node_modules', 'vendor', '.venv', 'venv', '.cache',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.tox', '.next', '.turbo']);
const SCAN_DEPTH = 2;
const SCAN_ENTRIES = 4096;
const SCAN_MS = 100;

interface Window { start: number; end: number }
export interface DocsShellCall extends Window {
  dirs: Set<string>;
  targets: Set<string>;
  copies: { dest: string; sources: string[]; directory: boolean }[];
}

const inWindow = (mtime: number, { start, end }: Window): boolean =>
  mtime >= start - 1_000 && mtime <= end + 2_000;

// Keep adjacent shell fragments together, including "$VAR"/x.md and assignments with quoted values.
const TOKEN = /(?:\d*(?:<<<|<<-?|<>|>>|>\||>&|>|<&|<)|&>>?|&&|\|\||[;|&\n])|(?:"(?:\\.|[^"\\])*"|'[^']*'|\\[\s\S]|\x60[^\x60]*\x60|\$\([^()]*\)|[^\s"'\\\x60<>();|&])+|[()]/gy;
const PART = /'([^']*)'|"((?:\\.|[^"\\])*)"|\\([\s\S])|[^'"\\]+/g;
const VARIABLE = /\$(?:\{([a-z_]\w*)\}|([a-z_]\w*))/gi;

function expand(word: string, vars: Map<string, string>): string {
  const replace = (value: string): string => value.replace(VARIABLE, (ref, braced, bare) => vars.get(braced ?? bare) ?? ref);
  return word.replace(PART, (part: string, single: string | undefined, double: string | undefined, escaped: string | undefined) => {
    if (double !== undefined) return double.replace(/\\(["\\$])|\$(?:\{([a-z_]\w*)\}|([a-z_]\w*))/gi,
      (ref: string, literal, braced, bare) => literal ?? vars.get(braced ?? bare ?? '') ?? ref);
    return single ?? escaped ?? replace(part);
  });
}

function localPath(word: string, cwd: string): string | null {
  if (!word || /[$*?\[\]{}()\x00\x60]/.test(word) || /^[a-z][\w+.-]*:\/\//i.test(word) || /^~(?!\/|$)/.test(word)) return null;
  return word === '~' || word.startsWith('~/') ? path.join(os.homedir(), word.slice(1)) : path.resolve(cwd, word);
}

const COPY = new Set(['cp', 'mv', 'install', 'rsync', 'scp', 'ln']);
const SEPARATOR = /^(?:&&|\|\||[;|&\n])$/;
const REDIRECT = /^(?:\d*[<>]|&>)/;
const COMPOUND = /^(?:for|while|until|if|case|select|function|do|then|else|\{)$/;
const ASSIGNMENT = /^([a-z_]\w*)=(.*)$/is;

function writeOperands(args: string[], optionsWithValue: string[]): string[] {
  const operands: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') return operands.concat(args.slice(i + 1));
    if (optionsWithValue.includes(arg)) i++;
    else if (!arg.startsWith('-')) operands.push(arg);
  }
  return operands;
}

function optionValue(args: string[], options: string[]): string | undefined {
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    for (const opt of options) {
      if (args[i] === opt) return args[i + 1];
      if (opt.startsWith('--') && args[i].startsWith(opt + '=')) return args[i].slice(opt.length + 1);
      if (!opt.startsWith('--') && args[i].startsWith(opt)) return args[i].slice(opt.length);
    }
  }
}

const INLINE_TOOL = /^(?:python[\d.]*|node|nodejs)$/;

function collectInlineWrites(call: DocsShellCall, cwd: string, code: string): void {
  for (const m of code.matchAll(/\b(?:open\(\s*(['"])(.*?)\1\s*,\s*(?:mode\s*=\s*)?['"][wa][^'"]*['"]|writeFileSync\(\s*(['"])(.*?)\3)/g)) {
    addWriteTarget(call, cwd, m[2] ?? m[4]);
  }
}

function addWriteTarget(call: DocsShellCall, cwd: string, word: string | undefined): void {
  const file = word && localPath(word, cwd);
  if (file && isDocFile(file)) call.targets.add(file);
}

function collectWrites(call: DocsShellCall, cwd: string, [program, ...args]: string[]): void {
  const add = (word: string | undefined): void => addWriteTarget(call, cwd, word);
  const tool = path.basename(program ?? '');
  if (COPY.has(tool)) {
    const options = ['-t', '--target-directory', '-S', '--suffix'];
    if (tool === 'install') options.push('-m', '-o', '-g', '--mode', '--owner', '--group');
    if (tool === 'rsync') options.push('-e', '--rsh', '--exclude', '--include');
    if (tool === 'scp') options.push('-P', '-S', '-i', '-F', '-l', '-o', '-J');
    const operands = writeOperands(args, options);
    const folder = tool === 'scp' ? undefined : optionValue(args, ['--target-directory', '-t']);
    const dest = folder ?? operands.pop();
    if (dest && operands.length && !/^[^/]+:/.test(dest) && !(tool === 'install' && args.includes('-d'))) {
      const file = localPath(dest, cwd);
      const sources = tool === 'scp' || tool === 'rsync'
        ? operands.map((source) => source.replace(/^[^/:]+::?/, '')) : operands;
      if (file) call.copies.push({ dest: file, sources, directory: !!folder || operands.length > 1 || dest.endsWith('/') });
    }
  } else if (tool === 'tee') {
    writeOperands(args, []).forEach(add);
  } else if (tool === 'sed' && args.some((arg) => /^(-i|--in-place(?:=|$))/.test(arg))) {
    const rest = [...args];
    // BSD sed uses a separate empty backup suffix for -i ''.
    if (rest[rest.indexOf('-i') + 1] === '' && rest.includes('-i')) rest.splice(rest.indexOf('-i') + 1, 1);
    const operands = writeOperands(rest, ['-e', '-f', '--expression', '--file']);
    const scripted = rest.some((arg) => /^(?:-[ef]|--(?:expression|file)(?:=|$))/.test(arg));
    operands.slice(scripted ? 0 : 1).forEach(add);
  } else if (tool === 'curl' || tool === 'wget') {
    add(optionValue(args, tool === 'curl' ? ['--output', '-o'] : ['--output-document', '-O']));
  } else if (INLINE_TOOL.test(tool)) {
    const code = optionValue(args, tool.startsWith('python') ? ['-c'] : ['--eval', '-e', '-p']);
    if (code) collectInlineWrites(call, cwd, code);
  }
}

/** Read simple shell syntax without evaluating transcript text. */
export function docsShellCall(command: string | string[], initial: string, start: number): DocsShellCall {
  const call: DocsShellCall = { start, end: 0, dirs: new Set(), targets: new Set(), copies: [] };
  if (Array.isArray(command)) {
    const script = /^(?:ba|z|da|k)?sh$/.test(path.basename(command[0] ?? ''))
      ? command.findIndex((arg) => /^-[a-z]*c$/.test(arg)) : -1;
    if (script >= 0 && command[script + 1] !== undefined) command = command[script + 1];
    else {
      call.dirs.add(initial);
      collectWrites(call, initial, command);
      return call;
    }
  }
  let cwd = initial;
  const vars = new Map<string, string>();
  let words: string[] = [];
  const heredocs: { delimiter: string; stripTabs: boolean; inlineCwd?: string }[] = [];
  const segment = (): void => {
    if (COMPOUND.test(words[0] ?? '')) {
      words = [];
      return;
    }
    const args: string[] = [];
    const redirects: string[] = [];
    const stdinHeredocs: typeof heredocs = [];
    let assignments = true;
    for (let i = 0; i < words.length; i++) {
      const word = words[i];
      if (REDIRECT.test(word)) {
        const operand = words[++i];
        if (operand && /^(?:\d*>>?\|?|&>>?)$/.test(word)) redirects.push(expand(operand, vars));
        if (operand && /^\d*<<-?$/.test(word)) {
          const doc = { delimiter: expand(operand, new Map()), stripTabs: word.endsWith('-') };
          heredocs.push(doc);
          if (!/^\d/.test(word) || word.startsWith('0')) stdinHeredocs.push(doc);
        }
      } else {
        const assignment = assignments && ASSIGNMENT.exec(word);
        if (assignment) vars.set(assignment[1], expand(assignment[2], vars));
        else { assignments = false; args.push(expand(word, vars)); }
      }
    }
    words = [];
    for (const word of redirects) addWriteTarget(call, cwd, word);
    if (INLINE_TOOL.test(path.basename(args[0] ?? '')) && (args.length === 1 || args[1] === '-')) {
      const stdin = stdinHeredocs.at(-1);
      if (stdin) stdin.inlineCwd = cwd;
    }
    if (args[0] === 'cd') {
      const dest = localPath(args[1] === '--' ? args[2] ?? '' : args[1] ?? '~', cwd);
      if (dest) cwd = dest;
      return;
    }
    if (args.length || redirects.length) call.dirs.add(cwd);
    collectWrites(call, cwd, args);
  };
  // A non-literal shell construct ends target parsing for the rest of this command.
  for (let offset = 0; offset < command.length;) {
    TOKEN.lastIndex = offset;
    const match = TOKEN.exec(command);
    if (!match) {
      if (/[ \t\r]/.test(command[offset])) { offset++; continue; }
      break;
    }
    offset = TOKEN.lastIndex;
    const word = match[0];
    if (word.startsWith('#')) {
      const newline = command.indexOf('\n', offset);
      offset = newline < 0 ? command.length : newline;
    } else if (SEPARATOR.test(word)) {
      // A loop or group is outside the simple grammar.
      if (COMPOUND.test(words[0] ?? '')) break;
      const previous = cwd;
      segment();
      if (word === '|' || word === '&' || word === '||') cwd = previous;
      if (word === '\n') {
        for (const { delimiter, stripTabs, inlineCwd } of heredocs.splice(0)) {
          const start = offset;
          while (offset < command.length) {
            const lineStart = offset;
            const next = command.indexOf('\n', offset);
            const line = command.slice(offset, next < 0 ? command.length : next);
            offset = next < 0 ? command.length : next + 1;
            if ((stripTabs ? line.replace(/^\t+/, '') : line) === delimiter) {
              if (inlineCwd) collectInlineWrites(call, inlineCwd, command.slice(start, lineStart));
              break;
            }
          }
        }
      }
    } else if (word === '(' || word === ')') {
      words = [];
      break;
    } else words.push(word);
  }
  segment();
  if (!call.dirs.size) call.dirs.add(cwd);
  return call;
}

export function otherDocsWrites(db: DatabaseSync, session: string, start: number, end: number): (file: string) => boolean {
  const self = 'SELECT machine_id FROM machines WHERE is_self = 1';
  const other = db.prepare(`SELECT 1 FROM edits WHERE file = ? AND ts BETWEEN ? AND ?
      AND session_id != ? AND machine_id IN (${self})
    UNION ALL SELECT 1 FROM actions WHERE path_abs = ? AND ts BETWEEN ? AND ? AND session_id != ?
      AND category = 'edit' AND is_error = 0 AND machine_id IN (${self}) LIMIT 1`);
  return (file) => !!other.get(file, start, end, session, file, start, end, session);
}

/** Explicit targets get first use of the filesystem budget. Scan roots breadth-first. */
export function discoverDocs(o: {
  calls: DocsShellCall[];
  written: (file: string) => boolean; excluded: (file: string) => boolean; add: (file: string, ts: number) => void;
}): boolean {
  const deadline = performance.now() + SCAN_MS;
  let entries = 0;
  const spend = (): boolean => ++entries <= SCAN_ENTRIES && performance.now() < deadline;
  const targets = new Map<string, Window[]>();
  const folders = new Map<string, Window[]>();
  const append = (map: Map<string, Window[]>, key: string, window: Window): void => {
    const list = map.get(key);
    if (list) list.push(window);
    else map.set(key, [window]);
  };
  for (const call of o.calls) {
    if (call.end < call.start) continue;
    for (const dir of call.dirs) append(folders, dir, call);
    for (const file of call.targets) append(targets, file, call);
    for (const { dest, sources, directory } of call.copies) {
      if (!spend()) return true;
      let isDir = directory;
      if (!isDir) {
        try { isDir = fs.statSync(dest).isDirectory(); } catch { /* no destination on disk */ }
      }
      const files = isDir ? sources.filter((source) => !/[$*?\[\]{}()\x00\x60]/.test(source))
        .map((source) => path.join(dest, path.basename(source))) : [dest];
      for (const file of files) if (isDocFile(file)) append(targets, file, call);
    }
  }
  let truncated = false;
  const repos = new Map<string, string | null>();
  const status = new Map<string, Set<string> | null>();
  function repoOf(dir: string): string | null {
    const visited: string[] = [];
    let root: string | null;
    while (true) {
      const cached = repos.get(dir);
      if (cached !== undefined) { root = cached; break; }
      if (!spend()) return null;
      visited.push(dir);
      if (fs.existsSync(path.join(dir, '.git'))) { root = dir; break; }
      const parent = path.dirname(dir);
      if (parent === dir) { root = null; break; }
      dir = parent;
    }
    for (const visitedDir of visited) repos.set(visitedDir, root);
    return root;
  }
  function gitAllows(file: string): boolean {
    const root = repoOf(path.dirname(file));
    if (performance.now() >= deadline || entries > SCAN_ENTRIES) { truncated = true; return false; }
    if (!root) return true;
    if (!status.has(root)) {
      const git = spawnToolSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
        'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored', '--no-renames'],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: Math.max(1, Math.floor(deadline - performance.now())), maxBuffer: 512 * 1024 });
      status.set(root, git.status === 0 && typeof git.stdout === 'string'
        ? new Set(git.stdout.split('\0').map((row) => row.slice(3))) : null);
    }
    const changed = status.get(root);
    if (!changed) { truncated = true; return false; }
    return changed.has(path.relative(root, file));
  }
  const candidate = (file: string, windows: Window[], explicit: boolean): void => {
    if (o.written(file)) return;
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch { return; }
    if (st.isFile() && windows.some((w) => inWindow(st.mtimeMs, w)) && !o.excluded(file) &&
        (explicit || gitAllows(file))) o.add(file, st.mtimeMs);
  };
  for (const [file, windows] of targets) {
    if (!spend()) return true;
    candidate(file, windows, true);
  }
  const roots = [...folders.keys()].map((dir) => ({ dir, depth: 0 }));
  const visited = new Set<string>();
  for (let i = 0; i < roots.length; i++) {
    const { dir, depth } = roots[i];
    if (visited.has(dir) || dir.split(path.sep).some((part) => SKIP_FOLDERS.has(part))) continue;
    if (!spend()) return true;
    visited.add(dir);
    let handle: fs.Dir;
    try {
      if (depth === 0 && fs.realpathSync(dir) !== dir) continue;
      handle = fs.opendirSync(dir, { bufferSize: 16 });
    } catch { continue; }
    const windows: Window[] = [];
    let ancestor = dir;
    for (let up = 0; up <= SCAN_DEPTH; up++) {
      const own = folders.get(ancestor);
      if (own) for (const window of own) windows.push(window);
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    try {
      while (true) {
        if (!spend()) return true;
        const entry = handle.readSync();
        if (!entry) break;
        if (entry.isSymbolicLink() || SKIP_FOLDERS.has(entry.name)) continue;
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (depth < SCAN_DEPTH) roots.push({ dir: file, depth: depth + 1 });
          else if (!folders.has(file)) truncated = true;
        } else if (entry.isFile() && isDocFile(file)) candidate(file, windows, false);
      }
    } catch { truncated = true; }
    finally { handle.closeSync(); }
  }
  return truncated;
}
