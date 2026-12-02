#!/usr/bin/env node
// Opens Chrome for Testing (installed by `npx playwright install chromium`) with the
// unpacked extension loaded, in its own profile (.browser-profile/), for manual testing.
// Branded Chrome 137+ ignores --load-extension, so this is the scripted way to try a build.
//
// Relaunching with --load-extension does NOT refresh an extension service worker that is
// already registered in the profile: Chrome keeps running the cached old background.js
// next to the new manifest and pages. So when the extension's files changed since the
// last launch, this script closes a running test browser, clears the profile's
// service-worker cache, and starts it again.
//
// Usage: npm run try [-- <url> ...]

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const EXT = realpathSync(join(ROOT, 'extension'));
const PROFILE = join(ROOT, '.browser-profile');
const BUILD_STAMP = join(PROFILE, 'prong-build.txt');
const DEFAULT_URLS = [
  'https://www.sanook.com/', // Thai news site with ads
  'https://d3ward.github.io/toolz/adblock.html', // ad-blocker coverage test
];

/** Chromium's id for an unpacked extension: SHA-256 of its path, 32 hex digits mapped 0-f → a-p. */
function unpackedExtensionId(path) {
  const hex = createHash('sha256').update(path).digest('hex').slice(0, 32);
  return hex.replace(/./g, (c) => String.fromCharCode(97 + parseInt(c, 16)));
}

/** Changes whenever any extension file is added, removed or modified. */
function buildFingerprint(dir = EXT) {
  const hash = createHash('sha256');
  const walk = (current) => {
    for (const name of readdirSync(current).sort()) {
      if (name === '_metadata' || name === '.DS_Store') continue; // Chrome's own cache
      const path = join(current, name);
      const stat = statSync(path);
      if (stat.isDirectory()) walk(path);
      else hash.update(`${relative(dir, path)}\0${stat.size}\0${stat.mtimeMs}\n`);
    }
  };
  walk(dir);
  return hash.digest('hex');
}

/** PID of a browser currently using the profile, from Chrome's "<host>-<pid>" SingletonLock. */
function runningBrowserPid() {
  try {
    const pid = Number(readlinkSync(join(PROFILE, 'SingletonLock')).split('-').pop());
    process.kill(pid, 0); // throws if no such process
    return pid;
  } catch {
    return null;
  }
}

async function quit(pid) {
  process.kill(pid, 'SIGTERM'); // a normal quit: Chrome saves the profile first
  for (const end = Date.now() + 15_000; Date.now() < end; ) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`the test browser (pid ${pid}) did not quit; close it and run again`);
}

const fingerprint = buildFingerprint();
const stale = !existsSync(BUILD_STAMP) || readFileSync(BUILD_STAMP, 'utf8') !== fingerprint;

if (stale) {
  const pid = runningBrowserPid();
  if (pid) {
    console.log('Extension changed: closing the running test browser…');
    await quit(pid);
  }
  rmSync(join(PROFILE, 'Default', 'Service Worker'), { recursive: true, force: true });
}

// On first run, pin the toolbar icon (Chromium otherwise tucks it into the puzzle menu).
const prefs = join(PROFILE, 'Default', 'Preferences');
if (!existsSync(prefs)) {
  mkdirSync(dirname(prefs), { recursive: true });
  writeFileSync(prefs, JSON.stringify({ extensions: { pinned_extensions: [unpackedExtensionId(EXT)] } }));
}
writeFileSync(BUILD_STAMP, fingerprint);

const urls = process.argv.slice(2);
const browser = spawn(
  chromium.executablePath(),
  [
    `--user-data-dir=${PROFILE}`,
    `--load-extension=${EXT}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--use-mock-keychain', // no macOS keychain prompt for a throwaway profile
    ...(urls.length ? urls : DEFAULT_URLS),
  ],
  { detached: true, stdio: 'ignore' },
);
browser.unref();
console.log(
  `Opened Chrome for Testing with Prong (extension id ${unpackedExtensionId(EXT)})` +
    (stale ? ' — service-worker cache refreshed for the new build.' : '.'),
);
