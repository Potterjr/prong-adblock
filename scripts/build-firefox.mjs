#!/usr/bin/env node
// Builds dist/firefox/: a copy of extension/ with the manifest adapted for Firefox
// (Manifest V3, Firefox 140+). The JavaScript is shared as-is.
//
// Differences handled here:
//   - Firefox runs MV3 background code as an event page: background.scripts, not
//     background.service_worker.
//   - browser_specific_settings.gecko: the add-on ID (needed for storage and AMO) and the
//     data-collection declaration Mozilla requires for new add-ons (we collect nothing).
//
// Usage: node scripts/build-firefox.mjs

import { cpSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE = join(ROOT, 'extension');
const OUT = join(ROOT, 'dist', 'firefox');
// Stable add-on ID. Change it before the first AMO upload if you want your own.
const GECKO_ID = '{621ead17-8437-4fe4-9d08-c54cb04d64d5}';

rmSync(OUT, { recursive: true, force: true });
cpSync(SOURCE, OUT, {
  recursive: true,
  filter: (path) => !path.split(sep).includes('_metadata') && !path.endsWith('.DS_Store'),
});

const manifestPath = join(OUT, 'manifest.json');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
manifest.background = { scripts: [manifest.background.service_worker], type: 'module' };
delete manifest.minimum_chrome_version;
manifest.browser_specific_settings = {
  gecko: {
    id: GECKO_ID,
    strict_min_version: '140.0',
    data_collection_permissions: { required: ['none'] },
  },
  // data_collection_permissions needs Firefox for Android 142+.
  gecko_android: { strict_min_version: '142.0' },
};
writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
console.log('dist/firefox/ (Firefox 140+)');
