// Element-hiding (cosmetic) lookup, shared by the build script and the service worker.
//
// Each filter list ships under rules/cosmetic/<list>/:
//   NN.json       site-specific selectors, sharded by domain hash:
//                 { "example.com": { "h": [hide selectors], "u": [exception selectors] } }
//   generic.json  { keyed: { ".class" | "#id": [selectors] }, always: [selectors],
//                   generichide | elemhide | specifichide: { domains: [], patterns: [] } }
//
// At runtime every enabled list (and the user's custom filters) is a "source":
//   { specific(domain) → Promise<{h?, u?} | undefined>, generic() → Promise<generic data> }

export const SHARD_COUNT = 32;

/** FNV-1a 32-bit hash → shard number. Must stay identical between build and runtime. */
export function shardOf(domain) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < domain.length; i++) {
    hash ^= domain.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) % SHARD_COUNT;
}

/** Paths relative to the extension root. */
export const shardPath = (listId, index) => `rules/cosmetic/${listId}/${String(index).padStart(2, '0')}.json`;
export const genericPath = (listId) => `rules/cosmetic/${listId}/generic.json`;

/** "a.b.example.com" → ["a.b.example.com", "b.example.com", "example.com", "com"] */
export function hostnameCandidates(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return [];
  const parts = host.split('.');
  return parts.map((_, i) => parts.slice(i).join('.'));
}

const regexCache = new Map();
function matchesException(exception, candidates, url) {
  if (!exception) return false;
  if (exception.domains?.length && candidates.some((d) => exception.domains.includes(d))) return true;
  return (exception.patterns ?? []).some((source) => {
    if (!regexCache.has(source)) regexCache.set(source, new RegExp(source, 'i'));
    return regexCache.get(source).test(url);
  });
}

/**
 * What to hide when a document starts loading.
 * @returns {{ selectors: string[], procedural: string[], unhide: string[], survey: boolean }}
 *   selectors:  site-specific + always-on generic CSS selectors to inject now
 *   procedural: site-specific procedural selectors for the page's own engine
 *   unhide:     exception selectors for this site (also filter keyed generic ones)
 *   survey:     whether the page should report class/id keys for generic hiding
 */
export async function cosmeticsForPage(hostname, url, sources) {
  const candidates = hostnameCandidates(hostname);
  const generics = await Promise.all(sources.map((s) => s.generic()));
  const excepted = (option) => generics.some((g) => matchesException(g[option], candidates, url));
  if (excepted('elemhide')) return { selectors: [], procedural: [], unhide: [], survey: false };

  const specificOff = excepted('specifichide');
  const hide = new Set();
  const procedural = new Set();
  const unhide = new Set();
  for (const source of sources) {
    for (const domain of candidates) {
      const entry = await source.specific(domain);
      if (!entry) continue;
      if (!specificOff) {
        entry.h?.forEach((s) => hide.add(s));
        entry.p?.forEach((s) => procedural.add(s));
      }
      entry.u?.forEach((s) => unhide.add(s));
    }
  }

  const genericOn = !excepted('generichide');
  if (genericOn) generics.forEach((g) => g.always?.forEach((s) => hide.add(s)));
  const hasKeyed = generics.some((g) => (g.keyedCount ??= Object.keys(g.keyed ?? {}).length) > 0);
  return {
    selectors: [...hide].filter((s) => !unhide.has(s)),
    procedural: [...procedural].filter((s) => !unhide.has(s)),
    unhide: [...unhide],
    survey: genericOn && hasKeyed,
  };
}

/**
 * Scriptlets to run on `hostname` from a { domain: { run, skip } } map: entries for the
 * host and every parent domain, minus the exceptions ("#@#+js(...)") among them.
 */
export function scriptletsFor(map, hostname) {
  const run = new Map();
  const skip = new Set();
  for (const domain of hostnameCandidates(hostname)) {
    const entry = map?.[domain];
    if (!entry) continue;
    entry.run?.forEach((s) => run.set(JSON.stringify(s), s));
    entry.skip?.forEach((s) => skip.add(JSON.stringify(s)));
  }
  return [...run].filter(([key]) => !skip.has(key)).map(([, scriptlet]) => scriptlet);
}

/** Match patterns for chrome.scripting.registerContentScripts covering these domains. */
export function domainMatchPatterns(domains) {
  return domains.map((d) => (/^\d+(\.\d+){3}$/.test(d) ? `*://${d}/*` : `*://*.${d}/*`));
}

/** Generic selectors whose key (".class" / "#id") was seen in the page, minus exceptions. */
export async function keyedSelectors(keys, unhide, sources) {
  const generics = await Promise.all(sources.map((s) => s.generic()));
  const excluded = new Set(unhide);
  const out = new Set();
  for (const key of keys) {
    for (const g of generics) {
      for (const selector of g.keyed?.[key] ?? []) if (!excluded.has(selector)) out.add(selector);
    }
  }
  return [...out];
}

/**
 * One rule per selector: an invalid selector then only drops its own rule
 * instead of invalidating a combined selector list.
 */
export function buildCss(selectors) {
  return selectors.map((s) => `${s}{display:none!important}`).join('\n');
}
