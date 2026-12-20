// Loaded in place of node:sqlite (OAK_INDEX_TEST_MODULE) by an `oak __index-build` under test: Node's own, whose opens
// of an index file are logged to INDEX_GATE_LOG (`open <pid> <n>`, then `close <pid> <n>`), n counting this process's
// opens from 1. A build opens the index once a pass (core buildIndex), so n is the pass. With INDEX_GATE_DIR, open n
// waits until `go.<n>` exists there: a test holds a build inside the pass it chooses, the build lock held.
const sqlite = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');

const NAME = /index-v\d+-[0-9a-f]{16}\.sqlite$/;
const pause = new Int32Array(new SharedArrayBuffer(4));
const log = (line) => fs.appendFileSync(process.env.INDEX_GATE_LOG, `${line}\n`);
let opens = 0;

class DatabaseSync extends sqlite.DatabaseSync {
  constructor(file, options) {
    const pass = NAME.test(String(file)) && !options?.readOnly ? ++opens : 0;
    if (pass) {
      log(`open ${process.pid} ${pass}`);
      const go = process.env.INDEX_GATE_DIR && path.join(process.env.INDEX_GATE_DIR, `go.${pass}`);
      while (go && !fs.existsSync(go)) Atomics.wait(pause, 0, 0, 20);
    }
    if (options === undefined) super(file); // node:sqlite refuses an undefined options argument
    else super(file, options);
    this.gatePass = pass;
  }

  close() {
    const r = super.close();
    if (this.gatePass) log(`close ${process.pid} ${this.gatePass}`);
    return r;
  }
}

module.exports = { ...sqlite, DatabaseSync };
