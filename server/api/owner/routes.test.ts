import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fetch, setup } from '@nuxt/test-utils/e2e'
import { listAudit } from '../../../core/audit/audit'
import { createCaller, getCaller, getCallerByOAuthClient } from '../../../core/callers/callers'
import { loadConfig } from '../../../core/config'
import { openDb, type Db } from '../../../core/db/client'
import { createCore, type Core } from '../../../core/index'
import { person, stranger } from '../../../core/testing'
import { clientMetadataEnv, type TestClient } from '../../testing/oauth-connection'
import { enrolWithTotp } from '../../testing/owner-session'
import { totp } from '../../testing/totp'
import { createAuth } from '../../utils/auth'
import { OWNER_ROUTES } from '../../utils/gate'

const EMAIL = 'owner@example.com'
const PASSWORD = 'correct horse battery staple'
/** The one OAuth client on the list; its metadata document is given to the server rather than fetched. */
const CLIENT: TestClient = { id: 'https://client.example.com/metadata.json', redirectUri: 'https://client.example.com/callback' }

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
let totpURI: string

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
  const env = {
    HOMELINE_BACKEND: 'fake', HOMELINE_DATA_DIR: dataDir, HOMELINE_BASE_URL: baseUrl, HOMELINE_AUTH_SECRET: secret,
    HOMELINE_OAUTH_CLIENTS: CLIENT.id, ...clientMetadataEnv([CLIENT]),
  }

  await setup({ rootDir: fileURLToPath(new URL('../../..', import.meta.url)), port, env })

  beforeAll(async () => {
    // The server has created and migrated the database. The owner is created in it here, as the terminal command does,
    // and signs in through the server's own auth routes.
    db = openDb(join(dataDir, 'homeline.db'))
    core = createCore({ config: loadConfig(env), db })
    await createAuth(core, { allowSignUp: true }).api.signUpEmail({ body: { name: 'Owner', email: EMAIL, password: PASSWORD } })
    const enrolled = await enrolWithTotp((path, init) => fetch(path, init), baseUrl, { email: EMAIL, password: PASSWORD })
    cookie = enrolled.cookie
    totpURI = enrolled.totpURI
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

  describe('an OAuth connection', () => {
    const resource = () => `${baseUrl}/api/mcp`
    let connectionId: string
    let accessToken: string
    let refreshToken: string
    let session: string

    /** A path on the test server from one of its absolute URLs. */
    const local = (url: string) => {
      const parsed = new URL(url)
      expect(parsed.origin).toBe(baseUrl)
      return `${parsed.pathname}${parsed.search}`
    }
    const cookiesOf = (response: Response) => response.headers.getSetCookie().filter(line => !/max-age=0\b/i.test(line)).map(line => line.split(';')[0]!).join('; ')
    const authorizeQuery = (challenge: string, state: string) => new URLSearchParams({
      response_type: 'code', client_id: CLIENT.id, redirect_uri: CLIENT.redirectUri, scope: 'send read offline_access', state, resource: resource(),
      code_challenge: challenge, code_challenge_method: 'S256',
    })
    const pkce = () => {
      const verifier = randomBytes(32).toString('base64url')
      return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
    }
    const signedQuery = (consentUrl: string) => new URL(consentUrl, baseUrl).search.slice(1)
    const consent = (body: Record<string, unknown>, headers: Record<string, string> = {}) => fetch('/api/owner/oauth/consent', {
      method: 'POST', headers: { cookie: session, origin: baseUrl, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
    })
    const describeQuery = (query: string) => fetch('/api/owner/oauth/describe', {
      method: 'POST', headers: { cookie: session, origin: baseUrl, 'content-type': 'application/json' }, body: JSON.stringify({ query }),
    })
    const token = (form: Record<string, string>) => fetch('/api/auth/oauth2/token', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString(),
    })
    const tool = (bearer: string, name: string, args: Record<string, unknown> = {}) => fetch('/api/mcp', {
      method: 'POST',
      headers: { 'authorization': `Bearer ${bearer}`, 'content-type': 'application/json', 'accept': 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
    const toolJson = async (response: Response) => {
      expect(response.status).toBe(200)
      const body = await response.json() as { result: { content: { text: string }[] } }
      return JSON.parse(body.result.content[0]!.text) as Record<string, unknown>
    }
    /** Where an answer sends the browser: its Location, or the `url` of a JSON `{ redirect, url }` answer. */
    const destination = async (response: Response): Promise<string | null> => response.headers.get('location')
      ?? ((response.headers.get('content-type') ?? '').includes('json') ? ((await response.json()) as { url?: string }).url ?? null : null)
    /** An authorization by the signed-in owner, which stops at the consent page; returns the page's URL. */
    const authorizeSignedIn = async (challenge: string, state: string) => {
      const authorized = await fetch(`/api/auth/oauth2/authorize?${authorizeQuery(challenge, state)}`, { headers: { cookie: session, accept: 'text/html' }, redirect: 'manual' })
      const location = await destination(authorized)
      expect(location).toMatch(/^\/oauth\/consent\?/)
      return location!
    }

    it('connects a client from the 401 to a tool call: discovery, sign-in with TOTP, describe, approve, exchange, whoami, send_message, refresh', async () => {
      const challenged = await fetch('/api/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
      expect(challenged.status).toBe(401)
      const metadataUrl = /resource_metadata="([^"]+)"/.exec(challenged.headers.get('www-authenticate') ?? '')?.[1]
      const resourceDocument = await (await fetch(local(metadataUrl!))).json() as { resource: string; authorization_servers: string[] }
      expect(resourceDocument.resource).toBe(resource())
      const issuer = new URL(resourceDocument.authorization_servers[0]!)
      const server = await (await fetch(`/.well-known/oauth-authorization-server${issuer.pathname}`)).json() as { authorization_endpoint: string; token_endpoint: string }

      // The browser, not signed in, is sent to the login page; the password and the code carry the signed query on.
      const { verifier, challenge } = pkce()
      const authorized = await fetch(`${local(server.authorization_endpoint)}?${authorizeQuery(challenge, 'first')}`, { headers: { accept: 'text/html' }, redirect: 'manual' })
      const login = await destination(authorized)
      expect(login).toMatch(/^\/oauth\/login\?/)
      const oauthQuery = signedQuery(login!)
      const password = await fetch('/api/auth/sign-in/email', { method: 'POST', headers: { 'content-type': 'application/json', origin: baseUrl }, body: JSON.stringify({ email: EMAIL, password: PASSWORD, oauth_query: oauthQuery }) })
      expect(await password.json()).toMatchObject({ twoFactorRedirect: true })
      const code = await fetch('/api/auth/two-factor/verify-totp', { method: 'POST', headers: { 'content-type': 'application/json', origin: baseUrl, cookie: cookiesOf(password) }, body: JSON.stringify({ code: totp(totpURI), oauth_query: oauthQuery }) })
      expect(code.status).toBe(200)
      session = cookiesOf(code)
      const consentUrl = (await code.json() as { url: string }).url
      expect(consentUrl).toMatch(/^\/oauth\/consent\?/)

      const described = await describeQuery(signedQuery(consentUrl))
      expect(described.status).toBe(200)
      expect(await described.json()).toEqual({
        client: { id: CLIENT.id, name: 'Example client', host: 'client.example.com', redirect_host: 'client.example.com' },
        requested: ['send', 'read'],
        renews: true,
        existing: null,
      })

      const approved = await consent({ query: signedQuery(consentUrl), decision: 'allow', permissions: ['send'], recipients: ['+15555550100'] })
      expect(approved.status).toBe(200)
      const callback = new URL((await approved.json() as { redirect: string }).redirect)
      expect(`${callback.origin}${callback.pathname}`).toBe(CLIENT.redirectUri)
      expect(callback.searchParams.get('state')).toBe('first')

      const exchanged = await fetch(local(server.token_endpoint), {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: callback.searchParams.get('code')!, code_verifier: verifier, redirect_uri: CLIENT.redirectUri, client_id: CLIENT.id, resource: resource() }).toString(),
      })
      expect(exchanged.status).toBe(200)
      const tokens = await exchanged.json() as { access_token: string; refresh_token: string; scope: string }
      expect(tokens.scope.split(' ').sort()).toEqual(['offline_access', 'send'])
      accessToken = tokens.access_token
      refreshToken = tokens.refresh_token

      const connection = getCallerByOAuthClient(core, CLIENT.id)!
      connectionId = connection.id
      expect(await toolJson(await tool(accessToken, 'whoami'))).toMatchObject({ name: 'client.example.com', kind: 'oauth', permissions: ['send'], anyone: false, recipients: ['+15555550100'] })
      const sent = await toolJson(await tool(accessToken, 'send_message', { to: '+15555550100', text: 'Sent through a connection the owner approved.' }))
      expect(sent).toMatchObject({ message: { status: 'sent' } })
      expect(listAudit(core, { actorId: connectionId, action: 'message.send' })).toHaveLength(1)

      const refreshed = await token({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CLIENT.id, resource: resource() })
      expect(refreshed.status).toBe(200)
      const renewed = await refreshed.json() as { access_token: string; refresh_token: string }
      accessToken = renewed.access_token
      refreshToken = renewed.refresh_token
      expect((await tool(accessToken, 'whoami')).status).toBe(200)
    })

    it('lists the connection among the callers, with its client', async () => {
      const { callers } = await (await owner('GET', '/api/owner/callers')).json() as { callers: Record<string, unknown>[] }
      expect(callers.find(c => c.id === connectionId)).toMatchObject({ kind: 'oauth', client_id: CLIENT.id, client_host: 'client.example.com', client_listed: true, anyone: false, revoked_at: null })
      expect(callers.find(c => c.id === createdId)).toMatchObject({ kind: 'key', client_id: null, client_host: null, client_listed: null })
    })

    // The record and the token's scopes must both allow a permission: one added to the record is not usable until the
    // client connects again and the owner grants it there.
    it('edits a connection with PATCH, but never to anyone or another client, and a permission the token lacks stays unusable', async () => {
      const patched = await owner('PATCH', `/api/owner/callers/${connectionId}`, { permissions: ['send', 'read'], daily_cap: 50, expires_at: '2099-01-01T00:00:00Z', recipients: ['+15555550100', 'chat:abc123'] })
      expect(patched.status).toBe(200)
      expect(await patched.json()).toMatchObject({ caller: { permissions: ['send', 'read'], limits: { daily_cap: 50 }, expires_at: '2099-01-01T00:00:00.000Z', recipients: ['+15555550100', 'chat:abc123'] } })
      expect(await toolJson(await tool(accessToken, 'read_messages', { chat: '+15555550100' }))).toMatchObject({ error: { code: 'permission_denied' } })
      expect(await toolJson(await tool(accessToken, 'whoami'))).toMatchObject({ permissions: ['send'] })

      const anyone = await owner('PATCH', `/api/owner/callers/${connectionId}`, { anyone: true, permissions: ['send'] })
      expect(anyone.status).toBe(400)
      expect((await anyone.json() as { error: { code: string } }).error.code).toBe('anyone_oauth')
      for (const field of ['client_id', 'oauth_client_id']) {
        expect((await owner('PATCH', `/api/owner/callers/${connectionId}`, { [field]: 'https://client.example.com/other.json' })).status).toBe(400)
      }
      expect(getCaller(core, connectionId)).toMatchObject({ anyone: false, oauthClientId: CLIENT.id })
      expect((await owner('PATCH', `/api/owner/callers/${connectionId}`, { permissions: ['send'], expires_at: null, recipients: ['+15555550100'] })).status).toBe(200)
    })

    it('refuses the three routes to a key, to no session, to a foreign origin and to an owner without TOTP', async () => {
      const { key } = createCaller(core, { kind: 'key', name: 'not-an-owner', permissions: ['send', 'read'], recipients: [person] })
      const routes = ['/api/owner/oauth/describe', '/api/owner/oauth/consent', `/api/owner/callers/${connectionId}/disconnect`]
      for (const route of routes) {
        const withKey = await fetch(route, { method: 'POST', headers: { authorization: `Bearer ${key}`, origin: baseUrl, 'content-type': 'application/json' }, body: '{}' })
        expect(withKey.status, route).toBe(403)
        expect((await withKey.json() as { error: { code: string } }).error.code).toBe('owner_session_required')
        expect((await fetch(route, { method: 'POST', headers: { origin: baseUrl, 'content-type': 'application/json' }, body: '{}' })).status, route).toBe(401)
        expect((await fetch(route, { method: 'POST', headers: { cookie: session, origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' })).status, route).toBe(403)
      }
      const ownerRow = db.$client.prepare('select id from user where email = ?').get(EMAIL) as { id: string }
      db.$client.prepare('update user set two_factor_enabled = 0 where id = ?').run(ownerRow.id)
      try {
        for (const route of routes) {
          const res = await fetch(route, { method: 'POST', headers: { cookie: session, origin: baseUrl, 'content-type': 'application/json' }, body: '{}' })
          expect(res.status, route).toBe(403)
          expect((await res.json() as { error: { code: string } }).error.code).toBe('totp_required')
        }
      }
      finally {
        db.$client.prepare('update user set two_factor_enabled = 1 where id = ?').run(ownerRow.id)
      }
      expect(getCaller(core, connectionId)?.revokedAt).toBeNull()
    })

    it('refuses a describe or consent whose query is not the library\'s, and a consent for a permission not asked for', async () => {
      const { challenge } = pkce()
      const consentUrl = await authorizeSignedIn(challenge, 'odd')
      const tampered = signedQuery(consentUrl).replace('scope=', 'scope=react+')
      for (const res of [await describeQuery(tampered), await consent({ query: tampered, decision: 'allow', permissions: ['send'] })]) {
        expect(res.status).toBe(400)
        expect((await res.json() as { error: { code: string } }).error.code).toBe('invalid_request')
      }
      const callersBefore = db.$client.prepare('select count(*) as n from callers').get()
      const connectionBefore = getCaller(core, connectionId)
      const wider = await consent({ query: signedQuery(consentUrl), decision: 'allow', permissions: ['send', 'react'] })
      expect(wider.status).toBe(400)
      expect((await wider.json() as { error: { code: string } }).error.code).toBe('invalid')
      expect(db.$client.prepare('select count(*) as n from callers').get()).toEqual(callersBefore)
      expect(getCaller(core, connectionId)).toEqual(connectionBefore)
      expect(db.$client.prepare('select count(*) as n from oauth_consent where client_id = ?').get(CLIENT.id)).toEqual({ n: 0 })
      for (const body of [{ query: signedQuery(consentUrl), decision: 'maybe' }, { query: signedQuery(consentUrl), decision: 'allow', permissions: ['send'], anyone: true }, { query: signedQuery(consentUrl), decision: 'allow', permissions: ['send'], recipients: ['zzz'] }]) {
        expect((await consent(body)).status).toBe(400)
      }
      expect([...getCaller(core, connectionId)!.permissions]).toEqual(['send'])
    })

    it('disconnect ends the connection: the access token is refused at once, the refresh is refused, and the list shows it revoked', async () => {
      expect((await tool(accessToken, 'whoami')).status).toBe(200)
      const res = await owner('POST', `/api/owner/callers/${connectionId}/disconnect`)
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ caller: { id: connectionId, revoked_at: expect.any(String) } })
      expect((await tool(accessToken, 'whoami')).status).toBe(401)
      const refused = await token({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CLIENT.id, resource: resource() })
      expect(refused.status).toBe(400)
      expect(await refused.json()).toMatchObject({ error: 'invalid_grant' })
      const { callers } = await (await owner('GET', '/api/owner/callers')).json() as { callers: { id: string; revoked_at: string | null }[] }
      expect(callers.find(c => c.id === connectionId)?.revoked_at).toEqual(expect.any(String))
      for (const table of ['oauth_refresh_token', 'oauth_consent']) {
        expect(db.$client.prepare(`select count(*) as n from ${table} where client_id = ?`).get(CLIENT.id), table).toEqual({ n: 0 })
      }
      // A key has no connection to end.
      expect((await owner('POST', `/api/owner/callers/${createdId}/disconnect`)).status).toBe(404)
    })

    it('reconnect: the consent page shows the existing record, approval revives the same caller, and the old token stays dead', async () => {
      const { verifier, challenge } = pkce()
      const consentUrl = await authorizeSignedIn(challenge, 'again')
      const described = await describeQuery(signedQuery(consentUrl))
      expect((await described.json() as { existing: unknown }).existing).toEqual({
        caller_id: connectionId, name: 'client.example.com', permissions: ['send'], recipients: ['+15555550100'],
        limits: { rate_per_minute: 5, daily_cap: 50, max_length: 1500 }, revoked: true, expires_at: null, expired: false,
      })
      // Access tokens carry their issue time in whole seconds: the new one must come from a later second than the ending.
      await new Promise(resolve => setTimeout(resolve, 1100))
      const approved = await consent({ query: signedQuery(consentUrl), decision: 'allow', permissions: ['send', 'read'], recipients: ['+15555550100'] })
      expect(approved.status).toBe(200)
      const callback = new URL((await approved.json() as { redirect: string }).redirect)
      const exchanged = await token({ grant_type: 'authorization_code', code: callback.searchParams.get('code')!, code_verifier: verifier, redirect_uri: CLIENT.redirectUri, client_id: CLIENT.id, resource: resource() })
      expect(exchanged.status).toBe(200)
      const fresh = (await exchanged.json() as { access_token: string }).access_token
      expect(getCaller(core, connectionId)).toMatchObject({ id: connectionId, revokedAt: null })
      expect(await toolJson(await tool(fresh, 'whoami'))).toMatchObject({ permissions: ['send', 'read'] })
      expect((await tool(accessToken, 'whoami')).status).toBe(401)
    })

    it('deny sends the browser back to the client with access_denied, and changes nothing', async () => {
      const before = getCaller(core, connectionId)
      const consentUrl = await authorizeSignedIn(pkce().challenge, 'no')
      const res = await consent({ query: signedQuery(consentUrl), decision: 'deny' })
      expect(res.status).toBe(200)
      const redirect = new URL((await res.json() as { redirect: string }).redirect)
      expect(redirect.searchParams.get('error')).toBe('access_denied')
      expect(redirect.searchParams.get('state')).toBe('no')
      expect(getCaller(core, connectionId)).toEqual(before)
    })

    it('records consent, revocation and denial with the owner as actor, the client and the address, and nothing secret', async () => {
      const entries = listAudit(core, {}).filter(e => e.action.startsWith('oauth.'))
      expect(entries.filter(e => e.result === 'ok').map(e => e.action).reverse()).toEqual(['oauth.consent', 'oauth.revoke', 'oauth.consent', 'oauth.deny'])
      for (const entry of entries) {
        expect(entry.actor).toMatchObject({ kind: 'owner', name: EMAIL })
        expect(entry.clientAddress).toEqual(expect.any(String))
      }
      expect(entries.find(e => e.action === 'oauth.revoke' && e.result === 'ok')!.detail).toMatchObject({ callerId: connectionId, clientId: CLIENT.id })
      expect(entries.filter(e => e.action === 'oauth.consent' && e.result === 'ok').map(e => e.detail?.reconnect)).toEqual([true, false])
      const dump = JSON.stringify(db.$client.prepare('select * from audit').all())
      for (const secret of [accessToken, refreshToken, 'sig=', 'code_verifier']) expect(dump).not.toContain(secret)
    })

    /** Authorizes, approves `send` for one person through the consent route, and exchanges the code; returns the access token. */
    const reconnect = async (state: string) => {
      const { verifier, challenge } = pkce()
      const consentUrl = await authorizeSignedIn(challenge, state)
      const approved = await consent({ query: signedQuery(consentUrl), decision: 'allow', permissions: ['send'], recipients: ['+15555550100'] })
      expect(approved.status).toBe(200)
      const callback = new URL((await approved.json() as { redirect: string }).redirect)
      const exchanged = await token({ grant_type: 'authorization_code', code: callback.searchParams.get('code')!, code_verifier: verifier, redirect_uri: CLIENT.redirectUri, client_id: CLIENT.id, resource: resource() })
      expect(exchanged.status).toBe(200)
      return (await exchanged.json() as { access_token: string }).access_token
    }

    // An approval brings a connection back for use: one whose expiry has passed would otherwise refuse every token.
    it('reconnecting a connection that expired yesterday clears the expiry, and the new token works', async () => {
      const yesterday = Date.now() - 86_400_000
      db.$client.prepare('update callers set expires_at = ? where id = ?').run(yesterday, connectionId)
      expect((await tool(accessToken, 'whoami')).status).toBe(401)
      const described = await describeQuery(signedQuery(await authorizeSignedIn(pkce().challenge, 'look')))
      expect((await described.json() as { existing: unknown }).existing).toMatchObject({ caller_id: connectionId, expires_at: new Date(yesterday).toISOString(), expired: true, revoked: false })

      const fresh = await reconnect('expired')
      expect(getCaller(core, connectionId)).toMatchObject({ id: connectionId, expiresAt: null, revokedAt: null })
      expect(await toolJson(await tool(fresh, 'whoami'))).toMatchObject({ name: 'client.example.com', expires_at: null })
      expect(listAudit(core, { action: 'oauth.consent' })[0]).toMatchObject({ result: 'ok', detail: { reconnect: true, expiryCleared: true } })
    })

    it('reconnecting a connection that expires next month keeps the expiry', async () => {
      const nextMonth = new Date(Date.now() + 30 * 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z')
      expect((await owner('PATCH', `/api/owner/callers/${connectionId}`, { expires_at: nextMonth })).status).toBe(200)
      const described = await describeQuery(signedQuery(await authorizeSignedIn(pkce().challenge, 'look')))
      expect((await described.json() as { existing: unknown }).existing).toMatchObject({ expires_at: new Date(nextMonth).toISOString(), expired: false })

      const fresh = await reconnect('later')
      expect(getCaller(core, connectionId)!.expiresAt).toEqual(new Date(nextMonth))
      expect((await tool(fresh, 'whoami')).status).toBe(200)
      expect(listAudit(core, { action: 'oauth.consent' })[0]).toMatchObject({ result: 'ok', detail: { reconnect: true, expiryCleared: false } })
    })

    it('records a refused disconnect as oauth.revoke, for an unknown id and for a key', async () => {
      const before = listAudit(core, { action: 'oauth.revoke' }).length
      for (const id of ['clr_nothere', createdId]) {
        const res = await owner('POST', `/api/owner/callers/${id}/disconnect`)
        expect(res.status).toBe(404)
        expect(await res.json()).toEqual({ error: { code: 'not_found', message: 'no such connection' } })
      }
      const entries = listAudit(core, { action: 'oauth.revoke' })
      expect(entries).toHaveLength(before + 2)
      expect(entries.slice(0, 2).map(e => [e.result, e.reason, e.actor.kind, e.detail?.callerId])).toEqual([
        ['refused', 'not_found', 'owner', createdId], ['refused', 'not_found', 'owner', 'clr_nothere'],
      ])
    })

    // A route that is on the gate's list but has no handler would be answered by the app's HTML page, or by the
    // catch-all's 404: either way an owner who signed in and did the right thing would see a broken page.
    it.each(OWNER_ROUTES)('has a handler for $method $path', async ({ method, path }) => {
      const id = path.endsWith('/disconnect') ? connectionId : createdId
      const res = await owner(method, path.replace(':id', id))
      expect(res.status).not.toBe(404)
      expect(res.headers.get('content-type') ?? '').toContain('application/json')
      expect(res.status).toBeLessThan(500)
    })
  })

  function auditRows(): number {
    return (db.$client.prepare('select count(*) as n from audit').get() as { n: number }).n
  }

  async function makeSender() {
    const res = await owner('POST', '/api/owner/callers', { name: 'filtered', permissions: ['send'], recipients: ['+15555550100'] })
    return await res.json() as { key: string }
  }
})
