import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  compactRules,
  convertFilterList,
  genericKey,
  normalizeDomain,
  parseLine,
  patternToRegExpSource,
  serializeGeneric,
  serializeSpecific,
} from '../extension/lib/filter-parser.js';

const net = (line) => {
  const result = parseLine(line);
  assert.equal(result?.kind, 'network', `expected network rule for ${line}, got ${JSON.stringify(result)}`);
  return result.rule;
};
const skipped = (line) => parseLine(line)?.reason;

test('comments, headers and blank lines are ignored', () => {
  assert.equal(parseLine('! Title: EasyList'), null);
  assert.equal(parseLine('[Adblock Plus 2.0]'), null);
  assert.equal(parseLine('   '), null);
});

test('domain-anchored block filter', () => {
  assert.deepEqual(net('||doubleclick.net^'), {
    priority: 1,
    action: { type: 'block' },
    condition: { urlFilter: '||doubleclick.net^' },
  });
});

test('third-party, type and domain options', () => {
  assert.deepEqual(net('||ads.example^$script,image,third-party,domain=a.com|~b.a.com'), {
    priority: 1,
    action: { type: 'block' },
    condition: {
      urlFilter: '||ads.example^',
      domainType: 'thirdParty',
      initiatorDomains: ['a.com'],
      excludedInitiatorDomains: ['b.a.com'],
      resourceTypes: ['script', 'image'],
    },
  });
  assert.equal(net('/ad.js$~third-party').condition.domainType, 'firstParty');
  assert.equal(net('/ad.js$1p').condition.domainType, 'firstParty');
});

test('negated types become excludedResourceTypes without main_frame', () => {
  assert.deepEqual(net('/banner/*$~xmlhttprequest').condition.excludedResourceTypes, [
    'xmlhttprequest',
    'main_frame',
  ]);
});

test('exceptions become allow rules with higher priority', () => {
  const rule = net('@@||example.com/ads.js$script');
  assert.equal(rule.action.type, 'allow');
  assert.equal(rule.priority, 2);
  assert.deepEqual(rule.condition.resourceTypes, ['script']);
});

test('$document exceptions allowlist the whole frame tree', () => {
  const rule = net('@@||example.com^$document');
  assert.equal(rule.action.type, 'allowAllRequests');
  assert.deepEqual(rule.condition.resourceTypes, ['main_frame', 'sub_frame']);
});

test('$document block filters target main_frame', () => {
  assert.deepEqual(net('/zcredirect?$document').condition.resourceTypes, ['main_frame']);
});

test('$popup filters become popup entries; mixed ones keep their network rule', () => {
  assert.deepEqual(parseLine('||popads.example^$popup'), {
    kind: 'popup',
    popup: { exception: false, domain: 'popads.example' },
  });
  const mixed = parseLine('||x.example^$script,popup');
  assert.deepEqual(mixed.rule.condition.resourceTypes, ['script']);
  assert.deepEqual(mixed.popup, { exception: false, domain: 'x.example' });
  assert.deepEqual(parseLine('/r.php?u=$popup,third-party,domain=a.com').popup, {
    exception: false,
    pattern: '\\/r\\.php\\?u=',
    party: 'thirdParty',
    include: ['a.com'],
  });
  assert.equal(parseLine('@@||ok.example^$popup').popup.exception, true);
  assert.equal(skipped('*$popup'), 'too-broad');
  assert.equal(skipped('||x.example^$webrtc'), 'unsupported-type');
});

test('unsupported options and syntax are skipped, never approximated', () => {
  assert.equal(skipped('||example.com^$csp=script-src none'), 'option:csp');
  assert.equal(skipped('||example.com/ad.js$rewrite=abp-resource:blank-js'), 'option:rewrite');
  assert.equal(skipped('/banner\\d+/'), 'regex');
  assert.equal(skipped('$script'), 'too-broad');
  assert.equal(skipped('*$image'), 'too-broad');
  assert.equal(skipped('||ตัวอย่าง.ไทย/ads^'), 'non-ascii');
});

test('entity domains (google.*) are dropped; all-entity filters are skipped', () => {
  assert.equal(skipped('||ads.example^$domain=google.*'), 'entity-domain');
  assert.deepEqual(net('||ads.example^$domain=google.*|a.com').condition.initiatorDomains, ['a.com']);
});

test('empty pattern is allowed when scoped to domains', () => {
  assert.deepEqual(net('$script,third-party,domain=a.com').condition, {
    domainType: 'thirdParty',
    initiatorDomains: ['a.com'],
    resourceTypes: ['script'],
  });
});

test('match-case and the leading ||* quirk', () => {
  assert.equal(net('/Ads.js$match-case').condition.isUrlFilterCaseSensitive, true);
  assert.equal(net('||*/ads/banner').condition.urlFilter, '*/ads/banner');
});

test('IDN domains are punycoded without Node APIs', () => {
  assert.equal(normalizeDomain('ตัวอย่าง.ไทย'), 'xn--72c1a1bt4awk9o.xn--o3cw4h');
  assert.equal(normalizeDomain('Example.COM'), 'example.com');
  assert.equal(normalizeDomain('google.*'), null);
  assert.equal(normalizeDomain('bad domain'), null);
});

test('site-specific element hiding', () => {
  assert.deepEqual(parseLine('example.com,~sub.example.com##.ad-slot'), {
    kind: 'cosmetic',
    entries: [
      { domain: 'example.com', type: 'hide', selector: '.ad-slot' },
      { domain: 'sub.example.com', type: 'unhide', selector: '.ad-slot' },
    ],
  });
  assert.deepEqual(parseLine('www.taradxxx.com###getFixed').entries, [
    { domain: 'www.taradxxx.com', type: 'hide', selector: '#getFixed' },
  ]);
});

test('element hiding exceptions', () => {
  assert.deepEqual(parseLine('a.com,b.com#@##ad-top').entries, [
    { domain: 'a.com', type: 'unhide', selector: '#ad-top' },
    { domain: 'b.com', type: 'unhide', selector: '#ad-top' },
  ]);
});

test('generic element hiding, with negated domains as exceptions', () => {
  assert.deepEqual(parseLine('##.banner-ad').entries, [{ domain: null, type: 'hide', selector: '.banner-ad' }]);
  assert.deepEqual(parseLine('~example.com##.ad').entries, [
    { domain: null, type: 'hide', selector: '.ad' },
    { domain: 'example.com', type: 'unhide', selector: '.ad' },
  ]);
  assert.deepEqual(parseLine('#@#.ad').entries, [{ domain: null, type: 'unhide', selector: '.ad' }]);
});

test('$generichide / $elemhide / $specifichide exceptions', () => {
  assert.deepEqual(parseLine('@@||jetzt.de^$generichide'), {
    kind: 'cosmetic-exception',
    exceptions: [{ option: 'generichide', domain: 'jetzt.de' }],
  });
  assert.deepEqual(parseLine('@@||a.com^$ehide,shide').exceptions, [
    { option: 'elemhide', domain: 'a.com' },
    { option: 'specifichide', domain: 'a.com' },
  ]);
  assert.deepEqual(parseLine('@@$generichide,domain=a.com|b.com').exceptions, [
    { option: 'generichide', domain: 'a.com' },
    { option: 'generichide', domain: 'b.com' },
  ]);
  const local = parseLine('@@://localhost:$generichide').exceptions[0];
  assert.equal(local.option, 'generichide');
  assert.ok(new RegExp(local.pattern, 'i').test('http://localhost:8080/'));
  assert.equal(skipped('||a.com^$generichide'), 'option-mix'); // not an exception
  assert.equal(skipped('@@||a.com^$generichide,script'), 'option-mix');
  assert.equal(skipped('@@$generichide'), 'too-broad');
});

test('patternToRegExpSource follows ABP anchors and separators', () => {
  const re = (p) => new RegExp(patternToRegExpSource(p), 'i');
  assert.ok(re('||example.com^').test('https://sub.example.com/x'));
  assert.ok(!re('||example.com^').test('https://notexample.com/'));
  assert.ok(!re('||example.com^').test('https://example.community/'));
  assert.ok(re('|https://a.com/*.js|').test('https://a.com/x/y.js'));
  assert.ok(!re('|https://a.com/*.js|').test('https://a.com/y.js?x'));
  assert.ok(re('/ads/').test('https://x.com/ads/1'));
});

test('cosmetic filters out of scope are skipped', () => {
  assert.equal(skipped('example.com#$#abort-on-property-read foo'), 'abp-snippet');
  assert.equal(skipped('example.com#%#window.x = 1'), 'extended-cosmetic');
  assert.equal(skipped('example.com##div:style(color: red)'), 'procedural');
  assert.equal(skipped('example.com#?#div:-abp-properties(width: 300px)'), 'procedural');
  assert.equal(skipped('##div:has-text(Sponsored)'), 'generic-procedural');
  assert.equal(skipped('example.com##div}body{display:none'), 'bad-selector');
  assert.equal(skipped('example.com##.nav {top:0 !important}'), 'style-injection');
  assert.equal(skipped('google.*##.ad'), 'entity-domain');
  assert.equal(parseLine('example.com##div:has(> .ad)').entries[0].procedural, undefined); // native :has()
});

test('procedural selectors (#?# and uBO-style ##) are flagged for the page engine', () => {
  assert.deepEqual(parseLine('example.com#?#div.card:-abp-contains(Sponsored)').entries, [
    { domain: 'example.com', type: 'hide', selector: 'div.card:-abp-contains(Sponsored)', procedural: true },
  ]);
  assert.equal(parseLine('a.com##.post:has-text(/โฆษณา/):upward(2)').entries[0].procedural, true);
  // #?# without a procedural operator is plain CSS.
  assert.equal(parseLine('a.com#?#div:has(> .ad)').entries[0].procedural, undefined);
  assert.deepEqual(parseLine('a.com#@?#.x:has-text(y)').entries, [
    { domain: 'a.com', type: 'unhide', selector: '.x:has-text(y)', procedural: true },
  ]);
});

test('scriptlets: uBO syntax, aliases, escaped commas, exceptions', async () => {
  const { splitScriptletArgs } = await import('../extension/lib/filter-parser.js');
  assert.deepEqual(parseLine('a.com,b.com##+js(set, adBlock, false)'), {
    kind: 'scriptlet',
    entries: [
      { domain: 'a.com', type: 'run', scriptlet: ['set-constant', 'adBlock', 'false'] },
      { domain: 'b.com', type: 'run', scriptlet: ['set-constant', 'adBlock', 'false'] },
    ],
  });
  assert.deepEqual(parseLine('a.com##+js(aeld.js, load, /a\\,b/)').entries[0].scriptlet, [
    'addEventListener-defuser',
    'load',
    '/a,b/',
  ]);
  assert.deepEqual(parseLine('a.com,~m.a.com##+js(nowoif)').entries, [
    { domain: 'a.com', type: 'run', scriptlet: ['prevent-window-open'] },
    { domain: 'm.a.com', type: 'skip', scriptlet: ['prevent-window-open'] },
  ]);
  assert.equal(parseLine('a.com#@#+js(nowoif)').entries[0].type, 'skip');
  assert.equal(skipped('##+js(nowoif)'), 'generic-scriptlet');
  assert.equal(skipped('a.com##+js(trusted-click-element, .x)'), 'unknown-scriptlet');
  assert.equal(skipped('a.com##+js(set, x'), 'bad-scriptlet');
  assert.deepEqual(splitScriptletArgs('a, b\\, c ,  d'), ['a', 'b, c', 'd']);
});

test('genericKey picks the class or id a selector requires', () => {
  assert.equal(genericKey('.ad-banner'), '.ad-banner');
  assert.equal(genericKey('#ad_300 > img'), '#ad_300');
  assert.equal(genericKey('div.sponsored:not(.x)'), '.sponsored');
  assert.equal(genericKey('AD-SLOT'), null);
  assert.equal(genericKey('[id^="div-gpt-ad"]'), null);
  assert.equal(genericKey('.a, .b'), null);
  assert.equal(genericKey('.a\\:b'), null); // escaped names stay always-on
});

test('serializeGeneric buckets keyed selectors and drops global exceptions', () => {
  const { cosmetic } = convertFilterList(
    ['##.ad', '##.ad > span', '###top-ad', '##[id^="gpt"]', '##.gone', '#@#.gone', '@@||x.com^$generichide'].join('\n'),
  );
  assert.deepEqual(serializeGeneric(cosmetic), {
    keyed: { '.ad': ['.ad', '.ad > span'], '#top-ad': ['#top-ad'] },
    always: ['[id^="gpt"]'],
    generichide: { domains: ['x.com'], patterns: [] },
    elemhide: { domains: [], patterns: [] },
    specifichide: { domains: [], patterns: [] },
  });
});

test('convertFilterList de-duplicates, counts and reports errors per line', async () => {
  const { serializePopups, serializeScriptlets } = await import('../extension/lib/filter-parser.js');
  const { rules, cosmetic, stats, errors } = convertFilterList(
    [
      '! comment',
      '||a.example^',
      '||a.example^',
      'x.com##.ad',
      'x.com##.ad',
      '$popup',
      '##.generic',
      'x.com##.p:has-text(ad)',
      'x.com##+js(nowoif)',
      '||pop.example^$popup',
      '/go.php?$popup,domain=x.com',
      '@@||ok.example^$popup',
    ].join('\n'),
    { collectErrors: true },
  );
  assert.equal(rules.length, 1);
  assert.equal(stats.duplicates, 1);
  assert.deepEqual(serializeSpecific(cosmetic), { 'x.com': { h: ['.ad'], p: ['.p:has-text(ad)'] } });
  assert.deepEqual(serializeScriptlets(cosmetic), { 'x.com': { run: [['prevent-window-open']] } });
  assert.deepEqual(serializePopups(cosmetic), {
    block: { domains: ['pop.example'], rules: [{ pattern: '\\/go\\.php\\?', include: ['x.com'] }] },
    allow: { domains: ['ok.example'], rules: [] },
  });
  assert.equal(stats.procedural, 1);
  assert.equal(stats.scriptlets, 1);
  assert.equal(stats.popups, 3);
  assert.deepEqual(stats.skipped, { 'too-broad': 1 });
  assert.deepEqual(errors, [{ line: 6, text: '$popup', reason: 'too-broad' }]);
});

test('compactRules folds ||domain^ rules into requestDomains losslessly', () => {
  const rules = ['||b.example^', '||a.example^', '||c.example^$third-party', '||a.example/path', '/ads.js'].map(net);
  assert.deepEqual(compactRules(rules, 1), [
    net('||a.example/path'),
    net('/ads.js'),
    { priority: 1, action: { type: 'block' }, condition: { requestDomains: ['a.example'] } },
    { priority: 1, action: { type: 'block' }, condition: { requestDomains: ['b.example'] } },
    { priority: 1, action: { type: 'block' }, condition: { requestDomains: ['c.example'], domainType: 'thirdParty' } },
  ]);
});

test('selectors with unclosed brackets or quotes are rejected (they would swallow later CSS rules)', async () => {
  const { isBalanced } = await import('../extension/lib/filter-parser.js');
  assert.equal(skipped('example.com##div['), 'bad-selector');
  assert.equal(skipped('example.com##div:not(.a'), 'bad-selector');
  assert.equal(skipped('example.com##a[href="x]'), 'bad-selector');
  assert.equal(skipped('##.ad\\'), 'bad-selector');
  assert.ok(isBalanced('a[href*="x]y"]'));
  assert.ok(isBalanced("div:not([class*='(ad'])"));
  assert.ok(isBalanced('.a\\[b'));
  assert.ok(isBalanced('img[src*=".gif" i]'));
  assert.ok(!isBalanced('div)('));
  assert.equal(parseLine('example.com##img[src*=".gif" i]').kind, 'cosmetic');
});
