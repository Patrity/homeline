/**
 * Schemes a page must never navigate to from an address a server answered with: they run code in this page, or read
 * what is not a web address. The library's browser plugin, which Homeline does not load, refused these the same way.
 */
const REFUSED_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'blob:', 'file:'])

/**
 * Sends the browser to `url` (relative to this page, or absolute), unless its scheme is one of REFUSED_SCHEMES or it
 * is not a URL at all. Returns false, without navigating, when it is refused.
 */
export function navigateAway(url: string): boolean {
  let parsed: URL
  try {
    parsed = new URL(url, window.location.href)
  }
  catch {
    return false
  }
  if (REFUSED_SCHEMES.has(parsed.protocol.toLowerCase())) return false
  window.location.assign(parsed.href)
  return true
}

/** The words shown when navigateAway refuses an address. */
export const REFUSED_NAVIGATION = 'The address this would go to next is not a web address Homeline will open. Start the connection again from the application.'
