#!/usr/bin/env node
// Bundle the CLI's entry points into packages/cli/dist: cli.js (every command), capture.js (the capture hooks),
// docs-open.js (`oak docs __open`) and tui.js (the terminal app). dist/index.js, the launcher, picks one of the first
// three per command (src/launch.ts).
//
// The terminal app is its own bundle so that a command that never draws it (the status line's `oak usage`, `oak
// sessions`, `oak query`, the listings) neither reads nor compiles it: it is about 1.9 MB of the 4.7 MB the CLI was. The
// CLI loads dist/tui.js where it requires `@oak-observatory/tui`, which is only ever inside the function that runs it. Its
// output filter's text measure (tui/dist/textwidth, functions of no state) stays in cli.js.
//
// dist/tui.js holds none of core. It is a function the CLI calls with the core modules it runs itself, so a process
// that runs the terminal app still has one core: one set of module-level caches, locks and settings. Each core module
// the terminal app imports must be in CORE; a build that finds another fails, rather than bundling a second copy.
//
// Usage: node ../../scripts/bundle-cli.mjs   (from packages/cli)
import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';

const CORE = ['@oak-observatory/core', '@oak-observatory/core/dist/graphemes', '@oak-observatory/core/dist/hidden'];
const common = { bundle: true, platform: 'node', format: 'cjs', external: ['node-pty'], banner: { js: '#!/usr/bin/env node' }, logLevel: 'warning' };
const list = (fn) => `{ ${CORE.map((name) => `${JSON.stringify(name)}: ${fn(name)}`).join(', ')} }`;

// In the CLI's bundles: `@oak-observatory/tui` is dist/tui.js, called with this bundle's own core modules.
const tuiBeside = {
  name: 'tui-beside',
  setup(build) {
    build.onResolve({ filter: /^@oak-observatory\/tui$/ }, () => ({ path: 'tui', namespace: 'oak-tui' }));
    build.onResolve({ filter: /^\.\/tui\.js$/, namespace: 'oak-tui' }, () => ({ path: './tui.js', external: true }));
    build.onLoad({ filter: /^tui$/, namespace: 'oak-tui' }, () => ({
      loader: 'js',
      resolveDir: path.resolve('src'),
      contents: `module.exports = require('./tui.js')(${list((name) => `require(${JSON.stringify(name)})`)});\n`,
    }));
  },
};

// In dist/tui.js: each core module is the one the CLI handed over.
const coreHanded = {
  name: 'core-handed',
  setup(build) {
    build.onResolve({ filter: /^@oak-observatory\/core(\/|$)/ }, (args) => CORE.includes(args.path)
      ? { path: args.path, namespace: 'oak-core' }
      : { errors: [{ text: `${args.importer} imports ${args.path}, which the CLI does not hand the terminal app: add it to CORE in scripts/bundle-cli.mjs` }] });
    build.onResolve({ filter: /^oak-core-handed$/ }, () => ({ path: 'handed', namespace: 'oak-handed' }));
    build.onLoad({ filter: /.*/, namespace: 'oak-handed' }, () => ({ loader: 'js', contents: 'module.exports = {};\n' }));
    build.onLoad({ filter: /.*/, namespace: 'oak-core' }, (args) => ({
      loader: 'js',
      contents: `const handed = require('oak-core-handed')[${JSON.stringify(args.path)}];\n` +
        `if (!handed) throw new Error('dist/tui.js runs inside the OAK CLI, which hands it ${args.path}');\n` +
        'module.exports = handed;\n',
    }));
  },
};

// Both builds are held in memory and written only once both succeed: a failure in one never leaves a new tui.js beside an
// old cli.js, or the reverse.
const results = await Promise.all([
  esbuild.build({ ...common, write: false, entryPoints: { cli: 'src/index.ts', capture: 'src/capture.ts', 'docs-open': 'src/docs-open-main.ts' }, outdir: 'dist', plugins: [tuiBeside] }),
  esbuild.build({
    ...common,
    write: false,
    stdin: {
      contents: `module.exports = (core) => {\n  Object.assign(require('oak-core-handed'), core);\n  return require('@oak-observatory/tui');\n};\n`,
      resolveDir: path.resolve('src'),
      sourcefile: 'tui-entry.js',
      loader: 'js',
    },
    outfile: 'dist/tui.js',
    plugins: [coreHanded],
  }),
]);
for (const { outputFiles } of results) {
  for (const file of outputFiles) {
    fs.mkdirSync(path.dirname(file.path), { recursive: true });
    fs.writeFileSync(file.path, file.contents);
  }
}
