// A session's trace in VS Code: exported from the machine it is on, previewed before it is saved, and a trace file someone
// exported, opened read-only. The extension's own functions run here against a mock `vscode` and the REAL CLI; a saved
// machine is the ssh stub the CLI tests use (test/fixtures/machine-exec-stub.sh), so nothing leaves this machine.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const cp = require('node:child_process');
const crypto = require('node:crypto');
const ts = require('typescript');

const root = path.resolve(__dirname, '../../..');
const cli = path.join(root, 'packages/cli/dist/index.js');
// This file's own HOME, set before core loads: the local session and the CLI's store both live under it.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-trace-files-'));
after(() => fs.rmSync(home, { recursive: true, force: true }));
for (const k of Object.keys(process.env)) if (k.startsWith('HERDR_')) delete process.env[k];
Object.assign(process.env, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, 'claude'), CODEX_HOME: path.join(home, 'codex'),
  XDG_CONFIG_HOME: path.join(home, 'config'), XDG_CACHE_HOME: path.join(home, 'cache'), CLAUDE_OBSERVATORY_NO_UPDATE_CHECK: '1' });
const core = require(path.join(root, 'packages/core/dist'));
const ws = path.join(home, 'work');
fs.mkdirSync(ws, { recursive: true });
const KEY = 'AKIA' + 'Z'.repeat(16); // the shape of an AWS key id, and no real one
const ESC = '\x1b';

// The extension's top-level functions and constants, by name, transpiled into a sandbox that supplies what they reach.
const source = fs.readFileSync(path.join(__dirname, '../src/extension.ts'), 'utf8');
const ast = ts.createSourceFile('extension.ts', source, ts.ScriptTarget.Latest, true);
const decls = new Map();
for (const st of ast.statements) {
  if (ts.isFunctionDeclaration(st) && st.name) decls.set(st.name.text, st.getText(ast));
  else if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) decls.set(d.name.getText(ast), st.getText(ast));
}
function load(names, sandbox) {
  const code = names.map((n) => { assert.ok(decls.has(n), `extension.ts declares ${n}`); return decls.get(n); }).join('\n');
  vm.runInNewContext(ts.transpile(`${code}\nglobalThis.__x = { ${names.join(', ')} };`, { target: ts.ScriptTarget.ES2022 }), sandbox);
  return sandbox.__x;
}
const EXPORT = ['TRACE_EXPORT_DEADLINE_MS', 'SUMMARY_DEADLINE_MS', 'oakWithProgress', 'oakFailure', 'exportSummary', 'exportTrace', 'partialTraceFile', 'confirmTracePreview'];
const OPEN = ['oakFailure', 'traceFileDiffs', 'TRACE_FILE_SCHEME', 'traceFileViews', 'openTraceFile', 'openTraceFileAt', 'showTraceFileView', 'escHtml', 'TRACE_FILE_SCRIPT', 'traceFileHtml', 'getNonce'];

/** A `vscode` that records what the code asked of it. `pick` chooses the confirm list's row; `saveTo` answers the save
 *  dialog; `open` answers the open dialog. */
function mockVscode(o = {}) {
  const calls = { progress: [], errors: [], warnings: [], infos: [], picks: [], saveDialogs: [], openDialogs: [], shown: [], opened: [], panels: [] };
  const vscode = {
    ProgressLocation: { Notification: 15, Window: 10 },
    QuickPickItemKind: { Separator: -1 },
    ViewColumn: { Active: -1, Beside: -2 },
    Uri: { file: (p) => ({ scheme: 'file', fsPath: p, path: p }), from: (x) => ({ ...x }) },
    window: {
      withProgress: (opts, task) => {
        const subs = [];
        const token = { isCancellationRequested: false, onCancellationRequested: (f) => { subs.push(f); return { dispose() {} }; },
          cancel() { this.isCancellationRequested = true; subs.forEach((f) => f()); } };
        calls.progress.push({ title: opts.title, cancellable: !!opts.cancellable });
        return task({ report() {} }, token);
      },
      showErrorMessage: (m) => { calls.errors.push(String(m)); return Promise.resolve(undefined); },
      showWarningMessage: (m) => { calls.warnings.push(String(m)); return Promise.resolve(undefined); },
      showInformationMessage: (m) => { calls.infos.push(String(m)); return Promise.resolve(undefined); },
      showSaveDialog: (opts) => { calls.saveDialogs.push(opts); return Promise.resolve(o.saveTo ? { fsPath: o.saveTo } : undefined); },
      showOpenDialog: (opts) => { calls.openDialogs.push(opts); return Promise.resolve(o.open ? [{ fsPath: o.open }] : undefined); },
      createQuickPick: () => {
        const cbs = { accept: [], hide: [] };
        const qp = { items: [], selectedItems: [], title: '', placeholder: '',
          onDidAccept: (f) => cbs.accept.push(f), onDidHide: (f) => cbs.hide.push(f),
          show: () => Promise.resolve().then(() => {
            calls.picks.push({ title: qp.title, items: JSON.parse(JSON.stringify(qp.items)) });
            const chosen = o.pick ? o.pick(qp.items) : undefined;
            if (chosen) { qp.selectedItems = [chosen]; cbs.accept.forEach((f) => f()); } else cbs.hide.forEach((f) => f());
          }),
          dispose() {} };
        return qp;
      },
      showTextDocument: (d) => { calls.shown.push(d); return Promise.resolve(); },
      createWebviewPanel: (id, title, column, options) => {
        const panel = { id, title, options, disposed: false, webview: { html: '', onDidReceiveMessage(cb) { panel.recv = cb; } },
          onDidDispose(cb) { panel.onDispose = cb; }, dispose() { panel.disposed = true; panel.onDispose && panel.onDispose(); } };
        calls.panels.push(panel);
        return panel;
      },
    },
    workspace: { openTextDocument: (x) => { calls.opened.push(x); return Promise.resolve({ uri: x }); } },
  };
  return { vscode, calls };
}

/** runOak, as the extension runs it, over the real CLI in [env]: what it was asked, and its exit, out and err. */
function realOak(env, log) {
  return (args, opts) => {
    log.push({ args, timeoutMs: opts.timeoutMs, cancellable: !!opts.cancel });
    return new Promise((resolve) => {
      cp.execFile(process.execPath, [cli, ...args], { env, cwd: ws, timeout: opts.timeoutMs, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({ code: !err ? 0 : typeof err.code === 'number' ? err.code : null, stdout: String(stdout || ''), stderr: String(stderr || '') });
      });
    });
  };
}
const sandbox = (vscode, extra) => ({ vscode, core, crypto, fs, path, process, console, ...extra });
const saveRow = (items) => items.find((i) => i.act === 'save');
const cancelRow = (items) => items.find((i) => i.act === 'cancel');

/** A saved machine, `build-box`: ssh and herdr are the stub, and the remote home's oak is this build. */
function savedMachine() {
  const dir = fs.mkdtempSync(path.join(home, 'machine-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const stub = fs.readFileSync(path.join(root, 'test/fixtures/machine-exec-stub.sh'));
  for (const name of ['ssh', 'herdr']) fs.writeFileSync(path.join(bin, name), stub, { mode: 0o755 });
  const remote = path.join(dir, 'remote-home');
  fs.mkdirSync(path.join(remote, '.local', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(remote, '.local', 'bin', 'oak'), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: bin + path.delimiter + process.env.PATH, FAKE_REMOTE_HOME: remote, MACHINE_EXEC_LOG: path.join(dir, 'exec.log') };
  const remoteEnv = { HOME: remote, PATH: '/usr/bin:/bin', CLAUDE_OBSERVATORY_NO_UPDATE_CHECK: '1' };
  // One edit on the remote whose new text holds a fake key: the export must flag it, and keep it.
  const r = cp.spawnSync(process.execPath, ['-e', `
    const core = require(${JSON.stringify(path.join(root, 'packages/core/dist'))});
    const [session, file, key] = process.argv.slice(1);
    core.ensureStore(session);
    core.appendLog(session, { id: 1, ts: 1000, tool: 'Edit', file, beforeBlob: core.writeBlob(session, Buffer.from('a\\n')),
      afterBlob: core.writeBlob(session, Buffer.from('a\\nAWS_ACCESS_KEY_ID=' + key + '\\n')), status: 'pending' });`,
  'remote-trace', path.join(remote, 'work', 'config.txt'), KEY], { env: remoteEnv, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const onRemote = (args) => cp.spawnSync(process.execPath, [cli, ...args], { env: remoteEnv, cwd: remote, encoding: 'utf8' });
  return { env, onRemote };
}

/** This machine's session, with a transcript in the workspace and one edit; [text] is its new content. */
function localSession(id, text) {
  const project = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', ws.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, id + '.jsonl'), [
    { type: 'user', message: { role: 'user', content: 'Synthetic ask for ' + id } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', id: 'tool-1', input: { command: 'echo synthetic' } }] } },
  ].map((r) => JSON.stringify({ timestamp: '2026-02-01T00:00:00.000Z', cwd: ws, sessionId: id, ...r })).join('\n') + '\n');
  core.ensureStore(id);
  core.appendLog(id, { id: 1, ts: Date.parse('2026-02-01T00:00:01.000Z'), tool: 'Edit', file: path.join(ws, id + '.txt'),
    beforeBlob: core.writeBlob(id, Buffer.from('a\n')), afterBlob: core.writeBlob(id, Buffer.from(text)), status: 'pending' });
}

test('VS Code export: a saved machine\'s session is previewed and saved from that machine, with a deadline that fits and a Cancel', { skip: process.platform === 'win32' && 'POSIX fake ssh', timeout: 120000 }, async () => {
  const m = savedMachine();
  const out = path.join(home, 'saved-remote.json');
  const log = [];
  const { vscode, calls } = mockVscode({ pick: saveRow, saveTo: out });
  const x = load(EXPORT, sandbox(vscode, { runOak: realOak(m.env, log), currentSession: () => 'remote-trace', currentMachine: () => 'build-box', workspaceRoot: () => ws }));
  await x.exportTrace();
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(JSON.parse(JSON.stringify(log)), [
    { args: ['export', '--preview', '--json', '--session', 'remote-trace', '--machine', 'build-box'], timeoutMs: 615000, cancellable: true },
    { args: ['export', '--out', out, '--session', 'remote-trace', '--machine', 'build-box'], timeoutMs: 615000, cancellable: true },
  ], 'the preview and the save both run on that machine, each outlasting the CLI\'s 600 s');
  assert.ok(calls.progress.every((p) => p.cancellable) && calls.progress.length === 2, 'each wait shows progress with a Cancel');
  assert.equal(calls.picks.length, 1, 'one confirm step');
  const pick = calls.picks[0];
  assert.match(pick.title, /build-box’s session trace\? .*· 1 likely secret/);
  assert.equal(pick.items[0].act, 'save', 'Save leads the list');
  const flag = pick.items.find((i) => /aws-access-key/.test(i.label));
  assert.ok(flag, 'the flag is listed');
  assert.equal(flag.description, 'edits[0].diff', '…where it is');
  assert.equal(flag.detail, 'masked: AKI…', '…masked');
  assert.ok(!JSON.stringify(pick).includes(KEY), 'the preview never shows the secret itself');
  assert.equal(calls.saveDialogs.length, 1);
  const trace = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(trace.format, 'oak-trace');
  assert.equal(trace.edits.length, 1, 'the remote session’s edit, not an empty trace from here');
  assert.ok(trace.edits[0].diff.includes(KEY), 'the export holds everything: nothing is removed');
  assert.match(calls.infos.at(-1), new RegExp(`saved the session trace from build-box to ${out.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.equal(calls.opened.filter((d) => d && d.content !== undefined).length, 0, 'no untitled JSON document');

  // The summary comes from that machine too, as it prints it there.
  log.length = 0;
  await x.exportSummary();
  assert.deepEqual(JSON.parse(JSON.stringify(log)), [{ args: ['summary', '--markdown', '--session', 'remote-trace', '--machine', 'build-box'], timeoutMs: 135000, cancellable: true }]);
  const there = m.onRemote(['summary', '--markdown', '--session', 'remote-trace']);
  assert.equal(there.status, 0, there.stderr);
  assert.equal(calls.opened.at(-1).content, there.stdout, 'the summary is that machine’s');
  assert.match(there.stdout, /1/, 'control: the remote summary counts its edit');
});

test('VS Code export: a failure is shown as a failure, a Cancel saves nothing, and a cancelled preview asks no more', { skip: process.platform === 'win32' && 'POSIX fake ssh', timeout: 120000 }, async () => {
  const m = savedMachine();
  // An id that machine does not hold: an error naming it, and no confirm list, dialog or file.
  {
    const out = path.join(home, 'never.json');
    const { vscode, calls } = mockVscode({ pick: saveRow, saveTo: out });
    const x = load(EXPORT, sandbox(vscode, { runOak: realOak(m.env, []), currentSession: () => 'no-such-session', currentMachine: () => 'build-box', workspaceRoot: () => ws }));
    await x.exportTrace();
    assert.equal(calls.errors.length, 1);
    assert.match(calls.errors[0], /could not build the session trace on build-box — .*no session no-such-session/);
    assert.equal(calls.picks.length + calls.saveDialogs.length, 0);
    assert.ok(!fs.existsSync(out));
    await x.exportSummary();
    assert.match(calls.errors[1], /no review summary from build-box — .*no session no-such-session/);
    assert.equal(calls.opened.length, 0, 'no empty summary opens');
  }
  // Cancel on the preview: no dialog, no second run.
  {
    const log = [];
    const { vscode, calls } = mockVscode({ pick: cancelRow, saveTo: path.join(home, 'cancelled.json') });
    const x = load(EXPORT, sandbox(vscode, { runOak: realOak(m.env, log), currentSession: () => 'remote-trace', currentMachine: () => 'build-box', workspaceRoot: () => ws }));
    await x.exportTrace();
    assert.equal(calls.picks.length, 1);
    assert.equal(calls.saveDialogs.length, 0);
    assert.equal(log.length, 1, 'only the preview ran');
    assert.ok(!fs.existsSync(path.join(home, 'cancelled.json')));
  }
  // Cancel on the progress notification: the run stops, nothing is said to have failed, nothing more is asked.
  {
    const { vscode, calls } = mockVscode({ pick: saveRow, saveTo: path.join(home, 'stopped.json') });
    const runOak = (_args, opts) => { opts.cancel.cancel(); return Promise.resolve({ code: null, stdout: '', stderr: 'killed' }); };
    const x = load(EXPORT, sandbox(vscode, { runOak, currentSession: () => 'remote-trace', currentMachine: () => 'build-box', workspaceRoot: () => ws }));
    await x.exportTrace();
    assert.deepEqual(calls.errors, []);
    assert.equal(calls.picks.length + calls.saveDialogs.length, 0);
  }
});

test('VS Code export: this machine\'s session is built and written by the CLI, never in the extension host, and previewed as the CLI previews it', { timeout: 120000 }, async () => {
  localSession('local-flagged', `token = "${'ghp_' + 'q'.repeat(36)}"\n`);
  const out = path.join(home, 'saved-local.json');
  const log = [];
  const { vscode, calls } = mockVscode({ pick: saveRow, saveTo: out });
  // A build in the extension host holds up every extension until it ends (seconds, for a large session).
  const builtHere = [];
  const watched = { ...core };
  for (const f of ['buildSessionTrace', 'tracePreview', 'traceJsonChunks']) watched[f] = (...a) => { builtHere.push(f); return core[f](...a); };
  const x = load(EXPORT, sandbox(vscode, { core: watched, runOak: realOak(process.env, log), currentSession: () => 'local-flagged', currentMachine: () => undefined, workspaceRoot: () => ws }));
  await x.exportTrace();
  assert.deepEqual(calls.errors, []);
  assert.deepEqual(builtHere, [], 'nothing of the trace is built in the extension host');
  const partial = log[1]?.args[2];
  assert.deepEqual(JSON.parse(JSON.stringify(log)), [
    { args: ['export', '--preview', '--json', '--session', 'local-flagged'], timeoutMs: 615000, cancellable: true },
    { args: ['export', '--out', partial, '--session', 'local-flagged'], timeoutMs: 615000, cancellable: true },
  ], 'the CLI previews it, then writes it');
  assert.ok(path.dirname(partial) === home && /^\.saved-local\.json\.oak-\d+-[0-9a-f]{8}\.partial$/.test(path.basename(partial)), `written beside the file, then renamed over it: ${partial}`);
  assert.ok(calls.progress.length === 2 && calls.progress.every((p) => p.cancellable), 'each wait shows progress with a Cancel');
  const cliPreview = JSON.parse(cp.execFileSync(process.execPath, [cli, 'export', '--preview', '--json', '--session', 'local-flagged'], { cwd: ws, encoding: 'utf8' }));
  const shown = calls.picks[0].items;
  for (const [k, v] of Object.entries(cliPreview.counts))
    assert.equal(shown.find((i) => i.label === k)?.description, v === null ? 'unavailable' : String(v), `${k} as the CLI counts it`);
  const flags = shown.filter((i) => /^\$\(warning\)/.test(i.label)).map((i) => `${i.label.slice(11)} ${i.description} ${i.detail}`);
  assert.deepEqual(flags, cliPreview.secrets.map((f) => `${f.kind} ${f.section}${f.index === null ? '' : `[${f.index}]`}.${f.field} masked: ${f.preview}`));
  assert.ok(flags.length >= 1, 'control: the fixture holds a flagged token');
  const saved = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(saved.format, 'oak-trace');
  assert.equal(saved.edits.length, 1);
  assert.deepEqual(saved.secrets, JSON.parse(JSON.stringify(cliPreview.secrets)), 'the saved trace is the previewed one');
  assert.ok(!fs.readdirSync(home).some((f) => f.includes('.partial')), 'no partial file is left');

  // No flags: still the one confirm step, and it says nothing of secrets.
  localSession('local-plain', 'b\n');
  const { vscode: v2, calls: c2 } = mockVscode({ pick: saveRow, saveTo: path.join(home, 'plain.json') });
  const y = load(EXPORT, sandbox(v2, { runOak: realOak(process.env, []), currentSession: () => 'local-plain', currentMachine: () => undefined, workspaceRoot: () => ws }));
  await y.exportTrace();
  assert.equal(c2.picks.length, 1);
  assert.doesNotMatch(c2.picks[0].title, /secret/);
  assert.ok(!c2.picks[0].items.some((i) => /warning/.test(i.label)));
  assert.equal(c2.saveDialogs.length, 1);
  assert.ok(fs.existsSync(path.join(home, 'plain.json')));
});

test('VS Code export: a save of this machine\'s session that is cancelled or fails keeps the file it would have replaced', { timeout: 60000 }, async () => {
  localSession('local-stopped', 'b\n');
  const run = realOak(process.env, []);
  for (const [name, save, said] of [
    ['cancelled', (args, opts) => { fs.writeFileSync(args[2], '{"format": "oak-tr'); opts.cancel.cancel(); return Promise.resolve({ code: null, stdout: '', stderr: 'killed' }); },
      { infos: /stopped — no trace was saved to .*kept-cancelled\.json/ }],
    ['failed', (args) => { fs.writeFileSync(args[2], '{"format": "oak-tr'); return Promise.resolve({ code: 1, stdout: '', stderr: 'oak: ENOSPC: no space left on device, write' }); },
      { errors: /the session trace was not saved to .*kept-failed\.json — ENOSPC: no space left on device/ }],
  ]) {
    const out = path.join(home, `kept-${name}.json`);
    fs.writeFileSync(out, 'an earlier trace');
    const { vscode, calls } = mockVscode({ pick: saveRow, saveTo: out });
    const runOak = (args, opts) => (args.includes('--out') ? save(args, opts) : run(args, opts));
    const x = load(EXPORT, sandbox(vscode, { runOak, currentSession: () => 'local-stopped', currentMachine: () => undefined, workspaceRoot: () => ws }));
    await x.exportTrace();
    assert.equal(fs.readFileSync(out, 'utf8'), 'an earlier trace', `${name}: the file is as it was`);
    assert.deepEqual(fs.readdirSync(home).filter((f) => f.includes('.partial')), [], `${name}: no partial file is left`);
    assert.match(calls.infos.join('\n'), said.infos ?? /^$/, name);
    assert.match(calls.errors.join('\n'), said.errors ?? /^$/, name);
  }
});

/** A trace someone sent: synthetic, with a fake key, escape sequences, and markup where text belongs. */
function sharedTrace(file) {
  const doc = {
    format: 'oak-trace', formatVersion: 1, exportedAt: '2026-02-01T00:00:00.000Z', tool: 'oak 0.0.0-test', session: 'shared-session-0001',
    title: `Shared ${ESC}[31mred${ESC}[0m <b>title</b>`, root: '/work/project', summary: null,
    edits: [{ id: 1, ts: 1769904001000, tool: 'Edit', file: '/work/project/<img src=x onerror=alert(1)>.txt', beforeBlob: 'a'.repeat(64), afterBlob: 'b'.repeat(64),
      status: 'pending', added: 1, removed: 1, diff: `--- a\n+++ b\n@@ -1 +1 @@\n-old\n+${ESC}]8;;https://example.invalid${ESC}\\link${ESC}]8;;${ESC}\\ ${KEY}\n` }],
    skips: [], prompts: [{ id: 'p1', index: 1, ts: 1769904000000, text: `run <script>alert(1)</script> ${ESC}[2J now`, title: 'run' }],
    actions: [{ ts: 1769904000500, tool: 'Bash', category: 'exec', target: 'echo hi', cmd: `echo ${ESC}[31mhi`, ok: true, isError: false }],
    tasks: null, subagents: null, egress: null, outsideWrites: null, observations: null, usage: null, errors: [],
    secrets: [{ kind: 'aws-access-key', section: 'edits', index: 0, field: 'diff', preview: 'AKI…' }],
  };
  fs.writeFileSync(file, JSON.stringify(doc, null, 2));
}

test('VS Code Open Trace File: a read-only page of plain text, labelled as read from a file, with each edit\'s diff on a click', { timeout: 60000 }, async () => {
  const file = path.join(home, 'shared.json');
  sharedTrace(file);
  const log = [];
  const { vscode, calls } = mockVscode({ open: file });
  const x = load(OPEN, sandbox(vscode, { runOak: realOak(process.env, log) }));
  await x.openTraceFile(); // from the palette: the open dialog picks it
  assert.equal(calls.openDialogs.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(log.map((l) => l.args))), [['open', '--json', '--', file]], 'the CLI reads it; nothing here parses it');
  assert.deepEqual(calls.errors, []);
  assert.equal(calls.panels.length, 1);
  const panel = calls.panels[0];
  assert.equal(panel.options.enableCommandUris, false);
  assert.deepEqual(JSON.parse(JSON.stringify(panel.options.localResourceRoots)), [], 'it loads nothing from disk');
  const html = panel.webview.html;
  assert.match(html, /Read from a file: /);
  assert.ok(html.includes(file), 'it names the file it read');
  assert.match(html, /2026-02-01T00:00:00\.000Z by oak 0\.0\.0-test/, 'exported at and by');
  assert.match(html, /Likely secrets \(1\)[\s\S]*aws-access-key[\s\S]*edits\[0\]\.diff[\s\S]*AKI…/, 'the flag: kind, where, masked');
  assert.match(html, /Prompts \(1\)[\s\S]*Actions \(1\)/);
  assert.ok(!html.includes(ESC), 'no escape sequence reaches the page');
  for (const raw of ['<img', '<script>alert', '<b>title', 'onerror=alert(1)>']) assert.ok(!html.includes(raw), `${raw} is text, not markup`);
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;') && html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'and reads as the text it is');
  assert.ok(!/<a\b|href=|src=["']/.test(html.replace(/src=x/g, '')), 'no link and nothing loaded from its content');
  assert.match(html, /default-src 'none'; style-src 'nonce-(\w+)'; script-src 'nonce-\1';/);
  assert.equal((html.match(/data-edit="/g) || []).length, 1);
  assert.match(html, /data-edit="1">#1 modify \+1 −1</);
  assert.doesNotMatch(html, /\b(Keep|Undo|Redo|Send|Comment)\b/, 'no decision on it');

  // A click on the edit opens its diff, read-only, from memory.
  panel.recv({ type: 'diff', n: 1 });
  await new Promise((r) => setImmediate(r));
  const uri = calls.opened.at(-1);
  assert.equal(uri.scheme, 'oak-trace-file');
  assert.equal(uri.path, '/1/edit-1.diff');
  const diff = x.traceFileDiffs.get(uri.path);
  assert.ok(diff.includes(KEY) && diff.includes('link'), 'the diff as exported');
  assert.ok(!diff.includes(ESC), '…with its escape sequences stripped by the CLI');
  // Anything else is ignored: no such edit, a number that is not one.
  const before = calls.opened.length;
  for (const n of [2, '1', 1.5, null]) panel.recv({ type: 'diff', n });
  panel.recv({ type: 'open', n: 1 });
  await new Promise((r) => setImmediate(r));
  assert.equal(calls.opened.length, before);
  panel.dispose();
  assert.equal(x.traceFileDiffs.size, 0, 'closing the page drops its diffs');
});

test('VS Code Open Trace File: a refused file shows the CLI\'s own reason, and no page', { timeout: 60000 }, async () => {
  const cases = [
    ['other-format.json', JSON.stringify({ format: 'oak-trace', formatVersion: 2 }), /unsupported trace format \(expected oak-trace version 1\)/],
    ['broken.json', '{"format": "oak-trace", ', /invalid JSON in trace file/],
    ['missing.json', null, /ENOENT|no such file/],
  ];
  for (const [name, body, why] of cases) {
    const file = path.join(home, name);
    if (body !== null) fs.writeFileSync(file, body);
    const { vscode, calls } = mockVscode();
    const x = load(OPEN, sandbox(vscode, { runOak: realOak(process.env, []) }));
    await x.openTraceFile({ fsPath: file, scheme: 'file', path: file });
    assert.equal(calls.panels.length, 0, `${name}: no page`);
    assert.equal(calls.errors.length, 1);
    assert.match(calls.errors[0], new RegExp(`could not open ${name} — `));
    assert.match(calls.errors[0], why);
    assert.doesNotMatch(calls.errors[0], /^OAK: .*oak: /, 'the reason without the CLI’s own prefix');
  }
  // The dialog dismissed: nothing runs.
  const { vscode, calls } = mockVscode();
  const log = [];
  const x = load(OPEN, sandbox(vscode, { runOak: realOak(process.env, log) }));
  await x.openTraceFile();
  assert.equal(log.length + calls.errors.length + calls.panels.length, 0);
});

test('Show Tracelet renders all five sections in order, with omissions and escaped text', () => {
  const { traceletBody } = load(['escHtml', 'traceletBody'], { core });
  const list = (...entries) => ({ total: entries.length + 3, truncated: 3, entries });
  const html = traceletBody({ session: 'synthetic', sections: {
    activity: list({ ts: 1, label: 'Prompt', promptText: '<script>ask</script>' }, { ts: 2, label: 'Reply', reasoning: 'answer' },
      { ts: 2, label: 'Bash', target: 'make all --jobs…', cmd: 'make all --jobs 8 && make test' }),
    edits: list({ ts: 3, id: 7, file: 'a.ts', tool: 'Edit', status: 'pending' }),
    logs: { ...list({ ts: 4, source: 'attention.json', kind: 'waiting', text: 'needs input' }), note: 'partial log' },
    versions: list({ ts: 5, file: 'b.ts', hash: 'abc123', size: null, edit: 7 }),
    sync: { copy: null, generation: 'gen-one', generationMarked: true, lastSyncMs: null },
  } });
  assert.deepEqual([...html.matchAll(/<h2>([^<]+)/g)].map(m => m[1]), ['Activity', 'Edits', 'Logs', 'File versions', 'Sync']);
  assert.equal(html.match(/3 older entries/g).length, 4);
  assert.match(html, /&lt;script&gt;ask&lt;\/script&gt;.*answer/s);
  assert.match(html, /Bash make all --jobs 8 &amp;&amp; make test/, 'a command whole, not the Feed\'s cut head');
  assert.match(html, /Edits.*#7.*Edit.*pending.*a\.ts/s);
  assert.match(html, /Logs.*partial log.*attention.json.*waiting.*needs input/s);
  assert.match(html, /File versions.*b\.ts.*abc123.*missing/s);
  assert.match(html, /Sync.*gen-one.*never/s);
});

test('Show Tracelet follows a fetched copy through refresh, folder, live trace and export', async () => {
  const id = 'synthetic-fetched', machine = 'abcdefabcdef';
  localSession(id, 'copy text');
  const dir = path.join(core.rootDir(), 'sync', 'replicas', machine, id);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.renameSync(core.storeDir(id), dir);
  const { vscode, calls } = mockVscode();
  const log = [], opened = [], updates = [];
  vscode.env = { openExternal: async uri => opened.push(uri.fsPath) };
  let tick;
  const x = load([...new Set([...OPEN, ...EXPORT, 'showTracelet', 'traceletBody', 'TRACELET_SCRIPT', 'revealStoreFolder'])],
    sandbox(vscode, { runOak: realOak(process.env, log), workspaceRoot: () => ws, currentSession: () => 'other',
      currentMachine: () => 'elsewhere', setTimeout(f, ms) { assert.ok(ms >= 3000); tick = f; return 1; }, clearTimeout() { tick = null; } }));
  x.showTracelet(id);
  const panel = calls.panels[0];
  panel.webview.postMessage = async m => updates.push(m);
  const main = {}, buttons = {}, messages = [];
  let render;
  vm.runInNewContext(x.TRACELET_SCRIPT, {
    acquireVsCodeApi: () => ({ postMessage: m => messages.push(m.type) }),
    document: { getElementById: id => buttons[id] = {}, querySelector: () => main },
    window: { addEventListener: (_, handler) => { render = handler; } },
  });
  assert.deepEqual(messages, ['ready']);
  await panel.recv({ type: messages.shift() });
  assert.deepEqual([...log[0].args], ['tracelet', '--session', id, '--json']);
  render({ data: updates[0] });
  assert.match(main.innerHTML, /Fetched copy from abcdefabcdef/);
  assert.match(updates[0].html, /synthetic-fetched.txt/);
  fs.writeFileSync(path.join(dir, 'capture-events.jsonl'), JSON.stringify({ ts: 10, kind: 'refresh-test' }) + '\n');
  await tick();
  assert.match(updates.at(-1).html, /refresh-test/);
  for (const type of ['folder', 'trace', 'export']) {
    assert.ok(panel.webview.html.includes('id="' + type + '"'));
    buttons[type].onclick();
    assert.equal(messages.shift(), type);
    await panel.recv({ type, id: 'other', dir: ws });
  }
  assert.deepEqual(opened, [dir]);
  assert.match(calls.panels[1].webview.html, /synthetic-fetched.txt/);
  assert.doesNotMatch(calls.panels[1].webview.html, /Read from a file/);
  assert.match(calls.picks[0].title, /abcdefabcdef/);
  assert.equal(fs.existsSync(core.storeDir(id)), false);
  panel.dispose();
  assert.equal(tick, null);
});
