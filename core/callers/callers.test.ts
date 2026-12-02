import { describe, expect, it } from 'vitest'
import { listAudit } from '../audit/audit'
import type { FakeBackend } from '../backend/fake'
import { readEvents } from '../events/read'
import { ingest } from '../inbound/ingest'
import { createTestCore, person, stranger } from '../testing'
import { authenticateKey, createCaller, getCaller, getCallerByName, listCallers, revokeCaller, updateCaller } from './callers'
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
  it('anyone always means an empty recipient list', () => {
    // A stale list under anyone would be stored but never enforced.
    const core = createTestCore()
    const count = () => (core.db.$client.prepare('select count(*) as n from caller_recipients').get() as { n: number }).n
    const a = createCaller(core, { kind: 'key', name: 'a', permissions: ['send'], anyone: true, recipients: [person] })
    expect(a.caller.recipients).toEqual([])
    expect(count()).toBe(0)
    const b = createCaller(core, { kind: 'key', name: 'b', permissions: ['send'], recipients: [person] })
    expect(count()).toBe(1)
    expect(updateCaller(core, b.caller.id, { anyone: true }).recipients).toEqual([])
    expect(count()).toBe(0)
  })
  it('never allows "anyone" on an OAuth connection', () => {
    const core = createTestCore()
    expect(() => createCaller(core, { kind: 'oauth', name: 'connector', anyone: true, permissions: ['send'] })).toThrow()
  })
  // The client id is how a token is mapped to its caller: one connection per client, and a key never has one.
  it('stores the OAuth client id of an oauth caller, once per client, and never on a key', () => {
    const core = createTestCore()
    const client = 'https://client.example.com/metadata.json'
    const { caller } = createCaller(core, { kind: 'oauth', name: 'connector', oauthClientId: client, permissions: ['send'], recipients: [person] })
    expect(caller.oauthClientId).toBe(client)
    expect(getCaller(core, caller.id)?.oauthClientId).toBe(client)
    expect(createCaller(core, { kind: 'key', name: 'alerts' }).caller.oauthClientId).toBeNull()
    expect(() => createCaller(core, { kind: 'oauth', name: 'again', oauthClientId: client })).toThrow(/^client_taken: /)
    // A key given a client id from untyped code is refused, not stored.
    expect(() => createCaller(core, { kind: 'key', name: 'k', oauthClientId: client } as never)).toThrow(/^invalid: /)
    expect(() => createCaller(core, { kind: 'oauth', name: 'long', oauthClientId: `https://client.example.com/${'a'.repeat(500)}` })).toThrow(/^invalid: /)
    expect(listCallers(core).map(c => c.name).sort()).toEqual(['alerts', 'connector'])
  })
  it('refuses a duplicate name and out-of-range limits', () => {
    const core = createTestCore()
    createCaller(core, { kind: 'key', name: 'a' })
    expect(() => createCaller(core, { kind: 'key', name: 'a' })).toThrow()
    expect(() => createCaller(core, { kind: 'key', name: 'b', dailyCap: 0 })).toThrow()
    expect(() => createCaller(core, { kind: 'key', name: 'bad/name' })).toThrow()
  })
  // An invalid date would be stored as "no expiry": a key meant to expire would live for ever.
  it('refuses an expiry that is not a valid date, on create and on update', () => {
    const core = createTestCore()
    expect(() => createCaller(core, { kind: 'key', name: 'a', expiresAt: new Date('not a date') })).toThrow(/^invalid: /)
    expect(listCallers(core)).toEqual([])
    const { caller } = createCaller(core, { kind: 'key', name: 'b', expiresAt: new Date('2026-07-01T00:00:00Z') })
    expect(() => updateCaller(core, caller.id, { expiresAt: new Date(Number.NaN) })).toThrow(/^invalid: /)
    expect(getCaller(core, caller.id)?.expiresAt).toEqual(new Date('2026-07-01T00:00:00Z'))
    expect(updateCaller(core, caller.id, { expiresAt: null }).expiresAt).toBeNull()
  })
  it('refuses a name that looks like a caller id, and finds callers by name only', () => {
    // A name equal to another caller's id would make getCaller(idOrName) ambiguous.
    const core = createTestCore()
    const { caller } = createCaller(core, { kind: 'key', name: 'alerts' })
    expect(() => createCaller(core, { kind: 'key', name: caller.id })).toThrow(/invalid/)
    expect(() => createCaller(core, { kind: 'key', name: 'clr_anything' })).toThrow(/invalid/)
    expect(getCallerByName(core, 'alerts')?.id).toBe(caller.id)
    expect(getCallerByName(core, caller.id)).toBeNull()
  })
  // "A key was changed" is not enough to review a grant afterwards: the entry says what the caller could do once the change was made.
  it('records what a caller can do after each change, without the key or its hash', () => {
    const core = createTestCore({ now: new Date('2026-06-01T12:00:00Z') })
    const { caller, key } = createCaller(core, { kind: 'key', name: 'alerts', permissions: ['send'], recipients: [person], prefix: '[alerts] ', expiresAt: new Date('2026-07-01T00:00:00Z') })
    expect(listAudit(core)[0]).toMatchObject({ actor: { kind: 'system' }, action: 'caller.create', result: 'ok' })
    expect(listAudit(core)[0]!.detail).toEqual({
      callerId: caller.id, name: 'alerts', kind: 'key', permissions: ['send'], anyone: false, recipientCount: 1,
      ratePerMinute: 5, dailyCap: 30, maxLength: 1500, hasPrefix: true, expiresAt: '2026-07-01T00:00:00.000Z',
    })
    updateCaller(core, caller.id, { dailyCap: 10, recipients: [person, stranger], prefix: null, expiresAt: null })
    expect(listAudit(core)[0]!.action).toBe('caller.update')
    expect(listAudit(core)[0]!.detail).toEqual({
      callerId: caller.id, name: 'alerts', permissions: ['send'], anyone: false, recipientCount: 2,
      ratePerMinute: 5, dailyCap: 10, maxLength: 1500, hasPrefix: false, expiresAt: null,
      changed: ['dailyCap', 'recipients', 'prefix', 'expiresAt'],
    })
    updateCaller(core, caller.id, { anyone: true })
    expect(listAudit(core)[0]!.detail).toMatchObject({ anyone: true, recipientCount: 0, changed: ['anyone'] })
    revokeCaller(core, caller.id)
    expect(listAudit(core)[0]!.action).toBe('caller.revoke')
    expect(listAudit(core)[0]!.detail).toEqual({ callerId: caller.id, name: 'alerts' })
    expect(listAudit(core).map(e => e.action)).toEqual(['caller.revoke', 'caller.update', 'caller.update', 'caller.create'])
    const log = JSON.stringify(listAudit(core))
    expect(log).not.toContain(key)
    expect(log).not.toContain(hashKey(key))
    expect(log).not.toContain('[alerts]')
    expect(log).not.toContain(person.address)
  })
  // A change has one audit entry, naming who made it: the owner when the change came from the web app, the system
  // (the key command) when no actor is given.
  it('records the actor and client address it is given, and the system when it is given none', () => {
    const core = createTestCore()
    const owner = { kind: 'owner' as const, id: 'usr_1', name: 'owner@example.com' }
    const by = { actor: owner, clientAddress: '192.0.2.10' }
    const { caller } = createCaller(core, { kind: 'key', name: 'alerts', permissions: ['send'], recipients: [person] }, by)
    updateCaller(core, caller.id, { dailyCap: 10 }, by)
    revokeCaller(core, caller.id, by)
    const entries = listAudit(core)
    expect(entries.map(e => [e.action, e.actor, e.clientAddress])).toEqual([
      ['caller.revoke', owner, '192.0.2.10'],
      ['caller.update', owner, '192.0.2.10'],
      ['caller.create', owner, '192.0.2.10'],
    ])
    expect(entries[1]!.detail).toMatchObject({ callerId: caller.id, permissions: ['send'], recipientCount: 1, dailyCap: 10, changed: ['dailyCap'] })
    expect(entries[2]!.detail).toMatchObject({ callerId: caller.id, name: 'alerts', permissions: ['send'], recipientCount: 1 })

    const { caller: other } = createCaller(core, { kind: 'key', name: 'other' })
    updateCaller(core, other.id, { dailyCap: 5 })
    revokeCaller(core, other.id)
    expect(listAudit(core).slice(0, 3).map(e => [e.actor, e.clientAddress])).toEqual([[{ kind: 'system' }, undefined], [{ kind: 'system' }, undefined], [{ kind: 'system' }, undefined]])
  })
  // A revoked key is ended; changing its limits would only suggest it can be used again.
  it('refuses to change a revoked caller, and writes no entry', () => {
    const core = createTestCore()
    const { caller } = createCaller(core, { kind: 'key', name: 'alerts', dailyCap: 30 })
    revokeCaller(core, caller.id)
    const before = listAudit(core).length
    expect(() => updateCaller(core, caller.id, { dailyCap: 5 })).toThrow(expect.objectContaining({ code: 'revoked' }))
    expect(getCaller(core, caller.id)).toMatchObject({ dailyCap: 30 })
    expect(listAudit(core)).toHaveLength(before)
  })
  // A caller change and its audit entry are one unit: if the audit write fails, nothing stays behind.
  it('leaves no caller, recipients or audit entry when the audit write fails on create', () => {
    const core = createTestCore()
    const realClock = core.clock
    let calls = 0
    // createCaller reads the clock once for createdAt; the second read is the audit entry's.
    core.clock = () => { if (++calls > 1) throw new Error('clock failed'); return realClock() }
    expect(() => createCaller(core, { kind: 'key', name: 'doomed', permissions: ['send'], recipients: [person] })).toThrow('clock failed')
    core.clock = realClock
    expect(listCallers(core)).toEqual([])
    expect(core.db.$client.prepare('select count(*) as n from caller_recipients').get()).toEqual({ n: 0 })
    expect(listAudit(core)).toEqual([])
  })
  it('keeps the old caller and writes no audit entry when the audit write fails on update', () => {
    const core = createTestCore()
    const { caller } = createCaller(core, { kind: 'key', name: 'alerts', recipients: [person], dailyCap: 30 })
    const realClock = core.clock
    core.clock = () => { throw new Error('clock failed') }
    expect(() => updateCaller(core, caller.id, { dailyCap: 5, recipients: [stranger] })).toThrow('clock failed')
    core.clock = realClock
    expect(getCaller(core, caller.id)).toMatchObject({ dailyCap: 30, recipients: [person] })
    expect(listAudit(core).map(e => e.action)).toEqual(['caller.create'])
  })
})

describe('callers: events cursor at grant', () => {
  function withThreeEvents() {
    const core = createTestCore()
    const fake = core.backend as FakeBackend
    for (const text of ['one', 'two', 'three']) ingest(core, fake.receive({ from: person.address, text }))
    return { core, fake }
  }
  it('a caller created with events starts at the current end of the log', async () => {
    const { core } = withThreeEvents()
    const { caller } = createCaller(core, { kind: 'key', name: 'listener', permissions: ['events'], recipients: [person] })
    expect(caller.eventsCursor).toBe(3)
    const r = await readEvents(core, caller, {})
    expect(r).toMatchObject({ ok: true, events: [], nextAfter: 3 })
  })
  it('a caller created without events, then granted it, starts at the end of the log at the grant', async () => {
    const { core, fake } = withThreeEvents()
    const { caller } = createCaller(core, { kind: 'key', name: 'listener', permissions: ['read'], recipients: [person] })
    expect(caller.eventsCursor).toBe(0)
    ingest(core, fake.receive({ from: person.address, text: 'four' }))
    const granted = updateCaller(core, caller.id, { permissions: ['read', 'events'] })
    expect(granted.eventsCursor).toBe(4)
    expect(await readEvents(core, granted, {})).toMatchObject({ ok: true, events: [], nextAfter: 4 })
  })
  it('a caller created with events on an empty log starts at 0', () => {
    const core = createTestCore()
    expect(createCaller(core, { kind: 'key', name: 'listener', permissions: ['events'], recipients: [person] }).caller.eventsCursor).toBe(0)
  })
  it('changing another field of a caller that already holds events does not move its cursor', async () => {
    const { core, fake } = withThreeEvents()
    const { caller } = createCaller(core, { kind: 'key', name: 'listener', permissions: ['events'], recipients: [person] })
    ingest(core, fake.receive({ from: person.address, text: 'four' }))
    const updated = updateCaller(core, caller.id, { dailyCap: 10, permissions: ['events', 'read'] })
    expect(updated.eventsCursor).toBe(3)
    const r = await readEvents(core, updated, {})
    expect(r).toMatchObject({ ok: true, events: [expect.objectContaining({ text: 'four' })], nextAfter: 4 })
  })
})
