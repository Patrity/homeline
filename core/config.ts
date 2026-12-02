import { isIP } from 'node:net'
import { resolve } from 'node:path'

export interface Config {
  host: string
  port: number
  /** The web app's public origin (scheme, host and port; no path), or null when none is configured. */
  baseUrl: string | null
  /** Secret that signs the web app's session cookies, at least 32 characters, or null when none is configured. */
  authSecret: string | null
  /** Always absolute: a relative HOMELINE_DATA_DIR is resolved against the current directory when the configuration is read. */
  dataDir: string
  backend: 'bluebubbles' | 'fake'
  blueBubblesUrl: string
  blueBubblesPassword: string
  trustedProxies: string[]
  defaultExpirySeconds: number
  maxExpirySeconds: number
  /** How long inbound events are kept, in days. */
  eventsRetentionDays: number
  /** How long audit entries and finished messages are kept, in days. */
  auditRetentionDays: number
  testRecipient: string | null
  /** Folder holding the migrations' meta/_journal.json; null means locate it (see findMigrationsFolder). */
  migrationsDir: string | null
  /** The client ids (metadata document URLs) an OAuth client may use; empty means OAuth is off. */
  oauthClients: string[]
}

/** The shortest expiry a send may have, in seconds. The configured default and maximum may not be below it. */
export const MIN_EXPIRY_SECONDS = 10

export class ConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ConfigError'
  }
}

type Env = Record<string, string | undefined>

function text(env: Env, name: string): string | undefined {
  const value = env[name]?.trim()
  return value ? value : undefined
}

function integer(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = text(env, name)
  if (raw === undefined) return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be a whole number from ${min} to ${max}`)
  }
  return value
}

/** A comma-separated list of literal IPv4 or IPv6 addresses: they are compared with the socket peer, so a name or range would never match. */
function trustedProxies(env: Env): string[] {
  const entries = (text(env, 'HOMELINE_TRUSTED_PROXIES') ?? '')
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean)
  if (entries.some(entry => isIP(entry) === 0)) {
    throw new ConfigError('HOMELINE_TRUSTED_PROXIES must list IP addresses only, separated by commas')
  }
  return entries
}

/** The shortest auth secret accepted, in characters. */
export const MIN_AUTH_SECRET_LENGTH = 32

/** An absolute http: or https: URL with no credentials, path, query or fragment, returned as its origin. */
function baseUrl(env: Env): string | null {
  const raw = text(env, 'HOMELINE_BASE_URL')
  if (raw === undefined) return null
  const invalid = new ConfigError('HOMELINE_BASE_URL must be an absolute http: or https: URL with no path, query or fragment, such as https://homeline.example.com')
  let url: URL
  try {
    url = new URL(raw)
  }
  catch {
    throw invalid
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw invalid
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || raw.includes('?') || raw.includes('#')) throw invalid
  return url.origin
}

/** The longest client URL accepted in HOMELINE_OAUTH_CLIENTS, in characters. */
export const MAX_OAUTH_CLIENT_URL_LENGTH = 500

/**
 * A comma-separated list of client ids, each the URL of a client metadata document: an absolute https: URL with a
 * path, no query, fragment or credentials, at most 500 characters. A client_id is compared with each entry exactly, so
 * an entry is kept as written. The error names the variable, never an entry.
 */
function oauthClients(env: Env): string[] {
  const raw = text(env, 'HOMELINE_OAUTH_CLIENTS')
  if (raw === undefined) return []
  const invalid = new ConfigError(`HOMELINE_OAUTH_CLIENTS must list https: URLs with a path and no query, fragment or credentials, each at most ${MAX_OAUTH_CLIENT_URL_LENGTH} characters, separated by commas, such as https://client.example.com/metadata.json`)
  return raw.split(',').map((entry) => {
    const value = entry.trim()
    if (value === '' || value.length > MAX_OAUTH_CLIENT_URL_LENGTH || value.includes('?') || value.includes('#')) throw invalid
    let url: URL
    try {
      url = new URL(value)
    }
    catch {
      throw invalid
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname === '/' || url.search || url.hash) throw invalid
    return value
  })
}

function authSecret(env: Env): string | null {
  const value = text(env, 'HOMELINE_AUTH_SECRET')
  if (value === undefined) return null
  if (value.length < MIN_AUTH_SECRET_LENGTH) {
    throw new ConfigError(`HOMELINE_AUTH_SECRET must be at least ${MIN_AUTH_SECRET_LENGTH} characters`)
  }
  return value
}

/** Reads configuration from environment variables. Error messages never include values. */
export function loadConfig(env: Env): Config {
  const backend = text(env, 'HOMELINE_BACKEND') ?? 'bluebubbles'
  if (backend !== 'bluebubbles' && backend !== 'fake') {
    throw new ConfigError('HOMELINE_BACKEND must be "bluebubbles" or "fake"')
  }

  const blueBubblesPassword = text(env, 'BLUEBUBBLES_PASSWORD') ?? ''
  if (backend === 'bluebubbles' && !blueBubblesPassword) {
    throw new ConfigError('BLUEBUBBLES_PASSWORD is required when HOMELINE_BACKEND is "bluebubbles"')
  }

  const maxExpirySeconds = integer(env, 'HOMELINE_MAX_EXPIRY_SECONDS', 86400, MIN_EXPIRY_SECONDS, 31_536_000)
  const defaultExpirySeconds = integer(env, 'HOMELINE_DEFAULT_EXPIRY_SECONDS', 3600, MIN_EXPIRY_SECONDS, 31_536_000)
  if (defaultExpirySeconds > maxExpirySeconds) {
    throw new ConfigError('HOMELINE_DEFAULT_EXPIRY_SECONDS must not exceed HOMELINE_MAX_EXPIRY_SECONDS')
  }

  checkTestClientMetadata(env, backend)
  const base = baseUrl(env)
  const clients = oauthClients(env)
  // OAuth tokens are issued for <base URL>/api/mcp, which must be https unless it is the machine itself.
  if (clients.length > 0 && base !== null && new URL(base).protocol === 'http:' && !isLoopbackHost(new URL(base).hostname)) {
    throw new ConfigError('HOMELINE_OAUTH_CLIENTS needs HOMELINE_BASE_URL to be an https: URL (plain http is accepted only for loopback)')
  }

  return {
    host: text(env, 'HOMELINE_HOST') ?? '127.0.0.1',
    port: integer(env, 'HOMELINE_PORT', 4747, 1, 65535),
    baseUrl: base,
    authSecret: authSecret(env),
    dataDir: resolve(text(env, 'HOMELINE_DATA_DIR') ?? './data'),
    backend,
    blueBubblesUrl: text(env, 'BLUEBUBBLES_URL') ?? 'http://127.0.0.1:1234',
    blueBubblesPassword,
    trustedProxies: trustedProxies(env),
    defaultExpirySeconds,
    maxExpirySeconds,
    eventsRetentionDays: integer(env, 'HOMELINE_EVENTS_RETENTION_DAYS', 30, 1, 3650),
    auditRetentionDays: integer(env, 'HOMELINE_AUDIT_RETENTION_DAYS', 90, 1, 3650),
    testRecipient: text(env, 'HOMELINE_TEST_RECIPIENT') ?? null,
    migrationsDir: text(env, 'HOMELINE_MIGRATIONS_DIR') ?? null,
    oauthClients: clients,
  }
}

/**
 * HOMELINE_TEST_CLIENT_METADATA is a seam for the server's own tests (server/utils/auth.ts reads it): client metadata
 * documents served from the environment in place of the network. It is refused at startup on anything but the fake
 * backend, and when it is not a JSON list of documents that each name their client, so it can neither be left set on
 * a real deployment unnoticed nor break requests later.
 */
function checkTestClientMetadata(env: Env, backend: Config['backend']): void {
  const raw = text(env, 'HOMELINE_TEST_CLIENT_METADATA')
  if (raw === undefined) return
  if (backend !== 'fake') {
    throw new ConfigError('HOMELINE_TEST_CLIENT_METADATA is for Homeline\'s own tests and works only with HOMELINE_BACKEND=fake: remove it')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    parsed = null
  }
  const ok = Array.isArray(parsed) && parsed.every(d => typeof d === 'object' && d !== null && typeof (d as { client_id?: unknown }).client_id === 'string')
  if (!ok) throw new ConfigError('HOMELINE_TEST_CLIENT_METADATA must be a JSON list of client metadata documents, each with a client_id')
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host)
}

/** True when the owner's web app is configured: it needs both a base URL and an auth secret. */
export function webAppEnabled(config: Config): boolean {
  return config.baseUrl !== null && config.authSecret !== null
}

/** True when OAuth for MCP clients is on: the web app is configured and at least one client is listed. */
export function oauthEnabled(config: Config): boolean {
  return webAppEnabled(config) && config.oauthClients.length > 0
}

/** Startup warnings: when blueBubblesUrl, or the web app's base URL, is neither loopback nor https. */
export function configWarnings(config: Config): string[] {
  const warnings: string[] = []
  let url: URL | null = null
  try {
    url = new URL(config.blueBubblesUrl)
  }
  catch {
    warnings.push('BLUEBUBBLES_URL is not a valid URL')
  }
  if (url && url.protocol !== 'https:' && !isLoopbackHost(url.hostname)) {
    warnings.push('BLUEBUBBLES_URL is neither loopback nor https: the BlueBubbles password crosses the network unencrypted')
  }
  if (config.baseUrl !== null) {
    const base = new URL(config.baseUrl)
    if (base.protocol === 'http:' && !isLoopbackHost(base.hostname)) {
      warnings.push('HOMELINE_BASE_URL is plain http to a host that is not loopback: the owner\'s password and session cookie cross the network unencrypted')
    }
  }
  if (config.oauthClients.length > 0 && !webAppEnabled(config)) {
    warnings.push('HOMELINE_OAUTH_CLIENTS is set but the web app is off (HOMELINE_BASE_URL and HOMELINE_AUTH_SECRET are needed): OAuth is off')
  }
  return warnings
}
