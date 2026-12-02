import { allowlistEntryFor, webUrl } from '../lib/site.js';

const $ = (id) => document.getElementById(id);
const view = {
  host: $('host'),
  statusText: $('status-text'),
  detail: $('detail'),
  toggle: $('toggle'),
  pick: $('pick'),
  error: $('error'),
  version: $('version'),
  lists: $('lists'),
};

let tab;
let url;

function render(allowlist) {
  const entry = allowlistEntryFor(url.hostname, allowlist);
  const paused = entry !== undefined;
  document.body.dataset.state = paused ? 'paused' : 'active';
  view.host.textContent = url.hostname;
  view.host.title = url.hostname;
  view.statusText.textContent = paused ? 'หยุดบล็อกบนเว็บนี้อยู่' : 'กำลังบล็อกโฆษณา';
  view.detail.textContent = paused
    ? `โฆษณาบน ${entry} และโดเมนย่อยจะแสดงตามปกติ`
    : 'ตัวเลขบนไอคอนคือจำนวนคำขอที่ถูกบล็อกในแท็บนี้';
  view.toggle.checked = !paused;
}

function showError(message) {
  view.error.textContent = message;
  view.error.hidden = false;
}

async function renderLists() {
  const [enabled, lists] = await Promise.all([
    chrome.declarativeNetRequest.getEnabledRulesets(),
    fetch('../rules/lists.json').then((r) => r.json()),
  ]);
  const titles = lists.filter((l) => enabled.includes(l.id)).map((l) => l.title);
  view.lists.textContent = titles.length ? `ตัวกรอง: ${titles.join(' · ')}` : 'ไม่ได้เปิดตัวกรองใดเลย';
  view.lists.title = view.lists.textContent;
}

async function init() {
  view.version.textContent = `v${chrome.runtime.getManifest().version}`;
  renderLists().catch(() => {});
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  url = tab ? webUrl(tab.url ?? '') : null;
  if (!url) {
    document.body.dataset.state = 'unsupported';
    return;
  }
  const { allowlist = [] } = await chrome.storage.local.get('allowlist');
  render(allowlist);
}

view.toggle.addEventListener('change', async () => {
  const allowlisted = !view.toggle.checked;
  view.toggle.disabled = true;
  view.error.hidden = true;
  try {
    let response;
    try {
      response = await chrome.runtime.sendMessage({ type: 'setAllowlisted', hostname: url.hostname, allowlisted });
    } catch (error) {
      response = { ok: false, error: error.message };
    }
    if (!response?.ok) {
      view.toggle.checked = allowlisted; // revert the switch
      showError(`บันทึกไม่สำเร็จ: ${response?.error ?? 'ไม่มีการตอบกลับ'}`);
      return;
    }
    render(response.allowlist);
    // Rules apply to new requests only, so reload to show the page in its new state.
    await chrome.tabs.reload(tab.id).catch(() => showError('บันทึกแล้ว แต่โหลดหน้าใหม่ไม่สำเร็จ กรุณารีเฟรชเอง'));
  } finally {
    view.toggle.disabled = false;
  }
});

view.pick.addEventListener('click', async () => {
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['picker/picker.js'] });
    window.close();
  } catch (error) {
    showError(`เปิดตัวเลือกองค์ประกอบไม่ได้: ${error.message}`);
  }
});

$('report').addEventListener('click', async () => {
  await chrome.tabs.create({ url: chrome.runtime.getURL(`report/report.html?tab=${tab.id}`) });
  window.close();
});

$('open-options').addEventListener('click', () => {
  chrome.runtime.openOptionsPage();
  window.close();
});

init().catch((error) => {
  document.body.dataset.state = 'unsupported';
  showError(`เปิดหน้าต่างไม่สำเร็จ: ${error.message}`);
});
