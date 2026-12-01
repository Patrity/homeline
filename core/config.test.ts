import { describe, expect, it } from 'vitest'
import { ConfigError, configWarnings, loadConfig } from './config'

describe('loadConfig', () => {
  it('applies the defaults', () => {
    const c = loadConfig({ BLUEBUBBLES_PASSWORD: 'x' })
    expect(c).toMatchObject({
      host: '127.0.0.1', port: 4747, baseUrl: null, dataDir: './data', backend: 'bluebubbles',
      blueBubblesUrl: 'http://127.0.0.1:1234', trustedProxies: [],
      defaultExpirySeconds: 3600, maxExpirySeconds: 86400, testRecipient: null,
    })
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
  it('splits trusted proxies', () => {
    expect(loadConfig({ BLUEBUBBLES_PASSWORD: 'x', HOMELINE_TRUSTED_PROXIES: '192.0.2.10, 192.0.2.11' }).trustedProxies)
      .toEqual(['192.0.2.10', '192.0.2.11'])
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
