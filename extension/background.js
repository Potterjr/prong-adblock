// Prong service worker.
//
// Network blocking: Chrome applies the enabled static rulesets (one per filter list).
// Dynamic rules: id 1 = allowlist ("pause on this site"), ids 1000+ = custom filters.
// Element hiding: content.js reports each document start (and, for generic hiding, the
// class/id names it sees); we insert matching CSS with chrome.scripting.insertCSS,
// which is immune to the page's CSP. Procedural selectors go back to content.js.
// Scriptlets: each list's rules/scriptlets/<id>.js is registered as a MAIN-world
// content script; custom-filter scriptlets are injected as each document commits.
// Popups: new tabs a page opens are checked against $popup filters and closed.
//
// Settings live in chrome.storage.local; only this worker writes them, one change at a time.

import {
  buildCss,
  cosmeticsForPage,
  domainMatchPatterns,
  genericPath,
  keyedSelectors,
  scriptletsFor,
  shardOf,
  shardPath,
} from './lib/cosmetic.js';
import {
  compactRules,
  convertFilterList,
  parseLine,
  serializeGeneric,
  serializePopups,
  serializeScriptlets,
  serializeSpecific,
} from './lib/filter-parser.js';
import { popupBlocked } from './lib/popup.js';
import { prongScriptlets } from './lib/scriptlets.js';
import { isAllowlisted, isValidHostname, siteKey, webUrl } from './lib/site.js';

const RULESETS = chrome.runtime.getManifest().declarative_net_request.rule_resources;
const LIST_IDS = RULESETS.map((r) => r.id);
const DEFAULT_LISTS = RULESETS.filter((r) => r.enabled).map((r) => r.id);

const ALLOWLIST_RULE_ID = 1;
const ALLOWLIST_PRIORITY = 100; // above every other rule
const CUSTOM_RULE_ID_START = 1000;
const CUSTOM_PRIORITY_OFFSET = 2; // custom block 3 / allow 4: above the lists' 1 / 2
const MAX_CUSTOM_RULES = 5000;
const MAX_CUSTOM_TEXT = 500_000;
const BADGE_COLOR = '#B42318';
const SCRIPTLET_SCRIPT_PREFIX = 'prong-scriptlets-';
const POPUP_WINDOW_MS = 5000; // a new tab may start at about:blank before its real URL
const ICONS = {
  active: { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' },
  paused: { 16: 'icons/paused-16.png', 32: 'icons/paused-32.png' },
};

// ---------------------------------------------------------------------------
// Settings

let queue = Promise.resolve();
function serialized(task) {
  const run = queue.then(task);
  queue = run.catch(() => {});
  return run;
}

async function getSettings() {
  const s = await chrome.storage.local.get(['allowlist', 'enabledLists', 'customFilters']);
  return {
    allowlist: s.allowlist ?? [],
    enabledLists: s.enabledLists ?? DEFAULT_LISTS,
    customFilters: s.customFilters ?? '',
  };
}

// Allowlist -----------------------------------------------------------------

async function applyAllowlist(allowlist) {
  // Rule first: if it fails, storage still describes what Chrome is enforcing.
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [ALLOWLIST_RULE_ID],
    addRules: allowlist.length
      ? [
          {
            id: ALLOWLIST_RULE_ID,
            priority: ALLOWLIST_PRIORITY,
            action: { type: 'allowAllRequests' },
            // requestDomains also matches subdomains; main_frame covers the whole tab.
            condition: { requestDomains: allowlist, resourceTypes: ['main_frame'] },
          },
        ]
      : [],
  });
  await chrome.storage.local.set({ allowlist });
  await syncScriptlets(allowlist);
  return { allowlist };
}

/** Popup: pause (true) or resume blocking for the site `hostname` belongs to. */
async function setAllowlisted(hostname, allowlisted) {
  if (!isValidHostname(hostname)) throw new Error('ชื่อเว็บไม่ถูกต้อง');
  const { allowlist } = await getSettings();
  return applyAllowlist(
    allowlisted
      ? [...new Set([...allowlist, siteKey(hostname)])].sort()
      : // Resuming removes every entry that covers this host, including parent domains.
        allowlist.filter((site) => !isAllowlisted(hostname, [site])),
  );
}

/** Options page: add or remove exact entries. */
async function updateAllowlist({ add = [], remove = [] }) {
  const additions = add.map((h) => siteKey(String(h)));
  if (!additions.every(isValidHostname)) throw new Error('ชื่อเว็บไม่ถูกต้อง');
  const { allowlist } = await getSettings();
  const next = new Set([...allowlist, ...additions]);
  remove.forEach((site) => next.delete(site));
  return applyAllowlist([...next].sort());
}

// Filter lists ---------------------------------------------------------------

async function applyEnabledLists(ids) {
  const enabled = LIST_IDS.filter((id) => ids.includes(id));
  await chrome.declarativeNetRequest.updateEnabledRulesets({
    enableRulesetIds: enabled,
    disableRulesetIds: LIST_IDS.filter((id) => !enabled.includes(id)),
  });
  await chrome.storage.local.set({ enabledLists: enabled });
  listSourcesCache = null;
  await syncScriptlets();
  return { enabledLists: enabled };
}

async function setListEnabled(id, enabled) {
  if (!LIST_IDS.includes(id)) throw new Error('ไม่รู้จักรายการตัวกรองนี้');
  const { enabledLists } = await getSettings();
  return applyEnabledLists(enabled ? [...enabledLists, id] : enabledLists.filter((x) => x !== id));
}

// Custom filters -------------------------------------------------------------

async function setCustomFilters(text) {
  if (typeof text !== 'string') throw new Error('รูปแบบข้อมูลไม่ถูกต้อง');
  if (text.length > MAX_CUSTOM_TEXT) throw new Error('ตัวกรองยาวเกิน 500,000 ตัวอักษร');
  const { rules, cosmetic, errors, stats } = convertFilterList(text, { collectErrors: true });
  const network = compactRules(rules).map((rule, i) => ({
    ...rule,
    id: CUSTOM_RULE_ID_START + i,
    priority: rule.priority + CUSTOM_PRIORITY_OFFSET,
  }));
  if (network.length > MAX_CUSTOM_RULES) throw new Error(`กฎ network เกิน ${MAX_CUSTOM_RULES} รายการ`);

  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: existing.map((r) => r.id).filter((id) => id >= CUSTOM_RULE_ID_START),
    addRules: network,
  });
  customCosmetic = {
    specific: serializeSpecific(cosmetic),
    generic: serializeGeneric(cosmetic),
    scriptlets: serializeScriptlets(cosmetic),
    popups: serializePopups(cosmetic),
  };
  await chrome.storage.local.set({ customFilters: text, customCosmetic });
  return {
    errors,
    networkRules: network.length,
    cosmeticFilters: stats.cosmetic,
    scriptletFilters: stats.scriptlets,
    popupFilters: stats.popups,
  };
}

// Backup ---------------------------------------------------------------------

async function importSettings(data) {
  if (!data || typeof data !== 'object' || data.app !== 'prong') {
    throw new Error('ไฟล์นี้ไม่ใช่ไฟล์สำรองของ Prong');
  }
  const lists = Array.isArray(data.enabledLists) ? data.enabledLists.filter((id) => LIST_IDS.includes(id)) : DEFAULT_LISTS;
  const allowlist = Array.isArray(data.allowlist)
    ? [...new Set(data.allowlist.filter((h) => typeof h === 'string').map(siteKey).filter(isValidHostname))].sort()
    : [];
  const custom = await setCustomFilters(typeof data.customFilters === 'string' ? data.customFilters : '');
  await applyEnabledLists(lists);
  await applyAllowlist(allowlist);
  return { ...custom, enabledLists: lists, allowlist };
}

// ---------------------------------------------------------------------------
// Element hiding

const fileCache = new Map();
function loadJson(path) {
  if (!fileCache.has(path)) {
    fileCache.set(
      path,
      fetch(chrome.runtime.getURL(path))
        .then((r) => (r.ok ? r.json() : {}))
        .catch(() => ({})),
    );
  }
  return fileCache.get(path);
}

const listSource = (listId) => ({
  specific: async (domain) => (await loadJson(shardPath(listId, shardOf(domain))))[domain],
  generic: () => loadJson(genericPath(listId)),
});

let listSourcesCache = null;
let customCosmetic; // { specific, generic, scriptlets, popups } compiled from the custom filters

async function customData() {
  customCosmetic ??= (await chrome.storage.local.get('customCosmetic')).customCosmetic ?? {};
  return customCosmetic;
}

async function cosmeticSources() {
  listSourcesCache ??= chrome.declarativeNetRequest
    .getEnabledRulesets()
    .then((ids) => ids.filter((id) => LIST_IDS.includes(id)).map(listSource));
  const custom = await customData();
  return [
    ...(await listSourcesCache),
    { specific: async (domain) => custom.specific?.[domain], generic: async () => custom.generic ?? {} },
  ];
}

/** Metadata of the enabled lists (rules/lists.json). */
async function enabledListMeta() {
  const [enabled, lists] = await Promise.all([
    chrome.declarativeNetRequest.getEnabledRulesets(),
    loadJson('rules/lists.json'),
  ]);
  return (Array.isArray(lists) ? lists : []).filter((list) => enabled.includes(list.id));
}

async function documentContext(sender) {
  const tabId = sender.tab?.id;
  const frameUrl = webUrl(sender.url ?? '');
  if (tabId === undefined || tabId < 0 || !frameUrl) return null;
  // The allowlist follows the top-level page, like the allowAllRequests rule does.
  const topUrl = webUrl(sender.tab.url ?? '') ?? frameUrl;
  const { allowlist } = await getSettings();
  return {
    tabId,
    frameUrl,
    isTop: sender.frameId === 0,
    paused: isAllowlisted(topUrl.hostname, allowlist),
    target: sender.documentId ? { tabId, documentIds: [sender.documentId] } : { tabId, frameIds: [sender.frameId] },
  };
}

function injectCss(target, selectors) {
  if (!selectors.length) return Promise.resolve();
  // Fails harmlessly when the frame navigated away in the meantime.
  return chrome.scripting.insertCSS({ target, css: buildCss(selectors), origin: 'USER' }).catch(() => {});
}

/** content.js at document_start → inject site CSS; answer whether to survey for generic keys. */
async function onDocumentStart(sender) {
  const ctx = await documentContext(sender);
  if (!ctx) return { survey: false };
  if (ctx.isTop) {
    await chrome.action.setIcon({ tabId: ctx.tabId, path: ctx.paused ? ICONS.paused : ICONS.active }).catch(() => {});
  }
  if (ctx.paused) return { survey: false, procedural: [] };
  const page = await cosmeticsForPage(ctx.frameUrl.hostname, ctx.frameUrl.href, await cosmeticSources());
  await injectCss(ctx.target, page.selectors);
  return { survey: page.survey, procedural: page.procedural };
}

/** content.js reports new ".class" / "#id" keys → inject the generic selectors they unlock. */
async function onGenericKeys(sender, keys) {
  if (!Array.isArray(keys)) return;
  const ctx = await documentContext(sender);
  if (!ctx || ctx.paused) return;
  const sources = await cosmeticSources();
  const page = await cosmeticsForPage(ctx.frameUrl.hostname, ctx.frameUrl.href, sources);
  if (!page.survey) return;
  const valid = keys.filter((k) => typeof k === 'string' && k.length <= 256 && /^[.#]/.test(k)).slice(0, 5000);
  await injectCss(ctx.target, await keyedSelectors(valid, page.unhide, sources));
}

/**
 * The filter line an element-picker message stands for. The picker may only touch a
 * hiding rule for the page it runs on, so the host always comes from the sender.
 */
async function pickerLine(sender, selector) {
  const ctx = await documentContext(sender);
  if (!ctx) throw new Error('ใช้งานในหน้านี้ไม่ได้');
  const clean = typeof selector === 'string' ? selector.trim() : '';
  const hostname = ctx.frameUrl.hostname;
  const line = `${hostname}##${clean}`;
  const parsed = clean.length <= 1000 ? parseLine(line) : null;
  if (parsed?.kind !== 'cosmetic' || parsed.entries.some((e) => e.domain !== hostname || e.type !== 'hide')) {
    throw new Error('selector นี้ใช้ไม่ได้');
  }
  return { ctx, line, selector: clean };
}

/** Element picker → save "<this host>##selector" and hide it right away. */
async function onPickedFilter(sender, selector) {
  const picked = await pickerLine(sender, selector);
  const { customFilters } = await getSettings();
  if (!customFilters.split(/\r?\n/).some((l) => l.trim() === picked.line)) {
    const text = customFilters.trimEnd();
    await setCustomFilters(text ? `${text}\n${picked.line}` : picked.line);
  }
  await injectCss(picked.ctx.target, [picked.selector]);
  return { line: picked.line };
}

/** Element picker "เลิกทำ" → remove that line again and un-hide it in the page. */
async function onUnpickedFilter(sender, selector) {
  const picked = await pickerLine(sender, selector);
  const { customFilters } = await getSettings();
  const lines = customFilters.split(/\r?\n/);
  const kept = lines.filter((l) => l.trim() !== picked.line);
  if (kept.length !== lines.length) await setCustomFilters(kept.join('\n'));
  // removeCSS needs exactly what insertCSS was given.
  await chrome.scripting
    .removeCSS({ target: picked.ctx.target, css: buildCss([picked.selector]), origin: 'USER' })
    .catch(() => {});
  return { line: picked.line };
}

// ---------------------------------------------------------------------------
// Scriptlets

/**
 * Registers each enabled list's scriptlet file as a MAIN-world content script at
 * document_start, so it runs before the page's own scripts. Paused sites are excluded.
 */
async function syncScriptlets(allowlist) {
  allowlist ??= (await getSettings()).allowlist;
  const [lists, registered] = await Promise.all([enabledListMeta(), chrome.scripting.getRegisteredContentScripts()]);
  const ours = registered.map((s) => s.id).filter((id) => id.startsWith(SCRIPTLET_SCRIPT_PREFIX));
  if (ours.length) await chrome.scripting.unregisterContentScripts({ ids: ours });
  const excludeMatches = domainMatchPatterns(allowlist);
  const scripts = lists
    .filter((list) => list.scriptletMatches?.length)
    .map((list) => ({
      id: SCRIPTLET_SCRIPT_PREFIX + list.id,
      js: [`rules/scriptlets/${list.id}.js`],
      matches: list.scriptletMatches,
      ...(excludeMatches.length ? { excludeMatches } : {}),
      allFrames: true,
      runAt: 'document_start',
      world: 'MAIN',
    }));
  if (scripts.length) await chrome.scripting.registerContentScripts(scripts);
}

/**
 * Scriptlets from custom filters cannot be packaged ahead of time, so they are injected
 * as each document commits. That is early, but unlike the registered list scripts not
 * guaranteed to beat every inline script of the page.
 */
async function injectCustomScriptlets({ tabId, frameId, documentId, url }) {
  const frameUrl = webUrl(url ?? '');
  if (!frameUrl || tabId < 0) return;
  const entries = scriptletsFor((await customData()).scriptlets, frameUrl.hostname);
  if (!entries.length) return;
  const topTab = frameId === 0 ? null : await chrome.tabs.get(tabId).catch(() => null);
  const topUrl = webUrl(topTab?.url ?? '') ?? frameUrl;
  if (isAllowlisted(topUrl.hostname, (await getSettings()).allowlist)) return;
  await chrome.scripting
    .executeScript({
      target: documentId ? { tabId, documentIds: [documentId] } : { tabId, frameIds: [frameId] },
      world: 'MAIN',
      injectImmediately: true,
      func: prongScriptlets,
      args: [entries],
    })
    .catch(() => {});
}

// ---------------------------------------------------------------------------
// Popups

const pendingPopups = new Map(); // new tab id → { opener: URL, expires }

async function popupFilterSets() {
  const lists = (await enabledListMeta()).filter((list) => list.popupFilters > 0);
  const fromLists = await Promise.all(lists.map((list) => loadJson(`rules/popup/${list.id}.json`)));
  return [...fromLists, (await customData()).popups ?? null];
}

/** Checks a new tab's URL; keeps watching it for a few seconds in case it redirects. */
async function checkPopup(tabId, url) {
  const pending = pendingPopups.get(tabId);
  if (!pending) return;
  if (Date.now() > pending.expires) {
    pendingPopups.delete(tabId);
    return;
  }
  const target = webUrl(url ?? '');
  if (!target) return; // about:blank: wait for the real destination
  if (popupBlocked(target, pending.opener, await popupFilterSets())) {
    pendingPopups.delete(tabId);
    await chrome.tabs.remove(tabId).catch(() => {});
  }
}

async function onPopupCreated({ sourceTabId, sourceFrameId, tabId, url }) {
  const [frame, sourceTab] = await Promise.all([
    chrome.webNavigation.getFrame({ tabId: sourceTabId, frameId: sourceFrameId }).catch(() => null),
    chrome.tabs.get(sourceTabId).catch(() => null),
  ]);
  const opener = webUrl(frame?.url ?? '') ?? webUrl(sourceTab?.url ?? '');
  if (!opener) return;
  const top = webUrl(sourceTab?.url ?? '') ?? opener;
  if (isAllowlisted(top.hostname, (await getSettings()).allowlist)) return;
  pendingPopups.set(tabId, { opener, expires: Date.now() + POPUP_WINDOW_MS });
  await checkPopup(tabId, url);
}

chrome.webNavigation.onCreatedNavigationTarget.addListener((details) => {
  onPopupCreated(details).catch(() => {});
});
chrome.webNavigation.onBeforeNavigate.addListener(({ tabId, frameId, url }) => {
  if (frameId === 0 && pendingPopups.has(tabId)) checkPopup(tabId, url).catch(() => {});
});
chrome.webNavigation.onCommitted.addListener((details) => {
  injectCustomScriptlets(details).catch(() => {});
  if (details.frameId === 0 && pendingPopups.has(details.tabId)) checkPopup(details.tabId, details.url).catch(() => {});
});
chrome.tabs.onRemoved.addListener((tabId) => pendingPopups.delete(tabId));

// ---------------------------------------------------------------------------
// Messages

// Settings changes are accepted from extension pages (popup, options) only.
const PAGE_HANDLERS = {
  setAllowlisted: (m) => setAllowlisted(m.hostname, m.allowlisted === true),
  updateAllowlist: (m) => updateAllowlist({ add: m.add ?? [], remove: m.remove ?? [] }),
  setListEnabled: (m) => setListEnabled(m.id, m.enabled === true),
  setCustomFilters: (m) => setCustomFilters(m.text),
  importSettings: (m) => importSettings(m.data),
};

function fromExtensionPage(sender) {
  return sender.id === chrome.runtime.id && sender.url?.startsWith(chrome.runtime.getURL(''));
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const type = message?.type;
  const respond = (promise) => {
    promise.then(
      (result) => sendResponse({ ok: true, ...result }),
      (error) => sendResponse({ ok: false, error: String(error?.message ?? error) }),
    );
    return true; // async response
  };

  if (type === 'documentStart') {
    onDocumentStart(sender).then(sendResponse, () => sendResponse({ survey: false }));
    return true;
  }
  if (type === 'genericKeys') {
    onGenericKeys(sender, message.keys).catch(() => {});
    return false;
  }
  if (type === 'pickedFilter' && sender.tab) {
    return respond(serialized(() => onPickedFilter(sender, message.selector)));
  }
  if (type === 'unpickedFilter' && sender.tab) {
    return respond(serialized(() => onUnpickedFilter(sender, message.selector)));
  }
  if (Object.hasOwn(PAGE_HANDLERS, type) && fromExtensionPage(sender)) {
    return respond(serialized(() => PAGE_HANDLERS[type](message)));
  }
  return false;
});

async function setup() {
  // Chrome counts blocked requests per tab and shows the number on the icon.
  try {
    await chrome.declarativeNetRequest.setExtensionActionOptions({ displayActionCountAsBadgeText: true });
  } catch {
    // not available in every browser
  }
  await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
  // An extension update resets rulesets to the manifest defaults: restore the user's choice.
  const { enabledLists } = await chrome.storage.local.get('enabledLists');
  if (enabledLists) await applyEnabledLists(enabledLists);
  const { allowlist } = await getSettings();
  await applyAllowlist(allowlist);
}

chrome.runtime.onInstalled.addListener(() => serialized(setup));
chrome.runtime.onStartup.addListener(() => serialized(setup));
