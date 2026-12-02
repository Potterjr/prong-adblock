import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SHARD_COUNT,
  buildCss,
  cosmeticsForPage,
  hostnameCandidates,
  keyedSelectors,
  shardOf,
  shardPath,
} from '../extension/lib/cosmetic.js';
import { convertFilterList, serializeGeneric, serializeSpecific } from '../extension/lib/filter-parser.js';
import { isAllowlisted, isValidHostname, siteKey, webUrl } from '../extension/lib/site.js';

/** A cosmetic source compiled from filter text, the way the worker builds custom filters. */
function source(filters) {
  const { cosmetic } = convertFilterList(filters.join('\n'));
  const specific = serializeSpecific(cosmetic);
  const generic = serializeGeneric(cosmetic);
  return { specific: async (d) => specific[d], generic: async () => generic };
}

test('shardOf is stable and in range', () => {
  assert.equal(shardOf('example.com'), shardOf('example.com'));
  for (const d of ['a.com', 'example.co.th', 'x'.repeat(200)]) {
    const s = shardOf(d);
    assert.ok(Number.isInteger(s) && s >= 0 && s < SHARD_COUNT);
  }
  assert.equal(shardPath('easylist', 7), 'rules/cosmetic/easylist/07.json');
});

test('hostnameCandidates walks up parent domains', () => {
  assert.deepEqual(hostnameCandidates('A.b.Example.co.th.'), [
    'a.b.example.co.th',
    'b.example.co.th',
    'example.co.th',
    'co.th',
    'th',
  ]);
});

test('parent-domain rules apply to subdomains; exceptions subtract', async () => {
  const sources = [
    source(['example.com##.ad', 'example.com##.banner', 'news.example.com##.sidebar-ad']),
    source(['news.example.com#@#.banner', 'other.com##.nope']),
  ];
  const page = await cosmeticsForPage('www.news.example.com', 'https://www.news.example.com/', sources);
  assert.deepEqual(page.selectors.sort(), ['.ad', '.sidebar-ad']);
  assert.deepEqual(page.unhide, ['.banner']);
  assert.deepEqual((await cosmeticsForPage('unknown.org', 'https://unknown.org/', sources)).selectors, []);
});

test('generic selectors: always-on injected up front, keyed ones on demand', async () => {
  const sources = [source(['##.ad-box', '##div.promo > a', '##[id^="gpt-"]', 'quiet.com#@#.ad-box'])];
  const page = await cosmeticsForPage('news.test', 'https://news.test/', sources);
  assert.deepEqual(page.selectors, ['[id^="gpt-"]']);
  assert.equal(page.survey, true);
  assert.deepEqual(await keyedSelectors(['.ad-box', '.promo', '.unrelated'], page.unhide, sources), [
    '.ad-box',
    'div.promo > a',
  ]);
  // A site-specific exception also cancels the generic selector there.
  const quiet = await cosmeticsForPage('quiet.com', 'https://quiet.com/', sources);
  assert.deepEqual(await keyedSelectors(['.ad-box'], quiet.unhide, sources), []);
});

test('generichide / elemhide / specifichide switch hiding off', async () => {
  const sources = [
    source(['##.ad', '##[id^="gpt-"]', 'a.com##.site-ad', 'b.com##.site-ad', 'c.com##.site-ad']),
    source(['@@||a.com^$generichide', '@@||b.com^$elemhide', '@@||c.com^$specifichide', '@@://localhost:$generichide']),
  ];
  const a = await cosmeticsForPage('www.a.com', 'https://www.a.com/', sources);
  assert.deepEqual(a, { selectors: ['.site-ad'], procedural: [], unhide: [], survey: false });
  const b = await cosmeticsForPage('b.com', 'https://b.com/', sources);
  assert.deepEqual(b, { selectors: [], procedural: [], unhide: [], survey: false });
  const c = await cosmeticsForPage('c.com', 'https://c.com/', sources);
  assert.deepEqual(c, { selectors: ['[id^="gpt-"]'], procedural: [], unhide: [], survey: true });
  const local = await cosmeticsForPage('localhost', 'http://localhost:3000/', sources);
  assert.equal(local.survey, false);
});

test('buildCss emits one rule per selector', () => {
  assert.equal(buildCss(['.a', '#b']), '.a{display:none!important}\n#b{display:none!important}');
});

test('site helpers', () => {
  assert.equal(siteKey('www.Example.com'), 'example.com');
  assert.equal(siteKey('shop.example.com'), 'shop.example.com');
  assert.ok(isAllowlisted('m.example.com', ['example.com']));
  assert.ok(!isAllowlisted('badexample.com', ['example.com']));
  assert.ok(isValidHostname('xn--72c1a1bt4awk9o.xn--o3cw4h'));
  assert.ok(!isValidHostname('example.com/path'));
  assert.ok(!isValidHostname('[::1]'));
  assert.ok(!isValidHostname(''));
  assert.equal(webUrl('chrome://extensions'), null);
  assert.equal(webUrl('https://example.com/a').hostname, 'example.com');
});
