// Runs at document_start in every http(s) frame, after lib/procedural.js.
//  1. Tells the service worker a document started; it injects the site's hiding CSS.
//  2. If generic hiding is on for this page, reports class and id names as elements
//     appear, so the worker injects only the generic selectors that can match.
//  3. Runs the site's procedural selectors (:has-text() …), again as the page changes.
(() => {
  const MAX_KEYS = 5000;
  const MAX_KEY_LENGTH = 256;
  const FLUSH_DELAY_MS = 50;
  const PROCEDURAL_DELAY_MS = 100;

  // Generic hiding: report class/id keys ------------------------------------
  const seen = new Set();
  let pending = [];
  let timer = 0;

  const add = (key) => {
    if (key.length > MAX_KEY_LENGTH || seen.has(key) || seen.size >= MAX_KEYS) return;
    seen.add(key);
    pending.push(key);
  };
  const collect = (element) => {
    if (element.id) add(`#${element.id}`);
    for (const name of element.classList) add(`.${name}`);
  };
  const scan = (node) => {
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    collect(node);
    if (node.firstElementChild) for (const element of node.querySelectorAll('[id],[class]')) collect(element);
  };
  const flush = () => {
    timer = 0;
    if (!pending.length) return;
    const keys = pending;
    pending = [];
    chrome.runtime.sendMessage({ type: 'genericKeys', keys }).catch(() => {});
  };
  const schedule = () => {
    if (!timer && pending.length) timer = setTimeout(flush, FLUSH_DELAY_MS);
  };

  function survey() {
    if (document.documentElement) scan(document.documentElement);
    new MutationObserver((records) => {
      for (const record of records) for (const node of record.addedNodes) scan(node);
      schedule();
    }).observe(document, { childList: true, subtree: true });
    schedule();
  }

  // Procedural hiding --------------------------------------------------------
  function runProcedural(selectors) {
    const engine = globalThis.ProngProcedural;
    if (!engine) return;
    const compiled = selectors.flatMap((selector) => {
      try {
        return [engine.compile(selector)];
      } catch {
        return []; // unsupported or malformed: skip just this one
      }
    });
    if (!compiled.length) return;

    let scheduled = 0;
    const apply = () => {
      scheduled = 0;
      for (const filter of compiled) {
        let found = [];
        try {
          found = engine.select(filter, document);
        } catch {
          continue;
        }
        for (const element of found) {
          if (filter.action === 'remove') element.remove();
          else if (element.style.getPropertyPriority('display') !== 'important') {
            element.style.setProperty('display', 'none', 'important');
          }
        }
      }
    };
    new MutationObserver(() => {
      scheduled ||= setTimeout(apply, PROCEDURAL_DELAY_MS);
    }).observe(document, { childList: true, subtree: true, characterData: true });
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', apply, { once: true });
    else apply();
  }

  chrome.runtime.sendMessage({ type: 'documentStart' }).then(
    (response) => {
      if (response?.survey) survey();
      if (response?.procedural?.length) runProcedural(response.procedural);
    },
    () => {},
  );
})();
