import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { DatabaseSync } from 'node:sqlite';
import { spawnToolSync } from './spawn';
import { isDocFile } from './doc-file';

// Dependency, build, cache and editor folders: what an agent's script writes for people is not in these.
const SKIP_FOLDERS = new Set(['.git', '.hg', '.svn', 'node_modules', 'vendor', '.venv', 'venv', '.cache',
  '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.next', '.turbo', '.nuxt', '.svelte-kit',
  '.angular', '.parcel-cache', 'build', 'dist', 'target', 'coverage', 'htmlcov', '.nyc_output', '.gradle',
  '.kotlin', '.intellijPlatform', '.idea', '.vscode', '.history', '.terraform', '.eggs', 'site-packages',
  '.ipynb_checkpoints']);
/** How many folders down a walk goes, below a folder a command ran in or an ignored folder of a repository. */
const SCAN_DEPTH = 6;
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

/**
 * The markdown files the session's shell commands wrote, by modification time within each command's window. Explicit
 * targets (a redirect, a copy's destination) get first use of the budget. Then each folder a command ran in, latest first: inside a
 * git repository, the files git reports changed, new or ignored under it, at any depth, and a walk of its ignored folders;
 * outside one, a walk. A walk goes SCAN_DEPTH folders down, skips SKIP_FOLDERS, and hands a repository it meets to git.
 * The filesystem root, the home folder and, outside a repository, a folder that holds the session's workspace are too
 * broad to search: they are left out, and the listing is not incomplete for them. True when a limit cut the search short.
 */
export function discoverDocs(o: {
  calls: DocsShellCall[]; workspace?: string | null;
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
  const under = (file: string, dir: string): boolean => file === dir || file.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);
  const skipped = (dir: string): boolean => dir.split(path.sep).some((part) => SKIP_FOLDERS.has(part));
  // The repository a folder is in; undefined when the budget ran out on the way up.
  const repos = new Map<string, string | null>();
  function repoOf(dir: string): string | null | undefined {
    const visited: string[] = [];
    let root: string | null;
    while (true) {
      const cached = repos.get(dir);
      if (cached !== undefined) { root = cached; break; }
      if (!spend()) return undefined;
      visited.push(dir);
      if (fs.existsSync(path.join(dir, '.git'))) { root = dir; break; }
      const parent = path.dirname(dir);
      if (parent === dir) { root = null; break; }
      dir = parent;
    }
    for (const visitedDir of visited) repos.set(visitedDir, root);
    return root;
  }
  // One `git status` per repository: its changed, new and ignored files, and its ignored folders whole (`matching`, so
  // node_modules is one line, not a hundred thousand); an untracked folder is a repository of its own (-uall lists the rest).
  const statuses = new Map<string, { files: string[]; ignored: string[]; nested: string[] } | 'timeout' | null>();
  function gitStatus(repo: string): { files: string[]; ignored: string[]; nested: string[] } | 'timeout' | null {
    if (!statuses.has(repo)) {
      const ms = Math.floor(deadline - performance.now());
      const git = ms < 1 ? null : spawnToolSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false',
        'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching', '--no-renames'],
      { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: ms, maxBuffer: 4 * 1024 * 1024 });
      let status: { files: string[]; ignored: string[]; nested: string[] } | 'timeout' | null = !git || (git.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' || git.signal ? 'timeout' : null;
      if (git && git.status === 0 && typeof git.stdout === 'string') {
        status = { files: [], ignored: [], nested: [] };
        for (const row of git.stdout.split('\0')) {
          if (row.length < 4) continue;
          const rel = row.slice(3);
          const abs = path.join(repo, rel);
          if (!rel.endsWith('/')) status.files.push(abs);
          else (row.startsWith('!!') ? status.ignored : status.nested).push(abs.replace(/[\\/]+$/, ''));
        }
      }
      statuses.set(repo, status);
    }
    return statuses.get(repo)!;
  }
  const candidate = (file: string, windows: Window[]): void => {
    if (o.written(file)) return;
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch { return; }
    if (st.isFile() && windows.some((w) => inWindow(st.mtimeMs, w)) && !o.excluded(file)) o.add(file, st.mtimeMs);
  };
  for (const [file, windows] of targets) {
    if (!spend()) return true;
    candidate(file, windows);
  }
  // A folder's windows: its own commands' and those of the folders above it, up to SCAN_DEPTH.
  const windowsOf = (dir: string): Window[] => {
    const windows: Window[] = [];
    for (let up = 0, at = dir; up <= SCAN_DEPTH; up++) {
      const own = folders.get(at);
      if (own) for (const window of own) windows.push(window);
      const parent = path.dirname(at);
      if (parent === at) break;
      at = parent;
    }
    return windows;
  };
  const walks: { dir: string; depth: number; windows: Window[] }[] = [];
  const listed = new Set<string>();
  // The files git reports under `root`; its ignored folders under it (or the one it is in) and nested repositories next.
  const fromGit = (repo: string, root: string, windows: Window[]): boolean => {
    const key = `${repo}\0${root}`;
    if (listed.has(key)) return true;
    listed.add(key);
    const status = gitStatus(repo);
    if (status === 'timeout') { truncated = true; return true; }
    // git could not read it (not installed, an empty or broken .git): walk the folder instead.
    if (!status) { walks.push({ dir: root, depth: 0, windows }); return true; }
    for (const file of status.files) {
      if (!under(file, root) || !isDocFile(file)) continue;
      if (!spend()) return false;
      candidate(file, windows);
    }
    for (const dir of status.ignored) {
      if (under(dir, root)) walks.push({ dir, depth: 0, windows });
      else if (under(root, dir)) walks.push({ dir: root, depth: 0, windows });
    }
    for (const dir of status.nested) if (under(dir, root) && !fromGit(dir, dir, windows)) return false;
    return true;
  };
  const home = os.homedir();
  const workspace = o.workspace ? path.resolve(o.workspace) : null;
  // The folders of the latest commands first, so the budget goes to the work the session did last.
  const latest = (windows: Window[]): number => Math.max(...windows.map((w) => w.end));
  for (const folder of [...folders.keys()].sort((a, b) => latest(folders.get(b)!) - latest(folders.get(a)!))) {
    const dir = path.resolve(folder);
    if (skipped(dir) || dir === path.parse(dir).root || dir === home) continue;
    const windows = windowsOf(dir);
    const repo = repoOf(dir);
    if (repo === undefined) return true;
    if (repo) { if (!fromGit(repo, dir, windows)) return true; continue; }
    if (workspace && dir !== workspace && under(workspace, dir)) continue;
    walks.push({ dir, depth: 0, windows });
  }
  const walked = new Set<string>();
  for (let i = 0; i < walks.length; i++) {
    const { dir, depth, windows } = walks[i];
    if (walked.has(dir) || skipped(dir)) continue;
    if (!spend()) return true;
    walked.add(dir);
    let handle: fs.Dir;
    try {
      if (depth === 0 && fs.realpathSync(dir) !== dir) continue;
      handle = fs.opendirSync(dir, { bufferSize: 16 });
    } catch { continue; }
    try {
      while (true) {
        if (!spend()) return true;
        const entry = handle.readSync();
        if (!entry) break;
        if (entry.isSymbolicLink() || SKIP_FOLDERS.has(entry.name)) continue;
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          const own = folders.get(file);
          const inner = own ? [...windows, ...own] : windows;
          if (fs.existsSync(path.join(file, '.git'))) { if (!fromGit(file, file, inner)) return true; }
          else if (depth < SCAN_DEPTH) walks.push({ dir: file, depth: depth + 1, windows: inner });
          else truncated = true;
        } else if (entry.isFile() && isDocFile(file)) candidate(file, windows);
      }
    } catch { truncated = true; }
    finally { handle.closeSync(); }
  }
  return truncated;
}
