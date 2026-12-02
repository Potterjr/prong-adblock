import { convertFilterList, parseLine } from '../lib/filter-parser.js';

const $ = (id) => document.getElementById(id);
const number = new Intl.NumberFormat('th-TH');

const REASONS = {
  'unsupported-type': 'ใช้ได้กับ popup หรือ webrtc เท่านั้น ซึ่งยังไม่รองรับ',
  regex: 'ยังไม่รองรับ regular expression (/.../)',
  'too-broad': 'กว้างเกินไป จะมีผลกับทุกคำขอ',
  'bad-pattern': 'รูปแบบ URL ไม่ถูกต้อง',
  'non-ascii': 'URL ต้องเป็นตัวอักษร ASCII',
  'entity-domain': 'ยังไม่รองรับโดเมนแบบ example.*',
  'option-mix': 'ใช้ตัวเลือกนี้ร่วมกับตัวเลือกอื่นไม่ได้',
  'extended-cosmetic': 'ยังไม่รองรับ #?#, #$# และ #%#',
  scriptlet: 'ยังไม่รองรับ scriptlet (##+js)',
  'html-filter': 'ยังไม่รองรับ HTML filter (##^)',
  'style-injection': 'ยังไม่รองรับการแก้ CSS แบบ { ... }',
  'bad-selector': 'CSS selector ไม่ถูกต้อง (เช่น วงเล็บหรือเครื่องหมายคำพูดไม่ครบคู่)',
  procedural: 'ยังไม่รองรับ selector แบบ procedural เช่น :has-text()',
  'invalid-css': 'CSS selector ไม่ถูกต้อง',
  'invalid-procedural': 'selector แบบ procedural ไม่ถูกต้อง',
  'generic-procedural': 'selector แบบ procedural ต้องระบุเว็บ เช่น example.com##…',
  'generic-scriptlet': 'scriptlet ต้องระบุเว็บ เช่น example.com##+js(…)',
  'unknown-scriptlet': 'ไม่รู้จัก scriptlet นี้',
  'bad-scriptlet': 'รูปแบบ scriptlet ไม่ถูกต้อง ต้องเป็น ##+js(ชื่อ, ค่า, …)',
  'abp-snippet': 'ยังไม่รองรับ snippet แบบ #$# ใช้ ##+js(…) แทน',
};
const describe = (reason) =>
  reason.startsWith('option:') ? `ยังไม่รองรับตัวเลือก $${reason.slice(7)}` : (REASONS[reason] ?? reason);

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showError(node, message) {
  node.textContent = message;
  node.hidden = !message;
}

async function send(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (!response?.ok) throw new Error(response?.error ?? 'ไม่มีการตอบกลับจาก service worker');
  return response;
}

// ---------------------------------------------------------------------------
// Filter lists

let listMeta = [];

async function renderLists(enabled) {
  enabled ??= await chrome.declarativeNetRequest.getEnabledRulesets();
  const items = listMeta.map((list) => {
    const input = el('input', 'switch');
    input.type = 'checkbox';
    input.setAttribute('role', 'switch');
    input.checked = enabled.includes(list.id);
    input.dataset.list = list.id;
    input.addEventListener('change', async () => {
      input.disabled = true;
      showError($('lists-error'), '');
      try {
        const { enabledLists } = await send({ type: 'setListEnabled', id: list.id, enabled: input.checked });
        await renderLists(enabledLists);
      } catch (error) {
        input.checked = !input.checked;
        showError($('lists-error'), `เปลี่ยนไม่สำเร็จ: ${error.message}`);
      } finally {
        input.disabled = false;
      }
    });

    const text = el('span', 'row-text');
    text.append(
      el('span', 'row-title', list.title),
      el('span', 'row-meta', list.description),
      el(
        'span',
        'row-meta',
        `เวอร์ชัน ${list.version} · ${number.format(list.networkRules)} กฎ network · ${number.format(list.cosmeticFilters)} ตัวกรองซ่อน`,
      ),
    );
    const label = el('label');
    label.append(text, input);
    const item = el('li');
    item.append(label);
    return item;
  });
  $('lists').replaceChildren(...items);
}

// ---------------------------------------------------------------------------
// Allowlist

function renderAllowlist(allowlist) {
  $('allow-empty').hidden = allowlist.length > 0;
  const items = allowlist.map((site) => {
    const remove = el('button', 'button', 'ลบ');
    remove.type = 'button';
    remove.setAttribute('aria-label', `ลบ ${site}`);
    remove.addEventListener('click', async () => {
      remove.disabled = true;
      try {
        renderAllowlist((await send({ type: 'updateAllowlist', remove: [site] })).allowlist);
      } catch (error) {
        remove.disabled = false;
        showError($('allow-error'), `ลบไม่สำเร็จ: ${error.message}`);
      }
    });
    const item = el('li');
    item.append(el('span', 'site', site), remove);
    return item;
  });
  $('allowlist').replaceChildren(...items);
}

$('allow-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const raw = $('allow-input').value.trim();
  if (!raw) return;
  showError($('allow-error'), '');
  let hostname;
  try {
    hostname = new URL(raw.includes('://') ? raw : `http://${raw}`).hostname;
  } catch {
    showError($('allow-error'), 'ชื่อเว็บไม่ถูกต้อง');
    return;
  }
  try {
    renderAllowlist((await send({ type: 'updateAllowlist', add: [hostname] })).allowlist);
    $('allow-input').value = '';
  } catch (error) {
    showError($('allow-error'), error.message);
  }
});

// ---------------------------------------------------------------------------
// Custom filters

let savedText = '';

/**
 * Lines that will not take effect: parser skips, selectors the CSS engine rejects, and
 * procedural selectors the page engine (lib/procedural.js) cannot compile.
 */
function problemsIn(text) {
  const problems = convertFilterList(text, { collectErrors: true }).errors;
  const probe = document.createDocumentFragment();
  text.split(/\r?\n/).forEach((line, i) => {
    const result = parseLine(line);
    if (result?.kind !== 'cosmetic') return;
    const { selector, procedural } = result.entries[0];
    try {
      if (procedural) globalThis.ProngProcedural.compile(selector);
      else probe.querySelector(selector);
    } catch {
      problems.push({ line: i + 1, text: line.trim(), reason: procedural ? 'invalid-procedural' : 'invalid-css' });
    }
  });
  return problems.sort((a, b) => a.line - b.line);
}

function renderProblems(problems) {
  const items = problems.map(({ line, text, reason }) => {
    const item = el('li');
    item.append(`บรรทัด ${line}: `, el('code', '', text), ` — ${describe(reason)}`);
    return item;
  });
  $('custom-errors').replaceChildren(...items);
}

function setStatus(message, dirty = false) {
  $('custom-status').textContent = message;
  $('custom-status').classList.toggle('dirty', dirty);
}

function loadCustom(text) {
  savedText = text;
  $('custom').value = text;
  setStatus('');
  renderProblems(problemsIn(text));
}

async function saveCustom() {
  const text = $('custom').value;
  $('custom-save').disabled = true;
  setStatus('กำลังบันทึก…');
  try {
    const result = await send({ type: 'setCustomFilters', text });
    savedText = text;
    const problems = problemsIn(text);
    renderProblems(problems);
    setStatus(
      `บันทึกแล้ว · ${number.format(result.networkRules)} กฎ network · ${number.format(result.cosmeticFilters)} ตัวกรองซ่อน` +
        (result.scriptletFilters ? ` · ${number.format(result.scriptletFilters)} scriptlet` : '') +
        (result.popupFilters ? ` · ${number.format(result.popupFilters)} popup` : '') +
        (problems.length ? ` · ใช้ไม่ได้ ${problems.length} บรรทัด` : ''),
    );
  } catch (error) {
    setStatus(`บันทึกไม่สำเร็จ: ${error.message}`, true);
  } finally {
    $('custom-save').disabled = false;
  }
}

$('custom-save').addEventListener('click', saveCustom);
$('custom').addEventListener('input', () => {
  if ($('custom').value !== savedText) setStatus('ยังไม่ได้บันทึก', true);
  else setStatus('');
});
$('custom').addEventListener('keydown', (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key === 's') {
    event.preventDefault();
    saveCustom();
  }
});

// ---------------------------------------------------------------------------
// Backup

$('export').addEventListener('click', async () => {
  const stored = await chrome.storage.local.get(['allowlist', 'customFilters']);
  const data = {
    app: 'prong',
    version: 1,
    exportedAt: new Date().toISOString(),
    enabledLists: await chrome.declarativeNetRequest.getEnabledRulesets(),
    allowlist: stored.allowlist ?? [],
    customFilters: stored.customFilters ?? '',
  };
  const link = el('a');
  link.href = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  link.download = `prong-backup-${data.exportedAt.slice(0, 10)}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
  $('backup-status').textContent = 'ส่งออกแล้ว';
});

$('import-file').addEventListener('change', async (event) => {
  const [file] = event.target.files;
  event.target.value = '';
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!confirm('การนำเข้าจะแทนที่การตั้งค่าปัจจุบันทั้งหมด ดำเนินการต่อไหม?')) return;
    const result = await send({ type: 'importSettings', data });
    await loadAll();
    $('backup-status').textContent = `นำเข้าแล้ว · เว็บที่หยุดบล็อก ${result.allowlist.length} เว็บ`;
  } catch (error) {
    $('backup-status').textContent = `นำเข้าไม่สำเร็จ: ${
      error instanceof SyntaxError ? 'ไฟล์ไม่ใช่ JSON' : error.message
    }`;
  }
});

// ---------------------------------------------------------------------------

async function loadAll() {
  listMeta = await fetch('../rules/lists.json').then((r) => r.json());
  const stored = await chrome.storage.local.get(['allowlist', 'customFilters']);
  await renderLists();
  renderAllowlist(stored.allowlist ?? []);
  loadCustom(stored.customFilters ?? '');
}

// Keep in sync with changes made elsewhere (popup toggle, element picker).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.allowlist) renderAllowlist(changes.allowlist.newValue ?? []);
  if (changes.enabledLists) renderLists();
  if (changes.customFilters && $('custom').value === savedText) loadCustom(changes.customFilters.newValue ?? '');
});

$('version').textContent = `v${chrome.runtime.getManifest().version}`;
loadAll();
