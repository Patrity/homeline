import { describe, expect, it, vi } from 'vitest'
import { approveConnection, createCaller, getCaller, revokeCaller } from '../../core/callers/callers'
import type { Core } from '../../core/index'
import { createTestCore, person } from '../../core/testing'
import type { Permission } from '../../core/types'
import { callerForToken } from './bearer'

const CLIENT = 'https://client.example.com/metadata.json'
const OTHER = 'https://client.example.com/other.json'
const TOKEN = 'header.claims.signature'

/** A verifier that accepts only TOKEN, as issued to `clientId` with `scopes`. */
function verifier(clientId: string, scopes: string[], issuedAt: number | null = Math.floor(Date.now() / 1000)) {
  return vi.fn(async (_core: Core, token: string) => (token === TOKEN ? { clientId, scopes, issuedAt } : null))
}

function connection(core: ReturnType<typeof createTestCore>, permissions: Permission[], extra: { expiresAt?: Date } = {}) {
  return createCaller(core, {
    kind: 'oauth',
    name: 'client.example.com',
    oauthClientId: CLIENT,
    permissions,
    recipients: [person],
    ratePerMinute: 7,
    dailyCap: 70,
    maxLength: 700,
    prefix: '[agent] ',
    ...extra,
  }).caller
}

describe('callerForToken', () => {
  it('grants the record\'s permissions that are also among the token\'s scopes, and nothing else', async () => {
    const core = createTestCore()
    connection(core, ['send', 'read'])
    const result = await callerForToken(core, TOKEN, { verify: verifier(CLIENT, ['send', 'events']) })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect([...result.caller.permissions]).toEqual(['send'])
  })

  // The token cannot widen the record, and the record cannot widen the token: each limits the other.
  it('never grants a scope the record lacks, nor a record permission the token lacks', async () => {
    const core = createTestCore()
    connection(core, ['send', 'react', 'presence'])
    const wide = await callerForToken(core, TOKEN, { verify: verifier(CLIENT, ['send', 'react', 'presence', 'read', 'events', 'offline_access']) })
    expect(wide.ok && [...wide.caller.permissions].sort()).toEqual(['presence', 'react', 'send'])

    const narrow = await callerForToken(core, TOKEN, { verify: verifier(CLIENT, ['read', 'offline_access']) })
    expect(narrow.ok && [...narrow.caller.permissions]).toEqual([])

    // offline_access and names that are not permissions grant nothing, even if a record somehow held them.
    const odd = await callerForToken(core, TOKEN, { verify: verifier(CLIENT, ['offline_access', 'admin', 'send']) })
    expect(odd.ok && [...odd.caller.permissions]).toEqual(['send'])
  })

  it('takes every other field from the record, and records when the connection was last used', async () => {
    const core = createTestCore()
    const record = connection(core, ['send'])
    const result = await callerForToken(core, TOKEN, { verify: verifier(CLIENT, ['send']) })
    if (!result.ok) throw new Error('expected a caller')
    const { permissions: _granted, lastUsedAt, ...rest } = result.caller
    const { permissions: _stored, lastUsedAt: _before, ...stored } = record
    expect(rest).toEqual(stored)
    expect(result.caller).toMatchObject({ kind: 'oauth', oauthClientId: CLIENT, recipients: [person], ratePerMinute: 7, dailyCap: 70, maxLength: 700, prefix: '[agent] ' })
    expect(lastUsedAt).toEqual(core.clock())
    expect(getCaller(core, record.id)!.lastUsedAt).toEqual(core.clock())
  })

  it('reads the record on every call, so a change to it applies to the next call', async () => {
    const core = createTestCore()
    const record = connection(core, ['send', 'read'])
    const verify = verifier(CLIENT, ['send', 'read'])
    expect((await callerForToken(core, TOKEN, { verify })).ok).toBe(true)
    revokeCaller(core, record.id)
    expect(await callerForToken(core, TOKEN, { verify })).toEqual({ ok: false, reason: 'revoked' })
  })

  it('refuses a token whose client has no connection', async () => {
    const core = createTestCore()
    connection(core, ['send'])
    expect(await callerForToken(core, TOKEN, { verify: verifier(OTHER, ['send']) })).toEqual({ ok: false, reason: 'no_connection' })
  })

  it('refuses a revoked connection', async () => {
    const core = createTestCore()
    revokeCaller(core, connection(core, ['send']).id)
    expect(await callerForToken(core, TOKEN, { verify: verifier(CLIENT, ['send']) })).toEqual({ ok: false, reason: 'revoked' })
  })

  it('refuses a connection whose record has expired, from the moment it expires', async () => {
    const core = createTestCore({ now: new Date('2026-06-01T12:00:00Z') })
    connection(core, ['send'], { expiresAt: new Date('2026-06-01T13:00:00Z') })
    const verify = verifier(CLIENT, ['send'])
    core.setNow(new Date('2026-06-01T12:59:59Z'))
    expect((await callerForToken(core, TOKEN, { verify })).ok).toBe(true)
    core.setNow(new Date('2026-06-01T13:00:00Z'))
    expect(await callerForToken(core, TOKEN, { verify })).toEqual({ ok: false, reason: 'expired' })
  })

  it('refuses a token that fails verification without looking any caller up', async () => {
    const core = createTestCore()
    connection(core, ['send'])
    const verify = verifier(CLIENT, ['send'])
    // Any read of the database would throw: the refusal must come before the lookup.
    const guarded = new Proxy(core, {
      get(target, property, receiver) {
        if (property === 'db') throw new Error('the database was read')
        return Reflect.get(target, property, receiver)
      },
    })
    expect(await callerForToken(guarded, 'not-the-token', { verify })).toEqual({ ok: false, reason: 'invalid_token' })
    expect(verify).toHaveBeenCalledWith(guarded, 'not-the-token')
  })

  it('never treats a key as a connection, even one that somehow carried the client id', async () => {
    const core = createTestCore()
    const key = createCaller(core, { kind: 'key', name: 'agent', permissions: ['send'], recipients: [person] }).caller
    // The core refuses a client id on a key; force one in, as a damaged or hand-edited database might hold.
    core.db.$client.prepare('update callers set oauth_client_id = ? where id = ?').run(CLIENT, key.id)
    expect(await callerForToken(core, TOKEN, { verify: verifier(CLIENT, ['send']) })).toEqual({ ok: false, reason: 'no_connection' })
  })

  // An ended connection starts clean: an access token cannot be deleted, so one issued before the connection was ended
  // must not work again once the owner approves the client anew.
  it('refuses a token issued at or before the connection was last ended, even after a reconnect', async () => {
    const core = createTestCore()
    const caller = connection(core, ['send'])
    const endedAt = core.clock().getTime()
    revokeCaller(core, caller.id)
    approveConnection(core, CLIENT, { name: 'client.example.com', permissions: ['send'], recipients: [person] })
    const seconds = Math.floor(endedAt / 1000)
    expect(await callerForToken(core, TOKEN, { verify: verifier(CLIENT, ['send'], seconds - 60) })).toEqual({ ok: false, reason: 'revoked' })
    expect(await callerForToken(core, TOKEN, { verify: verifier(CLIENT, ['send'], seconds) })).toEqual({ ok: false, reason: 'revoked' })
    expect(await callerForToken(core, TOKEN, { verify: verifier(CLIENT, ['send'], null) })).toEqual({ ok: false, reason: 'revoked' })
    expect((await callerForToken(core, TOKEN, { verify: verifier(CLIENT, ['send'], seconds + 1) })).ok).toBe(true)
  })

  it('takes a token with no iat from a connection that was never ended', async () => {
    const core = createTestCore()
    connection(core, ['send'])
    expect((await callerForToken(core, TOKEN, { verify: verifier(CLIENT, ['send'], null) })).ok).toBe(true)
  })
})
