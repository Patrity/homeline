import { describe, expect, it } from 'vitest'
import { createCaller } from '../../core/callers/callers'
import { loadConfig } from '../../core/config'
import { createCore } from '../../core/index'
import { createTestCore, person } from '../../core/testing'
import { serialiseAllCallers } from './owner'

const CLIENT = 'https://client.example.com/metadata.json'
const OTHER = 'https://client.example.com/other.json'
const ENV = { HOMELINE_BASE_URL: 'https://homeline.example.com', HOMELINE_AUTH_SECRET: 'x'.repeat(32), HOMELINE_OAUTH_CLIENTS: CLIENT }

describe('serialiseAllCallers', () => {
  // A client taken off the configured list cannot use its connection; the keys list says so, so the owner can tell
  // why it stopped.
  it('says whether a connection\'s client is on the configured list now, and says nothing of the kind for a key', () => {
    const core = createTestCore({ env: ENV })
    createCaller(core, { kind: 'key', name: 'alerts', permissions: ['send'], recipients: [person] })
    createCaller(core, { kind: 'oauth', name: 'client', oauthClientId: CLIENT, permissions: ['send'], recipients: [person] })
    const byName = (all: ReturnType<typeof serialiseAllCallers>) => Object.fromEntries(all.map(c => [c.name, c.client_listed]))
    expect(byName(serialiseAllCallers(core))).toEqual({ alerts: null, client: true })

    const unlisted = createCore({ config: loadConfig({ ...ENV, HOMELINE_BACKEND: 'fake', HOMELINE_OAUTH_CLIENTS: OTHER }), db: core.db, clock: core.clock, backend: core.backend })
    expect(byName(serialiseAllCallers(unlisted))).toEqual({ alerts: null, client: false })
    const off = createCore({ config: loadConfig({ HOMELINE_BACKEND: 'fake' }), db: core.db, clock: core.clock, backend: core.backend })
    expect(byName(serialiseAllCallers(off))).toEqual({ alerts: null, client: false })
  })
})
