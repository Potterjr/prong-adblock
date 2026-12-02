// Scriptlets: small functions run in the page's own JavaScript world (MAIN) before its
// scripts, to defuse ad and anti-adblock code. Syntax follows uBlock Origin:
//   example.com##+js(set-constant, adBlockDetected, false)
//
// prongScriptlets() must stay self-contained (no references outside its body): the
// build script embeds its source in rules/scriptlets/<list>.js, and the service worker
// passes it to chrome.scripting.executeScript({ func, args }) for custom filters.
//
// entries: [[name, ...args], ...] with canonical names (see SCRIPTLETS in filter-parser.js).
export function prongScriptlets(entries) {
  const nativeParse = JSON.parse;

  /** "" or "*" → always; "/re/flags" → regex; "!x" → negation; else substring. */
  const matcher = (pattern) => {
    let text = pattern ?? '';
    if (text === '' || text === '*') return () => true;
    const negate = text.startsWith('!');
    if (negate) text = text.slice(1);
    const regex = /^\/(.+)\/([imsu]*)$/.exec(text);
    const re = regex ? new RegExp(regex[1], regex[2]) : null;
    const test = re ? (s) => re.test(String(s)) : (s) => String(s).includes(text);
    return negate ? (s) => !test(s) : test;
  };
  const urlMatcher = (props) => matcher((props ?? '').replace(/^url:/, ''));
  const named = (list) => {
    const out = {};
    for (let i = 0; i + 1 < list.length; i += 2) out[list[i]] = list[i + 1];
    return out;
  };
  const isObject = (v) => v !== null && (typeof v === 'object' || typeof v === 'function');
  const requestUrl = (input) => (input instanceof Request ? input.url : String(input));

  const CONSTANTS = {
    undefined: () => undefined,
    false: () => false,
    true: () => true,
    null: () => null,
    '': () => '',
    emptyStr: () => '',
    emptyObj: () => ({}),
    emptyArr: () => [],
    '{}': () => ({}),
    '[]': () => [],
    noopFunc: () => function () {},
    trueFunc: () => () => true,
    falseFunc: () => () => false,
    noopPromiseResolve: () => () => Promise.resolve(),
  };
  const constant = (raw) => {
    if (Object.hasOwn(CONSTANTS, raw)) return { value: CONSTANTS[raw]() };
    if (/^-?\d{1,5}$/.test(raw)) return { value: Number(raw) };
    return null;
  };

  /**
   * Defines `leaf(owner, name)` on the last property of a dotted chain. Missing
   * intermediate objects are trapped, so the leaf is defined as soon as the page
   * assigns them (e.g. "var ytInitialPlayerResponse = {...}").
   */
  const trapChain = (owner, chain, leaf) => {
    const dot = chain.indexOf('.');
    if (dot === -1) {
      try {
        Object.defineProperty(owner, chain, { configurable: true, enumerable: true, ...leaf(owner, chain) });
      } catch {
        // non-configurable property: nothing we can do
      }
      return;
    }
    const name = chain.slice(0, dot);
    const rest = chain.slice(dot + 1);
    let value = owner[name];
    if (isObject(value)) {
      trapChain(value, rest, leaf);
      return;
    }
    // Several scriptlets may wait on the same missing object (e.g. three set-constant
    // rules under ytInitialPlayerResponse): chain onto an earlier trap instead of
    // replacing it.
    const previous = Object.getOwnPropertyDescriptor(owner, name);
    const previousSet = previous?.set;
    const previousGet = previous?.get;
    try {
      Object.defineProperty(owner, name, {
        configurable: true,
        enumerable: true,
        get: () => (previousGet ? previousGet.call(owner) : value),
        set: (next) => {
          if (previousSet) previousSet.call(owner, next);
          else value = next;
          if (isObject(next)) trapChain(next, rest, leaf);
        },
      });
    } catch {
      // ignore
    }
  };

  // JSON pruning: "a.b c.[].d" — space-separated paths, "[]" = every array item / value.
  const pruner = (prunePaths, needlePaths) => {
    const prune = (prunePaths ?? '').split(/\s+/).filter(Boolean);
    const needles = (needlePaths ?? '').split(/\s+/).filter(Boolean);
    const walk = (obj, segments, onLeaf) => {
      if (!isObject(obj)) return false;
      const [head, ...rest] = segments;
      if (head === '[]') {
        let found = false;
        for (const value of Object.values(obj)) found = walk(value, rest, onLeaf) || found;
        return found;
      }
      if (rest.length === 0) {
        if (!(head in obj)) return false;
        onLeaf(obj, head);
        return true;
      }
      return walk(obj[head], rest, onLeaf);
    };
    return (obj) => {
      if (!isObject(obj) || prune.length === 0) return obj;
      if (needles.length && !needles.every((p) => walk(obj, p.split('.'), () => {}))) return obj;
      for (const path of prune) walk(obj, path.split('.'), (owner, key) => delete owner[key]);
      return obj;
    };
  };

  const prunedResponse = async (response, prune) => {
    try {
      const data = prune(nativeParse(await response.clone().text()));
      const out = new Response(JSON.stringify(data), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
      Object.defineProperties(out, {
        url: { value: response.url },
        type: { value: response.type },
        redirected: { value: response.redirected },
      });
      return out;
    } catch {
      return response;
    }
  };

  const onDom = (apply) => {
    let timer = 0;
    const run = () => {
      timer = 0;
      apply();
    };
    const start = () => {
      run();
      new MutationObserver(() => {
        timer ||= setTimeout(run, 100);
      }).observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
    else start();
  };

  const handlers = {
    'set-constant'(chain, raw) {
      const parsed = constant(raw ?? '');
      if (!chain || !parsed) return;
      trapChain(window, chain, () => ({ get: () => parsed.value, set: () => {} }));
    },

    'abort-on-property-read'(chain) {
      if (!chain) return;
      trapChain(window, chain, () => ({
        get: () => {
          throw new ReferenceError('blocked by Prong');
        },
        set: () => {},
      }));
    },

    'abort-on-property-write'(chain) {
      if (!chain) return;
      trapChain(window, chain, () => ({
        get: () => undefined,
        set: () => {
          throw new ReferenceError('blocked by Prong');
        },
      }));
    },

    'abort-current-script'(chain, needle) {
      if (!chain) return;
      const test = matcher(needle);
      const self = document.currentScript;
      const shouldAbort = () => {
        const script = document.currentScript;
        if (!script || script === self) return false;
        return test(script.src || script.textContent || '');
      };
      trapChain(window, chain, (owner, name) => {
        let value = owner[name];
        return {
          get: () => {
            if (shouldAbort()) throw new ReferenceError('blocked by Prong');
            return value;
          },
          set: (next) => {
            if (shouldAbort()) throw new ReferenceError('blocked by Prong');
            value = next;
          },
        };
      });
    },

    'json-prune'(prunePaths, needlePaths) {
      const prune = pruner(prunePaths, needlePaths);
      JSON.parse = new Proxy(JSON.parse, {
        apply: (target, thisArg, args) => prune(Reflect.apply(target, thisArg, args)),
      });
      Response.prototype.json = new Proxy(Response.prototype.json, {
        apply: (target, thisArg, args) => Reflect.apply(target, thisArg, args).then(prune),
      });
    },

    'json-prune-fetch-response'(prunePaths, needlePaths, ...rest) {
      const prune = pruner(prunePaths, needlePaths);
      const matches = urlMatcher(named(rest).propsToMatch);
      window.fetch = new Proxy(window.fetch, {
        apply: (target, thisArg, args) => {
          const pending = Reflect.apply(target, thisArg, args);
          return matches(requestUrl(args[0])) ? pending.then((r) => prunedResponse(r, prune)) : pending;
        },
      });
    },

    'json-prune-xhr-response'(prunePaths, needlePaths, ...rest) {
      const prune = pruner(prunePaths, needlePaths);
      const matches = urlMatcher(named(rest).propsToMatch);
      const Base = window.XMLHttpRequest;
      window.XMLHttpRequest = class extends Base {
        #url = '';
        #cache = null;
        open(method, url, ...more) {
          this.#url = String(url);
          this.#cache = null;
          return super.open(method, url, ...more);
        }
        #prunedText(text) {
          if (this.#cache?.source !== text) {
            let result = text;
            try {
              result = JSON.stringify(prune(nativeParse(text)));
            } catch {
              // not JSON
            }
            this.#cache = { source: text, result };
          }
          return this.#cache.result;
        }
        get response() {
          const value = super.response;
          if (this.readyState !== 4 || !matches(this.#url)) return value;
          if (this.responseType === 'json') return prune(value);
          return this.responseType === '' || this.responseType === 'text' ? this.#prunedText(value) : value;
        }
        get responseText() {
          const value = super.responseText;
          return this.readyState === 4 && matches(this.#url) ? this.#prunedText(value) : value;
        }
      };
    },

    'no-setTimeout-if'(needle, delay) {
      handlers.deferTimer('setTimeout', needle, delay);
    },

    'no-setInterval-if'(needle, delay) {
      handlers.deferTimer('setInterval', needle, delay);
    },

    deferTimer(api, needle, delay) {
      if (!needle && !delay) return; // without arguments it would stop every timer
      const test = matcher(needle);
      const negate = delay?.startsWith('!');
      const wanted = delay ? Number(negate ? delay.slice(1) : delay) : null;
      window[api] = new Proxy(window[api], {
        apply: (target, thisArg, args) => {
          const [callback, ms = 0] = args;
          const delayMatches = wanted === null || (negate ? Number(ms) !== wanted : Number(ms) === wanted);
          if (delayMatches && test(String(callback))) return Reflect.apply(target, thisArg, [() => {}, ms]);
          return Reflect.apply(target, thisArg, args);
        },
      });
    },

    'prevent-window-open'(pattern) {
      const test = matcher(pattern);
      window.open = new Proxy(window.open, {
        apply: (target, thisArg, args) => (test(String(args[0] ?? '')) ? null : Reflect.apply(target, thisArg, args)),
      });
    },

    'addEventListener-defuser'(type, pattern) {
      if (!type && !pattern) return; // without arguments it would drop every listener
      const typeTest = matcher(type);
      const handlerTest = matcher(pattern);
      EventTarget.prototype.addEventListener = new Proxy(EventTarget.prototype.addEventListener, {
        apply: (target, thisArg, args) => {
          const [eventType, listener] = args;
          let text = '';
          try {
            text = String(typeof listener === 'function' ? listener : (listener?.handleEvent ?? ''));
          } catch {
            // ignore
          }
          if (typeTest(eventType) && handlerTest(text)) return undefined;
          return Reflect.apply(target, thisArg, args);
        },
      });
    },

    'remove-attr'(attributes, selector) {
      const names = (attributes ?? '').split(/\s*\|\s*/).filter(Boolean);
      if (!names.length) return;
      const target = selector || names.map((n) => `[${CSS.escape(n)}]`).join(',');
      onDom(() => {
        for (const element of document.querySelectorAll(target)) names.forEach((n) => element.removeAttribute(n));
      });
    },

    'remove-class'(classes, selector) {
      const names = (classes ?? '').split(/\s*\|\s*/).filter(Boolean);
      if (!names.length) return;
      const target = selector || names.map((n) => `.${CSS.escape(n)}`).join(',');
      onDom(() => {
        for (const element of document.querySelectorAll(target)) element.classList.remove(...names);
      });
    },

    'prevent-fetch'(props) {
      if (!props) return;
      const matches = urlMatcher(props);
      window.fetch = new Proxy(window.fetch, {
        apply: (target, thisArg, args) =>
          matches(requestUrl(args[0]))
            ? Promise.resolve(new Response('', { status: 200, statusText: 'OK' }))
            : Reflect.apply(target, thisArg, args),
      });
    },

    'prevent-xhr'(props) {
      if (!props) return;
      const matches = urlMatcher(props);
      const Base = window.XMLHttpRequest;
      window.XMLHttpRequest = class extends Base {
        #blocked = false;
        open(method, url, ...more) {
          this.#blocked = matches(String(url));
          return super.open(method, url, ...more);
        }
        send(body) {
          if (!this.#blocked) return super.send(body);
          // Pretend the request succeeded with an empty body.
          for (const [key, value] of Object.entries({ readyState: 4, status: 200, statusText: 'OK', response: '', responseText: '' })) {
            Object.defineProperty(this, key, { value, configurable: true });
          }
          setTimeout(() => ['readystatechange', 'load', 'loadend'].forEach((t) => this.dispatchEvent(new Event(t))), 0);
          return undefined;
        }
      };
    },
  };

  for (const [name, ...args] of entries) {
    if (name === 'deferTimer' || !Object.hasOwn(handlers, name)) continue;
    try {
      handlers[name](...args);
    } catch {
      // one broken scriptlet must not stop the others
    }
  }
}
