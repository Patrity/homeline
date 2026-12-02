import { isAbsolute, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConfigError, MIN_EXPIRY_SECONDS, configWarnings, loadConfig, oauthEnabled, webAppEnabled } from './config'

describe('loadConfig', () => {
  it('applies the defaults', () => {
    const c = loadConfig({ BLUEBUBBLES_PASSWORD: 'x' })
    expect(c).toMatchObject({
      host: '127.0.0.1', port: 4747, baseUrl: null, authSecret: null, dataDir: resolve('data'), backend: 'bluebubbles',
      blueBubblesUrl: 'http://127.0.0.1:1234', trustedProxies: [],
      defaultExpirySeconds: 3600, maxExpirySeconds: 86400, eventsRetentionDays: 30, auditRetentionDays: 90, testRecipient: null, migrationsDir: null, oauthClients: [],
    })
  })
  // A relative data directory read against whatever the current directory happens to be must at least be stated in full.
  it('always returns the data directory as an absolute path', () => {
    expect(isAbsolute(loadConfig({ HOMELINE_BACKEND: 'fake' }).dataDir)).toBe(true)
    expect(loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_DATA_DIR: 'var/homeline' }).dataDir).toBe(resolve('var/homeline'))
    expect(loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_DATA_DIR: '  ' }).dataDir).toBe(resolve('data'))
    expect(loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_DATA_DIR: '/srv/homeline-data' }).dataDir).toBe('/srv/homeline-data')
  })
  it('requires the BlueBubbles password for the real backend', () => {
    expect(() => loadConfig({})).toThrow(ConfigError)
    expect(() => loadConfig({ HOMELINE_BACKEND: 'fake' })).not.toThrow()
  })
  it('never puts the password in an error message', () => {
    try { loadConfig({ BLUEBUBBLES_PASSWORD: 'hunter2', HOMELINE_PORT: 'abc' }) }
    catch (e) { expect(String(e)).not.toContain('hunter2') }
  })
  it('rejects a port that is not 1-65535 and an expiry default above the maximum', () => {
    expect(() => loadConfig({ BLUEBUBBLES_PASSWORD: 'x', HOMELINE_PORT: '70000' })).toThrow(ConfigError)
    expect(() => loadConfig({ BLUEBUBBLES_PASSWORD: 'x', HOMELINE_DEFAULT_EXPIRY_SECONDS: '90000' })).toThrow(ConfigError)
  })
  // A send refuses any expiry below MIN_EXPIRY_SECONDS, so a smaller default or maximum would refuse every send.
  it('rejects a default or maximum expiry below the smallest expiry a send accepts', () => {
    expect(MIN_EXPIRY_SECONDS).toBe(10)
    expect(() => loadConfig({ BLUEBUBBLES_PASSWORD: 'x', HOMELINE_DEFAULT_EXPIRY_SECONDS: '9' })).toThrow(ConfigError)
    expect(() => loadConfig({ BLUEBUBBLES_PASSWORD: 'x', HOMELINE_MAX_EXPIRY_SECONDS: '9', HOMELINE_DEFAULT_EXPIRY_SECONDS: '9' })).toThrow(/HOMELINE_MAX_EXPIRY_SECONDS/)
    expect(loadConfig({ BLUEBUBBLES_PASSWORD: 'x', HOMELINE_DEFAULT_EXPIRY_SECONDS: '10', HOMELINE_MAX_EXPIRY_SECONDS: '10' }))
      .toMatchObject({ defaultExpirySeconds: 10, maxExpirySeconds: 10 })
  })
  it('splits trusted proxies', () => {
    expect(loadConfig({ BLUEBUBBLES_PASSWORD: 'x', HOMELINE_TRUSTED_PROXIES: '192.0.2.10, 192.0.2.11' }).trustedProxies)
      .toEqual(['192.0.2.10', '192.0.2.11'])
  })
  it('reads the migrations folder, treating blank as unset', () => {
    expect(loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_MIGRATIONS_DIR: '/srv/homeline/migrations' }).migrationsDir).toBe('/srv/homeline/migrations')
    expect(loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_MIGRATIONS_DIR: '  ' }).migrationsDir).toBeNull()
  })
  it('reads the retention days, treating blank as the default', () => {
    expect(loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_EVENTS_RETENTION_DAYS: '7', HOMELINE_AUDIT_RETENTION_DAYS: '3650' }))
      .toMatchObject({ eventsRetentionDays: 7, auditRetentionDays: 3650 })
    expect(loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_EVENTS_RETENTION_DAYS: ' ', HOMELINE_AUDIT_RETENTION_DAYS: '' }))
      .toMatchObject({ eventsRetentionDays: 30, auditRetentionDays: 90 })
  })
  it('rejects retention days outside 1 to 3650 or not whole, naming the variable', () => {
    for (const name of ['HOMELINE_EVENTS_RETENTION_DAYS', 'HOMELINE_AUDIT_RETENTION_DAYS'])
      for (const bad of ['0', '3651', '1.5', 'abc'])
        expect(() => loadConfig({ HOMELINE_BACKEND: 'fake', [name]: bad })).toThrow(new RegExp(name))
  })
  // The client address is trusted from X-Forwarded-For only behind a listed proxy, compared as an address; a name or range would never match.
  it('accepts only literal IP addresses as trusted proxies', () => {
    expect(loadConfig({ BLUEBUBBLES_PASSWORD: 'x', HOMELINE_TRUSTED_PROXIES: '192.0.2.10, 2001:db8::1' }).trustedProxies)
      .toEqual(['192.0.2.10', '2001:db8::1'])
    for (const bad of ['proxy.example.com', '192.0.2.0/24', '192.0.2.10:8080', '192.0.2.300'])
      expect(() => loadConfig({ BLUEBUBBLES_PASSWORD: 'x', HOMELINE_TRUSTED_PROXIES: `192.0.2.10,${bad}` })).toThrow(ConfigError)
  })
})

describe('web app settings', () => {
  const fake = { HOMELINE_BACKEND: 'fake' }
  const secret32 = 'a'.repeat(32)

  it('defaults the auth secret to null', () => {
    expect(loadConfig(fake).authSecret).toBeNull()
    expect(loadConfig({ ...fake, HOMELINE_AUTH_SECRET: '  ' }).authSecret).toBeNull()
  })
  it('refuses an auth secret shorter than 32 characters, naming the variable and not the value', () => {
    const short = 'b'.repeat(31)
    expect(() => loadConfig({ ...fake, HOMELINE_AUTH_SECRET: short })).toThrow(ConfigError)
    expect(() => loadConfig({ ...fake, HOMELINE_AUTH_SECRET: short })).toThrow(/HOMELINE_AUTH_SECRET/)
    try { loadConfig({ ...fake, HOMELINE_AUTH_SECRET: short }) }
    catch (e) { expect(String(e)).not.toContain(short) }
  })
  it('accepts an auth secret of 32 characters', () => {
    expect(loadConfig({ ...fake, HOMELINE_AUTH_SECRET: secret32 }).authSecret).toBe(secret32)
  })
  it('stores the base URL as its origin', () => {
    expect(loadConfig({ ...fake, HOMELINE_BASE_URL: 'https://homeline.example.com/' }).baseUrl).toBe('https://homeline.example.com')
    expect(loadConfig({ ...fake, HOMELINE_BASE_URL: 'http://127.0.0.1:4747' }).baseUrl).toBe('http://127.0.0.1:4747')
  })
  it('refuses a base URL that is not an absolute http or https URL with no path, query or fragment', () => {
    for (const bad of ['ftp://x', 'https://homeline.example.com/app', 'not a url', 'https://homeline.example.com/?a=1', 'https://homeline.example.com/#x', 'https://user:pw@homeline.example.com'])
      expect(() => loadConfig({ ...fake, HOMELINE_BASE_URL: bad })).toThrow(/HOMELINE_BASE_URL/)
  })
  it('enables the web app only when both the base URL and the auth secret are set', () => {
    expect(webAppEnabled(loadConfig(fake))).toBe(false)
    expect(webAppEnabled(loadConfig({ ...fake, HOMELINE_BASE_URL: 'https://homeline.example.com' }))).toBe(false)
    expect(webAppEnabled(loadConfig({ ...fake, HOMELINE_AUTH_SECRET: secret32 }))).toBe(false)
    expect(webAppEnabled(loadConfig({ ...fake, HOMELINE_BASE_URL: 'https://homeline.example.com', HOMELINE_AUTH_SECRET: secret32 }))).toBe(true)
  })
  it('warns when the base URL is plain http to a host that is not loopback', () => {
    const warnings = (url: string) => configWarnings(loadConfig({ ...fake, HOMELINE_BASE_URL: url }))
    expect(warnings('http://192.0.2.10:4747')).toEqual([expect.stringMatching(/HOMELINE_BASE_URL/)])
    expect(warnings('http://127.0.0.1:4747')).toEqual([])
    expect(warnings('http://localhost:4747')).toEqual([])
    expect(warnings('https://homeline.example.com')).toEqual([])
  })
})

describe('OAuth client list', () => {
  const web = { HOMELINE_BACKEND: 'fake', HOMELINE_BASE_URL: 'https://homeline.example.com', HOMELINE_AUTH_SECRET: 'a'.repeat(32) }
  const listed = 'https://client.example.com/metadata.json'

  it('defaults to an empty list, treating blank as unset', () => {
    expect(loadConfig(web).oauthClients).toEqual([])
    expect(loadConfig({ ...web, HOMELINE_OAUTH_CLIENTS: '  ' }).oauthClients).toEqual([])
  })
  it('splits the list on commas and trims each entry', () => {
    expect(loadConfig({ ...web, HOMELINE_OAUTH_CLIENTS: ` ${listed} , https://client.example.com/other/client.json` }).oauthClients)
      .toEqual([listed, 'https://client.example.com/other/client.json'])
  })
  it('accepts a URL of exactly 500 characters', () => {
    const base = 'https://client.example.com/'
    const exact = base + 'a'.repeat(500 - base.length)
    expect(loadConfig({ ...web, HOMELINE_OAUTH_CLIENTS: exact }).oauthClients).toEqual([exact])
  })
  // Each entry is compared with a client_id exactly; anything but a plain https URL with a path could never be a client's id.
  it('refuses an entry that is not an absolute https URL with a path and no query, fragment or credentials, naming the variable', () => {
    const base = 'https://client.example.com/'
    for (const bad of [
      'http://client.example.com/metadata.json',
      'https://client.example.com/metadata.json?v=1',
      'https://client.example.com/metadata.json#x',
      'https://user:pw@client.example.com/metadata.json',
      'https://client.example.com',
      'https://client.example.com/',
      base + 'a'.repeat(501 - base.length),
      `${listed},,https://client.example.com/other.json`,
      `${listed},`,
      'not a url',
    ]) expect(() => loadConfig({ ...web, HOMELINE_OAUTH_CLIENTS: bad }), bad).toThrow(/HOMELINE_OAUTH_CLIENTS/)
  })
  it('never quotes an entry in its error', () => {
    const secretish = 'https://client.example.com/metadata.json?token=do-not-print'
    try { loadConfig({ ...web, HOMELINE_OAUTH_CLIENTS: secretish }) }
    catch (e) {
      expect(e).toBeInstanceOf(ConfigError)
      expect(String(e)).not.toContain('do-not-print')
    }
  })
  // The library refuses to issue tokens for a resource on plain http to a host that is not loopback.
  it('refuses a client list when the base URL is plain http to a host that is not loopback', () => {
    expect(() => loadConfig({ ...web, HOMELINE_BASE_URL: 'http://192.0.2.10:4747', HOMELINE_OAUTH_CLIENTS: listed })).toThrow(/HOMELINE_OAUTH_CLIENTS/)
    expect(loadConfig({ ...web, HOMELINE_BASE_URL: 'http://127.0.0.1:4747', HOMELINE_OAUTH_CLIENTS: listed }).oauthClients).toEqual([listed])
    expect(loadConfig({ ...web, HOMELINE_BASE_URL: 'http://192.0.2.10:4747' }).oauthClients).toEqual([])
  })
  it('enables OAuth only when the web app is on and the list is not empty', () => {
    expect(oauthEnabled(loadConfig({ ...web, HOMELINE_OAUTH_CLIENTS: listed }))).toBe(true)
    expect(oauthEnabled(loadConfig(web))).toBe(false)
    expect(oauthEnabled(loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_OAUTH_CLIENTS: listed }))).toBe(false)
    expect(oauthEnabled(loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_BASE_URL: 'https://homeline.example.com', HOMELINE_OAUTH_CLIENTS: listed }))).toBe(false)
  })
})

describe('configWarnings', () => {
  it('warns when BlueBubbles is neither loopback nor https', () => {
    expect(configWarnings(loadConfig({ BLUEBUBBLES_PASSWORD: 'x', BLUEBUBBLES_URL: 'http://192.0.2.10:1234' }))).toHaveLength(1)
    expect(configWarnings(loadConfig({ BLUEBUBBLES_PASSWORD: 'x' }))).toEqual([])
    expect(configWarnings(loadConfig({ BLUEBUBBLES_PASSWORD: 'x', BLUEBUBBLES_URL: 'https://bb.example.com' }))).toEqual([])
    expect(configWarnings(loadConfig({ BLUEBUBBLES_PASSWORD: 'x', BLUEBUBBLES_URL: 'http://[::1]:1234' }))).toEqual([])
  })
  // A client list is silently ignored without the web app; the owner should learn why OAuth is not on.
  it('warns when a client list is set but the web app is off', () => {
    const listed = 'https://client.example.com/metadata.json'
    const expected = 'HOMELINE_OAUTH_CLIENTS is set but the web app is off (HOMELINE_BASE_URL and HOMELINE_AUTH_SECRET are needed): OAuth is off'
    expect(configWarnings(loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_OAUTH_CLIENTS: listed }))).toEqual([expected])
    expect(configWarnings(loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_BASE_URL: 'https://homeline.example.com', HOMELINE_OAUTH_CLIENTS: listed }))).toEqual([expected])
    expect(configWarnings(loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_AUTH_SECRET: 'a'.repeat(32), HOMELINE_OAUTH_CLIENTS: listed }))).toEqual([expected])
    expect(configWarnings(loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_BASE_URL: 'https://homeline.example.com', HOMELINE_AUTH_SECRET: 'a'.repeat(32), HOMELINE_OAUTH_CLIENTS: listed }))).toEqual([])
    expect(configWarnings(loadConfig({ HOMELINE_BACKEND: 'fake' }))).toEqual([])
  })

  // The seam the server's own tests use to supply client documents must never sit unnoticed on a real deployment.
  it('refuses the test-only client documents on a real backend, or when they are not a list of documents', () => {
    const documents = JSON.stringify([{ client_id: 'https://client.example.com/metadata.json' }])
    expect(() => loadConfig({ BLUEBUBBLES_PASSWORD: 'x', HOMELINE_TEST_CLIENT_METADATA: documents })).toThrow('HOMELINE_TEST_CLIENT_METADATA')
    expect(() => loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_TEST_CLIENT_METADATA: '{}' })).toThrow('HOMELINE_TEST_CLIENT_METADATA')
    expect(() => loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_TEST_CLIENT_METADATA: '[{}]' })).toThrow('HOMELINE_TEST_CLIENT_METADATA')
    expect(() => loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_TEST_CLIENT_METADATA: 'not json' })).toThrow('HOMELINE_TEST_CLIENT_METADATA')
    expect(() => loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_TEST_CLIENT_METADATA: documents })).not.toThrow()
    expect(() => loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_TEST_CLIENT_METADATA: ' ' })).not.toThrow()
  })
})
