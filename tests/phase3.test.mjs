import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertFilterList, serializePopups, serializeScriptlets, serializeSpecific } from '../extension/lib/filter-parser.js';
import { cosmeticsForPage, domainMatchPatterns, scriptletsFor } from '../extension/lib/cosmetic.js';
import { popupBlocked, siteOf } from '../extension/lib/popup.js';
import '../extension/lib/procedural.js';

const { compile } = globalThis.ProngProcedural;
const compiled = (filters) => convertFilterList(filters.join('\n')).cosmetic;

test('procedural compile: tasks, native :has() kept as CSS, :remove()', () => {
  assert.deepEqual(
    compile('div.card:has-text(Sponsored)').tasks.map((t) => t.type),
    ['css', 'text'],
  );
  const nested = compile('div.post:-abp-has(span:-abp-contains(โฆษณา)) > a');
  assert.deepEqual(nested.tasks.map((t) => t.type), ['css', 'has', 'css']);
  assert.deepEqual(nested.tasks[1].inner.tasks.map((t) => t.type), ['css', 'text']);
  assert.deepEqual(compile('div:has(> .ad):has-text(x)').tasks[0], { type: 'css', value: 'div:has(> .ad)' });
  assert.equal(compile('.x:has-text(y):remove()').action, 'remove');
  assert.equal(compile('span.label:upward(2)').tasks[1].steps, 2);
  assert.equal(compile('span.label:upward(.card)').tasks[1].selector, '.card');
  assert.ok(compile('.a:has-text(/^ad$/i)').tasks[1].test('AD'));
  assert.ok(!compile('.a:has-text(/^ad$/i)').tasks[1].test('add'));
  assert.equal(compile(':xpath(//div[@id="x"])').tasks[0].type, 'xpath');
  assert.throws(() => compile('div:has-text(x'));
  assert.throws(() => compile('div:upward(0)'));
  assert.throws(() => compile('div:remove():has-text(x)'));
});

test('procedural selectors reach the page, minus exceptions', async () => {
  const index = compiled(['a.com##.p:has-text(ad)', 'a.com##.q:has-text(ad)', 'sub.a.com#@#.q:has-text(ad)']);
  const specific = serializeSpecific(index);
  const source = { specific: async (d) => specific[d], generic: async () => ({}) };
  assert.deepEqual((await cosmeticsForPage('a.com', 'https://a.com/', [source])).procedural, [
    '.p:has-text(ad)',
    '.q:has-text(ad)',
  ]);
  assert.deepEqual((await cosmeticsForPage('sub.a.com', 'https://sub.a.com/', [source])).procedural, ['.p:has-text(ad)']);
});

test('scriptletsFor collects parent domains and honours exceptions', () => {
  const map = serializeScriptlets(
    compiled(['a.com##+js(nowoif)', 'a.com##+js(set, x, false)', 'm.a.com#@#+js(nowoif)', 'b.com##+js(nowoif)']),
  );
  assert.deepEqual(scriptletsFor(map, 'www.a.com'), [['prevent-window-open'], ['set-constant', 'x', 'false']]);
  assert.deepEqual(scriptletsFor(map, 'm.a.com'), [['set-constant', 'x', 'false']]);
  assert.deepEqual(scriptletsFor(map, 'c.com'), []);
  assert.deepEqual(domainMatchPatterns(['a.com', '10.0.0.1']), ['*://*.a.com/*', '*://10.0.0.1/*']);
});

test('popup matching: domains, patterns, opener constraints, party, exceptions', () => {
  const sets = [
    serializePopups(
      compiled([
        '||popads.example^$popup',
        '/go.php?$popup,domain=news.test',
        '||tracker.example^$popup,third-party',
        '@@||popads.example/ok^$popup',
      ]),
    ),
  ];
  const blocked = (target, opener) => popupBlocked(new URL(target), new URL(opener), sets);
  assert.ok(blocked('https://x.popads.example/a', 'https://news.test/'));
  assert.ok(!blocked('https://popads.example/ok/1', 'https://news.test/')); // exception
  assert.ok(blocked('https://ads.example/go.php?id=1', 'https://www.news.test/'));
  assert.ok(!blocked('https://ads.example/go.php?id=1', 'https://other.test/')); // domain=
  assert.ok(blocked('https://tracker.example/p', 'https://news.test/'));
  assert.ok(!blocked('https://www.tracker.example/p', 'https://tracker.example/')); // first-party
  assert.ok(!blocked('https://news.test/article', 'https://news.test/'));
  assert.equal(siteOf('www.sanook.co.th'), 'sanook.co.th');
  assert.equal(siteOf('a.b.example.com'), 'example.com');
});
