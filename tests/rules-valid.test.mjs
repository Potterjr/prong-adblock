// Checks the generated rulesets against the constraints Chrome enforces when it
// indexes static DNR rules (an invalid rule is dropped with an install warning).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const EXT = fileURLToPath(new URL('../extension/', import.meta.url));
const RESOURCE_TYPES = new Set([
  'main_frame', 'sub_frame', 'stylesheet', 'script', 'image', 'font', 'object', 'xmlhttprequest',
  'ping', 'csp_report', 'media', 'websocket', 'webtransport', 'webbundle', 'other',
]);
const ACTIONS = new Set(['block', 'allow', 'allowAllRequests']);
const DOMAIN = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;

const manifest = JSON.parse(await readFile(`${EXT}manifest.json`, 'utf8'));

for (const { id, path } of manifest.declarative_net_request.rule_resources) {
  test(`ruleset ${id} satisfies DNR constraints`, async () => {
    const rules = JSON.parse(await readFile(`${EXT}${path}`, 'utf8'));
    assert.ok(rules.length > 0, 'ruleset is empty');
    const ids = new Set();
    for (const rule of rules) {
      const where = `rule ${JSON.stringify(rule).slice(0, 200)}`;
      assert.ok(Number.isInteger(rule.id) && rule.id >= 1 && !ids.has(rule.id), `bad id: ${where}`);
      ids.add(rule.id);
      assert.ok(Number.isInteger(rule.priority) && rule.priority >= 1, `bad priority: ${where}`);
      assert.ok(ACTIONS.has(rule.action.type), `bad action: ${where}`);
      const c = rule.condition;
      if ('urlFilter' in c) {
        assert.ok(c.urlFilter.length > 0, `empty urlFilter: ${where}`);
        assert.ok(/^[\x21-\x7e]+$/.test(c.urlFilter), `non-ascii urlFilter: ${where}`);
        assert.ok(!c.urlFilter.startsWith('||*'), `urlFilter starts with ||*: ${where}`);
      }
      for (const key of ['initiatorDomains', 'excludedInitiatorDomains', 'requestDomains']) {
        if (!(key in c)) continue;
        assert.ok(c[key].length > 0, `empty ${key}: ${where}`);
        for (const d of c[key]) assert.ok(DOMAIN.test(d), `bad domain ${d} in ${key}: ${where}`);
      }
      for (const key of ['resourceTypes', 'excludedResourceTypes']) {
        if (!(key in c)) continue;
        assert.ok(c[key].length > 0, `empty ${key}: ${where}`);
        for (const t of c[key]) assert.ok(RESOURCE_TYPES.has(t), `bad type ${t}: ${where}`);
      }
      assert.ok(!(c.resourceTypes && c.excludedResourceTypes), `both type lists: ${where}`);
      if (rule.action.type === 'allowAllRequests') {
        assert.ok(c.resourceTypes?.every((t) => t === 'main_frame' || t === 'sub_frame'), where);
      }
      if (!c.urlFilter && !c.requestDomains) {
        assert.ok(c.initiatorDomains, `rule would match every URL: ${where}`);
      }
    }
  });
}

const selectorOk = (s) => typeof s === 'string' && s.length > 0 && !/[{}]/.test(s);

for (const { id } of manifest.declarative_net_request.rule_resources) {
  test(`cosmetic index for ${id} is well-formed`, async () => {
    const dir = `${EXT}rules/cosmetic/${id}/`;
    const files = (await readdir(dir)).filter((f) => /^\d\d\.json$/.test(f));
    assert.equal(files.length, 32, 'expected 32 shards');
    for (const file of files) {
      const shard = JSON.parse(await readFile(dir + file, 'utf8'));
      for (const [domain, entry] of Object.entries(shard)) {
        assert.ok(DOMAIN.test(domain), `bad domain ${domain}`);
        for (const s of [...(entry.h ?? []), ...(entry.u ?? [])]) assert.ok(selectorOk(s), `bad selector ${s} on ${domain}`);
      }
    }
    const generic = JSON.parse(await readFile(`${dir}generic.json`, 'utf8'));
    for (const [key, selectors] of Object.entries(generic.keyed)) {
      assert.ok(/^[.#][A-Za-z_-][A-Za-z0-9_-]*$/.test(key), `bad key ${key}`);
      for (const s of selectors) assert.ok(selectorOk(s) && s.includes(key), `bad keyed selector ${s} for ${key}`);
    }
    generic.always.forEach((s) => assert.ok(selectorOk(s), `bad selector ${s}`));
    for (const option of ['generichide', 'elemhide', 'specifichide']) {
      generic[option].domains.forEach((d) => assert.ok(DOMAIN.test(d), `bad ${option} domain ${d}`));
      generic[option].patterns.forEach((p) => assert.doesNotThrow(() => new RegExp(p, 'i')));
    }
  });
}

test('every bundled selector has balanced brackets and quotes', async () => {
  const { isBalanced } = await import('../extension/lib/filter-parser.js');
  for (const { id } of manifest.declarative_net_request.rule_resources) {
    const dir = `${EXT}rules/cosmetic/${id}/`;
    const selectors = [];
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.json'))) {
      const data = JSON.parse(await readFile(dir + file, 'utf8'));
      if (file === 'generic.json') selectors.push(...Object.values(data.keyed).flat(), ...data.always);
      else for (const entry of Object.values(data)) selectors.push(...(entry.h ?? []), ...(entry.u ?? []));
    }
    const bad = selectors.filter((s) => !isBalanced(s));
    assert.deepEqual(bad, [], `${id}: unbalanced selectors`);
  }
});

test('generated scriptlet files embed the current engine (rebuild after editing lib/scriptlets.js)', async () => {
  const { prongScriptlets } = await import('../extension/lib/scriptlets.js');
  const lists = JSON.parse(await readFile(`${EXT}rules/lists.json`, 'utf8'));
  const withScriptlets = lists.filter((l) => l.scriptletMatches.length);
  assert.ok(withScriptlets.some((l) => l.id === 'prong_fixes'));
  for (const list of withScriptlets) {
    const source = await readFile(`${EXT}rules/scriptlets/${list.id}.js`, 'utf8');
    assert.ok(source.includes(prongScriptlets.toString()), `${list.id}: stale engine, run npm run build:rules`);
  }
});
