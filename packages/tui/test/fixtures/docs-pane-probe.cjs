// The real standalone host and controllers, with only herdr, clipboard, terminal and time supplied here.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const repo = path.resolve(__dirname, '../../../..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oak-docs-host-'));
const real = require(path.join(repo, 'packages/core/dist'));
const view = require(path.join(repo, 'packages/tui/dist/docs-view'));
const controllers = require(path.join(repo, 'packages/tui/dist/docs-controller'));
const mode = process.argv[2];
// The update cases: the pane's CLI, its update check answered by hand, and a restart that is counted, not run.
const updating = mode.startsWith('probe-');
const cli = path.join(dir, 'cli-entry.js'); fs.writeFileSync(cli, '// first');
let probeDone, probes = 0, restarts = 0;
process.execve = () => { restarts++; throw new Error('synthetic execve'); };
const sessions = { A: 'alpha', B: 'beta', C: 'gamma' };
const terminals = { A: 'term-A', B: 'term-B', C: 'term-C' };
for (const name of ['alpha', 'beta', 'gamma']) fs.writeFileSync(path.join(dir, name + '.md'), '# Synthetic ' + name + '\nneedle λ\n');
let receive, pulse, docs, options, editing = false, neighbour = 'A', now = Date.now(), reads = 0, clipReads = 0;
let clipboard = 'needle', afterClose = false, hang = false, lastChild = null;
const targets = [], locks = [], counts = {}, held = new Map(), failing = new Set(), sessionless = new Set();
const flush = () => new Promise(resolve => setImmediate(resolve));
const info = pane => ({ pane_id: pane, tab_id: 'tab', terminal_id: terminals[pane] ?? 'term-docs',
  agent: 'claude', ...(sessionless.has(pane) ? {} : { agent_session: { kind: 'id', value: sessions[pane] ?? 'none' } }), cwd: dir });
const core = { ...real,
  readPrefs: () => ({}),
  herdrRequest: async (method, params) => {
    if (method === 'pane.layout') return { layout: { panes: [
      { pane_id: neighbour, rect: { x: 0, y: 0, width: 80, height: 24 } },
      { pane_id: 'docs', rect: { x: 80, y: 0, width: 80, height: 24 } },
    ], splits: [] } };
    assert.equal(method, 'pane.get');
    const pane = params.pane_id, n = counts[pane] = (counts[pane] ?? 0) + 1;
    if (failing.has(pane)) throw new Error('herdr did not answer in time');
    const answer = { pane: info(pane) };
    const gate = held.get(pane + ':' + n);
    if (gate) { gate.started = true; await gate.promise; }
    return answer;
  },
  herdrSubscribe: (_events, callback) => { receive = callback; return { close() { afterClose = true; } }; },
  writeDocsLock: (...args) => { locks.push(args[2]); real.writeDocsLock(...args); },
  listSessionDocs: session => { reads++; return { ok: true, title: session, agent: 'claude', cwd: dir,
    files: [{ file: path.join(dir, session + '.md'), ts: 1 }], sources: [] }; },
  listSessionTranscripts: () => ({ subagents: [], sideChats: [] }),
  sessionHere: () => true, sessionReplica: () => null, logPath: () => path.join(dir, 'missing-log'),
  readGitLocal: async () => ({ ok: false, reason: 'not-a-repo', error: '' }),
  spawnTool: () => {
    clipReads++;
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.killed = false; child.kill = () => { child.killed = true; };
    lastChild = child;
    // A clipboard tool that never answers, as a stalled provider does.
    if (!hang) setImmediate(() => { child.stdout.end(clipboard); child.emit('close', 0); });
    return child;
  },
};
const load = Module._load;
Module._load = function(name, ...rest) {
  if (name === '@oak-observatory/core') return core;
  if (name === './docs-controller') return { ...controllers, createDocsController(o) {
    options = o;
    // The file list comes from the pane's views worker; here it is the synthetic core's listing, answered at once.
    docs = controllers.createDocsController({ ...o, core, listingRead: async target => ({ session: target.session,
      listed: core.listSessionDocs(target.session), store: null, transcripts: core.listSessionTranscripts(target.session) }) });
    if (updating) docs.cliRun = (args, cap, done) => {
      assert.deepEqual(args, ['docs', '__pane', '--check']); probes++; probeDone = done;
      return { kill() { done({ code: null, stdout: '', stderr: 'synthetic timeout', truncated: false }); } };
    };
    const retarget = docs.retarget;
    docs.retarget = (...args) => { targets.push(args[0]); return retarget(...args); };
    Object.defineProperty(docs, 'editing', { get: () => editing });
    return docs;
  } };
  return load.call(this, name, ...rest);
};
Date.now = () => now;
const interval = global.setInterval;
global.setInterval = (fn, ms, ...args) => {
  if (ms === 400) { pulse = fn; return undefined; }
  return interval(fn, ms, ...args);
};
let written = '';
process.stdout.write = text => { written += text; return true; };
process.stdin.resume = () => {};
process.stdin.pause = () => {};
let exits = 0;
const exit = process.exit;
process.exit = code => { assert.equal(code, 0); exits++; };
// A restart moves into the CLI's folder, which is in `dir`: Windows does not remove a process's working folder.
const cleanup = () => { process.chdir(os.tmpdir()); fs.rmSync(dir, { recursive: true, force: true }); };
const hold = (pane, n) => {
  let release;
  const gate = { promise: new Promise(resolve => { release = resolve; }), release: () => release(), started: false };
  held.set(pane + ':' + n, gate);
  return gate;
};
const focus = async pane => { neighbour = pane; receive({ event: 'pane_focused', data: { pane_id: pane } }); await flush(); };
const tick = async ms => { now += ms; pulse(); await flush(); };
const key = async text => { process.stdin.emit('data', text); await flush(); };
const paste = text => key('\x1b[200~' + text + '\x1b[201~');
const title = () => docs.state.title.split(' · ')[1];
const clipboardReader = require(path.join(repo, 'packages/tui/dist/clipboard'));
const readClipboard = clipboardReader.readClipboard;
let sharedReads = 0;
clipboardReader.readClipboard = (...args) => { sharedReads++; return readClipboard(...args); };
(async () => {
  if (mode === 'restore-transcript') {
    // What a hidden pane or one an update restarted left: a subagent's transcript tab, active, kept by its title.
    const tabs = require(path.join(repo, 'packages/tui/dist/docs-pane')).savedTabsFile(path.join(dir, 'state'), 'alpha');
    fs.mkdirSync(path.dirname(tabs), { recursive: true });
    fs.writeFileSync(tabs, JSON.stringify({ tabs: [{ view: { kind: 'transcript', id: 'child-1', title: 'Synthetic child' }, scroll: 0 }], active: 1, byHand: [] }));
  }
  await require(path.join(repo, 'packages/tui/dist/docs-pane')).runDocsPane({ ...(updating ? { cli } : {}), env: {
    HOME: dir, HERDR_PANE_ID: 'docs', OAK_DOCS_AGENT: 'A', HERDR_PLUGIN_STATE_DIR: path.join(dir, 'state'),
  } });
  await flush();
  assert.equal(title(), 'alpha', 'the original session is shown');
  if (mode === 'reuse-focus' || mode === 'reuse-tick') {
    docs.show({ file: path.join(dir, 'alpha.md') });
    docs.handle({ t: 'key', key: 'f', ctrl: true });
    sessions.A = 'beta';
    if (mode === 'reuse-focus') await focus('A'); else await tick(2400);
    assert.equal(title(), 'beta', 'same pane follows its new session');
    assert.equal(docs.state.tabs.length, 1, 'the previous session tabs and find are reset');
    assert.equal(path.basename(docs.state.entries[0].file), 'beta.md');
    const before = targets.length;
    await tick(2400);
    assert.equal(targets.length, before, 'unchanged identity keeps the view');
    // A new terminal running the same session is a new owner too.
    docs.show({ file: path.join(dir, 'beta.md') });
    terminals.A = 'replacement-terminal';
    if (mode === 'reuse-focus') await focus('A'); else await tick(2400);
    assert.equal(docs.state.tabs.length, 1);
    assert.equal(locks.at(-1).agentTerminal, 'replacement-terminal');
  } else if (mode === 'reuse-transient') {
    docs.show({ file: path.join(dir, 'alpha.md') });
    const tabs = docs.state.tabs.length, before = targets.length, reads0 = counts.A;
    failing.add('A');
    await tick(2400);
    assert.ok(counts.A > reads0, 'control: the tick read the pane');
    assert.equal(targets.length, before, 'a failed read does not retarget');
    assert.equal(docs.state.tabs.length, tabs, 'a failed read keeps the open tabs');
    failing.delete('A'); sessionless.add('A');
    const reads1 = counts.A;
    await tick(2400);
    assert.ok(counts.A > reads1, 'control: the tick read the pane again');
    assert.equal(targets.length, before, 'a read that finds no session in the same terminal does not retarget');
    assert.equal(title(), 'alpha');
    sessionless.delete('A'); sessions.A = 'beta';
    await tick(2400);
    assert.equal(title(), 'beta', 'control: a real new session still retargets');
  } else if (mode === 'reuse-editing') {
    editing = true; sessions.A = 'beta';
    await focus('A'); await tick(2400);
    assert.equal(title(), 'alpha', 'editing defers a same-pane refresh');
    editing = false; options.editorDone(); await flush();
    assert.equal(title(), 'beta', 'editor exit checks the same pane again');
    const gate = hold('A', counts.A + 1);
    sessions.A = 'gamma'; await focus('A');
    assert.ok(gate.started);
    editing = true; gate.release(); await flush();
    assert.equal(title(), 'beta', 'an editor started during describe also defers it');
    editing = false; options.editorDone(); await flush();
    assert.equal(title(), 'gamma');
  } else if (mode === 'retarget-order' || mode === 'retarget-aba' || mode === 'retarget-close') {
    const gate = hold('B', 2); // focus facts read B first; the host's describe is the second read.
    await focus('B'); assert.ok(gate.started, 'the host is waiting for B metadata');
    if (mode === 'retarget-close') {
      const file = real.docsLockFile(path.join(dir, 'state'), 'tab').replace(/\.lock$/, '.request');
      fs.writeFileSync(file, JSON.stringify({ kind: 'yield', terminal: 'term-docs', agent: 'A' }));
      await tick(400); assert.equal(exits, 1); assert.ok(afterClose);
    } else {
      await focus('C'); assert.equal(title(), 'gamma', 'the newer target finishes first');
      if (mode === 'retarget-aba') {
        sessions.B = 'gamma'; await focus('B');
        assert.equal(targets.at(-1).pane, 'B');
        assert.equal(title(), 'gamma', 'B now has another session');
      }
    }
    const before = [targets.length, locks.length, reads];
    gate.release(); await flush();
    assert.deepEqual([targets.length, locks.length, reads], before, 'late metadata changes neither Docs nor the lock');
    assert.equal(title(), mode === 'retarget-close' ? 'alpha' : 'gamma');
  } else if (mode === 'bounded-refresh') {
    const initial = counts.A;
    await tick(400); await tick(400); await tick(400); await tick(400);
    assert.equal(counts.A, initial, 'no read before the bounded poll');
    const gate = hold('A', counts.A + 1);
    await tick(400); assert.ok(gate.started);
    for (let i = 0; i < 20; i++) await tick(400);
    assert.equal(counts.A, initial + 1, 'only one periodic lookup is in flight');
    sessions.A = 'beta'; await focus('A'); assert.equal(title(), 'beta');
    const afterFocus = counts.A;
    await tick(2400);
    assert.equal(counts.A, afterFocus, 'a newer focus reply does not let a second poll overlap the older pending poll');
    gate.release(); await flush(); assert.equal(title(), 'beta', 'the old poll cannot restore alpha');
    await tick(2400); assert.equal(counts.A, afterFocus + 1, 'polling resumes after all outstanding metadata replies');
  } else if (mode === 'paste') {
    await paste('alpha'); assert.equal(docs.state.filter, 'alpha');
    assert.ok(written.includes('\x1b[?2004h'), 'the host enables bracketed paste');
    await key('\x1b'); await new Promise(resolve => setTimeout(resolve, 70));
    docs.show({ file: path.join(dir, 'alpha.md') });
    await key('\x06'); await paste('needle');
    assert.equal(view.activeDocsTab(docs.state).search.query, 'needle');
    clipboard = ' λ'; await key('\x16'); await flush();
    assert.equal(view.activeDocsTab(docs.state).search.query, 'needle λ');
    docs.state = { ...docs.state, save: { file: '', lines: [], scroll: 0, overwrites: false } };
    await paste('saved'); clipboard = '.json'; await key('\x16'); await flush();
    assert.equal(docs.state.save.file, 'saved.json');
    docs.state = { ...docs.state, save: null };
    docs.handle({ t: 'key', key: 'escape', ctrl: false, alt: false });
    const before = JSON.stringify(docs.state), asked = clipReads;
    await paste('>exT\x03\r'); await key('\x16');
    assert.equal(JSON.stringify(docs.state), before, 'paste runs no document commands');
    assert.equal(clipReads, asked, 'no clipboard read without a text field');
    docs.state = { ...docs.state, active: 0 };
    clipboard = 'beta'; await key('\x16'); await flush();
    assert.equal(docs.state.filter, 'beta');
  } else if (mode === 'paste-cap') {
    // As the Observatory does: the first 512 KB, and said.
    docs.state = { ...docs.state, active: 0 };
    clipboard = 'x'.repeat(600 * 1024); await key('\x16'); await flush();
    assert.equal(docs.state.filter.length, 512 * 1024);
    assert.match(docs.state.message, /Pasted the first 512 KB; the clipboard held more/);
    // In bytes: 307,200 CJK characters are 921,600 bytes of UTF-8, fewer than 512 Ki UTF-16 units.
    docs.state = { ...docs.state, filter: '', message: '' };
    clipboard = '漢'.repeat(300 * 1024); await key('\x16'); await flush();
    assert.equal(Buffer.byteLength(docs.state.filter), Math.floor(512 * 1024 / 3) * 3, 'the first 512 KB of UTF-8');
    assert.match(docs.state.message, /Pasted the first 512 KB; the clipboard held more/);
  } else if (mode === 'paste-end') {
    docs.state = { ...docs.state, active: 0 };
    hang = true; await key('\x16');
    assert.ok(lastChild && !lastChild.killed, 'control: the clipboard read is under way');
    await key('\x03');
    assert.ok(exits >= 1, 'control: the pane ended');
    assert.equal(lastChild.killed, true, 'a pane that ends stops its clipboard read');
  } else if (mode === 'restore-transcript') {
    // The pane reopens the tab before the session's transcripts are listed: by the title it was saved with.
    const tab = docs.state.tabs[docs.state.active];
    assert.equal(tab?.view.kind, 'transcript', `the saved transcript tab is back and active: ${JSON.stringify(docs.state.tabs.map(t => t.view))}`);
    assert.equal(tab.view.id, 'child-1');
    assert.equal(tab.view.title, 'Synthetic child');
  } else if (mode === 'probe-idle' || mode === 'probe-paste' || mode === 'probe-editor') {
    // OAK is updated; the pane checks the new version, and something begins before the check answers.
    docs.state = { ...docs.state, active: 0 };
    fs.writeFileSync(cli, '// the second version, of another length');
    await tick(2400); await tick(2400);
    assert.equal(probes, 1, 'control: the new version is being checked');
    if (mode === 'probe-paste') { hang = true; await key('\x16'); assert.ok(lastChild && !lastChild.killed, 'control: the clipboard read is under way'); }
    if (mode === 'probe-editor') editing = true;
    probeDone({ code: 0, stdout: '', stderr: '', truncated: false });
    await flush();
    if (mode === 'probe-idle') assert.equal(restarts, 1, 'control: an idle pane starts the new version');
    else {
      assert.equal(restarts, 0, 'what began during the check holds the restart off');
      if (mode === 'probe-paste') {
        assert.equal(lastChild.killed, false, 'the clipboard read goes on');
        lastChild.stdout.end('needle'); lastChild.emit('close', 0); await flush();
        assert.equal(docs.state.filter, 'needle', 'and its paste lands');
      } else editing = false;
      // Once idle, a later tick checks again and starts the new version.
      await tick(2400); await tick(2400);
      assert.equal(probes, 2, 'checked again once idle');
      probeDone({ code: 0, stdout: '', stderr: '', truncated: false });
      await flush();
      assert.equal(restarts, 1, 'then restarts');
    }
  } else assert.fail('unknown probe ' + mode);
  if (['paste', 'paste-cap', 'paste-end', 'probe-paste'].includes(mode)) assert.ok(sharedReads > 0, 'Docs uses the shared clipboard reader');
  docs.close();
  fs.writeSync(2, `PASS: ${mode}\n`);
  cleanup();
  exit(0);
})().catch(error => { fs.writeSync(2, String(error.stack) + '\n'); cleanup(); exit(1); });
