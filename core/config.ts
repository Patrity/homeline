import { isIP } from 'node:net'
import { resolve } from 'node:path'

export interface Config {
  host: string
  port: number
  baseUrl: string | null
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

  return {
    host: text(env, 'HOMELINE_HOST') ?? '127.0.0.1',
    port: integer(env, 'HOMELINE_PORT', 4747, 1, 65535),
    baseUrl: text(env, 'HOMELINE_BASE_URL') ?? null,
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
  }
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase()
  return host === 'localhost' || host === '::1' || /^127(\.\d{1,3}){3}$/.test(host)
}

/** Startup warnings: currently one, when blueBubblesUrl is neither loopback nor https. */
export function configWarnings(config: Config): string[] {
  let url: URL
  try {
    url = new URL(config.blueBubblesUrl)
  }
  catch {
    return ['BLUEBUBBLES_URL is not a valid URL']
  }
  if (url.protocol !== 'https:' && !isLoopbackHost(url.hostname)) {
    return ['BLUEBUBBLES_URL is neither loopback nor https: the BlueBubbles password crosses the network unencrypted']
  }
  return []
}
