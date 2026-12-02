// Broken-site report. Opened from the popup with ?tab=<id>. Nothing is sent from here:
// the report is shown, can be copied, or opened as a pre-filled GitHub issue of the
// chosen filter list, which the user reviews and submits themselves.
import { allowlistEntryFor, webUrl } from '../lib/site.js';

const $ = (id) => document.getElementById(id);
const PROBLEMS = {
  ads: 'Ads are still shown',
  broken: 'Site is broken or partly unusable',
  'adblock-wall': 'Site asks to disable the ad blocker',
  other: 'Other problem',
};

let page; // { url: URL, lists, paused, customCount }

function browserName() {
  const ua = navigator.userAgent;
  const firefox = /Firefox\/(\d+)/.exec(ua);
  if (firefox) return `Firefox ${firefox[1]}`;
  const edge = /Edg\/(\d+)/.exec(ua);
  if (edge) return `Edge ${edge[1]}`;
  const chrome = /Chrome\/(\d+)/.exec(ua);
  return chrome ? `Chrome ${chrome[1]}` : 'unknown';
}

function reportUrl() {
  const { url } = page;
  return $('full-url').checked ? url.href : `${url.origin}${url.pathname}`;
}

function compose() {
  const problem = document.querySelector('input[name="problem"]:checked').value;
  const details = $('details').value.trim();
  const title = `${page.url.hostname}: ${PROBLEMS[problem]}`;
  const body = [
    `**Site:** ${reportUrl()}`,
    `**Problem:** ${PROBLEMS[problem]}`,
    '',
    details || '_(no description)_',
    '',
    '<details><summary>Environment</summary>',
    '',
    `- Extension: Prong ${chrome.runtime.getManifest().version}`,
    `- Browser: ${browserName()}`,
    `- Filter lists: ${page.lists.map((l) => l.title).join(', ') || 'none'}`,
    `- Blocking paused on this site: ${page.paused ? 'yes' : 'no'}`,
    `- Custom filters for this site: ${page.customCount}`,
    '',
    '</details>',
  ].join('\n');
  return { title, body };
}

function render() {
  const { title, body } = compose();
  $('site').textContent = reportUrl();
  $('preview').textContent = `${title}\n\n${body}`;
  const destination = page.destinations[$('destination').value];
  if (destination) {
    const issue = new URL(`${destination.issues}/new`);
    issue.searchParams.set('title', title);
    issue.searchParams.set('body', body);
    $('open-issue').href = issue.href;
    $('open-issue').textContent = `เปิดหน้ารายงานที่ ${destination.title}`;
  }
}

async function load() {
  const tabId = Number(new URLSearchParams(location.search).get('tab'));
  const tab = Number.isInteger(tabId) ? await chrome.tabs.get(tabId).catch(() => null) : null;
  const url = tab && webUrl(tab.url ?? '');
  if (!url) {
    document.body.dataset.state = 'missing';
    $('missing').hidden = false;
    return;
  }

  const [enabled, allLists, stored] = await Promise.all([
    chrome.declarativeNetRequest.getEnabledRulesets(),
    fetch('../rules/lists.json').then((r) => r.json()),
    chrome.storage.local.get(['allowlist', 'customFilters']),
  ]);
  const host = url.hostname;
  const customCount = (stored.customFilters ?? '')
    .split(/\r?\n/)
    .filter((line) => {
      const domains = /^([^#!\s]+)#[@?$]*#/.exec(line.trim())?.[1];
      return domains?.split(',').some((d) => d && !d.startsWith('~') && (host === d || host.endsWith(`.${d}`)));
    }).length;
  const destinations = allLists.filter((list) => list.issues);
  page = {
    url,
    lists: allLists.filter((list) => enabled.includes(list.id)),
    paused: allowlistEntryFor(host, stored.allowlist ?? []) !== undefined,
    customCount,
    destinations,
  };

  // Thai sites go to EasyList Thailand by default, everything else to EasyList.
  const preferred = /\.th$/.test(host) ? 'easylist_th' : 'easylist';
  $('destination').replaceChildren(
    ...destinations.map((list, i) => {
      const option = new Option(`${list.title} (GitHub)`, String(i));
      option.selected = list.id === preferred;
      return option;
    }),
  );
  document.body.dataset.state = 'ready';
  render();
}

for (const id of ['full-url', 'details', 'destination']) $(id).addEventListener('input', render);
for (const radio of document.querySelectorAll('input[name="problem"]')) radio.addEventListener('change', render);

$('copy').addEventListener('click', async () => {
  const { title, body } = compose();
  try {
    await navigator.clipboard.writeText(`${title}\n\n${body}`);
    $('status').textContent = 'คัดลอกแล้ว';
  } catch {
    $('status').textContent = 'คัดลอกไม่สำเร็จ เลือกข้อความในกล่องด้านบนแล้วคัดลอกเองได้';
  }
});

load();
