import { isAbsolute, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ConfigError, MIN_EXPIRY_SECONDS, configWarnings, loadConfig } from './config'

describe('loadConfig', () => {
  it('applies the defaults', () => {
    const c = loadConfig({ BLUEBUBBLES_PASSWORD: 'x' })
    expect(c).toMatchObject({
      host: '127.0.0.1', port: 4747, baseUrl: null, dataDir: resolve('data'), backend: 'bluebubbles',
      blueBubblesUrl: 'http://127.0.0.1:1234', trustedProxies: [],
      defaultExpirySeconds: 3600, maxExpirySeconds: 86400, eventsRetentionDays: 30, auditRetentionDays: 90, testRecipient: null, migrationsDir: null,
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

describe('configWarnings', () => {
  it('warns when BlueBubbles is neither loopback nor https', () => {
    expect(configWarnings(loadConfig({ BLUEBUBBLES_PASSWORD: 'x', BLUEBUBBLES_URL: 'http://192.0.2.10:1234' }))).toHaveLength(1)
    expect(configWarnings(loadConfig({ BLUEBUBBLES_PASSWORD: 'x' }))).toEqual([])
    expect(configWarnings(loadConfig({ BLUEBUBBLES_PASSWORD: 'x', BLUEBUBBLES_URL: 'https://bb.example.com' }))).toEqual([])
    expect(configWarnings(loadConfig({ BLUEBUBBLES_PASSWORD: 'x', BLUEBUBBLES_URL: 'http://[::1]:1234' }))).toEqual([])
  })
})
