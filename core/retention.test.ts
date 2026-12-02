import { describe, expect, it } from 'vitest'
import { createTestCore, person } from './testing'
import { approveConnection, createCaller } from './callers/callers'
import { listAudit } from './audit/audit'
import { actions, audit, events, idempotencyKeys, messages } from './db/schema'
import { loadConfig } from './config'
import { prune } from './retention'

const DAY = 86_400_000
const HOUR = 3_600_000

function setup(env: Record<string, string> = {}) {
  const core = createTestCore()
  if (Object.keys(env).length > 0) Object.assign(core.config, loadConfig({ HOMELINE_BACKEND: 'fake', ...env }))
  const { caller } = createCaller(core, { kind: 'key', name: 'k', permissions: ['send'], recipients: [person] })
  const ago = (ms: number) => core.clock().getTime() - ms
  let n = 0
  const addEvent = (age: number) => {
    n++
    core.db.insert(events).values({ kind: 'message', at: ago(age), occurredAt: ago(age), backendGuid: `g${n}` }).run()
  }
  const addAudit = (age: number) => {
    n++
    core.db.insert(audit).values({ id: `aud_old${n}`, at: ago(age), actorKind: 'key', actorName: 'k', action: 'message.send', result: 'ok' }).run()
  }
  const addMessage = (status: 'queued' | 'sending' | 'sent' | 'delivered' | 'failed', age: number, key?: { age: number }) => {
    n++
    const id = `msg_old${n}`
    core.db.insert(messages).values({
      id, callerId: caller.id, toKind: 'address', toValue: person.address, text: 'old words', status, tempId: `t${n}`,
      acceptedAt: ago(age), expiresAt: ago(age) + HOUR, nextAttemptAt: ago(age),
    }).run()
    if (key) core.db.insert(idempotencyKeys).values({ callerId: caller.id, key: `key${n}`, bodyHash: 'h', messageId: id, createdAt: ago(key.age) }).run()
    return id
  }
  const addAction = (age: number) => core.db.insert(actions).values({ callerId: caller.id, kind: 'typing', at: ago(age) }).run()
  const count = (table: typeof events | typeof audit | typeof messages | typeof idempotencyKeys | typeof actions) => core.db.select().from(table).all().length
  const pruneAudits = () => listAudit(core, { action: 'retention.prune' })
  return { core, caller, addEvent, addAudit, addMessage, addAction, count, pruneAudits }
}

describe('prune', () => {
  it('deletes an event 31 days old and keeps one 29 days old', () => {
    const { core, addEvent, count } = setup()
    addEvent(31 * DAY)
    addEvent(29 * DAY)
    expect(prune(core).events).toBe(1)
    expect(count(events)).toBe(1)
  })

  it('deletes an audit entry 91 days old and keeps one 89 days old', () => {
    const { core, addAudit, count } = setup()
    const before = count(audit)
    addAudit(91 * DAY)
    addAudit(89 * DAY)
    expect(prune(core).audit).toBe(1)
    // The caller's creation entry and the 89-day entry stay; the prune entry is added after.
    expect(count(audit)).toBe(before + 1 + 1)
  })

  it('deletes sent, delivered and failed messages 91 days old together with their idempotency keys', () => {
    const { core, addMessage, count } = setup()
    for (const status of ['sent', 'delivered', 'failed'] as const) addMessage(status, 91 * DAY, { age: 91 * DAY })
    const r = prune(core)
    expect(r.messages).toBe(3)
    expect(r.idempotencyKeys).toBe(3)
    expect(count(messages)).toBe(0)
    expect(count(idempotencyKeys)).toBe(0)
  })

  it('keeps a finished message 89 days old', () => {
    const { core, addMessage, count } = setup()
    addMessage('sent', 89 * DAY)
    expect(prune(core).messages).toBe(0)
    expect(count(messages)).toBe(1)
  })

  // A queued or sending message is a send someone asked for; deleting it would lose it, however old it is.
  it('keeps a queued and a sending message accepted 91 days ago, with their keys', () => {
    const { core, addMessage, count } = setup()
    addMessage('queued', 91 * DAY, { age: 91 * DAY })
    addMessage('sending', 91 * DAY, { age: 10 * 60_000 })
    const r = prune(core)
    expect(r.messages).toBe(0)
    expect(count(messages)).toBe(2)
    expect(r.idempotencyKeys).toBe(1) // the 91-day-old key goes by age; its message stays
    expect(count(idempotencyKeys)).toBe(1)
  })

  it('deletes an idempotency key 25 hours old and keeps its message', () => {
    const { core, addMessage, count } = setup()
    addMessage('sent', HOUR, { age: 25 * HOUR })
    expect(prune(core).idempotencyKeys).toBe(1)
    expect(count(idempotencyKeys)).toBe(0)
    expect(count(messages)).toBe(1)
  })

  it('keeps an idempotency key 23 hours old', () => {
    const { core, addMessage, count } = setup()
    addMessage('sent', HOUR, { age: 23 * HOUR })
    expect(prune(core).idempotencyKeys).toBe(0)
    expect(count(idempotencyKeys)).toBe(1)
  })

  it('deletes an action 49 hours old and keeps one 47 hours old', () => {
    const { core, addAction, count } = setup()
    addAction(49 * HOUR)
    addAction(47 * HOUR)
    expect(prune(core).actions).toBe(1)
    expect(count(actions)).toBe(1)
  })

  it('returns counts that match what was deleted, and writes one audit entry holding them', () => {
    const { core, addEvent, addAudit, addMessage, addAction, pruneAudits } = setup()
    addEvent(40 * DAY); addEvent(41 * DAY)
    addAudit(100 * DAY)
    addMessage('sent', 100 * DAY, { age: 100 * DAY })
    addAction(3 * DAY)
    const r = prune(core)
    expect(r).toEqual({ events: 2, audit: 1, messages: 1, actions: 1, idempotencyKeys: 1, verifications: 0, oauthTokens: 0, oauthClients: 0 })
    const entries = pruneAudits()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ actor: { kind: 'system' }, action: 'retention.prune', result: 'ok', detail: r })
  })

  it('writes no audit entry after a run that deleted nothing', () => {
    const { core, addEvent, pruneAudits } = setup()
    addEvent(DAY)
    expect(prune(core)).toEqual({ events: 0, audit: 0, messages: 0, actions: 0, idempotencyKeys: 0, verifications: 0, oauthTokens: 0, oauthClients: 0 })
    expect(pruneAudits()).toHaveLength(0)
  })

  it('honours the retention days from the configuration', () => {
    const { core, addEvent, addAudit, count } = setup({ HOMELINE_EVENTS_RETENTION_DAYS: '2', HOMELINE_AUDIT_RETENTION_DAYS: '5' })
    addEvent(3 * DAY)
    addEvent(1 * DAY)
    addAudit(6 * DAY)
    addAudit(4 * DAY)
    const r = prune(core)
    expect(r).toMatchObject({ events: 1, audit: 1 })
    expect(count(events)).toBe(1)
  })
})

describe('prune: what the OAuth server leaves behind', () => {
  const LIVE = 'https://client.example.com/live.json'
  const ORPHAN = 'https://client.example.com/orphan.json'
  const FRESH = 'https://client.example.com/fresh.json'

  function oauthSetup() {
    const core = createTestCore()
    const db = core.db.$client
    const now = core.clock().getTime()
    db.prepare('insert into user (id, name, email, email_verified, created_at, updated_at) values (?, ?, ?, 0, ?, ?)').run('usr_1', 'Owner', 'owner@example.com', now, now)
    const client = (clientId: string, age: number) => db.prepare('insert into oauth_client (id, client_id, redirect_uris, created_at, updated_at) values (?, ?, ?, ?, ?)').run(`cli_${clientId.length}_${age}`, clientId, '[]', now - age, now - age)
    let n = 0
    const refresh = (clientId: string, expiresIn: number) => db.prepare('insert into oauth_refresh_token (id, token, client_id, user_id, expires_at, created_at, scopes) values (?, ?, ?, ?, ?, ?, ?)').run(`rt_${++n}`, `h_rt_${n}`, clientId, 'usr_1', now + expiresIn, now - DAY, '[]')
    const access = (clientId: string, expiresIn: number) => db.prepare('insert into oauth_access_token (id, token, client_id, user_id, expires_at, created_at, scopes) values (?, ?, ?, ?, ?, ?, ?)').run(`at_${++n}`, `h_at_${n}`, clientId, 'usr_1', now + expiresIn, now - DAY, '[]')
    const code = (expiresIn: number) => db.prepare('insert into verification (id, identifier, value, expires_at, created_at, updated_at) values (?, ?, ?, ?, ?, ?)').run(`v_${++n}`, `h_v_${n}`, '{"type":"authorization_code"}', now + expiresIn, now, now)
    const assertion = (expiresIn: number) => db.prepare('insert into oauth_client_assertion (id, expires_at) values (?, ?)').run(`as_${++n}`, now + expiresIn)
    const ids = (table: string) => (db.prepare(`select id from ${table} order by id`).all() as { id: string }[]).map(r => r.id)
    const clients = () => (db.prepare('select client_id from oauth_client order by client_id').all() as { client_id: string }[]).map(r => r.client_id)
    return { core, client, refresh, access, code, assertion, ids, clients }
  }

  it('deletes expired codes, access-token rows, refresh tokens and client assertions, and keeps live ones', () => {
    const { core, client, refresh, access, code, assertion, ids } = oauthSetup()
    approveConnection(core, LIVE, { name: 'live', permissions: ['send'], recipients: [person] })
    client(LIVE, 10 * DAY)
    refresh(LIVE, -1) // rt_1, expired
    refresh(LIVE, 29 * DAY) // rt_2, live
    access(LIVE, -1) // at_3
    access(LIVE, HOUR) // at_4
    code(-1) // v_5
    code(60_000) // v_6
    assertion(-1) // as_7
    assertion(60_000) // as_8
    const r = prune(core)
    expect(r).toMatchObject({ verifications: 1, oauthTokens: 3, oauthClients: 0 })
    expect(ids('oauth_refresh_token')).toEqual(['rt_2'])
    expect(ids('oauth_access_token')).toEqual(['at_4'])
    expect(ids('verification')).toEqual(['v_6'])
    expect(ids('oauth_client_assertion')).toEqual(['as_8'])
  })

  it('deletes a client row older than a day that no caller refers to, and keeps a client with a caller and one seen today', () => {
    const { core, client, clients } = oauthSetup()
    approveConnection(core, LIVE, { name: 'live', permissions: ['send'], recipients: [person] })
    client(LIVE, 10 * DAY)
    client(ORPHAN, DAY + HOUR)
    client(FRESH, DAY - HOUR)
    expect(prune(core).oauthClients).toBe(1)
    expect(clients()).toEqual([FRESH, LIVE])
  })

  it('keeps a client row with a live refresh token even when no caller refers to it', () => {
    const { core, client, refresh, clients } = oauthSetup()
    client(ORPHAN, 10 * DAY)
    refresh(ORPHAN, DAY)
    expect(prune(core).oauthClients).toBe(0)
    expect(clients()).toEqual([ORPHAN])
  })
})
