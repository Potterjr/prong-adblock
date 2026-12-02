#!/usr/bin/env node
// Bumps the version in extension/manifest.json and package.json together.
// Usage: node scripts/bump-version.mjs [patch|minor|major]   (default: patch)

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const FILES = [join(ROOT, 'extension', 'manifest.json'), join(ROOT, 'package.json')];
const part = process.argv[2] ?? 'patch';
if (!['patch', 'minor', 'major'].includes(part)) {
  console.error('usage: bump-version.mjs [patch|minor|major]');
  process.exit(1);
}

const manifest = JSON.parse(readFileSync(FILES[0], 'utf8'));
let [major, minor, patch] = manifest.version.split('.').map(Number);
if (part === 'major') [major, minor, patch] = [major + 1, 0, 0];
else if (part === 'minor') [minor, patch] = [minor + 1, 0];
else patch += 1;
const version = `${major}.${minor}.${patch}`;

for (const file of FILES) {
  const json = JSON.parse(readFileSync(file, 'utf8'));
  json.version = version;
  writeFileSync(file, `${JSON.stringify(json, null, 2)}\n`);
}
console.log(version);
