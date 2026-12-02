// Site keys used by the allowlist ("pause on this site").

/** Hostname → allowlist key. Drops a leading "www." so the key also covers sibling subdomains. */
export function siteKey(hostname) {
  return hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
}

/** A punycoded hostname or IPv4 address, as produced by the URL parser. */
export function isValidHostname(hostname) {
  return (
    typeof hostname === 'string' &&
    hostname.length <= 253 &&
    /^[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(hostname)
  );
}

/** The allowlist entry that covers `hostname` (the site itself or a parent domain), if any. */
export function allowlistEntryFor(hostname, allowlist) {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return allowlist.find((site) => host === site || host.endsWith(`.${site}`));
}

export function isAllowlisted(hostname, allowlist) {
  return allowlistEntryFor(hostname, allowlist) !== undefined;
}

/** The parsed http(s) URL, or null for chrome://, file:, extension pages, etc. */
export function webUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
  } catch {
    return null;
  }
}
