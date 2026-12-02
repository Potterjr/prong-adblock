// Converts Adblock Plus / uBlock Origin–style filters (EasyList syntax) into:
//   - network rules for chrome.declarativeNetRequest (DNR)
//   - element hiding: CSS selectors (site-specific and generic), procedural selectors
//     (:has-text(), :upward() …), and the $generichide / $elemhide exceptions
//   - scriptlets (##+js(...)) run in the page to defuse ads and anti-adblock code
//   - popup filters ($popup) matched against new tabs/windows a page opens
//
// Runs in Node (build script) and in the extension (user's custom filters), so it
// only uses web-platform APIs.
//
// Anything that cannot be expressed faithfully is skipped (and counted) instead of
// being approximated: a broader rule could break sites, a narrower one is just a miss.

export const PRIORITY = { block: 1, allow: 2 };

// ABP type option → DNR resourceType
const TYPE_MAP = {
  script: 'script',
  image: 'image',
  stylesheet: 'stylesheet',
  css: 'stylesheet',
  object: 'object',
  xmlhttprequest: 'xmlhttprequest',
  xhr: 'xmlhttprequest',
  subdocument: 'sub_frame',
  frame: 'sub_frame',
  ping: 'ping',
  websocket: 'websocket',
  font: 'font',
  media: 'media',
  other: 'other',
  document: 'main_frame',
  doc: 'main_frame',
};

const POPUP_TYPES = new Set(['popup', 'popunder']);
// Types with no DNR equivalent and no handler of ours.
const UNSUPPORTED_TYPES = new Set(['webrtc']);

// Exception-only options that switch element hiding off for matching pages.
const COSMETIC_EXCEPTIONS = {
  generichide: 'generichide',
  ghide: 'generichide',
  elemhide: 'elemhide',
  ehide: 'elemhide',
  specifichide: 'specifichide',
  shide: 'specifichide',
};

// Procedural operators our engine (lib/procedural.js) evaluates. :has() and :not()
// are native CSS unless their argument contains one of these.
export const PROCEDURAL_OPERATOR_RE =
  /:(has-text|-abp-contains|contains|-abp-has|upward|nth-ancestor|xpath|matches-css(?:-before|-after)?|min-text-length|remove|if|if-not)\(/;
// Extended syntax we do not support (yet): the whole filter is skipped.
const UNSUPPORTED_PROCEDURAL = [
  ':style(', ':remove-attr(', ':remove-class(', ':watch-attr(', ':matches-path(', ':matches-attr(',
  ':matches-prop(', ':matches-media(', ':others(', ':-abp-properties(', ':shadow(',
];

// Scriptlets in lib/scriptlets.js, with their uBlock Origin aliases.
export const SCRIPTLETS = {
  'set-constant': 'set-constant',
  set: 'set-constant',
  'abort-on-property-read': 'abort-on-property-read',
  aopr: 'abort-on-property-read',
  'abort-on-property-write': 'abort-on-property-write',
  aopw: 'abort-on-property-write',
  'abort-current-script': 'abort-current-script',
  acs: 'abort-current-script',
  'abort-current-inline-script': 'abort-current-script',
  acis: 'abort-current-script',
  'json-prune': 'json-prune',
  'json-prune-fetch-response': 'json-prune-fetch-response',
  'json-prune-xhr-response': 'json-prune-xhr-response',
  'no-setTimeout-if': 'no-setTimeout-if',
  nostif: 'no-setTimeout-if',
  'prevent-setTimeout': 'no-setTimeout-if',
  'no-setInterval-if': 'no-setInterval-if',
  nosiif: 'no-setInterval-if',
  'prevent-setInterval': 'no-setInterval-if',
  'prevent-window-open': 'prevent-window-open',
  nowoif: 'prevent-window-open',
  'window.open-defuser': 'prevent-window-open',
  'addEventListener-defuser': 'addEventListener-defuser',
  aeld: 'addEventListener-defuser',
  'prevent-addEventListener': 'addEventListener-defuser',
  'remove-attr': 'remove-attr',
  ra: 'remove-attr',
  'remove-class': 'remove-class',
  rc: 'remove-class',
  'prevent-fetch': 'prevent-fetch',
  'no-fetch-if': 'prevent-fetch',
  'prevent-xhr': 'prevent-xhr',
  'no-xhr-if': 'prevent-xhr',
};

// "<domains><separator><body>" where the separator is ##, #@#, #?#, #$#, #%# …
const COSMETIC_RE = /^([^\s/|$@"!#^]*?)(#@?(?:\?|\$\??|%)?#)(.*)$/;
// Trailing "$opt1,opt2=value,~opt3" on a network filter.
const OPTIONS_RE = /\$(~?[\w-]+(?:=[^,]*)?(?:,~?[\w-]+(?:=[^,]*)?)*)$/;
const DOMAIN_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)*$/;
const DOMAIN_ANCHOR_RE = /^\|\|([a-z0-9.-]+)\^$/i;

const skip = (reason) => ({ kind: 'skip', reason });
const uniq = (values) => [...new Set(values)];

/** Lowercase punycode domain, or null for entity (`google.*`), wildcard or malformed entries. */
export function normalizeDomain(raw) {
  let domain = raw.trim().toLowerCase();
  if (!domain || domain.includes('*')) return null;
  if (/[^\x00-\x7f]/.test(domain)) {
    try {
      domain = new URL(`http://${domain}/`).hostname; // IDNA → punycode
    } catch {
      return null;
    }
  }
  return DOMAIN_RE.test(domain) ? domain : null;
}

function parseDomainList(value, separator) {
  const include = [];
  const exclude = [];
  let dropped = 0;
  for (const part of value.split(separator)) {
    if (!part) continue;
    const negated = part.startsWith('~');
    const domain = normalizeDomain(negated ? part.slice(1) : part);
    if (!domain) {
      if (!negated) dropped++;
      continue;
    }
    (negated ? exclude : include).push(domain);
  }
  return { include: uniq(include), exclude: uniq(exclude), dropped };
}

function parseOptions(optionText) {
  const opts = {
    types: [],
    notTypes: [],
    popup: false,
    unsupportedTypes: 0,
    cosmeticExceptions: [],
    domainType: null,
    include: [],
    exclude: [],
    hasDomainOption: false,
    matchCase: false,
  };
  if (!optionText) return opts;

  for (const raw of optionText.split(',')) {
    const negated = raw.startsWith('~');
    const body = negated ? raw.slice(1) : raw;
    const eq = body.indexOf('=');
    const name = (eq === -1 ? body : body.slice(0, eq)).toLowerCase();
    const value = eq === -1 ? '' : body.slice(eq + 1);

    if (name in TYPE_MAP) {
      (negated ? opts.notTypes : opts.types).push(TYPE_MAP[name]);
    } else if (POPUP_TYPES.has(name)) {
      if (!negated) opts.popup = true;
    } else if (UNSUPPORTED_TYPES.has(name)) {
      if (!negated) opts.unsupportedTypes++;
    } else if (name in COSMETIC_EXCEPTIONS && !negated) {
      opts.cosmeticExceptions.push(COSMETIC_EXCEPTIONS[name]);
    } else if (name === 'third-party' || name === '3p') {
      opts.domainType = negated ? 'firstParty' : 'thirdParty';
    } else if (name === 'first-party' || name === '1p') {
      opts.domainType = negated ? 'thirdParty' : 'firstParty';
    } else if ((name === 'domain' || name === 'from') && !negated && value) {
      const { include, exclude, dropped } = parseDomainList(value, '|');
      // All positive domains were entity/wildcard: dropping them would broaden the rule.
      if (dropped && include.length === 0) return skip('entity-domain');
      opts.include = include;
      opts.exclude = exclude;
      opts.hasDomainOption = true;
    } else if (name === 'match-case' && !negated) {
      opts.matchCase = true;
    } else {
      return skip(`option:${name}`);
    }
  }
  return opts;
}

/**
 * Regular-expression source equivalent to an ABP URL pattern (for the places the
 * extension matches URLs itself: popups, "@@||site^$generichide"). Compile with flag "i".
 */
export function patternToRegExpSource(pattern) {
  let body = pattern;
  let prefix = '';
  let suffix = '';
  if (body.startsWith('||')) {
    prefix = '^[a-z][a-z0-9+.-]*:\\/+(?:[^\\/?#]*\\.)?';
    body = body.slice(2);
  } else if (body.startsWith('|')) {
    prefix = '^';
    body = body.slice(1);
  }
  if (body.endsWith('|')) {
    suffix = '$';
    body = body.slice(0, -1);
  }
  const escaped = [...body]
    .map((c) => (c === '*' ? '.*' : c === '^' ? '(?:[^\\w.%-]|$)' : c.replace(/[.+?${}()|[\]\\/]/g, '\\$&')))
    .join('');
  return prefix + escaped + suffix;
}

function parseCosmeticException(pattern, opts) {
  // Only exception options (plus an optional domain=) may accompany these.
  if (opts.types.length || opts.notTypes.length || opts.domainType || opts.popup || opts.matchCase) {
    return skip('option-mix');
  }
  const exceptions = [];
  const domainOnly = /^\|\|([a-z0-9.-]+)\^?$/i.exec(pattern);
  const domain = domainOnly && normalizeDomain(domainOnly[1]);
  for (const option of uniq(opts.cosmeticExceptions)) {
    if (opts.hasDomainOption) {
      if (pattern && pattern !== '*') return skip('option-mix');
      for (const d of opts.include) exceptions.push({ option, domain: d });
    } else if (domain) {
      exceptions.push({ option, domain });
    } else if (pattern && pattern !== '*' && /^[\x21-\x7e]+$/.test(pattern)) {
      exceptions.push({ option, pattern: patternToRegExpSource(pattern) });
    } else {
      return skip('too-broad');
    }
  }
  return { kind: 'cosmetic-exception', exceptions };
}

/** A $popup filter: matched by the worker against the URL a page opens in a new tab. */
function popupEntry(pattern, opts, exception) {
  const entry = { exception };
  const anchored = DOMAIN_ANCHOR_RE.exec(pattern);
  const domain = anchored && normalizeDomain(anchored[1]);
  if (domain) entry.domain = domain;
  else if (pattern && pattern !== '*') entry.pattern = patternToRegExpSource(pattern);
  else if (!opts.include.length) return null; // would close every popup
  if (opts.domainType) entry.party = opts.domainType;
  if (opts.include.length) entry.include = opts.include;
  if (opts.exclude.length) entry.exclude = opts.exclude;
  return entry;
}

function parseNetwork(line) {
  let text = line;
  let exception = false;
  if (text.startsWith('@@')) {
    exception = true;
    text = text.slice(2);
  }

  let pattern = text;
  let optionText = '';
  const match = OPTIONS_RE.exec(text);
  if (match) {
    pattern = text.slice(0, match.index);
    optionText = match[1];
  }

  if (pattern.length >= 2 && pattern.startsWith('/') && pattern.endsWith('/')) return skip('regex');

  const opts = parseOptions(optionText);
  if (opts.kind === 'skip') return opts;
  if (opts.cosmeticExceptions.length) {
    return exception ? parseCosmeticException(pattern, opts) : skip('option-mix');
  }
  if (/\s/.test(pattern)) return skip('bad-pattern');
  if (/[^\x21-\x7e]/.test(pattern)) return skip('non-ascii');

  let popup = null;
  if (opts.popup) {
    popup = popupEntry(pattern, opts, exception);
    if (!popup) return skip('too-broad');
    // "$popup" alone: nothing for DNR to do.
    if (opts.types.length === 0) return { kind: 'popup', popup };
  }
  if (opts.types.length === 0 && opts.unsupportedTypes > 0) return skip('unsupported-type');

  let urlFilter = pattern === '*' ? '' : pattern;
  if (urlFilter.startsWith('||*')) urlFilter = urlFilter.slice(2); // DNR rejects a leading "||*"
  // DNR only accepts "|" as a leading/trailing anchor.
  const inner = urlFilter.replace(/^\|\|?/, '').replace(/\|$/, '');
  if (inner.includes('|')) return skip('bad-pattern');
  if (!inner.replace(/[*^]/g, '')) urlFilter = '';
  // Without a URL pattern the rule must at least be scoped to some sites.
  if (!urlFilter && opts.include.length === 0) return skip('too-broad');

  const condition = {};
  if (urlFilter) condition.urlFilter = urlFilter;
  if (opts.matchCase) condition.isUrlFilterCaseSensitive = true;
  if (opts.domainType) condition.domainType = opts.domainType;
  if (opts.include.length) condition.initiatorDomains = opts.include;
  if (opts.exclude.length) condition.excludedInitiatorDomains = opts.exclude;

  let actionType = exception ? 'allow' : 'block';
  let resourceTypes = uniq(opts.types);
  if (exception && resourceTypes.includes('main_frame')) {
    // "@@...$document" allowlists whole pages: everything in that frame tree.
    actionType = 'allowAllRequests';
    resourceTypes = ['main_frame', 'sub_frame'];
  }
  if (resourceTypes.length) {
    condition.resourceTypes = resourceTypes;
  } else if (opts.notTypes.length) {
    // With excludedResourceTypes DNR would also match main_frame; ABP's default doesn't.
    condition.excludedResourceTypes = uniq([...opts.notTypes, 'main_frame']);
  }

  const result = {
    kind: 'network',
    rule: {
      priority: exception ? PRIORITY.allow : PRIORITY.block,
      action: { type: actionType },
      condition,
    },
  };
  if (popup) result.popup = popup;
  return result;
}

/**
 * True when every ( [ and quote in the selector is closed. Selectors are injected one
 * rule after another into a single stylesheet, and CSS error recovery skips everything
 * up to the matching bracket: an unclosed "div[" would swallow all the rules after it.
 * (A balanced but invalid selector only drops its own rule.)
 */
export function isBalanced(selector) {
  const closers = [];
  let quote = null;
  for (let i = 0; i < selector.length; i++) {
    const c = selector[i];
    if (c === '\\') {
      if (i === selector.length - 1) return false;
      i++; // escaped character
    } else if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '(' || c === '[') {
      closers.push(c === '(' ? ')' : ']');
    } else if (c === ')' || c === ']') {
      if (closers.pop() !== c) return false;
    }
  }
  return !quote && closers.length === 0;
}

/** Checks a selector the way the parser does; returns a skip reason or null if usable. */
export function selectorProblem(selector) {
  if (!selector) return 'bad-selector';
  if (selector.startsWith('^')) return 'html-filter';
  // "selector { css }" restyles instead of hiding (not supported).
  if (/^[^{}]+\{[^{}]*\}$/.test(selector)) return 'style-injection';
  // Selectors are injected as CSS text: never let one close the rule block or leak into
  // the next rule.
  if (/[{}]|\/\*/.test(selector) || !isBalanced(selector)) return 'bad-selector';
  if (UNSUPPORTED_PROCEDURAL.some((m) => selector.includes(m))) return 'procedural';
  return null;
}

/** "a, b\, c, /x,y/" → ["a", "b, c", "/x", "y/"]: uBO escapes literal commas as "\,". */
export function splitScriptletArgs(text) {
  const out = [];
  let current = '';
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\' && text[i + 1] === ',') {
      current += ',';
      i++;
    } else if (text[i] === ',') {
      out.push(current.trim());
      current = '';
    } else {
      current += text[i];
    }
  }
  out.push(current.trim());
  return out;
}

function parseScriptlet(include, exclude, exception, body) {
  if (!body.endsWith(')')) return skip('bad-scriptlet');
  const [rawName, ...args] = splitScriptletArgs(body.slice(4, -1));
  const name = SCRIPTLETS[rawName.replace(/\.js$/, '')];
  if (!name) return skip('unknown-scriptlet');
  if (args.some((a) => a.length > 1000)) return skip('bad-scriptlet');
  // Scriptlets run page code: only ever on the sites a filter names.
  if (include.length === 0) return skip('generic-scriptlet');
  const scriptlet = [name, ...args];
  const entries = include.map((domain) => ({ domain, type: exception ? 'skip' : 'run', scriptlet }));
  if (!exception) for (const domain of exclude) entries.push({ domain, type: 'skip', scriptlet });
  return { kind: 'scriptlet', entries };
}

function parseCosmetic(domainPart, separator, body) {
  const exception = separator.includes('@');
  const { include, exclude, dropped } = parseDomainList(domainPart, ',');
  // Only entity domains (google.*): dropping them would turn the rule generic.
  if (include.length === 0 && dropped) return skip('entity-domain');

  const selector = body.trim();
  if ((separator === '##' || separator === '#@#') && selector.startsWith('+js(')) {
    return parseScriptlet(include, exclude, exception, selector);
  }
  if (separator === '#$#' || separator === '#@$#') return skip('abp-snippet');
  if (separator !== '##' && separator !== '#@#' && separator !== '#?#' && separator !== '#@?#') {
    return skip('extended-cosmetic');
  }

  const problem = selectorProblem(selector);
  if (problem) return skip(problem);
  const procedural = PROCEDURAL_OPERATOR_RE.test(selector);
  // Procedural selectors are evaluated by script: only on the sites a filter names.
  if (procedural && include.length === 0) return skip('generic-procedural');

  const type = exception ? 'unhide' : 'hide';
  const flag = procedural ? { procedural: true } : {};
  const entries = [];
  if (include.length === 0) {
    // Generic: applies on every site (domain null), except the negated ones.
    entries.push({ domain: null, type, selector, ...flag });
    if (type === 'hide') for (const domain of exclude) entries.push({ domain, type: 'unhide', selector, ...flag });
  } else {
    for (const domain of include) entries.push({ domain, type, selector, ...flag });
    // "example.com,~sub.example.com##.ad": the excluded subdomain gets an exception.
    if (type === 'hide') for (const domain of exclude) entries.push({ domain, type: 'unhide', selector, ...flag });
  }
  return { kind: 'cosmetic', entries };
}

/**
 * Parses one filter line.
 * @returns {null
 *   | {kind:'skip', reason:string}
 *   | {kind:'network', rule:object, popup?:object}
 *   | {kind:'popup', popup:object}
 *   | {kind:'cosmetic', entries:{domain:string|null, type:'hide'|'unhide', selector:string, procedural?:true}[]}
 *   | {kind:'cosmetic-exception', exceptions:{option:string, domain?:string, pattern?:string}[]}
 *   | {kind:'scriptlet', entries:{domain:string, type:'run'|'skip', scriptlet:string[]}[]}}
 */
export function parseLine(rawLine) {
  const line = rawLine.trim();
  if (!line || line.startsWith('!') || line.startsWith('[')) return null;
  const cosmetic = COSMETIC_RE.exec(line);
  return cosmetic ? parseCosmetic(cosmetic[1], cosmetic[2], cosmetic[3]) : parseNetwork(line);
}

// ---------------------------------------------------------------------------
// Index (build-time and custom-filter representation)

export function createCosmeticIndex() {
  const exceptions = () => ({ domains: new Set(), patterns: new Set() });
  return {
    specific: new Map(), // domain → { hide: Set, unhide: Set, procedural: Set }
    genericHide: new Set(),
    genericUnhide: new Set(),
    generichide: exceptions(),
    elemhide: exceptions(),
    specifichide: exceptions(),
    scriptlets: new Map(), // domain → { run: Map<key, scriptlet>, skip: Set<key> }
    popups: { block: [], allow: [] },
  };
}

function addEntry(index, { domain, type, selector, procedural }) {
  if (domain === null) {
    (type === 'hide' ? index.genericHide : index.genericUnhide).add(selector);
    return;
  }
  if (!index.specific.has(domain)) {
    index.specific.set(domain, { hide: new Set(), unhide: new Set(), procedural: new Set() });
  }
  const entry = index.specific.get(domain);
  // Exceptions share one set: a selector string is either CSS or procedural.
  if (type === 'unhide') entry.unhide.add(selector);
  else (procedural ? entry.procedural : entry.hide).add(selector);
}

function addException(index, { option, domain, pattern }) {
  if (domain) index[option].domains.add(domain);
  else index[option].patterns.add(pattern);
}

function addScriptlet(index, { domain, type, scriptlet }) {
  if (!index.scriptlets.has(domain)) index.scriptlets.set(domain, { run: new Map(), skip: new Set() });
  const key = JSON.stringify(scriptlet);
  const entry = index.scriptlets.get(domain);
  if (type === 'run') entry.run.set(key, scriptlet);
  else entry.skip.add(key);
}

/** Merges `source` into `target` (both from createCosmeticIndex). */
export function mergeCosmetic(target, source) {
  for (const [domain, { hide, unhide, procedural }] of source.specific) {
    hide.forEach((selector) => addEntry(target, { domain, type: 'hide', selector }));
    procedural.forEach((selector) => addEntry(target, { domain, type: 'hide', selector, procedural: true }));
    unhide.forEach((selector) => addEntry(target, { domain, type: 'unhide', selector }));
  }
  source.genericHide.forEach((s) => target.genericHide.add(s));
  source.genericUnhide.forEach((s) => target.genericUnhide.add(s));
  for (const option of ['generichide', 'elemhide', 'specifichide']) {
    source[option].domains.forEach((d) => target[option].domains.add(d));
    source[option].patterns.forEach((p) => target[option].patterns.add(p));
  }
  for (const [domain, { run, skip: skipped }] of source.scriptlets) {
    run.forEach((scriptlet) => addScriptlet(target, { domain, type: 'run', scriptlet }));
    skipped.forEach((key) => addScriptlet(target, { domain, type: 'skip', scriptlet: JSON.parse(key) }));
  }
  target.popups.block.push(...source.popups.block);
  target.popups.allow.push(...source.popups.allow);
}

/**
 * Lookup key of a generic selector: the first class or id it requires, e.g.
 * ".ad-banner > img" → ".ad-banner", "div#ad_300" → "#ad_300". Elements without that
 * class/id can never match, so the selector is only injected once the key is seen in
 * the page. Returns null for selectors that must be applied everywhere.
 */
export function genericKey(selector) {
  if (selector.includes(',')) return null;
  const match = /^(?:[A-Za-z][A-Za-z0-9-]*)?([.#])([A-Za-z_-][A-Za-z0-9_-]*)(?=$|[\s>+~:.[#)])/.exec(selector);
  return match ? match[1] + match[2] : null;
}

const sorted = (set) => [...set].sort();

/** Site-specific hiding as { domain: { h: [css], p: [procedural], u: [exceptions] } }. */
export function serializeSpecific(index) {
  const out = {};
  for (const domain of sorted(index.specific.keys())) {
    const { hide, unhide, procedural } = index.specific.get(domain);
    const entry = {};
    if (hide.size) entry.h = sorted(hide);
    if (procedural.size) entry.p = sorted(procedural);
    if (unhide.size) entry.u = sorted(unhide);
    out[domain] = entry;
  }
  return out;
}

/** Generic part: keyed selectors, always-on selectors and the exception lists. */
export function serializeGeneric(index) {
  const keyed = {};
  const always = [];
  for (const selector of sorted(index.genericHide)) {
    if (index.genericUnhide.has(selector)) continue; // domainless "#@#" cancels it everywhere
    const key = genericKey(selector);
    if (key) (keyed[key] ??= []).push(selector);
    else always.push(selector);
  }
  const exceptions = (e) => ({ domains: sorted(e.domains), patterns: sorted(e.patterns) });
  return {
    keyed,
    always,
    generichide: exceptions(index.generichide),
    elemhide: exceptions(index.elemhide),
    specifichide: exceptions(index.specifichide),
  };
}

/** Scriptlets as { domain: { run: [[name, ...args]], skip: [[name, ...args]] } }. */
export function serializeScriptlets(index) {
  const out = {};
  for (const domain of sorted(index.scriptlets.keys())) {
    const { run, skip: skipped } = index.scriptlets.get(domain);
    const entry = {};
    if (run.size) entry.run = [...run.values()];
    if (skipped.size) entry.skip = [...skipped].map((key) => JSON.parse(key));
    out[domain] = entry;
  }
  return out;
}

/**
 * Popup filters split for fast lookup: plain "||domain^$popup" filters become a domain
 * list, everything else (patterns, party or domain= constraints) stays a rule.
 */
export function serializePopups(index) {
  const split = (entries) => {
    const domains = new Set();
    const rules = [];
    for (const { exception, ...entry } of entries) {
      if (entry.domain && Object.keys(entry).length === 1) domains.add(entry.domain);
      else rules.push(entry);
    }
    return { domains: sorted(domains), rules };
  };
  return { block: split(index.popups.block), allow: split(index.popups.allow) };
}

// ---------------------------------------------------------------------------
// Whole lists

/**
 * Converts a whole list. Network rules are de-duplicated; ids are assigned by the caller.
 * With `collectErrors`, every skipped line is reported as { line, text, reason }.
 */
export function convertFilterList(text, { collectErrors = false } = {}) {
  const rules = [];
  const seen = new Set();
  const cosmetic = createCosmeticIndex();
  const stats = {
    filters: 0,
    network: 0,
    cosmetic: 0,
    procedural: 0,
    scriptlets: 0,
    popups: 0,
    duplicates: 0,
    skipped: {},
  };
  const errors = [];
  const addPopup = (popup) => {
    (popup.exception ? cosmetic.popups.allow : cosmetic.popups.block).push(popup);
    stats.popups++;
  };

  text.split(/\r?\n/).forEach((line, i) => {
    const result = parseLine(line);
    if (!result) return;
    stats.filters++;
    if (result.kind === 'skip') {
      stats.skipped[result.reason] = (stats.skipped[result.reason] ?? 0) + 1;
      if (collectErrors) errors.push({ line: i + 1, text: line.trim(), reason: result.reason });
    } else if (result.kind === 'network') {
      if (result.popup) addPopup(result.popup);
      const key = JSON.stringify(result.rule);
      if (seen.has(key)) {
        stats.duplicates++;
        return;
      }
      seen.add(key);
      rules.push(result.rule);
      stats.network++;
    } else if (result.kind === 'popup') {
      addPopup(result.popup);
    } else if (result.kind === 'cosmetic') {
      result.entries.forEach((entry) => addEntry(cosmetic, entry));
      stats.cosmetic++;
      if (result.entries[0]?.procedural) stats.procedural++;
    } else if (result.kind === 'scriptlet') {
      result.entries.forEach((entry) => addScriptlet(cosmetic, entry));
      stats.scriptlets++;
    } else {
      result.exceptions.forEach((exception) => addException(cosmetic, exception));
      stats.cosmetic++;
    }
  });
  return { rules, cosmetic, stats, errors };
}

/**
 * Folds rules whose whole URL pattern is "||domain^" into shared rules that list the
 * domains in `requestDomains`. Both match the domain and all its subdomains, so this is
 * lossless, and it shrinks EasyList by tens of thousands of rules (DNR has a rule budget).
 */
export function compactRules(rules, chunkSize = 1000) {
  const out = [];
  const groups = new Map();
  for (const rule of rules) {
    const { urlFilter, ...rest } = rule.condition;
    const match = DOMAIN_ANCHOR_RE.exec(urlFilter ?? '');
    const domain = match && normalizeDomain(match[1]);
    if (!domain || rest.isUrlFilterCaseSensitive) {
      out.push(rule);
      continue;
    }
    const key = JSON.stringify([rule.priority, rule.action, rest]);
    if (!groups.has(key)) groups.set(key, { priority: rule.priority, action: rule.action, rest, domains: new Set() });
    groups.get(key).domains.add(domain);
  }
  for (const { priority, action, rest, domains } of groups.values()) {
    const list = [...domains].sort();
    for (let i = 0; i < list.length; i += chunkSize) {
      out.push({ priority, action, condition: { requestDomains: list.slice(i, i + chunkSize), ...rest } });
    }
  }
  return out;
}
