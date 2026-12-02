import { createHash, randomBytes } from 'node:crypto'
import { APIError } from 'better-auth/api'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { listAudit } from '../../core/audit/audit'
import { createCaller, getCallerByOAuthClient, oauthTokensRevokedAt, revokeCaller, updateCaller } from '../../core/callers/callers'
import { callers } from '../../core/db/schema'
import { createTestCore, person, stranger } from '../../core/testing'
import { callerForToken } from '../mcp/bearer'
import { totp } from '../testing/totp'
import { createAuth, verifyAccessToken } from './auth'
import { ConsentError, decideAuthorization, describeAuthorization } from './oauth-consent'

const BASE_URL = 'http://127.0.0.1:4747'
const RESOURCE = `${BASE_URL}/api/mcp`
const CLIENT = 'https://client.example.com/metadata.json'
const REDIRECT = 'https://client.example.com/callback'
/** The client's second registered redirect, on another host and port. */
const OTHER_REDIRECT = 'https://app.example.net:8443/callback'
const EMAIL = 'owner@example.com'
const PASSWORD = 'correct horse battery staple'
const OWNER = { kind: 'owner', id: 'usr_owner', name: EMAIL } as const
const ADDRESS = '192.0.2.10'
/** Each test signs in from an address of its own: the library's sign-in limit is kept in memory across instances. */
let signInAddress = 0
/** Where the authorization and token requests of the current test come from, for the same reason. */
let requestAddress = ADDRESS

type TestCore = ReturnType<typeof createTestCore>
type Auth = ReturnType<typeof createAuth>

/** Serves the one test client's metadata document; nothing reaches the network. */
async function documentFetch(input: RequestInfo | URL): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (url !== CLIENT) throw new TypeError('no network in tests')
  return new Response(JSON.stringify({
    client_id: CLIENT,
    client_name: 'Example client',
    redirect_uris: [REDIRECT, OTHER_REDIRECT],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  }), { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'max-age=300' } })
}

function cookiesOf(response: Response): string {
  return response.headers.getSetCookie().filter(line => !/max-age=0\b/i.test(line)).map(line => line.split(';')[0]!).join('; ')
}

function post(path: string, body: unknown, address: string, cookie?: string): Request {
  const headers = new Headers({ 'content-type': 'application/json', 'origin': BASE_URL, 'x-forwarded-for': address })
  if (cookie) headers.set('cookie', cookie)
  return new Request(`${BASE_URL}/api/auth${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
}

/** A core with OAuth on for the test client, its auth instance, and the owner signed in with a password and a code. */
async function setup(): Promise<{ core: TestCore; auth: Auth; session: string }> {
  const core = createTestCore({ env: { HOMELINE_BASE_URL: BASE_URL, HOMELINE_AUTH_SECRET: randomBytes(32).toString('base64'), HOMELINE_OAUTH_CLIENTS: CLIENT } })
  await createAuth(core, { allowSignUp: true }).api.signUpEmail({ body: { name: 'Owner', email: EMAIL, password: PASSWORD } })
  const auth = createAuth(core, { fetchClientMetadata: documentFetch })
  const address = `198.51.100.${++signInAddress}`
  requestAddress = `203.0.113.${signInAddress}`
  const first = cookiesOf(await auth.handler(post('/sign-in/email', { email: EMAIL, password: PASSWORD }, address)))
  const { totpURI } = await (await auth.handler(post('/two-factor/enable', { password: PASSWORD }, address, first))).json() as { totpURI: string }
  const verified = await auth.handler(post('/two-factor/verify-totp', { code: totp(totpURI) }, address, first))
  expect(verified.status).toBe(200)
  return { core, auth, session: cookiesOf(verified) || first }
}

/** Starts an authorization for the signed-in owner; returns the signed query the consent page receives and the PKCE verifier. */
async function pending(auth: Auth, session: string, scope = 'send read events offline_access', redirect = REDIRECT): Promise<{ query: string; verifier: string; state: string }> {
  const verifier = randomBytes(32).toString('base64url')
  const state = randomBytes(8).toString('hex')
  const params = new URLSearchParams({
    response_type: 'code', client_id: CLIENT, redirect_uri: redirect, scope, state, resource: RESOURCE,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  })
  const response = await auth.handler(new Request(`${BASE_URL}/api/auth/oauth2/authorize?${params}`, { headers: { 'accept': 'text/html', cookie: session, 'x-forwarded-for': requestAddress } }))
  const location = response.headers.get('location')
  expect(location).toMatch(/^\/oauth\/consent\?/)
  return { query: location!.slice('/oauth/consent?'.length), verifier, state }
}

function ctx(session: string) {
  return { headers: new Headers({ cookie: session, origin: BASE_URL, 'x-forwarded-for': ADDRESS }), actor: OWNER, clientAddress: ADDRESS }
}

function count(core: TestCore, table: string): number {
  return (core.db.$client.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n
}

async function exchange(auth: Auth, code: string, verifier: string): Promise<Response> {
  return auth.handler(new Request(`${BASE_URL}/api/auth/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': requestAddress },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: CLIENT, resource: RESOURCE }),
  }))
}

async function refresh(auth: Auth, refreshToken: string): Promise<Response> {
  return auth.handler(new Request(`${BASE_URL}/api/auth/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': requestAddress },
    body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CLIENT, resource: RESOURCE }),
  }))
}

/** Approves a pending authorization and exchanges its code; returns the tokens. */
async function connect(core: TestCore, auth: Auth, session: string, permissions: string[], scope = 'send read events offline_access') {
  const { query, verifier } = await pending(auth, session, scope)
  const { redirect } = await decideAuthorization(core, auth, { query, decision: 'allow', grant: { permissions, recipients: [person] } }, ctx(session))
  const exchanged = await exchange(auth, new URL(redirect).searchParams.get('code')!, verifier)
  expect(exchanged.status).toBe(200)
  return await exchanged.json() as { access_token: string; refresh_token: string }
}

async function rejection(promise: Promise<unknown>): Promise<ConsentError | Error> {
  try {
    await promise
  }
  catch (error) {
    return error as Error
  }
  throw new Error('expected a rejection')
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('describeAuthorization', () => {
  it('names the client by its document and its host, lists the permissions it asked for, and has no record on a first connection', async () => {
    const { core, auth, session } = await setup()
    const { query } = await pending(auth, session)
    expect(await describeAuthorization(core, auth, query)).toEqual({
      client: { id: CLIENT, name: 'Example client', host: 'client.example.com', redirect_host: 'client.example.com' },
      requested: ['send', 'read', 'events'],
      renews: true,
      existing: null,
    })
    // The page may pass the query with its question mark.
    expect((await describeAuthorization(core, auth, `?${query}`)).client.id).toBe(CLIENT)
  })

  // The owner is told where THIS authorization will send the code, not every address the client registered: a stranger
  // who began the flow chooses which of them it is.
  it('names the host and port this authorization sends the browser back to, and only that one', async () => {
    const { core, auth, session } = await setup()
    const other = await describeAuthorization(core, auth, (await pending(auth, session, 'send', OTHER_REDIRECT)).query)
    expect(other.client.redirect_host).toBe('app.example.net:8443')
    expect(other.client).not.toHaveProperty('redirect_hosts')
    expect((await describeAuthorization(core, auth, (await pending(auth, session, 'send')).query)).client.redirect_host).toBe('client.example.com')
  })

  // Without offline_access the client gets no refresh token, so the connection lasts as long as one access token.
  it('says whether the connection will renew itself: only when the client asked for offline_access', async () => {
    const { core, auth, session } = await setup()
    expect((await describeAuthorization(core, auth, (await pending(auth, session, 'send read offline_access')).query)).renews).toBe(true)
    expect((await describeAuthorization(core, auth, (await pending(auth, session, 'send read')).query)).renews).toBe(false)
  })

  it('shows the existing record on a later connection, revoked or not', async () => {
    const { core, auth, session } = await setup()
    const first = await pending(auth, session)
    const { caller } = (await decideAuthorization(core, auth, { query: first.query, decision: 'allow', grant: { permissions: ['send'], recipients: [person], dailyCap: 9 } }, ctx(session))).connection!
    revokeCaller(core, caller.id)
    const { query } = await pending(auth, session)
    expect((await describeAuthorization(core, auth, query)).existing).toEqual({
      caller_id: caller.id, name: 'client.example.com', permissions: ['send'], recipients: ['+15555550100'],
      limits: { rate_per_minute: 5, daily_cap: 9, max_length: 1500 }, revoked: true, expires_at: null, expired: false,
    })
  })

  // The consent page must be able to tell the owner that approving will bring back a connection that had run out.
  it('reports the existing record\'s expiry and whether it has passed', async () => {
    const { core, auth, session } = await setup()
    const { caller } = (await decideAuthorization(core, auth, { query: (await pending(auth, session)).query, decision: 'allow', grant: { permissions: ['send'], recipients: [person] } }, ctx(session))).connection!
    const nextMonth = new Date(core.clock().getTime() + 30 * 86_400_000)
    updateCaller(core, caller.id, { expiresAt: nextMonth })
    expect((await describeAuthorization(core, auth, (await pending(auth, session)).query)).existing).toMatchObject({ expires_at: nextMonth.toISOString(), expired: false })
    const yesterday = new Date(core.clock().getTime() - 86_400_000)
    core.db.update(callers).set({ expiresAt: yesterday.getTime() }).run()
    expect((await describeAuthorization(core, auth, (await pending(auth, session)).query)).existing).toMatchObject({ expires_at: yesterday.toISOString(), expired: true })
  })

  it('refuses a tampered, unsigned, stale or malformed query with invalid_request', async () => {
    const { core, auth, session } = await setup()
    const { query } = await pending(auth, session)
    const widened = new URLSearchParams(query)
    widened.set('scope', 'send react presence read events offline_access')
    const unsigned = new URLSearchParams(query)
    unsigned.delete('sig')
    const doubled = `${query}&sig=${new URLSearchParams(query).get('sig')}`
    for (const bad of [widened.toString(), unsigned.toString(), doubled, '', 'x'.repeat(10_000), 42, undefined]) {
      const error = await rejection(describeAuthorization(core, auth, bad))
      expect(error, String(bad).slice(0, 40)).toBeInstanceOf(ConsentError)
      expect(error).toMatchObject({ status: 400, code: 'invalid_request' })
      // The query is never quoted back.
      expect(error.message).not.toContain('sig=')
    }
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 11 * 60_000 })
    expect(await rejection(describeAuthorization(core, auth, query))).toMatchObject({ status: 400, code: 'invalid_request' })
  })
})

describe('decideAuthorization', () => {
  it('allows a subset: creates the oauth caller for the token\'s client id and returns the client\'s redirect with a code', async () => {
    const { core, auth, session } = await setup()
    const { query, verifier, state } = await pending(auth, session)
    const { redirect, connection } = await decideAuthorization(core, auth, { query, decision: 'allow', grant: { permissions: ['send'], recipients: [person] } }, ctx(session))
    const url = new URL(redirect)
    expect(`${url.origin}${url.pathname}`).toBe(REDIRECT)
    expect(url.searchParams.get('state')).toBe(state)
    const caller = getCallerByOAuthClient(core, CLIENT)!
    expect(connection).toMatchObject({ reconnect: false, caller: { id: caller.id } })
    expect(caller).toMatchObject({ kind: 'oauth', oauthClientId: CLIENT, anyone: false, name: 'client.example.com', recipients: [person], revokedAt: null })
    expect([...caller.permissions]).toEqual(['send'])

    // The token carries the client id the caller is stored under, and exactly the granted permission plus offline_access.
    const tokens = await (await exchange(auth, url.searchParams.get('code')!, verifier)).json() as { access_token: string; refresh_token?: string; scope: string }
    const claims = JSON.parse(Buffer.from(tokens.access_token.split('.')[1]!, 'base64url').toString()) as { azp: string; scope: string }
    expect(claims.azp).toBe(caller.oauthClientId)
    expect(claims.scope.split(' ').sort()).toEqual(['offline_access', 'send'])
    expect(tokens.refresh_token).toEqual(expect.any(String))

    const [entry] = listAudit(core, { action: 'oauth.consent' })
    expect(entry).toMatchObject({
      actor: OWNER, result: 'ok', clientAddress: ADDRESS,
      detail: { clientId: CLIENT, callerId: caller.id, reconnect: false, permissions: ['send'], offlineAccess: true, recipientCount: 1, ratePerMinute: 5, dailyCap: 30, maxLength: 1500 },
    })
    expect(JSON.stringify(listAudit(core, {}))).not.toContain(url.searchParams.get('code')!)
    expect(JSON.stringify(listAudit(core, {}))).not.toContain(new URLSearchParams(query).get('sig')!)
  })

  it('passes offline_access to the library only when the client asked for it', async () => {
    const { core, auth, session } = await setup()
    const { query, verifier } = await pending(auth, session, 'send read')
    const { redirect } = await decideAuthorization(core, auth, { query, decision: 'allow', grant: { permissions: ['read'], recipients: [] } }, ctx(session))
    const tokens = await (await exchange(auth, new URL(redirect).searchParams.get('code')!, verifier)).json() as { scope: string; refresh_token?: string }
    expect(tokens.scope).toBe('read')
    expect(tokens.refresh_token).toBeUndefined()
  })

  // What the owner grants is checked against what the client asked for, and against the rules for any key, before
  // anything is written.
  it.each([
    ['a permission the client did not ask for', { permissions: ['react'], recipients: [] }, 400, 'invalid'],
    ['offline_access as a permission', { permissions: ['send', 'offline_access'], recipients: [] }, 400, 'invalid'],
    ['no permission at all', { permissions: [], recipients: [] }, 400, 'invalid'],
    ['an address that is not one', { permissions: ['send'], recipients: [{ kind: 'address', address: 'not an address' }] }, 400, 'invalid'],
    ['a limit out of range', { permissions: ['send'], recipients: [], dailyCap: 0 }, 400, 'invalid'],
    ['a name another caller has', { name: 'taken', permissions: ['send'], recipients: [] }, 409, 'name_taken'],
  ])('refuses %s, creating nothing and recording the refusal', async (_what, grant, status, code) => {
    const { core, auth, session } = await setup()
    createCaller(core, { kind: 'key', name: 'taken' })
    const { query } = await pending(auth, session)
    const error = await rejection(decideAuthorization(core, auth, { query, decision: 'allow', grant: grant as never }, ctx(session)))
    expect(error).toMatchObject({ status, code })
    expect(getCallerByOAuthClient(core, CLIENT)).toBeNull()
    expect(count(core, 'oauth_consent')).toBe(0)
    expect(listAudit(core, { action: 'oauth.consent' })).toEqual([expect.objectContaining({ result: 'refused', reason: code })])
  })

  it('refuses the default name when another caller has it, so the owner can type another', async () => {
    const { core, auth, session } = await setup()
    createCaller(core, { kind: 'key', name: 'client.example.com' })
    const { query } = await pending(auth, session)
    expect(await rejection(decideAuthorization(core, auth, { query, decision: 'allow', grant: { permissions: ['send'], recipients: [] } }, ctx(session)))).toMatchObject({ status: 409, code: 'name_taken' })
    await decideAuthorization(core, auth, { query, decision: 'allow', grant: { name: 'example agent', permissions: ['send'], recipients: [] } }, ctx(session))
    expect(getCallerByOAuthClient(core, CLIENT)?.name).toBe('example agent')
  })

  it('updates the same caller on a second approval, un-revoking it, and keeps what is not given', async () => {
    const { core, auth, session } = await setup()
    const first = (await decideAuthorization(core, auth, { query: (await pending(auth, session)).query, decision: 'allow', grant: { permissions: ['send'], recipients: [person], ratePerMinute: 7 } }, ctx(session))).connection!.caller
    revokeCaller(core, first.id)
    const { connection } = await decideAuthorization(core, auth, { query: (await pending(auth, session)).query, decision: 'allow', grant: { permissions: ['read', 'events'], recipients: [stranger] } }, ctx(session))
    expect(connection!.reconnect).toBe(true)
    const again = getCallerByOAuthClient(core, CLIENT)!
    expect(again).toMatchObject({ id: first.id, name: 'client.example.com', revokedAt: null, ratePerMinute: 7, recipients: [stranger] })
    expect([...again.permissions]).toEqual(['read', 'events'])
    expect(listAudit(core, { action: 'oauth.consent' })[0]).toMatchObject({ detail: { reconnect: true, callerId: first.id } })
  })

  it('denies with the library\'s denial redirect and changes nothing else', async () => {
    const { core, auth, session } = await setup()
    const { query, state } = await pending(auth, session)
    const before = { callers: count(core, 'callers'), consents: count(core, 'oauth_consent'), codes: count(core, 'verification') }
    const { redirect, connection } = await decideAuthorization(core, auth, { query, decision: 'deny' }, ctx(session))
    expect(connection).toBeNull()
    const url = new URL(redirect)
    expect(`${url.origin}${url.pathname}`).toBe(REDIRECT)
    expect(url.searchParams.get('error')).toBe('access_denied')
    expect(url.searchParams.get('state')).toBe(state)
    expect(url.searchParams.get('code')).toBeNull()
    expect({ callers: count(core, 'callers'), consents: count(core, 'oauth_consent'), codes: count(core, 'verification') }).toEqual(before)
    expect(listAudit(core, { action: 'oauth.deny' })).toEqual([expect.objectContaining({ actor: OWNER, result: 'ok', clientAddress: ADDRESS, detail: { clientId: CLIENT } })])
    expect(listAudit(core, { action: 'oauth.consent' })).toEqual([])
  })

  // A failed denial must be recorded, and answered as a failed approval is, without the library's error text.
  it('records a denial the library fails, and answers as an approval the library fails', async () => {
    const { core, auth, session } = await setup()
    const { query } = await pending(auth, session)
    vi.spyOn(auth.api, 'oauth2Consent').mockRejectedValueOnce(new Error('the library failed'))
    expect(await rejection(decideAuthorization(core, auth, { query, decision: 'deny' }, ctx(session)))).toMatchObject({ message: 'the library failed' })
    vi.spyOn(auth.api, 'oauth2Consent').mockRejectedValueOnce(new APIError('BAD_REQUEST', { error: 'invalid_request', error_description: 'secret detail' }))
    const refused = await rejection(decideAuthorization(core, auth, { query, decision: 'deny' }, ctx(session)))
    expect(refused).toBeInstanceOf(ConsentError)
    expect(refused).toMatchObject({ status: 400, code: 'invalid_request' })
    expect(refused.message).not.toContain('secret detail')
    vi.spyOn(auth.api, 'oauth2Consent').mockResolvedValueOnce({ redirect: true } as never)
    await rejection(decideAuthorization(core, auth, { query, decision: 'deny' }, ctx(session)))
    expect(listAudit(core, { action: 'oauth.deny' })).toEqual([0, 1, 2].map(() => expect.objectContaining({ actor: OWNER, result: 'error', reason: 'library_failed', detail: { clientId: CLIENT } })))
    expect(JSON.stringify(listAudit(core, {}))).not.toContain('secret detail')
    expect(count(core, 'callers')).toBe(0)
  })

  it('leaves no caller behind when the library\'s consent step throws', async () => {
    const { core, auth, session } = await setup()
    const { query } = await pending(auth, session)
    vi.spyOn(auth.api, 'oauth2Consent').mockRejectedValueOnce(new Error('the library failed'))
    expect(await rejection(decideAuthorization(core, auth, { query, decision: 'allow', grant: { permissions: ['send'], recipients: [person] } }, ctx(session)))).toMatchObject({ message: 'the library failed' })
    expect(getCallerByOAuthClient(core, CLIENT)).toBeNull()
    expect(count(core, 'caller_recipients')).toBe(0)
    expect(listAudit(core, { action: 'oauth.consent' })).toEqual([expect.objectContaining({ result: 'error', reason: 'library_failed' })])
  })

  it('puts back the earlier record of a reconnecting client when the library\'s consent step throws', async () => {
    const { core, auth, session } = await setup()
    const first = (await decideAuthorization(core, auth, { query: (await pending(auth, session)).query, decision: 'allow', grant: { permissions: ['send', 'events'], recipients: [person], ratePerMinute: 7 } }, ctx(session))).connection!.caller
    const revoked = revokeCaller(core, first.id)
    const { query } = await pending(auth, session)
    vi.spyOn(auth.api, 'oauth2Consent').mockRejectedValueOnce(new Error('the library failed'))
    await rejection(decideAuthorization(core, auth, { query, decision: 'allow', grant: { name: 'renamed', permissions: ['read'], recipients: [stranger], dailyCap: 2, maxLength: 3 } }, ctx(session)))
    expect(getCallerByOAuthClient(core, CLIENT)).toEqual(revoked)
  })

  // A connection whose expiry has passed would be approved and still refuse every token, with nothing to tell the owner.
  it('clears a past expiry on a reconnect, keeps a future one, and says so in the audit entry', async () => {
    const { core, auth, session } = await setup()
    const first = await connect(core, auth, session, ['send'])
    expect(first.access_token).toEqual(expect.any(String))
    const id = getCallerByOAuthClient(core, CLIENT)!.id
    core.db.update(callers).set({ expiresAt: core.clock().getTime() - 86_400_000 }).run()
    await connect(core, auth, session, ['send'])
    expect(getCallerByOAuthClient(core, CLIENT)).toMatchObject({ id, expiresAt: null, revokedAt: null })
    expect(listAudit(core, { action: 'oauth.consent' })[0]).toMatchObject({ result: 'ok', detail: { reconnect: true, expiryCleared: true } })

    const nextMonth = new Date(core.clock().getTime() + 30 * 86_400_000)
    updateCaller(core, id, { expiresAt: nextMonth })
    await connect(core, auth, session, ['send'])
    expect(getCallerByOAuthClient(core, CLIENT)!.expiresAt).toEqual(nextMonth)
    expect(listAudit(core, { action: 'oauth.consent' })[0]).toMatchObject({ result: 'ok', detail: { reconnect: true, expiryCleared: false } })
  })

  // Earlier refresh tokens carry the earlier grant's scopes. The record limits them, but a later edit that widens the
  // record would make an old, wider refresh token fully usable again; a reconnect therefore starts without them.
  it('ends the earlier refresh tokens on a reconnect: the old one is refused, the new one works and stays as narrow as granted', async () => {
    const { core, auth, session } = await setup()
    const wide = await connect(core, auth, session, ['send', 'read'])
    const narrow = await connect(core, auth, session, ['send'])
    const refused = await refresh(auth, wide.refresh_token)
    expect(refused.status).toBe(400)
    expect(await refused.json()).toMatchObject({ error: 'invalid_grant' })
    const renewed = await refresh(auth, narrow.refresh_token)
    expect(renewed.status).toBe(200)
    const { access_token: latest } = await renewed.json() as { access_token: string }

    const id = getCallerByOAuthClient(core, CLIENT)!.id
    updateCaller(core, id, { permissions: ['send', 'read'] })
    for (const token of [narrow.access_token, latest]) {
      const found = await callerForToken(core, token, { verify: verifyAccessToken })
      expect(found.ok).toBe(true)
      expect([...(found as { ok: true; caller: { permissions: Set<string> } }).caller.permissions]).toEqual(['send'])
    }
  })

  // The owner may end a connection in another tab while its approval waits on the library. Whatever the library then
  // does, the ending stands.
  describe('a disconnect made while the library\'s consent step is pending', () => {
    it('stands when the step then fails: the reconnected caller stays revoked with the disconnect\'s cut-off', async () => {
      const { core, auth, session } = await setup()
      await connect(core, auth, session, ['send'])
      const id = getCallerByOAuthClient(core, CLIENT)!.id
      const { query } = await pending(auth, session)
      vi.spyOn(auth.api, 'oauth2Consent').mockImplementationOnce(async () => {
        core.advance(5_000)
        revokeCaller(core, id)
        throw new Error('the library failed')
      })
      await rejection(decideAuthorization(core, auth, { query, decision: 'allow', grant: { name: 'renamed', permissions: ['read'], recipients: [stranger] } }, ctx(session)))
      const after = getCallerByOAuthClient(core, CLIENT)!
      expect(after.revokedAt).not.toBeNull()
      expect(oauthTokensRevokedAt(core, id)).toBe(core.clock().getTime())
      // The later change wins: the row is left as the disconnect wrote it.
      expect(after).toMatchObject({ name: 'renamed', recipients: [stranger] })
    })

    it('stands when the step then fails on a first connection: the revoked caller is not deleted', async () => {
      const { core, auth, session } = await setup()
      const { query } = await pending(auth, session)
      vi.spyOn(auth.api, 'oauth2Consent').mockImplementationOnce(async () => {
        revokeCaller(core, getCallerByOAuthClient(core, CLIENT)!.id)
        throw new Error('the library failed')
      })
      await rejection(decideAuthorization(core, auth, { query, decision: 'allow', grant: { permissions: ['send'], recipients: [person] } }, ctx(session)))
      const after = getCallerByOAuthClient(core, CLIENT)!
      expect(after.revokedAt).not.toBeNull()
      expect(oauthTokensRevokedAt(core, after.id)).not.toBeNull()
    })

    it('stands when the step then succeeds: the code it issued is withdrawn and no connection is made', async () => {
      const { core, auth, session } = await setup()
      await connect(core, auth, session, ['send'])
      const id = getCallerByOAuthClient(core, CLIENT)!.id
      const { query, verifier } = await pending(auth, session)
      const library = auth.api.oauth2Consent
      let issued: string | null = null
      vi.spyOn(auth.api, 'oauth2Consent').mockImplementationOnce(async (input: never) => {
        core.advance(5_000)
        revokeCaller(core, id)
        const answer = await (library as (input: never) => Promise<{ url: string }>)(input)
        issued = new URL(answer.url).searchParams.get('code')
        return answer as never
      })
      const error = await rejection(decideAuthorization(core, auth, { query, decision: 'allow', grant: { permissions: ['send'], recipients: [person] } }, ctx(session)))
      expect(error).toMatchObject({ status: 409, code: 'disconnected' })
      expect(issued).toEqual(expect.any(String))
      expect(getCallerByOAuthClient(core, CLIENT)!.revokedAt).not.toBeNull()
      expect(oauthTokensRevokedAt(core, id)).toBe(core.clock().getTime())
      // The code the library issued after the disconnect mints nothing.
      const exchanged = await exchange(auth, issued!, verifier)
      expect(exchanged.status).toBe(400)
      expect(await exchanged.json()).toMatchObject({ error: 'invalid_grant' })
      expect(count(core, 'oauth_refresh_token')).toBe(0)
      expect(count(core, 'oauth_consent')).toBe(0)
      expect(listAudit(core, { action: 'oauth.consent' })[0]).toMatchObject({ result: 'error', reason: 'disconnected' })
      expect(JSON.stringify(listAudit(core, {}))).not.toContain(issued!)
    })
  })

  it('undoes the caller when the library answers without a code', async () => {
    const { core, auth, session } = await setup()
    const { query } = await pending(auth, session)
    vi.spyOn(auth.api, 'oauth2Consent').mockResolvedValueOnce({ redirect: true, url: `${REDIRECT}?error=server_error` } as never)
    const { redirect, connection } = await decideAuthorization(core, auth, { query, decision: 'allow', grant: { permissions: ['send'], recipients: [person] } }, ctx(session))
    expect(new URL(redirect).searchParams.get('error')).toBe('server_error')
    expect(connection).toBeNull()
    expect(getCallerByOAuthClient(core, CLIENT)).toBeNull()
  })

  // The library would skip the consent page for a client whose consent it has stored; Homeline shows it every time.
  it('after the code is issued, a new authorization for the same client stops at the consent page again', async () => {
    const { core, auth, session } = await setup()
    const { query, verifier } = await pending(auth, session)
    const { redirect } = await decideAuthorization(core, auth, { query, decision: 'allow', grant: { permissions: ['send', 'read'], recipients: [person] } }, ctx(session))
    expect(count(core, 'oauth_consent')).toBe(0)
    expect((await exchange(auth, new URL(redirect).searchParams.get('code')!, verifier)).status).toBe(200)
    // Asking for exactly what was granted.
    expect((await pending(auth, session, 'send read offline_access')).query).toEqual(expect.any(String))
  })

  it('refuses a query that fails verification before writing anything', async () => {
    const { core, auth, session } = await setup()
    const { query } = await pending(auth, session)
    const spy = vi.spyOn(auth.api, 'oauth2Consent')
    const tampered = query.replace(/sig=[^&]+/, 'sig=AAAA')
    expect(await rejection(decideAuthorization(core, auth, { query: tampered, decision: 'allow', grant: { permissions: ['send'], recipients: [] } }, ctx(session)))).toMatchObject({ status: 400, code: 'invalid_request' })
    expect(await rejection(decideAuthorization(core, auth, { query: tampered, decision: 'deny' }, ctx(session)))).toMatchObject({ status: 400, code: 'invalid_request' })
    expect(spy).not.toHaveBeenCalled()
    expect(count(core, 'callers')).toBe(0)
  })
})
