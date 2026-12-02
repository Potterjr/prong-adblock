#!/usr/bin/env node
// Downloads the filter lists and converts each one into:
//   extension/rules/<id>.json                  DNR static ruleset
//   extension/rules/cosmetic/<id>/NN.json      site-specific element hiding, sharded by domain
//   extension/rules/cosmetic/<id>/generic.json generic element hiding + cosmetic exceptions
//   extension/rules/scriptlets/<id>.js         scriptlets for the page (MAIN world), if any
//   extension/rules/popup/<id>.json            $popup filters, if any
// plus extension/rules/lists.json (metadata for the worker and options page) and
// ATTRIBUTION.txt.
//
// Usage: node scripts/build-rules.mjs [--offline]
//   --offline  reuse the copies cached in lists/ instead of downloading

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compactRules,
  convertFilterList,
  serializeGeneric,
  serializePopups,
  serializeScriptlets,
  serializeSpecific,
} from '../extension/lib/filter-parser.js';
import { SHARD_COUNT, domainMatchPatterns, genericPath, shardOf, shardPath } from '../extension/lib/cosmetic.js';
import { prongScriptlets } from '../extension/lib/scriptlets.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const EXT = join(ROOT, 'extension');
const CACHE = join(ROOT, 'lists');

// Must match "declarative_net_request.rule_resources" in extension/manifest.json.
// A list has either a `url` (downloaded) or a `file` (kept in this repository).
export const LISTS = [
  {
    id: 'easylist',
    title: 'EasyList',
    description: 'ตัวกรองโฆษณาหลักที่ใช้กันทั่วโลก',
    url: 'https://easylist.to/easylist/easylist.txt',
    homepage: 'https://easylist.to/',
    issues: 'https://github.com/easylist/easylist/issues',
    license: 'GPLv3 / CC BY-SA 3.0 — https://easylist.to/pages/licence.html',
    enabled: true,
  },
  {
    id: 'easylist_th',
    title: 'EasyList Thailand',
    description: 'ตัวกรองโฆษณาสำหรับเว็บไซต์ไทย',
    url: 'https://raw.githubusercontent.com/easylist-thailand/easylist-thailand/master/subscription/easylist-thailand.txt',
    homepage: 'https://easylist-thailand.github.io/',
    issues: 'https://github.com/easylist-thailand/easylist-thailand/issues',
    license: 'https://github.com/easylist-thailand/easylist-thailand/blob/master/LICENSE',
    enabled: true,
  },
  {
    id: 'easyprivacy',
    title: 'EasyPrivacy',
    description: 'บล็อกตัวติดตาม (tracker) และสคริปต์เก็บสถิติ บางเว็บอาจทำงานผิดปกติ',
    url: 'https://easylist.to/easylist/easyprivacy.txt',
    homepage: 'https://easylist.to/',
    issues: 'https://github.com/easylist/easylist/issues',
    license: 'GPLv3 / CC BY-SA 3.0 — https://easylist.to/pages/licence.html',
    enabled: false,
  },
  {
    id: 'prong_fixes',
    title: 'Prong Fixes',
    description: 'ตัวกรองเสริมของ Prong: โฆษณาวิดีโอบน YouTube (ทดลอง)',
    file: 'filters/prong-fixes.txt',
    homepage: null,
    issues: null,
    license: 'same as the Prong source code',
    enabled: true,
  },
];

// Chrome guarantees each extension this many enabled static rules (more may come
// from a pool shared with other extensions, but that is not guaranteed).
const GUARANTEED_STATIC_RULES = 30_000;

async function loadList(list, offline) {
  if (list.file) return readFile(join(ROOT, list.file), 'utf8');
  const cached = join(CACHE, `${list.id}.txt`);
  if (offline) return readFile(cached, 'utf8');
  const response = await fetch(list.url);
  if (!response.ok) throw new Error(`${list.title}: HTTP ${response.status} from ${list.url}`);
  const text = await response.text();
  if (!text.trimStart().startsWith('[Adblock Plus')) {
    throw new Error(`${list.title}: response does not look like a filter list`);
  }
  await mkdir(CACHE, { recursive: true });
  await writeFile(cached, text);
  return text;
}

const header = (text, field) => text.match(new RegExp(`^! ${field}: (.+)$`, 'm'))?.[1]?.trim() ?? 'unknown';

async function checkManifest() {
  const manifest = JSON.parse(await readFile(join(EXT, 'manifest.json'), 'utf8'));
  const describe = (r) => `${r.id}:${r.path}:${r.enabled}`;
  const declared = manifest.declarative_net_request.rule_resources.map(describe).sort();
  const expected = LISTS.map((l) => describe({ ...l, path: `rules/${l.id}.json` })).sort();
  if (JSON.stringify(declared) !== JSON.stringify(expected)) {
    throw new Error(`manifest rule_resources ${declared} do not match LISTS ${expected}`);
  }
}

async function writeCosmetic(listId, index) {
  await mkdir(join(EXT, 'rules', 'cosmetic', listId), { recursive: true });
  const shards = Array.from({ length: SHARD_COUNT }, () => ({}));
  for (const [domain, entry] of Object.entries(serializeSpecific(index))) shards[shardOf(domain)][domain] = entry;
  let bytes = 0;
  for (let i = 0; i < SHARD_COUNT; i++) {
    const json = JSON.stringify(shards[i]);
    bytes += json.length;
    await writeFile(join(EXT, shardPath(listId, i)), json);
  }
  const generic = serializeGeneric(index);
  const genericJson = JSON.stringify(generic);
  await writeFile(join(EXT, genericPath(listId)), genericJson);
  return {
    specificDomains: index.specific.size,
    specificBytes: bytes,
    keyed: Object.values(generic.keyed).reduce((n, list) => n + list.length, 0),
    always: generic.always.length,
    genericBytes: genericJson.length,
  };
}

/**
 * The page-world script for a list: a domain → scriptlets map, a lookup for the current
 * host, and the scriptlet engine itself (MV3 cannot run code that is not in the package).
 */
async function writeScriptlets(list, index) {
  const map = serializeScriptlets(index);
  const domains = Object.keys(map).filter((d) => map[d].run?.length);
  if (!domains.length) return [];
  const source = `// Generated by scripts/build-rules.mjs from ${list.title}. Do not edit.
(() => {
  const map = ${JSON.stringify(map)};
  const parts = location.hostname.toLowerCase().replace(/\\.$/, '').split('.');
  const run = new Map();
  const skip = new Set();
  for (let i = 0; i < parts.length; i++) {
    const entry = map[parts.slice(i).join('.')];
    if (!entry) continue;
    for (const s of entry.run ?? []) run.set(JSON.stringify(s), s);
    for (const s of entry.skip ?? []) skip.add(JSON.stringify(s));
  }
  const entries = [...run].filter(([key]) => !skip.has(key)).map(([, s]) => s);
  if (entries.length) (${prongScriptlets.toString()})(entries);
})();
`;
  await mkdir(join(EXT, 'rules', 'scriptlets'), { recursive: true });
  await writeFile(join(EXT, 'rules', 'scriptlets', `${list.id}.js`), source);
  return domainMatchPatterns(domains);
}

async function writePopups(listId, index) {
  const popups = serializePopups(index);
  const count = (side) => side.domains.length + side.rules.length;
  if (!count(popups.block) && !count(popups.allow)) return 0;
  await mkdir(join(EXT, 'rules', 'popup'), { recursive: true });
  await writeFile(join(EXT, 'rules', 'popup', `${listId}.json`), JSON.stringify(popups));
  return count(popups.block) + count(popups.allow);
}

async function main() {
  const offline = process.argv.includes('--offline');
  await checkManifest();
  for (const dir of ['cosmetic', 'scriptlets', 'popup']) {
    await rm(join(EXT, 'rules', dir), { recursive: true, force: true });
  }
  await mkdir(join(EXT, 'rules'), { recursive: true });

  const attribution = ['Filter lists bundled in this extension (converted to DNR rules):', ''];
  const metadata = [];
  let defaultRules = 0;

  for (const list of LISTS) {
    const text = await loadList(list, offline);
    const { rules, cosmetic, stats } = convertFilterList(text);
    const ruleset = compactRules(rules).map((rule, i) => ({ id: i + 1, ...rule }));
    await writeFile(join(EXT, 'rules', `${list.id}.json`), JSON.stringify(ruleset));
    const c = await writeCosmetic(list.id, cosmetic);
    const scriptletMatches = await writeScriptlets(list, cosmetic);
    const popupFilters = await writePopups(list.id, cosmetic);
    if (list.enabled) defaultRules += ruleset.length;

    const version = header(text, 'Version');
    metadata.push({
      id: list.id,
      title: list.title,
      description: list.description,
      homepage: list.homepage,
      issues: list.issues,
      version,
      networkRules: ruleset.length,
      cosmeticFilters: stats.cosmetic,
      scriptletFilters: stats.scriptlets,
      popupFilters,
      scriptletMatches,
      enabledByDefault: list.enabled,
    });
    attribution.push(
      `${list.title} (version ${version})`,
      `  Source:  ${list.url ?? list.file}`,
      `  License: ${list.license}`,
      '',
    );

    const skipped = Object.entries(stats.skipped).sort((a, b) => b[1] - a[1]);
    console.log(`\n${list.title} v${version}`);
    console.log(`  filters:    ${stats.filters}`);
    console.log(`  network:    ${stats.network} filters (+${stats.duplicates} duplicates dropped) → ${ruleset.length} DNR rules`);
    console.log(`  cosmetic:   ${stats.cosmetic} filters (${stats.procedural} procedural)`);
    console.log(`    site-specific: ${c.specificDomains} domains, ${(c.specificBytes / 1024).toFixed(0)} KiB in ${SHARD_COUNT} shards`);
    console.log(`    generic:       ${c.keyed} keyed + ${c.always} always-on, ${(c.genericBytes / 1024).toFixed(0)} KiB`);
    console.log(`  scriptlets: ${stats.scriptlets} filters on ${scriptletMatches.length} sites`);
    console.log(`  popups:     ${stats.popups} filters`);
    console.log(`  skipped:    ${skipped.reduce((n, [, count]) => n + count, 0)}`);
    for (const [reason, count] of skipped) console.log(`    ${reason.padEnd(22)} ${count}`);
  }

  await writeFile(join(EXT, 'rules', 'lists.json'), JSON.stringify(metadata, null, 2));
  await writeFile(join(EXT, 'rules', 'ATTRIBUTION.txt'), attribution.join('\n'));

  const allRules = metadata.reduce((n, l) => n + l.networkRules, 0);
  console.log(`\nNetwork rules: ${defaultRules} enabled by default, ${allRules} with every list on`);
  console.log(`Guaranteed static rule budget: ${GUARANTEED_STATIC_RULES}`);
  if (allRules > GUARANTEED_STATIC_RULES) {
    console.warn('WARNING: with every list enabled the total exceeds the guaranteed budget.');
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
