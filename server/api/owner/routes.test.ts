import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fetch, setup } from '@nuxt/test-utils/e2e'
import { createCaller } from '../../../core/callers/callers'
import { loadConfig } from '../../../core/config'
import { openDb, type Db } from '../../../core/db/client'
import { createCore, type Core } from '../../../core/index'
import { person, stranger } from '../../../core/testing'
import { signInWithTotp } from '../../testing/owner-session'
import { createAuth } from '../../utils/auth'
import { OWNER_ROUTES } from '../../utils/gate'

const EMAIL = 'owner@example.com'
const PASSWORD = 'correct horse battery staple'

/** A free port, found by listening on port 0, so the server's base URL can be fixed before it starts. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number }
      probe.close(() => resolve(port))
    })
  })
}

const parent = mkdtempSync(join(tmpdir(), 'homeline-owner-routes-'))
const dataDir = join(parent, 'data')

let db: Db
let core: Core
let baseUrl: string
let cookie: string

/** A request as the browser sends it from Homeline's own page, signed in as the owner. */
function owner(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(path, {
    method,
    headers: {
      cookie,
      origin: baseUrl,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

describe('the owner routes', async () => {
  const port = await freePort()
  baseUrl = `http://127.0.0.1:${port}`
  const secret = randomBytes(32).toString('base64')
  const env = { HOMELINE_BACKEND: 'fake', HOMELINE_DATA_DIR: dataDir, HOMELINE_BASE_URL: baseUrl, HOMELINE_AUTH_SECRET: secret }

  await setup({ rootDir: fileURLToPath(new URL('../../..', import.meta.url)), port, env })

  beforeAll(async () => {
    // The server has created and migrated the database. The owner is created in it here, as the terminal command does,
    // and signs in through the server's own auth routes.
    db = openDb(join(dataDir, 'homeline.db'))
    core = createCore({ config: loadConfig(env), db })
    await createAuth(core, { allowSignUp: true }).api.signUpEmail({ body: { name: 'Owner', email: EMAIL, password: PASSWORD } })
    cookie = await signInWithTotp((path, init) => fetch(path, init), baseUrl, { email: EMAIL, password: PASSWORD })
  })

  afterAll(() => {
    db?.$client.close()
    rmSync(parent, { recursive: true, force: true })
  })

  let createdId: string
  let createdKey: string

  it('answers 401 to a request with no session', async () => {
    const res = await fetch('/api/owner/me')
    expect(res.status).toBe(401)
  })

  it('answers me with the owner and whether TOTP is enabled', async () => {
    const res = await owner('GET', '/api/owner/me')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ email: EMAIL, totp_enabled: true })
  })

  it('creates a key that works on /api/v1/me, and returns the key in that answer only', async () => {
    const res = await owner('POST', '/api/owner/callers', {
      name: 'alerts', permissions: ['send'], recipients: ['+15555550100', 'chat:abc123'], rate_per_minute: 7, prefix: '[alerts] ',
    })
    expect(res.status).toBe(201)
    const body = await res.json() as { caller: Record<string, unknown>; key: string }
    expect(body.key).toMatch(/^hl_/)
    expect(body.caller).toMatchObject({
      name: 'alerts', kind: 'key', permissions: ['send'], anyone: false, recipients: ['+15555550100', 'chat:abc123'],
      limits: { rate_per_minute: 7, daily_cap: 30, max_length: 1500 }, prefix: '[alerts] ', expires_at: null, revoked_at: null,
      usage: { messages_today: 0, tapbacks_today: 0 }, shares_events_with: [],
    })
    expect(JSON.stringify(body.caller)).not.toContain(body.key)
    createdId = body.caller.id as string
    createdKey = body.key

    const me = await fetch('/api/v1/me', { headers: { authorization: `Bearer ${createdKey}` } })
    expect(me.status).toBe(200)
    expect(await me.json()).toMatchObject({ name: 'alerts', permissions: ['send'] })
  })

  it('never shows the key again: not in the list, not in the audit log', async () => {
    const list = await owner('GET', '/api/owner/callers')
    expect(list.status).toBe(200)
    const listText = await list.text()
    expect(listText).not.toContain(createdKey)
    expect(JSON.parse(listText).callers).toEqual([expect.objectContaining({ id: createdId, name: 'alerts', last_used_at: expect.any(String) })])
    const audit = await owner('GET', '/api/owner/audit?limit=200')
    expect(await audit.text()).not.toContain(createdKey)
    expect(JSON.stringify(db.$client.prepare('select * from audit').all())).not.toContain(createdKey)
  })

  it('refuses a duplicate name with 409', async () => {
    const res = await owner('POST', '/api/owner/callers', { name: 'alerts' })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: { code: 'name_taken', message: expect.any(String) } })
  })

  it('refuses a create with a permission that does not exist with 400 and the core\'s code', async () => {
    const res = await owner('POST', '/api/owner/callers', { name: 'odd', permissions: ['send', 'delete-everything'] })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: { code: 'invalid', message: expect.stringContaining('unknown permission') } })
  })

  it('names the position of a recipient that is not valid, not its text', async () => {
    const res = await owner('POST', '/api/owner/callers', { name: 'odd', recipients: ['+15555550100', 'zzz-secret-zzz'] })
    expect(res.status).toBe(400)
    const { error } = await res.json() as { error: { code: string; message: string } }
    expect(error.code).toBe('invalid')
    expect(error.message).toContain('entry 1')
    expect(error.message).not.toContain('zzz-secret-zzz')
  })

  it.each([
    ['an unknown field', { name: 'odd', color: 'red' }],
    ['a name that is not text', { name: 5 }],
    ['permissions that are not a list', { name: 'odd', permissions: 'send' }],
    ['a limit that is not a number', { name: 'odd', rate_per_minute: '5' }],
    ['an expiry that is not a date', { name: 'odd', expires_at: 'tomorrow' }],
    ['an expiry in the past', { name: 'odd', expires_at: '2001-01-01T00:00:00Z' }],
    ['anyone that is not a boolean', { name: 'odd', anyone: 'yes' }],
    ['a read and send key set to anyone', { name: 'odd', anyone: true, permissions: ['send', 'read'] }],
  ])('refuses %s with 400', async (_what, body) => {
    const res = await owner('POST', '/api/owner/callers', body)
    expect(res.status).toBe(400)
    expect((await res.json() as { error: { code: string } }).error.code).toMatch(/^(invalid|anyone_read_and_send)$/)
  })

  it('refuses a create whose body is not a JSON object', async () => {
    const res = await fetch('/api/owner/callers', { method: 'POST', headers: { cookie, origin: baseUrl, 'content-type': 'application/json' }, body: '[1]' })
    expect(res.status).toBe(400)
  })

  it('changes a limit with PATCH and leaves the rest alone', async () => {
    const res = await owner('PATCH', `/api/owner/callers/${createdId}`, { daily_cap: 99, expires_at: '2099-01-01T00:00:00Z' })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ caller: { id: createdId, limits: { rate_per_minute: 7, daily_cap: 99, max_length: 1500 }, expires_at: '2099-01-01T00:00:00.000Z', recipients: ['+15555550100', 'chat:abc123'] } })
    const cleared = await owner('PATCH', `/api/owner/callers/${createdId}`, { expires_at: null })
    expect((await cleared.json() as { caller: { expires_at: unknown } }).caller.expires_at).toBeNull()
  })

  it.each([
    ['a name', { name: 'renamed' }],
    ['no field', {}],
    ['an invalid limit', { max_length: 0 }],
  ])('refuses a PATCH with %s with 400', async (_what, body) => {
    const res = await owner('PATCH', `/api/owner/callers/${createdId}`, body)
    expect(res.status).toBe(400)
  })

  it('answers 404 to a PATCH or revoke for an id that does not exist', async () => {
    const patch = await owner('PATCH', '/api/owner/callers/clr_nothere', { daily_cap: 1 })
    expect(patch.status).toBe(404)
    expect(await patch.json()).toEqual({ error: { code: 'not_found', message: expect.any(String) } })
    expect((await owner('POST', '/api/owner/callers/clr_nothere/revoke', {})).status).toBe(404)
  })

  it('names the other caller in shares_events_with when two hold events on one chat, and only then', async () => {
    createCaller(core, { kind: 'key', name: 'inbox-a', permissions: ['events'], recipients: [person] })
    createCaller(core, { kind: 'key', name: 'inbox-b', permissions: ['events'], recipients: [person, stranger] })
    createCaller(core, { kind: 'key', name: 'inbox-c', permissions: ['events'], recipients: [stranger] })
    createCaller(core, { kind: 'key', name: 'sender', permissions: ['send'], recipients: [person] })
    const res = await owner('GET', '/api/owner/callers')
    const { callers } = await res.json() as { callers: { name: string; shares_events_with: string[] }[] }
    const shares = Object.fromEntries(callers.map(c => [c.name, c.shares_events_with]))
    expect(shares['inbox-a']).toEqual(['inbox-b'])
    expect(shares['inbox-b']).toEqual(['inbox-a', 'inbox-c'])
    expect(shares['inbox-c']).toEqual(['inbox-b'])
    expect(shares['sender']).toEqual([])
    expect(shares['alerts']).toEqual([])
  })

  it('lists the keys and answers status without writing to the audit log', async () => {
    const before = auditRows()
    expect((await owner('GET', '/api/owner/callers')).status).toBe(200)
    expect((await owner('GET', '/api/owner/status')).status).toBe(200)
    expect(auditRows()).toBe(before)
  })

  it('revoke makes the key answer 401', async () => {
    const res = await owner('POST', `/api/owner/callers/${createdId}/revoke`)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ caller: { id: createdId, revoked_at: expect.any(String) } })
    const me = await fetch('/api/v1/me', { headers: { authorization: `Bearer ${createdKey}` } })
    expect(me.status).toBe(401)
  })

  // The page prevents it; the API must refuse it too.
  it('refuses a change to a revoked key with 409 revoked', async () => {
    const res = await owner('PATCH', `/api/owner/callers/${createdId}`, { daily_cap: 5 })
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: { code: 'revoked', message: expect.any(String) } })
  })

  it('shows the owner\'s changes in the audit log with the owner as the actor, newest first', async () => {
    const res = await owner('GET', '/api/owner/audit?limit=200')
    expect(res.status).toBe(200)
    const { entries } = await res.json() as { entries: { action: string; result: string; actor: { kind: string; id: string | null; name: string }; detail: Record<string, unknown> | null; client_address: string | null; at: string }[] }
    const byOwner = entries.filter(e => e.actor.kind === 'owner' && e.action.startsWith('caller.'))
    expect(byOwner.map(e => [e.action, e.result])).toEqual(expect.arrayContaining([
      ['caller.revoke', 'ok'], ['caller.update', 'ok'], ['caller.create', 'ok'], ['caller.create', 'refused'],
    ]))
    // One entry per change, written by the core with the owner as its actor: none by the system for the same change.
    const forAlerts = entries.filter(e => e.action.startsWith('caller.') && e.result === 'ok' && e.detail?.callerId === createdId)
    expect(forAlerts.map(e => [e.action, e.actor.kind])).toEqual([
      ['caller.revoke', 'owner'], ['caller.update', 'owner'], ['caller.update', 'owner'], ['caller.create', 'owner'],
    ])
    const created = byOwner.find(e => e.action === 'caller.create' && e.result === 'ok' && e.detail?.callerId === createdId)!
    expect(created.actor).toMatchObject({ kind: 'owner', name: EMAIL })
    expect(created.actor.id).toEqual(expect.any(String))
    expect(created.detail).toMatchObject({ callerId: createdId, name: 'alerts', kind: 'key', permissions: ['send'], recipientCount: 2, ratePerMinute: 7, hasPrefix: true })
    expect(created.client_address).toEqual(expect.any(String))
    const updated = forAlerts.find(e => e.action === 'caller.update')!
    expect(updated.detail).toMatchObject({ callerId: createdId, changed: ['expiresAt'], dailyCap: 99 })
    expect(updated.client_address).toEqual(expect.any(String))
    const times = entries.map(e => e.at)
    expect([...times].sort().reverse()).toEqual(times)
    expect(entries.map(e => e.action)).not.toContain('owner.callers_read')
    expect(entries.map(e => e.action)).not.toContain('owner.status_read')
  })

  it('filters the audit log by caller and by action, and shows what a caller asked to send', async () => {
    const send = await fetch('/api/v1/messages', { method: 'POST', headers: { 'authorization': `Bearer ${(await makeSender()).key}`, 'content-type': 'application/json' }, body: JSON.stringify({ to: '+15555550100', text: 'The backup finished.' }) })
    expect(send.status).toBe(201)
    const sender = (await (await owner('GET', '/api/owner/callers')).json() as { callers: { id: string; name: string }[] }).callers.find(c => c.name === 'filtered')!
    const res = await owner('GET', `/api/owner/audit?caller=${sender.id}`)
    const { entries } = await res.json() as { entries: { action: string; text: string | null; actor: { id: string } }[] }
    expect(entries.length).toBeGreaterThan(0)
    expect(entries.every(e => e.actor.id === sender.id)).toBe(true)
    expect(entries).toContainEqual(expect.objectContaining({ action: 'message.send', text: 'The backup finished.' }))
    const byAction = await owner('GET', '/api/owner/audit?action=caller.revoke')
    const revokes = (await byAction.json() as { entries: { action: string; result: string; actor: { kind: string } }[] }).entries
    expect(revokes.every(e => e.action === 'caller.revoke')).toBe(true)
    // The revoke, recorded once with the owner as its actor, and the refused revoke of an id that is not there.
    expect(revokes.map(e => [e.actor.kind, e.result]).sort()).toEqual([['owner', 'ok'], ['owner', 'refused']])
  })

  it('pages the audit log newest first, with next_before until the end', async () => {
    const all = (await (await owner('GET', '/api/owner/audit?limit=200')).json() as { entries: { id: string }[] }).entries.map(e => e.id)
    expect(all.length).toBeGreaterThan(6)
    const seen: string[] = []
    let before: number | null = null
    for (let pages = 0; pages < 100; pages++) {
      const res = await owner('GET', `/api/owner/audit?limit=3${before === null ? '' : `&before=${before}`}`)
      const page = await res.json() as { entries: { id: string }[]; next_before: number | null }
      expect(page.entries.length).toBeLessThanOrEqual(3)
      seen.push(...page.entries.map(e => e.id))
      if (page.next_before === null) break
      before = page.next_before
    }
    // The pages of this walk start after the reads that the walk itself records, so each id appears once and in order.
    expect(new Set(seen).size).toBe(seen.length)
    expect(seen.length).toBeGreaterThanOrEqual(all.length - 1)
  })

  it('records reading the audit log for the first page only, not for paging', async () => {
    const first = auditRows()
    const page = await (await owner('GET', '/api/owner/audit?limit=2')).json() as { next_before: number | null }
    expect(auditRows()).toBe(first + 1)
    expect(page.next_before).toEqual(expect.any(Number))
    expect((await owner('GET', `/api/owner/audit?limit=2&before=${page.next_before}`)).status).toBe(200)
    expect((await owner('GET', `/api/owner/audit?limit=2&before=${page.next_before}&action=caller.create`)).status).toBe(200)
    expect(auditRows()).toBe(first + 1)
  })

  it.each([
    'limit=0', 'limit=201', 'limit=abc', 'limit=5&limit=6', 'limit=-1', 'before=yesterday', 'before=1&before=2', 'caller=', 'action=a&action=b',
  ])('refuses the audit query %s with 400', async (query) => {
    const res = await owner('GET', `/api/owner/audit?${query}`)
    expect(res.status).toBe(400)
    expect((await res.json() as { error: { code: string } }).error.code).toBe('invalid')
  })

  it('answers status', async () => {
    const res = await owner('GET', '/api/owner/status')
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      backend: { state: 'ok', version: '1.9.12', private_api: true, helper_connected: true, checked_at: expect.any(String) },
      feed: { connected: expect.any(Boolean), last_event_at: null },
      queue: { queued: 0, sending: 0, oldest_queued_at: null },
      events: { last: expect.any(Number), last_at: null },
      callers: { active: expect.any(Number) },
      retention: { last_pruned_at: null },
    })
  })

  it('passes a request to the backend through the fake and returns its answer', async () => {
    const res = await owner('POST', '/api/owner/passthrough', { method: 'GET', path: '/api/v1/server/info', query: { x: '1' } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ status: 200, body: {} })
    const audit = (await (await owner('GET', '/api/owner/audit?action=passthrough')).json() as { entries: { detail: unknown; actor: { kind: string } }[] }).entries
    expect(audit).toEqual([expect.objectContaining({ actor: expect.objectContaining({ kind: 'owner' }), detail: { method: 'GET', path: '/api/v1/server/info', status: 200 } })])
  })

  it.each([
    ['a path outside /api/v1/', { method: 'GET', path: '/api/v2/x' }],
    ['a path with a query', { method: 'GET', path: '/api/v1/x?password=1' }],
    ['a method that is not allowed', { method: 'PATCH', path: '/api/v1/x' }],
    ['a password in the query', { method: 'GET', path: '/api/v1/x', query: { Password: 'x' } }],
    ['an unknown field', { method: 'GET', path: '/api/v1/x', headers: {} }],
    ['no path', { method: 'GET' }],
  ])('refuses a pass-through with %s with 400', async (_what, body) => {
    const res = await owner('POST', '/api/owner/passthrough', body)
    expect(res.status).toBe(400)
    expect((await res.json() as { error: { code: string } }).error.code).toBe('invalid')
  })

  // A route that is on the gate's list but has no handler would be answered by the app's HTML page, or by the
  // catch-all's 404: either way an owner who signed in and did the right thing would see a broken page.
  // Pending until Task 4 of the OAuth plan builds their handlers: the consent page's two routes and disconnecting a
  // client are on the gate's list already, and the catch-all answers them 404 until then.
  const PENDING = new Set(['POST /api/owner/oauth/describe', 'POST /api/owner/oauth/consent', 'POST /api/owner/callers/:id/disconnect'])
  it.each(OWNER_ROUTES.filter(r => !PENDING.has(`${r.method} ${r.path}`)))('has a handler for $method $path', async ({ method, path }) => {
    const id = createdId
    const res = await owner(method, path.replace(':id', id))
    expect(res.status).not.toBe(404)
    expect(res.headers.get('content-type') ?? '').toContain('application/json')
    expect(res.status).toBeLessThan(500)
  })

  function auditRows(): number {
    return (db.$client.prepare('select count(*) as n from audit').get() as { n: number }).n
  }

  async function makeSender() {
    const res = await owner('POST', '/api/owner/callers', { name: 'filtered', permissions: ['send'], recipients: ['+15555550100'] })
    return await res.json() as { key: string }
  }
})
