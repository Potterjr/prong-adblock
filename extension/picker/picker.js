// Element picker, injected into the active tab from the popup.
//
// Picking:  hover highlights an element, click selects it.
// Selected: choose what to hide (this element, every GIF image, every link to the same
//           ad site…), adjust the frame with ↑/↓, press Enter or "ซ่อน".
// The picker stays open after each hide so several things can be hidden in a row;
// "เลิกทำ" undoes the last one and "เสร็จ" (or Esc while picking) closes it.
// Every hide is saved as "<host>##<selector>" in the custom filters by the worker.
(() => {
  if (window.__prongPicker) return;
  window.__prongPicker = true;

  const MAX_BOXES = 100;
  const host = document.createElement('prong-picker');
  host.setAttribute(
    'style',
    'all: initial !important; position: fixed !important; inset: 0 !important; ' +
      'z-index: 2147483647 !important; pointer-events: none !important; display: block !important;',
  );
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `
    <style>
      :host { all: initial; }
      * { box-sizing: border-box; }
      .box { position: fixed; pointer-events: none; border-radius: 2px; }
      .hover { outline: 2px solid #1570ef; background: rgb(21 112 239 / 0.14); }
      .match { outline: 2px solid #d92d20; background: rgb(217 45 32 / 0.18); }
      .panel {
        position: fixed; right: 16px; bottom: 16px; width: min(400px, calc(100vw - 32px));
        max-height: calc(100vh - 32px); overflow: auto;
        display: grid; gap: 10px; padding: 14px; pointer-events: auto;
        border-radius: 12px; border: 1px solid #2c3440; background: #14181f; color: #f2f4f7;
        box-shadow: 0 12px 32px rgb(0 0 0 / 0.35);
        font: 13px/1.5 system-ui, -apple-system, 'Segoe UI', 'Noto Sans Thai', 'Leelawadee UI', Thonburi, sans-serif;
      }
      .panel.left { right: auto; left: 16px; }
      .head { display: flex; align-items: center; gap: 8px; }
      .title { flex: 1; font-weight: 650; font-size: 14px; }
      .hint, .count, .keys, .status { color: #a3acbb; }
      .keys { font-size: 12px; }
      .note { color: #75e0a7; }
      .error { color: #fda29b; }
      .selected { display: grid; gap: 10px; }
      .chips { display: flex; flex-wrap: wrap; gap: 6px; }
      .chip {
        position: relative; display: inline-flex; align-items: center; gap: 6px;
        padding: 4px 10px; border-radius: 999px; border: 1px solid #2c3440; background: #1d232c; cursor: pointer;
      }
      .chip input { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; }
      .chip:has(input:checked) { border-color: #53b1fd; background: #12304d; }
      .chip:has(input:focus-visible) { outline: 2px solid #53b1fd; outline-offset: 2px; }
      .chip .n { color: #a3acbb; font-variant-numeric: tabular-nums; }
      input[type='text'] {
        width: 100%; min-height: 32px; padding: 0 10px; border-radius: 8px;
        border: 1px solid #2c3440; background: #1d232c; color: #f2f4f7;
        font: 12.5px/1.4 ui-monospace, 'SF Mono', Menlo, Consolas, monospace;
      }
      .actions, .foot { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
      .foot { padding-top: 10px; border-top: 1px solid #2c3440; }
      .foot .status { flex: 1; min-width: 0; }
      button {
        min-height: 32px; padding: 0 12px; border-radius: 8px; border: 1px solid #2c3440;
        background: #1d232c; color: #f2f4f7; font: inherit; font-weight: 600; cursor: pointer;
      }
      button:hover:not(:disabled) { background: #262e39; }
      button.primary { margin-left: auto; border-color: #f2f4f7; background: #f2f4f7; color: #101828; }
      button.primary:hover:not(:disabled) { background: #d0d5dd; }
      button.icon { min-height: 28px; padding: 0 8px; }
      button:disabled { opacity: 0.45; cursor: default; }
      :focus-visible { outline: 2px solid #53b1fd; outline-offset: 2px; }
      [hidden] { display: none !important; }
    </style>
    <div class="box hover" hidden></div>
    <div class="matches"></div>
    <div class="panel" role="dialog" aria-label="Prong: ซ่อนองค์ประกอบ">
      <div class="head">
        <span class="title">ซ่อนองค์ประกอบ</span>
        <button type="button" class="icon" data-action="dock" aria-label="ย้ายแผงไปอีกด้าน" title="ย้ายแผงไปอีกด้าน">⇆</button>
      </div>
      <div data-picking>
        <div class="hint">ชี้แล้วคลิกสิ่งที่ต้องการซ่อน ซ่อนได้หลายชิ้นต่อกันโดยไม่ต้องเปิดใหม่</div>
        <div class="note" data-note role="status" hidden></div>
      </div>
      <div class="selected" data-selected hidden>
        <div class="chips" role="radiogroup" aria-label="ซ่อนอะไรบ้าง" data-chips></div>
        <input type="text" data-selector spellcheck="false" autocomplete="off" aria-label="CSS selector" />
        <div class="count" data-count></div>
        <div class="actions">
          <button type="button" data-action="parent" aria-label="เลือกกรอบที่ใหญ่ขึ้น">↑ ใหญ่ขึ้น</button>
          <button type="button" data-action="child" aria-label="เลือกกรอบที่เล็กลง">↓ เล็กลง</button>
          <button type="button" data-action="repick">เลือกใหม่</button>
          <button type="button" class="primary" data-action="hide" aria-label="ซ่อน">ซ่อน</button>
        </div>
        <div class="keys">Enter ซ่อน · ↑ ↓ ปรับกรอบ · Esc เลือกใหม่</div>
      </div>
      <div class="error" data-error role="alert" hidden></div>
      <div class="foot">
        <span class="status" data-status aria-live="polite"></span>
        <button type="button" data-action="undo" aria-label="เลิกทำ">เลิกทำ</button>
        <button type="button" data-action="close" aria-label="เสร็จ">เสร็จ</button>
      </div>
    </div>`;

  const q = (selector) => root.querySelector(selector);
  const ui = {
    panel: q('.panel'),
    hover: q('.hover'),
    matches: q('.matches'),
    picking: q('[data-picking]'),
    note: q('[data-note]'),
    selected: q('[data-selected]'),
    chips: q('[data-chips]'),
    selector: q('[data-selector]'),
    count: q('[data-count]'),
    error: q('[data-error]'),
    status: q('[data-status]'),
    parent: q('[data-action="parent"]'),
    child: q('[data-action="child"]'),
    hide: q('[data-action="hide"]'),
    undo: q('[data-action="undo"]'),
  };

  let picking = true;
  let hovered = null;
  let trail = []; // [clicked element, its parent, …] as the frame grows
  let depth = 0; // index of the selected frame in `trail`
  let options = []; // suggestions for the selected frame
  const hidden = []; // selectors saved in this session, for undo
  let frame = 0;
  let busy = false;

  const current = () => trail[depth];

  // ---------------------------------------------------------------------------
  // Selectors. Prefer a stable id, then stable classes, then a short nth-of-type
  // path. Names that look machine-generated change between visits.

  const stable = (name) =>
    /^[A-Za-z_-][\w-]{0,39}$/.test(name) && !/\d{3,}/.test(name) && !/^(css|sc|jsx|emotion|styled)-/i.test(name);

  function compound(element) {
    if (element.id && stable(element.id)) return `#${CSS.escape(element.id)}`;
    const classes = [...element.classList].filter(stable).slice(0, 3);
    return element.localName + classes.map((c) => `.${CSS.escape(c)}`).join('');
  }

  const count = (selector) => {
    try {
      return document.querySelectorAll(selector).length;
    } catch {
      return -1;
    }
  };

  function buildSelector(element) {
    const own = compound(element);
    if (own.startsWith('#') || (own.includes('.') && count(own) <= 5)) return own;
    const parts = [];
    for (let node = element; node && node !== document.body && node !== document.documentElement; ) {
      let part = compound(node);
      const parent = node.parentElement;
      if (!part.startsWith('#') && parent) {
        const siblings = [...parent.children].filter((c) => c.localName === node.localName);
        if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(node) + 1})`;
      }
      parts.unshift(part);
      const candidate = parts.join(' > ');
      if (part.startsWith('#') || count(candidate) === 1 || parts.length >= 6) return candidate;
      node = parent;
    }
    // The path reaches <body> without being unique: anchor it there, so that e.g.
    // "img:nth-of-type(1)" does not also match the first image inside every link.
    const path = parts.join(' > ');
    if (!path) return own;
    const anchored = `body > ${path}`;
    return count(anchored) > 0 && count(anchored) < count(path) ? anchored : path;
  }

  const bareHost = (hostname) => hostname.toLowerCase().replace(/^www\./, '');
  const isGif = (img) => /\.gif(?:$|[?#])/i.test(img.currentSrc || img.getAttribute('src') || '');
  const only = (element, selector) => {
    const found = element.querySelectorAll(selector);
    return found.length === 1 ? found[0] : null;
  };

  /** What the user can hide for the selected frame, each with its match count. */
  function suggestionsFor(element, clicked) {
    const out = [];
    const add = (label, selector) => {
      if (!selector || out.some((o) => o.selector === selector)) return;
      const n = count(selector);
      if (n > 0) out.push({ label, selector, count: n });
    };
    add('องค์ประกอบนี้', buildSelector(element));

    const gif = [clicked, element].find((e) => e.localName === 'img' && isGif(e)) ?? only(element, 'img');
    if (gif && isGif(gif)) add('รูป GIF ทั้งหมดในหน้า', 'img[src*=".gif" i]');

    // Ad banners are usually links to the advertiser: hide every link to that site.
    const link = clicked.closest('a[href]') ?? element.closest('a[href]') ?? only(element, 'a[href]');
    if (link) {
      try {
        const url = new URL(link.href);
        const target = bareHost(url.hostname);
        const self = bareHost(location.hostname);
        if (/^https?:$/.test(url.protocol) && target && target !== self && !target.endsWith(`.${self}`)) {
          add(`ลิงก์ไปที่ ${target}`, `a[href*="${target}"]`);
        }
      } catch {
        // not a URL we can describe
      }
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Drawing

  function place(box, element) {
    const r = element.getBoundingClientRect();
    Object.assign(box.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
  }

  function drawMatches() {
    ui.error.hidden = true;
    let elements = [];
    try {
      elements = [...document.querySelectorAll(ui.selector.value)].filter((e) => e !== host);
    } catch {
      ui.matches.replaceChildren();
      ui.count.textContent = 'CSS selector ไม่ถูกต้อง';
      ui.hide.disabled = true;
      return;
    }
    const boxes = elements.slice(0, MAX_BOXES).map((element) => {
      const box = document.createElement('div');
      box.className = 'box match';
      place(box, element);
      return box;
    });
    ui.matches.replaceChildren(...boxes);
    ui.count.textContent = elements.length
      ? `จะซ่อน ${elements.length} องค์ประกอบบนหน้านี้ (กรอบสีแดง)`
      : 'ไม่ตรงกับองค์ประกอบใดเลย';
    ui.hide.disabled = busy || elements.length === 0;
  }

  function renderChips(selectedIndex) {
    const chips = options.map((option, i) => {
      const label = document.createElement('label');
      label.className = 'chip';
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'prong-scope';
      radio.value = String(i);
      radio.checked = i === selectedIndex;
      const text = document.createElement('span');
      text.textContent = option.label;
      const n = document.createElement('span');
      n.className = 'n';
      n.textContent = String(option.count);
      label.append(radio, text, n);
      return label;
    });
    ui.chips.replaceChildren(...chips);
  }

  function updateFooter() {
    ui.status.textContent = hidden.length ? `ซ่อนไปแล้ว ${hidden.length} รายการ` : 'ยังไม่ได้ซ่อนอะไร';
    ui.undo.disabled = busy || hidden.length === 0;
  }

  function redraw() {
    frame = 0;
    if (picking && hovered?.isConnected) place(ui.hover, hovered);
    if (!picking) drawMatches();
  }
  const scheduleRedraw = () => {
    frame ||= requestAnimationFrame(redraw);
  };

  // ---------------------------------------------------------------------------
  // State

  function showSelection(scope = 0) {
    picking = false;
    ui.hover.hidden = true;
    ui.picking.hidden = true;
    ui.selected.hidden = false;
    const element = current();
    options = suggestionsFor(element, trail[0]);
    renderChips(scope);
    ui.selector.value = options[scope]?.selector ?? buildSelector(element);
    const parent = element.parentElement;
    ui.parent.disabled = !parent || parent === document.body || parent === document.documentElement;
    ui.child.disabled = depth === 0;
    drawMatches();
    ui.selector.focus({ preventScroll: true });
  }

  function select(element) {
    trail = [element];
    depth = 0;
    showSelection();
  }

  function bigger() {
    const parent = current()?.parentElement;
    if (!parent || parent === document.body || parent === document.documentElement) return;
    trail = trail.slice(0, depth + 1);
    trail.push(parent);
    depth += 1;
    showSelection();
  }

  function smaller() {
    if (depth === 0) return;
    depth -= 1;
    showSelection();
  }

  function repick(note = '') {
    picking = true;
    trail = [];
    depth = 0;
    hovered = null;
    ui.matches.replaceChildren();
    ui.selected.hidden = true;
    ui.picking.hidden = false;
    ui.error.hidden = true;
    ui.note.textContent = note;
    ui.note.hidden = !note;
  }

  function close() {
    for (const [type, handler] of listeners) window.removeEventListener(type, handler, true);
    cancelAnimationFrame(frame);
    host.remove();
    delete window.__prongPicker;
  }

  function showError(message) {
    ui.error.textContent = message;
    ui.error.hidden = false;
  }

  function setBusy(value) {
    busy = value;
    if (!picking) ui.hide.disabled = value || count(ui.selector.value) <= 0;
    updateFooter();
  }

  async function send(message) {
    const response = await chrome.runtime.sendMessage(message);
    if (response === undefined) {
      // Only happens when the running service worker is older than this picker.
      throw new Error('Prong ไม่ตอบกลับ ลองกด Reload ที่ Prong ในหน้า chrome://extensions แล้วลองใหม่');
    }
    if (!response.ok) throw new Error(response.error ?? 'ไม่ทราบสาเหตุ');
    return response;
  }

  async function save() {
    if (busy || picking) return;
    const selector = ui.selector.value.trim();
    setBusy(true);
    try {
      await send({ type: 'pickedFilter', selector });
      hidden.push(selector);
      repick(`ซ่อนแล้ว ✓ คลิกชิ้นต่อไปได้เลย หรือกด “เสร็จ”`);
    } catch (error) {
      showError(`บันทึกไม่สำเร็จ: ${error.message}`);
    } finally {
      setBusy(false);
    }
  }

  async function undo() {
    const selector = hidden.at(-1);
    if (busy || !selector) return;
    setBusy(true);
    try {
      await send({ type: 'unpickedFilter', selector });
      hidden.pop();
      if (picking) repick('เลิกซ่อนรายการล่าสุดแล้ว');
    } catch (error) {
      showError(`เลิกทำไม่สำเร็จ: ${error.message}`);
    } finally {
      setBusy(false);
    }
  }

  // ---------------------------------------------------------------------------
  // Events

  const fromPanel = (event) => event.composedPath().includes(host);
  const pageElementAt = (x, y) => {
    const element = document.elementFromPoint(x, y);
    return element && element !== host && element !== document.body && element !== document.documentElement
      ? element
      : null;
  };

  const swallow = (event) => {
    if (fromPanel(event)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const consume = (event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  function onKey(event) {
    const focus = root.activeElement;
    if (event.key === 'Escape') {
      consume(event);
      if (picking) close();
      else repick();
    } else if (event.key === 'Enter' && !picking && focus?.localName !== 'button') {
      consume(event);
      if (!ui.hide.disabled) save();
    } else if (event.key === 'ArrowUp' && !picking) {
      consume(event);
      bigger();
    } else if (event.key === 'ArrowDown' && !picking) {
      consume(event);
      smaller();
    } else if (event.key === 'z' && (event.metaKey || event.ctrlKey) && picking && focus !== ui.selector) {
      consume(event);
      undo();
    }
  }

  const listeners = [
    [
      'mousemove',
      (event) => {
        if (!picking || fromPanel(event)) return;
        hovered = pageElementAt(event.clientX, event.clientY);
        ui.hover.hidden = !hovered;
        if (hovered) place(ui.hover, hovered);
      },
    ],
    [
      'click',
      (event) => {
        // Panel clicks are handled inside the shadow root (see below): from out here the
        // closed shadow root hides which button was clicked.
        if (fromPanel(event)) return;
        swallow(event);
        if (picking && !busy) {
          const element = pageElementAt(event.clientX, event.clientY);
          if (element) select(element);
        }
      },
    ],
    ['mousedown', swallow],
    ['mouseup', swallow],
    ['pointerdown', swallow],
    ['pointerup', swallow],
    ['auxclick', swallow],
    ['contextmenu', swallow],
    ['keydown', onKey],
    ['scroll', scheduleRedraw],
    ['resize', scheduleRedraw],
  ];

  // Inside the shadow root the real control is the event target. Only real user clicks
  // count, so a page script cannot press "ซ่อน" on the user's behalf.
  ui.panel.addEventListener('click', (event) => {
    if (!event.isTrusted) return;
    const action = event.target.closest('[data-action]')?.dataset.action;
    if (action === 'close') close();
    else if (action === 'dock') ui.panel.classList.toggle('left');
    else if (action === 'repick') repick();
    else if (action === 'hide' && !ui.hide.disabled) save();
    else if (action === 'undo') undo();
    else if (action === 'parent') bigger();
    else if (action === 'child') smaller();
  });
  ui.chips.addEventListener('change', (event) => {
    if (!event.isTrusted) return;
    const option = options[Number(event.target.value)];
    if (!option) return;
    ui.selector.value = option.selector;
    drawMatches();
  });
  ui.selector.addEventListener('input', () => {
    for (const radio of ui.chips.querySelectorAll('input')) radio.checked = false;
    drawMatches();
  });

  for (const [type, handler] of listeners) window.addEventListener(type, handler, true);
  updateFooter();
  document.documentElement.append(host);
})();
