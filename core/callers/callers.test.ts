import { describe, expect, it } from 'vitest'
import { createTestCore, person } from '../testing'
import { authenticateKey, createCaller, getCaller, listCallers, revokeCaller, updateCaller } from './callers'
import { hashKey, KEY_PREFIX } from './keys'

describe('callers', () => {
  it('a new caller can do nothing', () => {
    const core = createTestCore()
    const { caller, key } = createCaller(core, { kind: 'key', name: 'alerts' })
    expect([...caller.permissions]).toEqual([])
    expect(caller.recipients).toEqual([])
    expect(caller.anyone).toBe(false)
    expect(caller).toMatchObject({ ratePerMinute: 5, dailyCap: 30, maxLength: 1500, prefix: null, expiresAt: null, revokedAt: null })
    expect(key).toMatch(new RegExp(`^${KEY_PREFIX}[A-Za-z0-9_-]{43}$`))
  })
  it('stores only the hash of the key', () => {
    const core = createTestCore()
    const { key } = createCaller(core, { kind: 'key', name: 'alerts' })
    const row = core.db.$client.prepare('select * from callers').get() as Record<string, unknown>
    expect(JSON.stringify(row)).not.toContain(key)
    expect(row.key_hash).toBe(hashKey(key))
  })
  it('authenticates a key, and not a revoked or expired one', () => {
    const core = createTestCore({ now: new Date('2026-06-01T12:00:00Z') })
    const a = createCaller(core, { kind: 'key', name: 'a', expiresAt: new Date('2026-06-02T00:00:00Z') })
    expect(authenticateKey(core, a.key)?.id).toBe(a.caller.id)
    expect(authenticateKey(core, a.key + 'x')).toBeNull()
    expect(authenticateKey(core, 'hl_')).toBeNull()
    core.setNow(new Date('2026-06-02T00:00:01Z'))
    expect(authenticateKey(core, a.key)).toBeNull()
    const b = createCaller(core, { kind: 'key', name: 'b' })
    revokeCaller(core, b.caller.id)
    expect(authenticateKey(core, b.key)).toBeNull()
  })
  it('round-trips limits and recipients', () => {
    const core = createTestCore()
    const { caller } = createCaller(core, { kind: 'key', name: 'agent', permissions: ['send', 'read'], recipients: [person], dailyCap: 50, prefix: '[agent] ' })
    expect(getCaller(core, 'agent')).toEqual(getCaller(core, caller.id))
    expect(getCaller(core, 'agent')).toMatchObject({ dailyCap: 50, prefix: '[agent] ', recipients: [person] })
    expect([...getCaller(core, 'agent')!.permissions].sort()).toEqual(['read', 'send'])
    expect(listCallers(core)).toHaveLength(1)
  })
  it('refuses "anyone" with both reading and sending permissions, on create and on update', () => {
    const core = createTestCore()
    expect(() => createCaller(core, { kind: 'key', name: 'x', anyone: true, permissions: ['send', 'read'] })).toThrow(/anyone_read_and_send|both/)
    const ok = createCaller(core, { kind: 'key', name: 'sender', anyone: true, permissions: ['send', 'react'] })
    expect(ok.caller.anyone).toBe(true)
    expect(() => updateCaller(core, ok.caller.id, { permissions: ['send', 'events'] })).toThrow()
    expect(createCaller(core, { kind: 'key', name: 'reader', anyone: true, permissions: ['read', 'events'] }).caller.anyone).toBe(true)
  })
  it('never allows "anyone" on an OAuth connection', () => {
    const core = createTestCore()
    expect(() => createCaller(core, { kind: 'oauth', name: 'connector', anyone: true, permissions: ['send'] })).toThrow()
  })
  it('refuses a duplicate name and out-of-range limits', () => {
    const core = createTestCore()
    createCaller(core, { kind: 'key', name: 'a' })
    expect(() => createCaller(core, { kind: 'key', name: 'a' })).toThrow()
    expect(() => createCaller(core, { kind: 'key', name: 'b', dailyCap: 0 })).toThrow()
    expect(() => createCaller(core, { kind: 'key', name: 'bad/name' })).toThrow()
  })
})
