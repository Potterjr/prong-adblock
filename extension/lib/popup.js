// Popup blocking: decides whether a new tab/window a page opened should be closed,
// from $popup filters serialized as { block: {domains, rules}, allow: {domains, rules} }.

import { hostnameCandidates } from './cosmetic.js';

// Second-level labels under two-letter country codes that are not registrable on
// their own (example.co.th, example.go.th, example.com.au …). Enough to tell first-
// from third-party popups without shipping the whole Public Suffix List.
const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'gov', 'go', 'edu', 'ac', 'or', 'in', 'mi', 'ne']);

/** Approximate registrable domain ("site") of a hostname. */
export function siteOf(hostname) {
  const parts = hostname.toLowerCase().replace(/\.$/, '').split('.');
  if (parts.length > 2 && parts.at(-1).length === 2 && SECOND_LEVEL.has(parts.at(-2))) {
    return parts.slice(-3).join('.');
  }
  return parts.slice(-2).join('.');
}

const covers = (hostname, domain) => hostname === domain || hostname.endsWith(`.${domain}`);
const domainSets = new WeakMap();
const regexes = new Map();

function ruleMatches(rule, target, opener) {
  if (rule.domain && !covers(target.hostname, rule.domain)) return false;
  if (rule.pattern) {
    if (!regexes.has(rule.pattern)) regexes.set(rule.pattern, new RegExp(rule.pattern, 'i'));
    if (!regexes.get(rule.pattern).test(target.href)) return false;
  }
  if (rule.include && !rule.include.some((d) => covers(opener.hostname, d))) return false;
  if (rule.exclude?.some((d) => covers(opener.hostname, d))) return false;
  if (rule.party) {
    const thirdParty = siteOf(target.hostname) !== siteOf(opener.hostname);
    if ((rule.party === 'thirdParty') !== thirdParty) return false;
  }
  return true;
}

function sideMatches(side, target, opener) {
  if (!side) return false;
  if (side.domains?.length) {
    if (!domainSets.has(side)) domainSets.set(side, new Set(side.domains));
    const set = domainSets.get(side);
    if (hostnameCandidates(target.hostname).some((d) => set.has(d))) return true;
  }
  return side.rules?.some((rule) => ruleMatches(rule, target, opener)) ?? false;
}

/**
 * True when `target` (URL opened in a new tab by a page at `opener`) matches a block
 * filter and no exception in any of the popup filter sets.
 */
export function popupBlocked(target, opener, sets) {
  if (sets.some((set) => sideMatches(set?.allow, target, opener))) return false;
  return sets.some((set) => sideMatches(set?.block, target, opener));
}
