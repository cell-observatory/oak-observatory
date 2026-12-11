/**
 * The entry of dist/docs-open.js: `oak docs __open` alone (launch.ts), without the full CLI or the terminal app. Flags
 * and failures read and print as the full CLI's do (index.ts `flagValue` and `fail`).
 */
import { openDocs } from './docs-open';
import { writeSync } from 'node:fs';

function flag(args: string[], name: string): string | undefined {
  const inline = args.find((a) => a.startsWith(name + '='));
  if (inline !== undefined) return inline.slice(name.length + 1);
  const i = args.indexOf(name);
  const v = i < 0 ? undefined : args[i + 1];
  return v !== undefined && !v.startsWith('--') ? v : undefined;
}

function fail(msg: string): never {
  writeSync(2, `oak: ${msg}\n`);
  process.exit(1);
}

// argv: node, dist/index.js, docs, __open, flags…
openDocs(process.argv.slice(4), { fail, flag }).then(
  () => process.exit(process.exitCode ?? 0),
  (e: Error) => fail(String(e?.message || e)),
);
