#!/usr/bin/env node
// Zips extension/ into dist/prong-<version>.zip for the Chrome Web Store / Edge Add-ons,
// or with --firefox dist/firefox/ (from build-firefox.mjs) into dist/prong-firefox-<version>.zip.
// Leaves out Chrome's own index cache (_metadata) and OS junk. Uses the system `zip`.

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const firefox = process.argv.includes('--firefox');
const source = firefox ? join(ROOT, 'dist', 'firefox') : join(ROOT, 'extension');
const { version } = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8'));
const name = `prong-${firefox ? 'firefox-' : ''}${version}.zip`;
const out = join(ROOT, 'dist', name);

mkdirSync(dirname(out), { recursive: true });
rmSync(out, { force: true });
execFileSync('zip', ['-r', '-X', '-q', out, '.', '-x', '_metadata/*', '-x', '*.DS_Store'], {
  cwd: source,
  stdio: 'inherit',
});
console.log(`dist/${name}`);
