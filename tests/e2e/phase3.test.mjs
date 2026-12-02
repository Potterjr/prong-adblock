// End-to-end tests for scriptlets, procedural hiding, popup blocking and the report
// page. Like extension.test.mjs, every hostname resolves to local test servers; an HTTPS
// server with a throwaway certificate stands in for YouTube.
//
// Run: npm run test:e2e

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const EXT = fileURLToPath(new URL('../../extension/', import.meta.url));

let certDir;
let http;
let https;
let port;
let securePort;
let context;
let worker;
let extensionId;
let easylistPopupDomain;
const hits = [];

const reached = (fragment) => hits.some((h) => h.includes(fragment));
const waitFor = async (predicate, message, timeout = 5000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`timed out: ${message}`);
};
const display = (page, t) => page.$eval(`[data-t="${t}"]`, (el) => getComputedStyle(el).display);
const waitHidden = (page, t) =>
  page.waitForFunction((t) => getComputedStyle(document.querySelector(`[data-t="${t}"]`)).display === 'none', t, {
    timeout: 5000,
  });

const PLAYER = { videoDetails: { videoId: 'abc' }, adPlacements: [{ ad: 1 }], playerAds: [{ ad: 2 }], adSlots: [3] };

const PAGES = {
  // A stand-in for youtube.com/watch: inline player config + API calls with ad data.
  '/watch': () => `<!doctype html><title>watch</title>
    <script>var ytInitialPlayerResponse = ${JSON.stringify(PLAYER)};</script>
    <script>
      window.results = {
        initialAds: typeof ytInitialPlayerResponse.adPlacements,
        initialPlayerAds: typeof ytInitialPlayerResponse.playerAds,
        initialVideo: ytInitialPlayerResponse.videoDetails.videoId,
      };
      fetch('/youtubei/v1/player', { method: 'POST' }).then((r) => r.json()).then((j) => {
        results.fetchAds = 'adPlacements' in j; results.fetchVideo = j.videoDetails.videoId;
      });
      fetch('/youtubei/v1/player?text').then((r) => r.text()).then((t) => { results.textAds = t.includes('playerAds'); });
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/youtubei/v1/player');
      xhr.onload = () => { const j = JSON.parse(xhr.responseText); results.xhrAds = 'adSlots' in j; results.xhrVideo = j.videoDetails.videoId; };
      xhr.send();
    </script>
    <ytd-ad-slot-renderer data-t="adslot" style="display:block">ad slot</ytd-ad-slot-renderer>
    <p data-t="content">video</p>`,
  // Anti-adblock check that runs once the page has loaded (the usual pattern).
  '/scriptlet.html': () => `<!doctype html><title>scriptlet</title>
    <script>
      addEventListener('load', () => setTimeout(() => {
        window.adBlockDetected = true;
        document.title = 'detected=' + window.adBlockDetected;
      }, 50));
    </script>`,
  '/procedural.html': () => `<!doctype html><title>procedural</title>
    <div class="card" data-t="sponsored"><span>Sponsored</span> buy now</div>
    <div class="card" data-t="normal"><span>News</span> today</div>
    <div class="post" data-t="post"><div class="inner"><span class="tag">AD</span> promo</div></div>
    <div class="post" data-t="post-ok"><div class="inner"><span class="tag">NEWS</span> story</div></div>
    <div class="box" data-t="abp"><b class="label">โฆษณา</b></div>
    <script>
      setTimeout(() => {
        const late = document.createElement('div');
        late.className = 'card';
        late.dataset.t = 'late';
        late.innerHTML = '<span>Sponsored</span> late';
        document.body.append(late);
      }, 300);
    </script>`,
  '/popup.html': () => `<!doctype html><title>popups</title>
    <button id="ad" onclick="window.open('http://popads.test:${port}/landing')">ad</button>
    <button id="ok" onclick="window.open('http://friendly.test:${port}/page')">ok</button>
    <button id="list" onclick="window.open('http://${easylistPopupDomain}:${port}/x')">list</button>
    <a id="blank" href="about:blank" target="_blank" onclick="setTimeout(() => {}, 0)">blank</a>`,
};

function handler(req, res) {
  hits.push(`${req.headers.host.split(':')[0]}${req.url}`);
  const path = req.url.split('?')[0];
  if (path === '/youtubei/v1/player') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(PLAYER));
    return;
  }
  const page = PAGES[path];
  res.writeHead(200, { 'content-type': page ? 'text/html; charset=utf-8' : 'text/plain', 'cache-control': 'no-store' });
  res.end(page ? page() : '');
}

async function setCustomFilters(text) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/options/options.html`);
  const response = await page.evaluate((text) => chrome.runtime.sendMessage({ type: 'setCustomFilters', text }), text);
  await page.close();
  assert.equal(response.ok, true, JSON.stringify(response));
  return response;
}

before(async () => {
  const popupRules = JSON.parse(await readFile(`${EXT}rules/popup/easylist.json`, 'utf8'));
  easylistPopupDomain = popupRules.block.domains.find((d) => d.split('.').length === 2 && /^[a-z]+\.[a-z]+$/.test(d));
  assert.ok(easylistPopupDomain, 'no plain popup domain in EasyList');

  certDir = await mkdtemp(join(tmpdir(), 'prong-cert-'));
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-keyout', join(certDir, 'key.pem'), '-out', join(certDir, 'cert.pem'),
  ], { stdio: 'ignore' });

  http = createHttpServer(handler);
  https = createHttpsServer(
    { key: await readFile(join(certDir, 'key.pem')), cert: await readFile(join(certDir, 'cert.pem')) },
    handler,
  );
  await Promise.all([
    new Promise((resolve) => http.listen(0, '127.0.0.1', resolve)),
    new Promise((resolve) => https.listen(0, '127.0.0.1', resolve)),
  ]);
  port = http.address().port;
  securePort = https.address().port;

  context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    args: [
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
      '--host-resolver-rules=MAP * 127.0.0.1',
      '--disable-features=HttpsUpgrades',
      '--ignore-certificate-errors',
    ],
  });
  [worker] = context.serviceWorkers();
  worker ??= await context.waitForEvent('serviceworker');
  extensionId = new URL(worker.url()).host;
  // Scriptlets are registered by the worker's install handler.
  await waitFor(
    async () => (await worker.evaluate(() => chrome.scripting.getRegisteredContentScripts())).length >= 2,
    'scriptlet content scripts registered',
  );
});

after(async () => {
  await context?.close();
  http?.close();
  https?.close();
  if (certDir) await rm(certDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// Scriptlets

test('scriptlet files of enabled lists are registered in the page world at document_start', async () => {
  const scripts = await worker.evaluate(() => chrome.scripting.getRegisteredContentScripts());
  const fixes = scripts.find((s) => s.id === 'prong-scriptlets-prong_fixes');
  assert.ok(fixes, JSON.stringify(scripts));
  assert.equal(fixes.world, 'MAIN');
  assert.equal(fixes.runAt, 'document_start');
  assert.ok(fixes.matches.includes('*://*.youtube.com/*'));
  assert.ok(scripts.some((s) => s.id === 'prong-scriptlets-easylist_th'));
});

test('YouTube: ad data is stripped from the player config and API responses, video data kept', async () => {
  const page = await context.newPage();
  await page.goto(`https://www.youtube.com:${securePort}/watch?v=abc`);
  await page.waitForFunction(
    () => ['fetchAds', 'textAds', 'xhrAds'].every((k) => k in (window.results ?? {})),
    null,
    { timeout: 5000 },
  );
  const results = await page.evaluate(() => window.results);
  assert.deepEqual(results, {
    initialAds: 'undefined',
    initialPlayerAds: 'undefined',
    initialVideo: 'abc',
    fetchAds: false,
    fetchVideo: 'abc',
    textAds: false,
    xhrAds: false,
    xhrVideo: 'abc',
  });
  await waitHidden(page, 'adslot');
  // Ad pings (checked on the real URL: the test server's port would not match the rule).
  const ping = await worker.evaluate(() =>
    chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://www.youtube.com/api/stats/ads?ver=2',
      type: 'xmlhttprequest',
      initiator: 'https://www.youtube.com',
    }),
  );
  assert.equal(ping.matchedRules[0]?.rulesetId, 'prong_fixes');
  assert.notEqual(await display(page, 'content'), 'none');
  await page.close();
});

test('YouTube scriptlets do not run on other sites', async () => {
  const page = await context.newPage();
  await page.goto(`https://video.test:${securePort}/watch`);
  await page.waitForFunction(() => 'fetchAds' in (window.results ?? {}), null, { timeout: 5000 });
  const results = await page.evaluate(() => window.results);
  assert.equal(results.initialAds, 'object');
  assert.equal(results.fetchAds, true);
  await page.close();
});

// Custom-filter scriptlets are injected when the document commits: early, but (unlike
// the packaged lists) not guaranteed to beat the very first inline script.
test('custom-filter scriptlets run on their site only', async () => {
  await setCustomFilters('news.test##+js(set-constant, adBlockDetected, false)');
  const page = await context.newPage();
  await page.goto(`http://news.test:${port}/scriptlet.html`);
  await page.waitForFunction(() => document.title.startsWith('detected='));
  assert.equal(await page.title(), 'detected=false');
  await page.goto(`http://other.test:${port}/scriptlet.html`);
  await page.waitForFunction(() => document.title.startsWith('detected='));
  assert.equal(await page.title(), 'detected=true');
  await page.close();
});

test('pausing a site also stops its scriptlets', async () => {
  const options = await context.newPage();
  await options.goto(`chrome-extension://${extensionId}/options/options.html`);
  await options.evaluate(() => chrome.runtime.sendMessage({ type: 'updateAllowlist', add: ['youtube.com'] }));
  const scripts = await worker.evaluate(() => chrome.scripting.getRegisteredContentScripts());
  assert.ok(scripts.find((s) => s.id === 'prong-scriptlets-prong_fixes').excludeMatches.includes('*://*.youtube.com/*'));

  const page = await context.newPage();
  await page.goto(`https://www.youtube.com:${securePort}/watch?v=abc`);
  await page.waitForFunction(() => 'initialAds' in (window.results ?? {}), null, { timeout: 5000 });
  assert.equal(await page.evaluate(() => window.results.initialAds), 'object');
  await page.close();

  await options.evaluate(() => chrome.runtime.sendMessage({ type: 'updateAllowlist', remove: ['youtube.com'] }));
  await options.close();
});

// ---------------------------------------------------------------------------
// Procedural hiding

test('procedural selectors hide by text, by descendant and by ancestor, also later content', async () => {
  await setCustomFilters(
    [
      'news.test##div.card:has-text(Sponsored)',
      'news.test##span.tag:has-text(/^AD$/):upward(2)',
      'news.test#?#div.box:-abp-has(b.label:-abp-contains(โฆษณา))',
    ].join('\n'),
  );
  const page = await context.newPage();
  await page.goto(`http://news.test:${port}/procedural.html`);
  await waitHidden(page, 'sponsored');
  await waitHidden(page, 'post');
  await waitHidden(page, 'abp');
  await page.waitForSelector('[data-t="late"]', { state: 'attached' });
  await waitHidden(page, 'late');
  assert.notEqual(await display(page, 'normal'), 'none');
  assert.notEqual(await display(page, 'post-ok'), 'none');
  await page.close();
});

test('EasyList procedural filters are delivered to the page', async () => {
  // A real EasyList Thailand procedural filter: animedd.xyz#?#.col_del:-abp-contains(ปิดป้ายนี้)
  const page = await context.newPage();
  await page.route('**/*', (route) =>
    route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<div class="col_del" data-t="del">ปิดป้ายนี้</div><div class="col_del" data-t="keep">ข่าว</div>',
    }),
  );
  await page.goto('http://animedd.xyz/');
  await waitHidden(page, 'del');
  assert.notEqual(await display(page, 'keep'), 'none');
  await page.close();
});

// ---------------------------------------------------------------------------
// Popups

test('popups to blocked sites are closed, others stay open', async () => {
  await setCustomFilters('||popads.test^$popup');
  const page = await context.newPage();
  await page.goto(`http://news.test:${port}/popup.html`);
  const openTabs = () => worker.evaluate(async () => (await chrome.tabs.query({})).map((t) => t.url || t.pendingUrl));

  await page.click('#ok');
  await waitFor(async () => (await openTabs()).some((u) => u?.includes('friendly.test')), 'friendly popup opens');

  await page.click('#ad');
  await page.click('#list');
  await page.waitForTimeout(1500);
  const urls = await openTabs();
  assert.ok(!urls.some((u) => u?.includes('popads.test')), `custom $popup tab still open: ${urls}`);
  assert.ok(!urls.some((u) => u?.includes(easylistPopupDomain)), `EasyList $popup tab still open: ${urls}`);
  assert.ok(urls.some((u) => u?.includes('friendly.test')), 'a normal popup must stay open');
  await page.close();
});

// ---------------------------------------------------------------------------
// Report page

test('report page builds a reviewable report and a pre-filled issue link', async () => {
  const site = await context.newPage();
  await site.goto(`http://news.test:${port}/procedural.html?session=secret`);
  const tabId = await worker.evaluate(
    async () => (await chrome.tabs.query({ url: 'http://news.test/procedural.html*' }))[0].id,
  );
  const report = await context.newPage();
  await report.goto(`chrome-extension://${extensionId}/report/report.html?tab=${tabId}`);
  await report.waitForSelector('body[data-state="ready"]');
  assert.equal(await report.textContent('#site'), `http://news.test:${port}/procedural.html`); // no query
  await report.check('input[value="broken"]');
  await report.fill('#details', 'ปุ่มเล่นวิดีโอหายไป');

  const preview = await report.textContent('#preview');
  assert.match(preview, /^news\.test: Site is broken or partly unusable/);
  assert.match(preview, /ปุ่มเล่นวิดีโอหายไป/);
  assert.match(preview, /Custom filters for this site: 0/);
  assert.doesNotMatch(preview, /secret/);

  const href = new URL(await report.getAttribute('#open-issue', 'href'));
  assert.equal(`${href.origin}${href.pathname}`, 'https://github.com/easylist/easylist/issues/new');
  assert.equal(href.searchParams.get('title'), 'news.test: Site is broken or partly unusable');

  await report.check('#full-url');
  assert.match(await report.textContent('#site'), /session=secret/);
  await report.close();
  await site.close();
});
