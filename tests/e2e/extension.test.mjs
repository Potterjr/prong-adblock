// End-to-end: loads the unpacked extension into Playwright's Chromium and drives real
// pages. Every hostname resolves to a local test server (--host-resolver-rules), so
// "ad" requests that reach the server were NOT blocked, and blocked ones never arrive.
// Tests run in order and share one browser profile.
//
// Run: npm run test:e2e   (needs `npx playwright install chromium` once)

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const EXT = fileURLToPath(new URL('../../extension/', import.meta.url));
const ALL_LISTS = ['easylist', 'easylist_th', 'easyprivacy', 'prong_fixes'];
const DEFAULT_LISTS = ['easylist', 'easylist_th', 'prong_fixes'];
const AD_PATH = '/ad--unit.htm'; // EasyList: "/ad--unit.htm|" (any site, any type)

let server;
let port;
let context;
let worker;
let extensionId;
const hits = []; // "host/path" of every request that reached the server
const fx = {}; // fixtures picked from the built rules

const reached = (fragment, since = 0) => hits.slice(since).some((h) => h.includes(fragment));
const waitFor = async (predicate, message, timeout = 5000) => {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`timed out: ${message}`);
};
const readJson = async (path) => JSON.parse(await readFile(`${EXT}${path}`, 'utf8'));
const display = (page, t) => page.$eval(`[data-t="${t}"]`, (el) => getComputedStyle(el).display);
const waitHidden = (page, t) =>
  page.waitForFunction((t) => getComputedStyle(document.querySelector(`[data-t="${t}"]`)).display === 'none', t, {
    timeout: 5000,
  });

const PAGES = {
  '/page.html': () => `<!doctype html><title>news</title>
    <script src="/app.js"></script>
    <img src="${AD_PATH}">
    <script src="http://${fx.adDomain}:${port}/serve.js"></script>
    <p data-t="content">article</p>`,
  '/cosmetic.html': () => `<!doctype html><title>cosmetic</title>
    <div class="${fx.specific.selector.slice(1)}" data-t="slot">ad slot</div><p data-t="content">article</p>`,
  '/generic.html': () => `<!doctype html><title>generic</title>
    <div class="${fx.genericKey.slice(1)}" data-t="keyed">generic ad</div>
    <div id="${fx.alwaysPrefix}1234" data-t="always">gpt ad</div>
    <div class="article-body-text" data-t="control">article</div>
    <script>
      setTimeout(() => {
        const late = document.createElement('div');
        late.className = ${JSON.stringify(fx.genericKey.slice(1))};
        late.dataset.t = 'late';
        late.textContent = 'late ad';
        document.body.append(late);
      }, 300);
    </script>`,
  '/custom.html': () => `<!doctype html><title>custom</title>
    <script src="http://custom-ad.test:${port}/x.js"></script>
    <div class="my-promo" data-t="promo">promo</div>
    <div class="${fx.genericKey.slice(1)}" data-t="keyed">generic ad</div>
    <p data-t="content">article</p>`,
  '/picker.html': () => `<!doctype html><title>picker</title>
    <div class="sponsor-strip" data-t="pick" style="width:300px;height:80px;background:#fc0">Buy now</div>
    <p data-t="content">article</p>`,
  '/picker-buttons.html': () => `<!doctype html><title>picker buttons</title>
    <section class="promo-zone" data-t="zone" style="padding:20px;background:#eee">
      <div class="promo-inner" data-t="inner" style="width:300px;height:80px;background:#fc0">Buy now</div>
    </section>
    <p data-t="content">article</p>`,
  '/picker-many.html': () => `<!doctype html><title>picker many</title>
    <style>img { display: block; margin: 8px 0; background: #fc0; }</style>
    <img src="/b1.gif" data-t="gif1" width="300" height="60">
    <img src="/b2.GIF?v=3" data-t="gif2" width="300" height="60">
    <a href="https://ads-partner.test/r?id=1" data-t="link1"><img src="/x.png" width="300" height="60"></a>
    <a href="https://www.ads-partner.test/r?id=2" data-t="link2"><img src="/y.png" width="300" height="60"></a>
    <img src="/photo.png" data-t="png" width="300" height="60">
    <p data-t="content">article</p>`,
};

/**
 * Clicks a control of the picker panel with the real mouse. The panel lives in a closed
 * shadow root, so the control is found through Chrome's accessibility tree.
 */
async function clickPanelControl(page, role, matches) {
  const cdp = await page.context().newCDPSession(page);
  const { nodes } = await cdp.send('Accessibility.getFullAXTree');
  const node = nodes.find((n) => n.role?.value === role && !n.ignored && matches(n.name?.value ?? ''));
  assert.ok(node, `picker ${role} not found`);
  const { model } = await cdp.send('DOM.getBoxModel', { backendNodeId: node.backendDOMNodeId });
  const [x1, y1, , , x3, y3] = model.border;
  await page.mouse.click((x1 + x3) / 2, (y1 + y3) / 2);
  await cdp.detach();
}
const clickPanelButton = (page, name) => clickPanelControl(page, 'button', (n) => n === name);
/** Picks one of the "what to hide" options and waits until the panel shows it selected. */
async function chooseScope(page, prefix) {
  await clickPanelControl(page, 'radio', (n) => n.startsWith(prefix));
  const cdp = await page.context().newCDPSession(page);
  await waitFor(async () => {
    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    const radio = nodes.find((n) => n.role?.value === 'radio' && (n.name?.value ?? '').startsWith(prefix));
    return radio?.properties?.find((p) => p.name === 'checked')?.value?.value === 'true';
  }, `option "${prefix}" selected`);
  await cdp.detach();
}
const savedFilters = async () => (await worker.evaluate(() => chrome.storage.local.get('customFilters'))).customFilters;

async function openPicker(page, path) {
  await worker.evaluate(async (path) => {
    const [tab] = await chrome.tabs.query({ url: `http://news.test${path}*` });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['picker/picker.js'] });
  }, path);
  await page.waitForSelector('prong-picker', { state: 'attached' });
}

async function pickAt(page, t) {
  const box = await page.locator(`[data-t="${t}"]`).boundingBox();
  await page.mouse.move(box.x + 20, box.y + 20);
  await page.mouse.click(box.x + 20, box.y + 20);
}

async function pickFixtures() {
  // A plain ".class" site-specific selector on a two-label .com domain.
  for (const list of ['easylist_th', 'easylist']) {
    const dir = `rules/cosmetic/${list}/`;
    for (const file of (await readdir(EXT + dir)).filter((f) => /^\d\d\.json$/.test(f)).sort()) {
      const shard = await readJson(dir + file);
      for (const [domain, entry] of Object.entries(shard)) {
        const selector = entry.h?.find((s) => /^\.[a-z][\w-]*$/i.test(s));
        if (selector && !entry.u && /^[a-z0-9-]+\.com$/.test(domain)) fx.specific ??= { domain, selector };
      }
    }
  }
  const generic = await readJson('rules/cosmetic/easylist/generic.json');
  fx.genericKey = Object.keys(generic.keyed).find((k) => /^\.[a-z][a-z0-9-]{4,}$/.test(k) && generic.keyed[k].includes(k));
  fx.alwaysPrefix = generic.always.map((s) => /^\[id\^="([A-Za-z_-][\w-]*)"\]$/.exec(s)?.[1]).find(Boolean);

  const plainDomain = (rules) =>
    rules
      .find((r) => r.action.type === 'block' && r.condition.requestDomains && Object.keys(r.condition).length === 1)
      ?.condition.requestDomains.find((d) => d.split('.').length === 2);
  fx.adDomain = plainDomain(await readJson('rules/easylist.json'));
  fx.privacyDomain = plainDomain(await readJson('rules/easyprivacy.json'));
  for (const key of ['specific', 'genericKey', 'alwaysPrefix', 'adDomain', 'privacyDomain']) {
    assert.ok(fx[key], `could not pick fixture "${key}" from the built rules`);
  }
}

async function openOptions() {
  const page = await context.newPage();
  page.on('pageerror', (e) => assert.fail(`options page error: ${e.message}`));
  await page.goto(`chrome-extension://${extensionId}/options/options.html`);
  await page.waitForSelector('#lists li');
  return page;
}

const enabledRulesets = () => worker.evaluate(() => chrome.declarativeNetRequest.getEnabledRulesets());
const matchedRuleset = (url, type) =>
  worker.evaluate(
    ({ url, type }) =>
      chrome.declarativeNetRequest
        .testMatchOutcome({ url, type, initiator: 'https://news.test' })
        .then((r) => r.matchedRules[0]?.rulesetId ?? null),
    { url, type },
  );

before(async () => {
  await pickFixtures();
  server = createServer((req, res) => {
    hits.push(`${req.headers.host.split(':')[0]}${req.url}`);
    const page = PAGES[req.url.split('?')[0]];
    res.writeHead(200, { 'content-type': page ? 'text/html' : 'text/plain', 'cache-control': 'no-store' });
    res.end(page ? page() : '');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;

  context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    acceptDownloads: true,
    args: [
      `--disable-extensions-except=${EXT}`,
      `--load-extension=${EXT}`,
      '--host-resolver-rules=MAP * 127.0.0.1',
      '--disable-features=HttpsUpgrades',
    ],
  });
  [worker] = context.serviceWorkers();
  worker ??= await context.waitForEvent('serviceworker');
  extensionId = new URL(worker.url()).host;
});

after(async () => {
  await context?.close();
  server?.close();
});

// ---------------------------------------------------------------------------
// Rulesets

test('default lists are enabled, EasyPrivacy is off', async () => {
  assert.deepEqual((await enabledRulesets()).sort(), DEFAULT_LISTS);
});

test('Chrome indexes every generated rule of every list (none dropped as invalid)', async () => {
  let generated = 0;
  for (const id of ALL_LISTS) generated += (await readJson(`rules/${id}.json`)).length;
  const indexed = await worker.evaluate(async (ids) => {
    const dnr = chrome.declarativeNetRequest;
    const before = await dnr.getEnabledRulesets();
    await dnr.updateEnabledRulesets({ disableRulesetIds: ids });
    const none = await dnr.getAvailableStaticRuleCount();
    await dnr.updateEnabledRulesets({ enableRulesetIds: ids });
    const all = await dnr.getAvailableStaticRuleCount();
    await dnr.updateEnabledRulesets({ disableRulesetIds: ids.filter((id) => !before.includes(id)) });
    return none - all;
  }, ALL_LISTS);
  assert.equal(indexed, generated);
  assert.deepEqual((await enabledRulesets()).sort(), DEFAULT_LISTS);
});

test('testMatchOutcome: ad URLs match, normal URLs do not', async () => {
  assert.equal(await matchedRuleset(`https://news.test${AD_PATH}`, 'image'), 'easylist');
  assert.equal(await matchedRuleset(`https://${fx.adDomain}/serve.js`, 'script'), 'easylist');
  assert.equal(await matchedRuleset('https://news.test/app.js', 'script'), null);
});

test('blocks ad requests on a real page before they reach the network', async () => {
  const page = await context.newPage();
  const failed = [];
  page.on('requestfailed', (r) => failed.push(`${r.url()} ${r.failure()?.errorText}`));
  await page.goto(`http://news.test:${port}/page.html`);

  assert.ok(reached('news.test/app.js'), 'first-party script should load');
  assert.ok(!reached(AD_PATH), 'ad path must not reach the server');
  assert.ok(!reached(`${fx.adDomain}/serve.js`), 'ad domain must not reach the server');
  assert.ok(failed.some((f) => f.includes(AD_PATH) && f.includes('ERR_BLOCKED_BY_CLIENT')), failed.join('\n'));
  await page.close();
});

// ---------------------------------------------------------------------------
// Element hiding

test('hides site-specific ad slots only on their site', async () => {
  const page = await context.newPage();
  await page.goto(`http://${fx.specific.domain}:${port}/cosmetic.html`);
  await waitHidden(page, 'slot');
  assert.notEqual(await display(page, 'content'), 'none');

  await page.goto(`http://unrelated.test:${port}/cosmetic.html`);
  await page.waitForTimeout(500);
  assert.notEqual(await display(page, 'slot'), 'none');
  await page.close();
});

test('generic hiding: keyed, late-inserted and always-on selectors on any site', async () => {
  const page = await context.newPage();
  await page.goto(`http://generic.test:${port}/generic.html`);
  await waitHidden(page, 'keyed');
  await waitHidden(page, 'always');
  await page.waitForSelector('[data-t="late"]', { state: 'attached' });
  await waitHidden(page, 'late');
  assert.notEqual(await display(page, 'control'), 'none');
  await page.close();
});

// ---------------------------------------------------------------------------
// Popup

test('popup pauses and resumes blocking on the current site', async () => {
  const news = await context.newPage();
  await news.goto(`http://news.test:${port}/page.html`);
  const tabId = await worker.evaluate(
    async () => (await chrome.tabs.query({ url: 'http://news.test/page.html*' }))[0].id,
  );

  // Opened as a tab, the popup's "active tab" would be itself; point it at the news tab.
  const popup = await context.newPage();
  const errors = [];
  popup.on('pageerror', (e) => errors.push(e.message));
  await popup.addInitScript((id) => {
    chrome.tabs.query = () => chrome.tabs.get(id).then((tab) => [tab]);
  }, tabId);
  await popup.goto(`chrome-extension://${extensionId}/popup/popup.html`);
  await popup.waitForSelector('body[data-state="active"]');
  assert.equal(await popup.textContent('#host'), 'news.test');
  assert.equal(await popup.isChecked('#toggle'), true);
  await popup.waitForFunction(() => document.getElementById('lists').textContent.includes('EasyList Thailand'));

  // Pause: rule + storage updated, the news tab reloads and the ad now gets through.
  let mark = hits.length;
  await popup.click('.toggle-row');
  await popup.waitForSelector('body[data-state="paused"]');
  assert.deepEqual(await worker.evaluate(() => chrome.storage.local.get('allowlist')), { allowlist: ['news.test'] });
  await waitFor(() => reached(AD_PATH, mark), 'ad should load while paused');

  // Resume: everything is blocked again after the automatic reload.
  mark = hits.length; // before the click: the popup reloads the tab right away
  await popup.click('.toggle-row');
  await popup.waitForSelector('body[data-state="active"]');
  await waitFor(() => reached('news.test/app.js', mark), 'news tab should reload');
  await news.waitForLoadState('load');
  assert.ok(!reached(AD_PATH, mark), 'ad must be blocked again');

  assert.deepEqual(errors, []);
  await popup.close();
  await news.close();
});

// ---------------------------------------------------------------------------
// Options page

test('options: switching EasyPrivacy on and off', async () => {
  const options = await openOptions();
  const privacyUrl = `https://${fx.privacyDomain}/collect.js`;
  assert.equal(await matchedRuleset(privacyUrl, 'script'), null);

  await options.click('[data-list="easyprivacy"]');
  await waitFor(async () => (await enabledRulesets()).includes('easyprivacy'), 'EasyPrivacy enabled');
  assert.equal(await matchedRuleset(privacyUrl, 'script'), 'easyprivacy');
  assert.deepEqual(
    (await worker.evaluate(() => chrome.storage.local.get('enabledLists'))).enabledLists.sort(),
    ALL_LISTS,
  );

  await options.click('[data-list="easyprivacy"]');
  await waitFor(async () => !(await enabledRulesets()).includes('easyprivacy'), 'EasyPrivacy disabled');
  assert.equal(await options.isChecked('[data-list="easyprivacy"]'), false);
  await options.close();
});

test('options: custom filters block, hide, switch off generic hiding and report bad lines', async () => {
  const options = await openOptions();
  await options.fill(
    '#custom',
    [
      '! my filters',
      '||custom-ad.test^',
      'news.test##.my-promo',
      '@@||ghide.test^$generichide',
      '/unsupported-regex/',
      'news.test##div[',
    ].join('\n'),
  );
  await options.click('#custom-save');
  await options.waitForFunction(() => document.getElementById('custom-status').textContent.startsWith('บันทึกแล้ว'));
  assert.equal(await options.locator('#custom-errors li').count(), 2);
  assert.match(await options.textContent('#custom-errors'), /บรรทัด 5.*regular expression/s);
  assert.match(await options.textContent('#custom-errors'), /บรรทัด 6.*CSS selector/s);
  await options.close();

  const page = await context.newPage();
  const mark = hits.length;
  await page.goto(`http://news.test:${port}/custom.html`);
  assert.ok(!reached('custom-ad.test/x.js', mark), 'custom network filter must block');
  await waitHidden(page, 'promo');
  await waitHidden(page, 'keyed');

  // "@@||ghide.test^$generichide": generic hiding is off there, specific still works.
  await page.goto(`http://ghide.test:${port}/custom.html`);
  await page.waitForTimeout(500);
  assert.notEqual(await display(page, 'keyed'), 'none');
  await page.close();
});

test('options: allowlist entries can be added and removed', async () => {
  const options = await openOptions();
  await options.fill('#allow-input', 'https://WWW.Example.com/some/page');
  await options.click('#allow-form button');
  await options.waitForSelector('#allowlist li');
  assert.equal(await options.textContent('#allowlist .site'), 'example.com');
  const rules = await worker.evaluate(() => chrome.declarativeNetRequest.getDynamicRules());
  assert.deepEqual(rules.find((r) => r.id === 1).condition.requestDomains, ['example.com']);

  await options.click('#allowlist button');
  await options.waitForSelector('#allow-empty:not([hidden])');
  const after = await worker.evaluate(() => chrome.declarativeNetRequest.getDynamicRules());
  assert.ok(!after.some((r) => r.id === 1));
  await options.close();
});

test('options: export and import round-trip the settings', async () => {
  const options = await openOptions();
  const [download] = await Promise.all([options.waitForEvent('download'), options.click('#export')]);
  const file = await download.path();
  const data = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(data.app, 'prong');
  assert.match(data.customFilters, /custom-ad\.test/);

  // Wipe the custom filters, then restore them from the file.
  await options.fill('#custom', '');
  await options.click('#custom-save');
  await options.waitForFunction(() => document.getElementById('custom-status').textContent.startsWith('บันทึกแล้ว'));
  const customRules = () =>
    worker.evaluate(async () => (await chrome.declarativeNetRequest.getDynamicRules()).filter((r) => r.id >= 1000));
  assert.deepEqual(await customRules(), []);

  options.once('dialog', (dialog) => dialog.accept());
  await options.setInputFiles('#import-file', file);
  await options.waitForFunction(() => document.getElementById('backup-status').textContent.startsWith('นำเข้าแล้ว'));
  assert.match(await options.inputValue('#custom'), /custom-ad\.test/);
  assert.ok((await customRules()).length > 0);
  await options.close();
});

// ---------------------------------------------------------------------------
// Element picker

test('element picker: Enter hides and saves, the picker stays open, Esc closes', async () => {
  const page = await context.newPage();
  await page.goto(`http://news.test:${port}/picker.html`);
  await openPicker(page, '/picker.html');
  await pickAt(page, 'pick');
  await page.keyboard.press('Enter'); // the selector field has focus after a pick

  await waitHidden(page, 'pick');
  assert.notEqual(await display(page, 'content'), 'none');
  assert.match(await savedFilters(), /^news\.test##.*sponsor-strip/m);
  // Still open for the next pick; Esc while picking closes it.
  assert.equal(await page.evaluate(() => !!document.querySelector('prong-picker')), true);
  await page.keyboard.press('Escape');
  await page.waitForSelector('prong-picker', { state: 'detached' });

  // It stays hidden after a reload (saved, not just injected).
  await page.reload();
  await waitHidden(page, 'pick');
  await page.close();
});

test('element picker buttons: pick again, bigger frame, hide, undo, done (real mouse clicks)', async () => {
  const page = await context.newPage();
  await page.goto(`http://news.test:${port}/picker-buttons.html`);
  const before = await savedFilters();
  await openPicker(page, '/picker-buttons.html');

  // "เลือกใหม่" goes back to picking without saving anything.
  await pickAt(page, 'inner');
  await clickPanelButton(page, 'เลือกใหม่');
  assert.equal(await savedFilters(), before);
  assert.notEqual(await display(page, 'inner'), 'none');

  // "เลือกกรอบที่ใหญ่ขึ้น" moves to the parent, "ซ่อน" saves and hides it.
  await pickAt(page, 'inner');
  await clickPanelButton(page, 'เลือกกรอบที่ใหญ่ขึ้น');
  await clickPanelButton(page, 'ซ่อน');
  await waitHidden(page, 'zone');
  assert.notEqual(await display(page, 'content'), 'none');
  assert.match(await savedFilters(), /^news\.test##.*promo-zone/m);

  // "เลิกทำ" removes the line again and shows the element.
  await clickPanelButton(page, 'เลิกทำ');
  await page.waitForFunction(() => getComputedStyle(document.querySelector('[data-t="zone"]')).display !== 'none');
  assert.equal(await savedFilters(), before);

  // Arrow keys move the frame up and back down before hiding.
  await pickAt(page, 'inner');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await waitHidden(page, 'inner');
  assert.notEqual(await display(page, 'zone'), 'none');
  assert.match(await savedFilters(), /^news\.test##.*promo-inner/m);

  await clickPanelButton(page, 'เสร็จ');
  await page.waitForSelector('prong-picker', { state: 'detached' });
  await page.close();
});

test('element picker: hide every GIF and every link to an ad site in one session', async () => {
  const page = await context.newPage();
  await page.goto(`http://news.test:${port}/picker-many.html`);
  await openPicker(page, '/picker-many.html');

  await pickAt(page, 'gif1');
  await chooseScope(page, 'รูป GIF ทั้งหมดในหน้า');
  await page.keyboard.press('Enter');
  await waitHidden(page, 'gif1');
  await waitHidden(page, 'gif2');
  assert.notEqual(await display(page, 'png'), 'none');

  await pickAt(page, 'link1');
  await chooseScope(page, 'ลิงก์ไปที่ ads-partner.test');
  await clickPanelButton(page, 'ซ่อน');
  await waitHidden(page, 'link1');
  await waitHidden(page, 'link2');
  assert.notEqual(await display(page, 'png'), 'none');
  assert.notEqual(await display(page, 'content'), 'none');

  await clickPanelButton(page, 'เสร็จ');
  await page.waitForSelector('prong-picker', { state: 'detached' });
  const saved = await savedFilters();
  assert.match(saved, /^news\.test##img\[src\*="\.gif" i\]$/m);
  assert.match(saved, /^news\.test##a\[href\*="ads-partner\.test"\]$/m);

  await page.reload();
  await waitHidden(page, 'gif2');
  await waitHidden(page, 'link2');
  await page.close();
});

test('element picker ignores clicks a page script fakes on it', async () => {
  const page = await context.newPage();
  await page.goto(`http://news.test:${port}/picker-buttons.html`);
  const before = (await worker.evaluate(() => chrome.storage.local.get('customFilters'))).customFilters;
  await openPicker(page, '/picker-buttons.html');
  await pickAt(page, 'content');
  // The page can reach the picker's host element but not the buttons in the closed root;
  // synthetic clicks at the panel's position must not save anything.
  await page.evaluate(() => {
    const target = document.elementFromPoint(innerWidth - 40, innerHeight - 40);
    target.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true, clientX: innerWidth - 40, clientY: innerHeight - 40 }));
  });
  await page.waitForTimeout(300);
  assert.equal((await worker.evaluate(() => chrome.storage.local.get('customFilters'))).customFilters, before);
  assert.equal(await page.evaluate(() => !!document.querySelector('prong-picker')), true);
  await page.keyboard.press('Escape');
  await page.close();
});

// ---------------------------------------------------------------------------
// Guards and assets

test('active and paused toolbar icons load', async () => {
  const page = await context.newPage();
  await page.goto(`http://news.test:${port}/page.html`);
  await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'http://news.test/page.html*' });
    // Same paths as ICONS in background.js; setIcon rejects if an image cannot load.
    await chrome.action.setIcon({ tabId: tab.id, path: { 16: 'icons/paused-16.png', 32: 'icons/paused-32.png' } });
    await chrome.action.setIcon({ tabId: tab.id, path: { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' } });
  });
  await page.close();
});

test('content scripts cannot change settings', async () => {
  const page = await context.newPage();
  await page.goto(`http://news.test:${port}/page.html`);
  const result = await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'http://news.test/page.html*' });
    // Runs in the extension's ISOLATED world on the page, i.e. as a content script.
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async () => {
        const attempts = [
          { type: 'setAllowlisted', hostname: 'news.test', allowlisted: true },
          { type: 'setCustomFilters', text: '||evil.test^' },
          { type: 'setListEnabled', id: 'easylist', enabled: false },
        ];
        const out = [];
        for (const message of attempts) {
          out.push(await chrome.runtime.sendMessage(message).then((r) => r?.ok ?? 'no response', () => 'rejected'));
        }
        return out;
      },
    });
    const stored = await chrome.storage.local.get(['allowlist', 'customFilters']);
    return { result, stored, enabled: await chrome.declarativeNetRequest.getEnabledRulesets() };
  });
  assert.ok(!result.result.includes(true), JSON.stringify(result));
  assert.deepEqual(result.stored.allowlist, []);
  assert.doesNotMatch(result.stored.customFilters, /evil\.test/);
  assert.ok(result.enabled.includes('easylist'));
  await page.close();
});
