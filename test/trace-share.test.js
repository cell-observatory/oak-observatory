const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const core = require('../packages/core/dist');
const scanner = path.resolve(__dirname, '../packages/core/dist/secrets.js');
const cli = process.env.RV3_TEST_CLI || path.resolve(__dirname, '../packages/cli/dist/index.js');
const cap = 64 * 1024 * 1024;
const session = 'fixture-share';
const key = 'AKIA' + 'Z'.repeat(16);
const command = 'echo AWS_ACCESS_KEY_ID=' + key;
const timestamp = '2026-02-01T00:00:00.000Z';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-share-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const work = path.join(home, 'work');
  fs.mkdirSync(work);
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, 'claude'),
    CODEX_HOME: path.join(home, 'codex'), XDG_CONFIG_HOME: path.join(home, 'config'),
    XDG_CACHE_HOME: path.join(home, 'cache'), CLAUDE_OBSERVATORY_NO_UPDATE_CHECK: '1' };
  const project = path.join(env.CLAUDE_CONFIG_DIR, 'projects', work.replace(/[^a-zA-Z0-9]/g, '-'));
  function run(args, cwd = home, extraEnv = {}) {
    const stdout = path.join(home, 'stdout');
    const stderr = path.join(home, 'stderr');
    const out = fs.openSync(stdout, 'w');
    const err = fs.openSync(stderr, 'w');
    let result;
    try {
      result = spawnSync(process.execPath, [cli, ...args], { cwd, env: { ...env, ...extraEnv },
        stdio: ['ignore', out, err], timeout: 30000 });
    } finally {
      fs.closeSync(out);
      fs.closeSync(err);
    }
    assert.ifError(result.error);
    return { status: result.status, stdout: fs.readFileSync(stdout, 'utf8'), stderr: fs.readFileSync(stderr, 'utf8') };
  }
  function seed(count = 1, content = command + '\n') {
    const old = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = env.CLAUDE_CONFIG_DIR;
    try {
      const store = core.storeDir(session);
      fs.mkdirSync(path.join(store, 'blobs'), { recursive: true });
      const afterBlob = core.writeBlob(session, Buffer.from(content));
      for (let i = 0; i < count; i++) {
        core.appendLog(session, { ts: Date.parse(timestamp) + 1000, file: path.join(work, 'file' + i + '.txt'),
          tool: 'Write', status: 'pending', beforeBlob: null, afterBlob });
      }
    } finally {
      process.env.CLAUDE_CONFIG_DIR = old;
    }
  }
  function transcript() {
    const rows = [
      { type: 'user', message: { role: 'user', content: 'Fixture: ' + command } },
      { type: 'assistant', message: { role: 'assistant', content: [
        { type: 'tool_use', name: 'Bash', id: 'fixture-tool', input: { command } },
      ] } },
    ];
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(project, session + '.jsonl'),
      rows.map((r) => JSON.stringify({ timestamp, cwd: work, sessionId: session, ...r })).join('\n') + '\n');
  }
  return { home, work, run, seed, transcript, file: path.join(home, 'trace.json') };
}

function success(result) {
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test('export from another workspace finds the selected session transcript', (t) => {
  const b = fixture(t);
  b.seed();
  b.transcript();
  const args = ['export', '--session', session];
  const local = JSON.parse(success(b.run(args, b.work)));
  const elsewhere = JSON.parse(success(b.run(args)));
  assert.equal(local.prompts.length, 1);
  assert.equal(local.actions.length, 1);
  assert.deepEqual(elsewhere.prompts, local.prompts);
  assert.deepEqual(elsewhere.actions, local.actions);
  assert.equal(elsewhere.root, b.work);
  assert.deepEqual(elsewhere.errors, []);
});

test('trace reports a missing transcript', (t) => {
  const b = fixture(t);
  b.seed();
  const trace = JSON.parse(success(b.run(['export', '--session', session])));
  assert.equal(trace.edits.length, 1);
  assert.ok(trace.errors.includes('transcript unavailable'));
});

test('export preview masks flags, writes no file, and round-trips into the read-only view', (t) => {
  const b = fixture(t);
  b.seed();
  b.transcript();
  const args = ['export', '--session', session, '--out', b.file];
  const previewText = success(b.run([...args, '--preview', '--json']));
  assert.equal(fs.existsSync(b.file), false);
  assert.ok(!previewText.includes(key));
  assert.ok(!success(b.run([...args, '--preview'])).includes(key));
  const preview = JSON.parse(previewText);
  assert.deepEqual(preview.dropped, []);
  for (const [section, field] of [['edits', 'diff'], ['prompts', 'text'], ['actions', 'cmd'], ['actions', 'target']]) {
    assert.ok(preview.secrets.some((f) => f.kind === 'aws-access-key' && f.section === section &&
      f.index === 0 && f.field === field && f.preview === 'AKI…'), `${section}.${field}`);
  }
  const exported = b.run(args);
  success(exported);
  assert.match(exported.stderr, /likely secret: aws-access-key/);
  assert.ok(!exported.stderr.includes(key));
  const stdoutExport = b.run(['export', '--session', session, '--json']);
  assert.match(stdoutExport.stderr, /likely secret: aws-access-key/);
  assert.equal(JSON.parse(success(stdoutExport)).edits.length, 1);
  const body = fs.readFileSync(b.file, 'utf8');
  const trace = JSON.parse(body);
  assert.equal(body, JSON.stringify(trace, null, 2) + '\n');
  assert.equal(trace.format, 'oak-trace');
  assert.equal(trace.formatVersion, 1);
  assert.equal(preview.sizeBytes, Buffer.byteLength(body));
  assert.ok(trace.edits[0].diff.includes(key));
  assert.deepEqual(preview.secrets, trace.secrets);

  const noStore = path.join(b.home, 'recipient');
  const open = (more = []) => success(b.run(['open', b.file, ...more], b.home, { CLAUDE_CONFIG_DIR: noStore }));
  const view = JSON.parse(open(['--json']));
  assert.equal(fs.existsSync(noStore), false);
  assert.deepEqual(view.source, { kind: 'trace-file', path: b.file, exportedAt: trace.exportedAt,
    session: trace.session, title: trace.title, tool: trace.tool, root: trace.root });
  assert.deepEqual(view.summary, trace.summary);
  for (const section of ['edits', 'prompts', 'actions', 'subagents']) {
    assert.equal(view[section].length, preview.counts[section]);
  }
  assert.equal(view.edits[0].op, 'create');
  assert.deepEqual(view.files, [{ path: trace.edits[0].file, added: 1, removed: 0, edits: [trace.edits[0].id] }]);
  assert.deepEqual(view.secrets, preview.secrets);
  assert.match(open(), /Likely secret · aws-access-key/);
  assert.ok(open(['--edit', String(view.edits[0].n)]).includes(key));
  assert.match(open(['--prompts', '--actions']), /Prompts \(1\)[\s\S]+Actions \(1\)/);

  delete trace.format;
  delete trace.formatVersion;
  delete trace.secrets;
  fs.writeFileSync(b.file, JSON.stringify(trace));
  assert.deepEqual(JSON.parse(open(['--json'])).secrets, []);
});

test('open refuses bad formats, malformed JSON, and a file over the cap', (t) => {
  const b = fixture(t);
  for (const [body, warning] of [
    ['{', /invalid JSON/],
    ['{"format":"oak-trace","formatVersion":57}', /unsupported trace format/],
    ['{"edits":[]}', /invalid OAK trace shape/],
    ['{"format":"oak-trace","formatVersion":1,"edits":[null]}', /invalid OAK trace shape/],
  ]) {
    fs.writeFileSync(b.file, body);
    const r = b.run(['open', b.file]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, warning);
  }
  fs.truncateSync(b.file, cap + 1);
  const r = b.run(['open', b.file]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /64 MiB size limit/);
});

test('open strips escape sequences and controls in text and decoded JSON', (t) => {
  const b = fixture(t);
  b.seed();
  const trace = JSON.parse(success(b.run(['export', '--session', session])));
  trace.title = '\x1b[38:2:1:2:3mFixture\x1b[0m\x1b]52;c;synthetic\x07\x1b_ignore\x1b\\';
  trace.edits[0].file = 'safe\x1b[2J.txt';
  trace.edits[0].diff = 'line\x9b2J\x00\n+new\x1b[1m';
  trace.errors = ['\x1b]0;hidden\x1b\\visible'];
  fs.writeFileSync(b.file, JSON.stringify(trace));
  const open = (more = []) => success(b.run(['open', b.file, ...more]));
  assert.match(open(), /^Fixture\n/);
  assert.match(open(), /safe\.txt/);
  const diff = open(['--edit', String(trace.edits[0].id)]);
  assert.match(diff, /^line *\n\+new\n$/);
  const view = JSON.parse(open(['--json']));
  assert.equal(view.source.title, 'Fixture');
  assert.equal(view.files[0].path, 'safe.txt');
  assert.deepEqual(view.errors, ['visible']);
});

test('export enforces the serialized size cap with escaping and reports omitted diffs', (t) => {
  const b = fixture(t);
  // Plain diff bytes fit the old limit. JSON escapes each backslash into two bytes.
  b.seed(10, ('\\'.repeat(991) + '\n').repeat(3600));
  const args = ['export', '--session', session, '--out', b.file];
  success(b.run(args));
  const size = fs.statSync(b.file).size;
  assert.ok(size <= cap, `unexpected serialized size ${size}`);
  const trace = JSON.parse(fs.readFileSync(b.file, 'utf8'));
  assert.equal(trace.edits.length, 10);
  assert.equal(trace.edits.filter((e) => !e.diff).length, 1);
  assert.ok(trace.errors.includes('size limit: omitted 1 diff from edit #10 onward'));
  const preview = JSON.parse(success(b.run([...args, '--preview', '--json'])));
  assert.equal(preview.sizeBytes, size);
  assert.deepEqual(preview.dropped, trace.errors.filter((e) => e.startsWith('size limit:')));
});

test('scanner flags concrete credentials and filenames while skipping common placeholders', () => {
  const { scanTraceSecrets } = require(scanner);
  const inputs = [
    ['aws-access-key', key, 'AKIAshort'],
    ['private-key', '-----BEGIN OPENSSH PRIVATE KEY-----', '-----BEGIN PUBLIC KEY-----'],
    ['github-token', 'ghp_' + 'a'.repeat(36), 'ghp_short'],
    ['slack-token', 'xoxb-' + '9'.repeat(24), 'xoxb-doc'],
    ['npm-token', 'npm_' + 'a'.repeat(36), 'npm_install'],
    ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJmb28iOiJiYXIifQ.' + 'd'.repeat(36), 'eyJabc.xyz'],
    ['credential-assignment', 'export APP_API_KEY="r4nD0m Value"', 'api_key=${FROM_ENV} password=changeme TOKEN=""'],
    ['credential-file', 'cat ./private.pem', '.env.example id_rsa.pub certificate.pem.md'],
    ['credential-file', 'cat .env.production id_rsa', '.environment'],
  ];
  for (const [kind, hit, miss] of inputs) {
    const flags = scanTraceSecrets('tasks', [{ nested: { text: hit } }]);
    assert.deepEqual(flags.map(({ kind, field, index }) => [kind, field, index]), [[kind, 'nested.text', 0]]);
    assert.match(flags[0].preview, /^[\w.\-]{0,3}…$/);
    assert.ok(!JSON.stringify(flags).includes(hit));
    assert.deepEqual(scanTraceSecrets('title', miss), []);
  }
  const flags = scanTraceSecrets('observations', { nested: { [key]: 'entry' } });
  assert.equal(flags.length, 1);
  assert.ok(!JSON.stringify(flags).includes(key));
});

test('export drops a named section when non-diff content alone exceeds the cap', (t) => {
  const b = fixture(t);
  const observe = require('../packages/core/dist/observe');
  const original = observe.buildObservations;
  const oldConfig = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(b.home, 'claude');
  t.after(() => {
    observe.buildObservations = original;
    process.env.CLAUDE_CONFIG_DIR = oldConfig;
  });
  observe.buildObservations = () => ({ text: '\x01'.repeat(Math.ceil(cap / 6)) });
  const trace = core.buildSessionTrace(b.home, session);
  assert.equal(trace.observations, null);
  assert.ok(trace.errors.includes('size limit: dropped observations'));
  assert.ok(core.traceSizeBytes(trace) <= cap);
});
