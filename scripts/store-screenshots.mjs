#!/usr/bin/env node
// Renders the store images into store/screenshots/:
//   1-popup.png, 2-picker.png, 3-options.png, 4-report.png  (1280×800)
//   promo-small.png                                          (440×280)
// using the real extension in Playwright's Chromium and a local mock news site.
//
// Usage: npm run store:screenshots

import { createServer } from 'node:http';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const EXT = join(ROOT, 'extension');
const OUT = join(ROOT, 'store', 'screenshots');
const SIZE = { width: 1280, height: 800 };
const FONT = "system-ui, -apple-system, 'Segoe UI', 'Noto Sans Thai', 'Leelawadee UI', Thonburi, sans-serif";

const story = (title, color) => `
  <article><div class="thumb" style="background:${color}"></div>
  <h3>${title}</h3><p>รายละเอียดข่าวโดยย่อ อ่านต่อได้ในหน้าข่าวเต็ม</p></article>`;
const NEWS = `<!doctype html><meta charset="utf-8"><title>ข่าววันนี้</title>
<style>
  body { margin: 0; font: 16px/1.6 ${FONT}; background: #f6f7f9; color: #101828; }
  header { background: #b42318; color: #fff; padding: 18px 48px; font-size: 26px; font-weight: 700; }
  nav { background: #fff; padding: 12px 48px; border-bottom: 1px solid #e4e7ec; color: #5d6679; }
  main { display: grid; grid-template-columns: repeat(3, 1fr); gap: 24px; padding: 28px 48px; }
  article { background: #fff; border-radius: 12px; overflow: hidden; box-shadow: 0 1px 2px #1018280d; }
  .thumb { height: 150px; }
  h3 { margin: 12px 16px 4px; font-size: 18px; } p { margin: 0 16px 16px; color: #5d6679; }
  .ad { grid-column: 1 / -1; height: 96px; border-radius: 12px; display: grid; place-items: center;
        background: repeating-linear-gradient(45deg, #ffd54f, #ffd54f 12px, #ffca28 12px, #ffca28 24px);
        font-weight: 700; font-size: 22px; color: #7a4f01; }
</style>
<header>ข่าววันนี้</header><nav>หน้าแรก · การเมือง · เศรษฐกิจ · กีฬา · บันเทิง · เทคโนโลยี</nav>
<main>
  ${story('ฝนตกหนักหลายพื้นที่ กรมอุตุฯ เตือนช่วงสุดสัปดาห์', '#7cb8e8')}
  ${story('ตลาดหุ้นไทยปิดบวก นักลงทุนต่างชาติซื้อสุทธิ', '#9fd3a8')}
  ${story('ทีมชาติไทยเตรียมลงสนามนัดสำคัญคืนนี้', '#f4b183')}
  <div class="ad" data-ad>โฆษณา · คลิกรับโบนัส 100%</div>
  ${story('เปิดตัวรถไฟฟ้าสายใหม่ ทดลองนั่งฟรี 1 เดือน', '#c5b3e6')}
  ${story('งานกาชาดปีนี้จัดยิ่งใหญ่ ชวนเที่ยวเดินชม', '#f2d16b')}
  ${story('เคล็ดลับดูแลสุขภาพช่วงอากาศเปลี่ยน', '#a8d8d0')}
</main>`;

const PROMO = (icon) => `<!doctype html><meta charset="utf-8">
<style>
  body { margin: 0; width: 440px; height: 280px; display: grid; place-items: center;
         background: linear-gradient(135deg, #b42318, #d92d20 55%, #f04438); font-family: ${FONT}; color: #fff; }
  .row { display: flex; align-items: center; gap: 18px; }
  img { width: 88px; height: 88px; filter: drop-shadow(0 6px 12px #0003); background: #fff; border-radius: 22px; padding: 10px; }
  h1 { margin: 0; font-size: 44px; letter-spacing: .01em; } p { margin: 4px 0 0; font-size: 18px; opacity: .95; }
</style>
<div class="row"><img src="${icon}"><div><h1>Prong</h1><p>บล็อกโฆษณา เบา เร็ว เป็นส่วนตัว</p></div></div>`;

const dataUrl = (buffer) => `data:image/png;base64,${buffer.toString('base64')}`;

async function main() {
  mkdirSync(OUT, { recursive: true });
  const server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(NEWS);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const site = `http://www.khao-wannee.test:${server.address().port}/`;

  const context = await chromium.launchPersistentContext('', {
    channel: 'chromium',
    headless: true,
    viewport: SIZE,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--host-resolver-rules=MAP * 127.0.0.1'],
  });
  try {
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
    const id = new URL(worker.url()).host;
    const news = await context.newPage();
    await news.goto(site);
    const tabId = await worker.evaluate(async () => (await chrome.tabs.query({ url: 'http://www.khao-wannee.test/*' }))[0].id);

    // 1. Popup over the news page.
    const popup = await context.newPage();
    await popup.addInitScript((tabId) => {
      chrome.tabs.query = () => chrome.tabs.get(tabId).then((tab) => [tab]);
    }, tabId);
    await popup.goto(`chrome-extension://${id}/popup/popup.html`);
    await popup.waitForSelector('body[data-state="active"]');
    await popup.waitForFunction(() => document.getElementById('lists').textContent.length > 0);
    const popupShot = await popup.locator('body').screenshot();
    await popup.close();
    await news.evaluate(() => document.querySelector('[data-ad]').remove());
    const pageShot = await news.screenshot();
    const stage = await context.newPage();
    await stage.setContent(`<body style="margin:0;position:relative;width:1280px;height:800px;overflow:hidden">
      <img src="${dataUrl(pageShot)}" style="display:block">
      <img src="${dataUrl(popupShot)}" style="position:absolute;top:12px;right:24px;border-radius:10px;
        box-shadow:0 18px 48px #1018284d, 0 0 0 1px #10182814"></body>`);
    await stage.screenshot({ path: join(OUT, '1-popup.png') });

    // 2. Element picker on the ad banner.
    await news.reload();
    await worker.evaluate(async (tabId) => {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['picker/picker.js'] });
    }, tabId);
    const ad = await news.locator('[data-ad]').boundingBox();
    await news.mouse.move(ad.x + 40, ad.y + 40);
    await news.mouse.click(ad.x + 40, ad.y + 40);
    await news.waitForTimeout(200);
    await news.screenshot({ path: join(OUT, '2-picker.png') });
    await news.keyboard.press('Escape');
    await news.keyboard.press('Escape');

    // 3. Options page with a few settings filled in.
    const options = await context.newPage();
    await options.goto(`chrome-extension://${id}/options/options.html`);
    await options.waitForSelector('#lists li');
    await options.evaluate(async () => {
      await chrome.runtime.sendMessage({ type: 'updateAllowlist', add: ['bank.example.co.th'] });
      await chrome.runtime.sendMessage({
        type: 'setCustomFilters',
        text: '! ตัวกรองของฉัน\nkhao-wannee.test##.ad\nkhao-wannee.test##+js(nowoif)\n||popads.example^$popup',
      });
    });
    await options.reload();
    await options.waitForSelector('#allowlist li');
    await options.screenshot({ path: join(OUT, '3-options.png') });

    // 4. Report page.
    const report = await context.newPage();
    await report.goto(`chrome-extension://${id}/report/report.html?tab=${tabId}`);
    await report.waitForSelector('body[data-state="ready"]');
    await report.fill('#details', 'แบนเนอร์โฆษณาตรงกลางหน้ายังแสดงอยู่');
    await report.screenshot({ path: join(OUT, '4-report.png') });

    // Small promo tile.
    const promo = await context.newPage();
    await promo.setViewportSize({ width: 440, height: 280 });
    await promo.setContent(PROMO(dataUrl(readFileSync(join(EXT, 'icons', 'icon-128.png')))));
    await promo.screenshot({ path: join(OUT, 'promo-small.png') });
  } finally {
    await context.close();
    server.close();
  }
  console.log('store/screenshots/: 1-popup.png 2-picker.png 3-options.png 4-report.png promo-small.png');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
