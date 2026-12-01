/** Six months. No `includeSubDomains`: Homeline speaks only for its own host name. */
export const HSTS_VALUE = 'max-age=15552000'

/**
 * The Strict-Transport-Security value to send, or null. Sent only when the configured base URL is https, which is
 * how Homeline knows it sits behind TLS; over plain http a browser ignores the header anyway.
 */
export function transportSecurity(baseUrl: string | null): string | null {
  return baseUrl !== null && baseUrl.startsWith('https://') ? HSTS_VALUE : null
}
