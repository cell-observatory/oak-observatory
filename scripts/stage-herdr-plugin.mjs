#!/usr/bin/env node
// Stage OAK's herdr plugin beside the CLI bundle (packages/cli/dist/herdr-plugin), for a published install to link.
//
// A running herdr reads a linked plugin's manifest live, so the folder is never removed and refilled: each file is
// copied beside its place and renamed over it, the manifest last (every script it names is already there), and only
// then are files the source no longer has removed. A reader sees the old plugin or the new one, never a missing or
// half-written manifest.
//
// Usage: node scripts/stage-herdr-plugin.mjs [source] [destination]   (defaults: from packages/cli)
import fs from 'node:fs';
import path from 'node:path';

const [source = '../herdr-plugin', dest = 'dist/herdr-plugin'] = process.argv.slice(2);
const MANIFEST = 'herdr-plugin.toml';
const names = fs.readdirSync(source).filter((n) => fs.statSync(path.join(source, n)).isFile());
if (!names.includes(MANIFEST)) throw new Error(`${source} has no ${MANIFEST}`);
fs.mkdirSync(dest, { recursive: true });
for (const name of [...names.filter((n) => n !== MANIFEST), MANIFEST]) {
  const tmp = path.join(dest, `.${name}.${process.pid}.tmp`);
  fs.copyFileSync(path.join(source, name), tmp);
  fs.chmodSync(tmp, fs.statSync(path.join(source, name)).mode & 0o777);
  fs.renameSync(tmp, path.join(dest, name));
}
for (const name of fs.readdirSync(dest)) if (!names.includes(name)) fs.rmSync(path.join(dest, name), { recursive: true, force: true });
