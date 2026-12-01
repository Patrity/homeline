import { describe, expect, it } from 'vitest'
import { createCaller, revokeCaller } from '../callers/callers'
import { messages, events } from '../db/schema'
import { prune } from '../retention'
import { createTestCore, person } from '../testing'
import type { FakeBackend } from '../backend/fake'
import { serviceStatus } from './status'

function addMessage(core: ReturnType<typeof createTestCore>, callerId: string, n: number, status: 'queued' | 'sending' | 'sent', ageMs: number) {
  const at = core.clock().getTime() - ageMs
  core.db.insert(messages).values({
    id: `msg_${n}`, callerId, toKind: 'address', toValue: person.address, text: 'words', status, tempId: `t${n}`,
    acceptedAt: at, expiresAt: at + 3_600_000, nextAttemptAt: at,
  }).run()
}

describe('serviceStatus', () => {
  it('counts queued and sending messages and names the age of the oldest queued one', () => {
    const core = createTestCore()
    const { caller } = createCaller(core, { kind: 'key', name: 'k', permissions: ['send'], recipients: [person] })
    addMessage(core, caller.id, 1, 'queued', 60_000)
    addMessage(core, caller.id, 2, 'queued', 5_000)
    addMessage(core, caller.id, 3, 'sending', 90_000)
    addMessage(core, caller.id, 4, 'sent', 120_000)
    const status = serviceStatus(core)
    expect(status.queue).toEqual({ queued: 2, sending: 1, oldestQueuedAt: new Date(core.clock().getTime() - 60_000) })
  })

  it('has no oldest queued time when nothing is queued', () => {
    expect(serviceStatus(createTestCore()).queue).toEqual({ queued: 0, sending: 0, oldestQueuedAt: null })
  })

  it('reports the feed from core.state', () => {
    const core = createTestCore()
    expect(serviceStatus(core).feed).toEqual({ connected: false, lastEventAt: null })
    const at = new Date('2026-06-01T11:59:00Z')
    core.state.feedConnected = true
    core.state.lastFeedEventAt = at
    expect(serviceStatus(core).feed).toEqual({ connected: true, lastEventAt: at })
  })

  it('reports the backend as not yet checked until a check has run, then from the health object', async () => {
    const core = createTestCore()
    expect(serviceStatus(core).backend).toEqual({ state: 'unknown', version: null, privateApi: null, helperConnected: null, checkedAt: null })
    await core.health.check(true)
    expect(serviceStatus(core).backend).toEqual({ state: 'ok', version: '1.9.12', privateApi: true, helperConnected: true, checkedAt: core.clock() })
    ;(core.backend as FakeBackend).setInfo('down')
    await core.health.check(true)
    expect(serviceStatus(core).backend).toEqual({ state: 'down', version: null, privateApi: null, helperConnected: null, checkedAt: core.clock() })
  })

  it('reports the newest event and the number of active callers', () => {
    const core = createTestCore()
    expect(serviceStatus(core).events).toEqual({ last: 0, lastAt: null })
    const at = core.clock().getTime()
    core.db.insert(events).values({ kind: 'message', at: at - 2000, occurredAt: at - 2000, backendGuid: 'a' }).run()
    core.db.insert(events).values({ kind: 'message', at: at - 1000, occurredAt: at - 1000, backendGuid: 'b' }).run()
    expect(serviceStatus(core).events).toEqual({ last: 2, lastAt: new Date(at - 1000) })

    createCaller(core, { kind: 'key', name: 'one' })
    const two = createCaller(core, { kind: 'key', name: 'two' })
    createCaller(core, { kind: 'key', name: 'expired', expiresAt: new Date(at - 1) })
    revokeCaller(core, two.caller.id)
    expect(serviceStatus(core).callers).toEqual({ active: 1 })
  })

  it('reports when the last prune that deleted something ran', () => {
    const core = createTestCore()
    expect(serviceStatus(core).retention).toEqual({ lastPrunedAt: null })
    const old = core.clock().getTime() - 40 * 86_400_000
    core.db.insert(events).values({ kind: 'message', at: old, occurredAt: old, backendGuid: 'old' }).run()
    prune(core)
    expect(serviceStatus(core).retention).toEqual({ lastPrunedAt: core.clock() })
  })
})
