import { createHash, randomBytes } from 'node:crypto'
import { Socket } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestCore } from '../../core/testing'
import { totp } from '../testing/totp'
import { createAuth, getAuth, oauthResource, verifyAccessToken } from './auth'

const BASE_URL = 'http://127.0.0.1:4747'
const RESOURCE = `${BASE_URL}/api/mcp`
const ISSUER = `${BASE_URL}/api/auth`
const CLIENT = 'https://client.example.com/metadata.json'
const REDIRECT = 'https://client.example.com/callback'
const EMAIL = 'owner@example.com'
const PASSWORD = 'correct horse battery staple'
const ALL_SCOPES = 'send react presence read events offline_access'

const METADATA_DOCUMENT = {
  client_id: CLIENT,
  client_name: 'Example client',
  redirect_uris: [REDIRECT],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
}

type TestCore = ReturnType<typeof createTestCore>
type Auth = ReturnType<typeof createAuth>

/** A metadata document fetch that serves the one test client and fails for anything else, recording every URL asked for. */
function documentFetch() {
  const asked: string[] = []
  const fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    asked.push(url)
    if (url !== CLIENT) throw new TypeError('no network in tests')
    return new Response(JSON.stringify(METADATA_DOCUMENT), { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'max-age=300' } })
  }
  return { fetch, asked }
}

function oauthCore(secret = randomBytes(32).toString('base64')): TestCore {
  return createTestCore({ env: { HOMELINE_BASE_URL: BASE_URL, HOMELINE_AUTH_SECRET: secret, HOMELINE_OAUTH_CLIENTS: CLIENT } })
}

function oauthAuth(core: TestCore) {
  const documents = documentFetch()
  return { auth: createAuth(core, { fetchClientMetadata: documents.fetch }), asked: documents.asked }
}

function count(core: TestCore, table: string): number {
  return (core.db.$client.prepare(`select count(*) as n from ${table}`).get() as { n: number }).n
}

function cookiesOf(response: Response): string {
  return response.headers.getSetCookie().filter(line => !/max-age=0\b/i.test(line)).map(line => line.split(';')[0]!).join('; ')
}

/** A cookie jar as a browser keeps it: later Set-Cookie headers replace or expire earlier cookies of the same name. */
function jar(cookie: string, response: Response): string {
  const cookies = new Map(cookie.split('; ').filter(Boolean).map(pair => [pair.split('=')[0]!, pair] as const))
  for (const line of response.headers.getSetCookie()) {
    const pair = line.split(';')[0]!
    const name = pair.split('=')[0]!
    if (/max-age=0\b/i.test(line)) cookies.delete(name)
    else cookies.set(name, pair)
  }
  return [...cookies.values()].join('; ')
}

function post(path: string, body: unknown, opts: { cookie?: string; address: string }): Request {
  const headers = new Headers({ 'content-type': 'application/json', 'origin': BASE_URL, 'x-forwarded-for': opts.address })
  if (opts.cookie) headers.set('cookie', opts.cookie)
  return new Request(`${BASE_URL}/api/auth${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
}

function get(path: string, opts: { cookie?: string; address: string }): Request {
  const headers = new Headers({ 'accept': 'text/html', 'x-forwarded-for': opts.address })
  if (opts.cookie) headers.set('cookie', opts.cookie)
  return new Request(`${BASE_URL}${path}`, { method: 'GET', headers })
}

function pkce() {
  const verifier = randomBytes(32).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

function authorizePath(params: { clientId?: string; challenge?: string; scope?: string; prompt?: string; state?: string } = {}): string {
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: params.clientId ?? CLIENT,
    redirect_uri: REDIRECT,
    scope: params.scope ?? ALL_SCOPES,
    state: params.state ?? 'state-1',
    resource: RESOURCE,
  })
  if (params.challenge !== undefined) {
    query.set('code_challenge', params.challenge)
    query.set('code_challenge_method', 'S256')
  }
  if (params.prompt !== undefined) query.set('prompt', params.prompt)
  return `/api/auth/oauth2/authorize?${query}`
}

/** Where a response sends the browser: its Location, or the `url` of a JSON `{ redirect, url }` answer. */
async function destination(response: Response): Promise<string | null> {
  const location = response.headers.get('location')
  if (location) return location
  if (!(response.headers.get('content-type') ?? '').includes('json')) return null
  const body = await response.clone().json() as { url?: unknown }
  return typeof body.url === 'string' ? body.url : null
}

async function createOwner(core: TestCore): Promise<void> {
  await createAuth(core, { allowSignUp: true }).api.signUpEmail({ body: { name: 'Owner', email: EMAIL, password: PASSWORD } })
}

/** Signs the owner in with the password and enrols TOTP; returns the TOTP URI. */
async function enrol(auth: Auth, address: string): Promise<string> {
  const signedIn = await auth.handler(post('/sign-in/email', { email: EMAIL, password: PASSWORD }, { address }))
  const cookie = cookiesOf(signedIn)
  const enabled = await auth.handler(post('/two-factor/enable', { password: PASSWORD }, { cookie, address }))
  const { totpURI } = await enabled.json() as { totpURI: string }
  const verified = await auth.handler(post('/two-factor/verify-totp', { code: totp(totpURI) }, { cookie, address }))
  expect(verified.status).toBe(200)
  return totpURI
}

/** An owner with TOTP enrolled, and a browser session of theirs signed in with the password and a code. */
async function totpOwner(core: TestCore, auth: Auth, address: string): Promise<{ uri: string; session: string }> {
  await createOwner(core)
  const uri = await enrol(auth, address)
  const pending = await auth.handler(post('/sign-in/email', { email: EMAIL, password: PASSWORD }, { address }))
  const verified = await auth.handler(post('/two-factor/verify-totp', { code: totp(uri) }, { cookie: cookiesOf(pending), address }))
  expect(verified.status).toBe(200)
  return { uri, session: jar(cookiesOf(pending), verified) }
}

/** The signed query a login page receives: everything after `?` in the authorize step's redirect. */
function signedQueryOf(url: string): string {
  return new URL(url, BASE_URL).search.slice(1)
}

/**
 * Runs an authorization to the consent page as a browser would: authorize, the password step and the TOTP step,
 * each carrying the signed query. Returns the consent page's URL and the session cookie.
 */
async function toConsentPage(auth: Auth, uri: string, address: string, challenge: string): Promise<{ consentUrl: string; session: string }> {
  const authorized = await auth.handler(get(authorizePath({ challenge }), { address }))
  const login = await destination(authorized)
  expect(login).toMatch(/^\/oauth\/login\?/)
  const oauthQuery = signedQueryOf(login!)
  const password = await auth.handler(post('/sign-in/email', { email: EMAIL, password: PASSWORD, oauth_query: oauthQuery }, { address }))
  expect(await password.json()).toMatchObject({ twoFactorRedirect: true })
  let cookie = jar('', password)
  const code = await auth.handler(post('/two-factor/verify-totp', { code: totp(uri), oauth_query: oauthQuery }, { cookie, address }))
  expect(code.status).toBe(200)
  cookie = jar(cookie, code)
  const consentUrl = await destination(code)
  expect(consentUrl).toMatch(/^\/oauth\/consent\?/)
  return { consentUrl: consentUrl!, session: cookie }
}

/** Records the owner's consent with the library's own server-side API, as Homeline's consent route will. */
async function consent(auth: Auth, session: string, consentUrl: string, scope: string): Promise<URL> {
  const answer = await auth.api.oauth2Consent({
    headers: new Headers({ cookie: session, origin: BASE_URL }),
    body: { accept: true, scope, oauth_query: signedQueryOf(consentUrl) },
  }) as { redirect: boolean; url: string }
  return new URL(answer.url)
}

async function exchange(auth: Auth, code: string, verifier: string, address: string): Promise<Response> {
  return auth.handler(new Request(`${BASE_URL}/api/auth/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': address },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: REDIRECT, client_id: CLIENT, resource: RESOURCE }),
  }))
}

function claimsOf(jwt: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(jwt.split('.')[1]!, 'base64url').toString()) as Record<string, unknown>
}

/** Every line printed to the console while `fn` runs, with the console kept quiet. */
async function printedDuring(fn: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = []
  const spies = (['error', 'warn', 'log', 'info', 'debug'] as const)
    .map(level => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(' ')) }))
  try {
    await fn()
  }
  finally {
    for (const spy of spies) spy.mockRestore()
  }
  return lines
}

// No test may reach the network: a metadata document comes from the injected fetch, and nothing opens a socket.
let connects: ReturnType<typeof vi.spyOn>
let globalFetch: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  connects = vi.spyOn(Socket.prototype, 'connect')
  globalFetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network in tests'))
})
afterEach(() => {
  expect(connects).not.toHaveBeenCalled()
  expect(globalFetch).not.toHaveBeenCalled()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('the OAuth discovery documents', () => {
  it('serve the authorization server metadata: issuer, six scopes, metadata-document clients, PKCE S256, no registration, no client credentials', async () => {
    const { auth } = oauthAuth(oauthCore())
    const response = await auth.handler(get('/.well-known/oauth-authorization-server/api/auth', { address: '192.0.2.70' }))
    expect(response.status).toBe(200)
    const metadata = await response.json() as Record<string, unknown>
    expect(metadata).toMatchObject({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/oauth2/authorize`,
      token_endpoint: `${ISSUER}/oauth2/token`,
      client_id_metadata_document_supported: true,
      code_challenge_methods_supported: ['S256'],
      response_types_supported: ['code'],
    })
    expect([...metadata.scopes_supported as string[]].sort()).toEqual(['events', 'offline_access', 'presence', 'react', 'read', 'send'])
    expect([...metadata.grant_types_supported as string[]].sort()).toEqual(['authorization_code', 'refresh_token'])
    expect(metadata.token_endpoint_auth_methods_supported).toContain('none')
    expect(metadata).not.toHaveProperty('registration_endpoint')
  })

  it('serve the protected resource metadata for /api/mcp, naming the resource and the issuer', async () => {
    const { auth } = oauthAuth(oauthCore())
    for (const path of ['/.well-known/oauth-protected-resource/api/mcp', '/.well-known/oauth-protected-resource']) {
      const response = await auth.handler(get(path, { address: '192.0.2.71' }))
      expect(response.status, path).toBe(200)
      const metadata = await response.json() as Record<string, unknown>
      expect(metadata).toMatchObject({ resource: RESOURCE, authorization_servers: [ISSUER], bearer_methods_supported: ['header'] })
      // The library lists only the resource's own scopes here; offline_access belongs to the authorization server.
      expect([...metadata.scopes_supported as string[]].sort()).toEqual(['events', 'presence', 'react', 'read', 'send'])
    }
    expect(oauthResource(oauthCore())).toBe(RESOURCE)
  })
})

describe('client registration', () => {
  it('is refused and creates nothing', async () => {
    const core = oauthCore()
    const { auth, asked } = oauthAuth(core)
    const response = await auth.handler(new Request(`${BASE_URL}/api/auth/oauth2/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.72' },
      body: JSON.stringify({ client_name: 'Stranger', redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none', grant_types: ['authorization_code'] }),
    }))
    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(response.status).toBeLessThan(500)
    expect(count(core, 'oauth_client')).toBe(0)
    expect(asked).toEqual([])
  })
})

// The owner learns a new client's id from the log; a stranger must not be able to store anything, make Homeline fetch
// a URL of their choosing, or grow the log.
describe('a client that is not on the list', () => {
  const UNLISTED = 'https://other.example.com/metadata.json'

  it('is refused before any redirect, stores nothing, fetches nothing, and is logged once for two attempts', async () => {
    const core = oauthCore()
    const { auth, asked } = oauthAuth(core)
    const { challenge } = pkce()
    const responses: Response[] = []
    const lines = await printedDuring(async () => {
      for (const address of ['192.0.2.73', '192.0.2.74']) responses.push(await auth.handler(get(authorizePath({ clientId: UNLISTED, challenge }), { address })))
    })
    for (const response of responses) {
      expect(response.status).toBe(400)
      expect(response.headers.get('location')).toBeNull()
      expect(await response.json()).toMatchObject({ error: 'invalid_client' })
    }
    expect(lines).toEqual([`[homeline] auth warn: OAuth client refused, not in HOMELINE_OAUTH_CLIENTS: ${UNLISTED}`])
    expect(count(core, 'oauth_client')).toBe(0)
    expect(count(core, 'verification')).toBe(0)
    expect(asked).toEqual([])
  })

  it('logs the URL cut to 200 characters with control characters removed', async () => {
    const { auth } = oauthAuth(oauthCore())
    const long = `https://other.example.com/\n\u0007\u2028\u0085${'a'.repeat(300)}`
    const lines = await printedDuring(() => auth.handler(get(authorizePath({ clientId: long }), { address: '192.0.2.75' })))
    const cleaned = `https://other.example.com/${'a'.repeat(200 - 'https://other.example.com/'.length)}`
    expect(lines).toEqual([`[homeline] auth warn: OAuth client refused, not in HOMELINE_OAUTH_CLIENTS: ${cleaned}`])
  })

  it('stops logging new URLs once 100 have been logged, saying so once', async () => {
    const { auth } = oauthAuth(oauthCore())
    const lines = await printedDuring(async () => {
      // The library allows 30 authorize requests a minute per address.
      for (let i = 0; i < 110; i++) await auth.handler(get(authorizePath({ clientId: `https://other.example.com/${i}.json` }), { address: `192.0.2.${100 + (i % 10)}` }))
    })
    expect(lines).toHaveLength(101)
    expect(lines[99]).toContain('https://other.example.com/99.json')
    expect(lines[100]).toBe('[homeline] auth warn: OAuth client refused, not in HOMELINE_OAUTH_CLIENTS: more than 100 different clients; no more are logged until Homeline restarts')
  })

  it('creates nothing and fetches nothing at the token endpoint either', async () => {
    const core = oauthCore()
    const { auth, asked } = oauthAuth(core)
    const response = await auth.handler(new Request(`${BASE_URL}/api/auth/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '192.0.2.76' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code: 'x'.repeat(32), code_verifier: 'y'.repeat(43), redirect_uri: REDIRECT, client_id: UNLISTED }),
    }))
    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(count(core, 'oauth_client')).toBe(0)
    expect(asked).toEqual([])
  })
})

describe('an authorization for a listed client', () => {
  it('sends a browser with no session to /oauth/login with the signed query, and on to /oauth/consent after the password and the code', async () => {
    const core = oauthCore()
    const { auth, asked } = oauthAuth(core)
    const { uri } = await totpOwner(core, auth, '192.0.2.77')
    const { challenge } = pkce()
    const authorized = await auth.handler(get(authorizePath({ challenge }), { address: '192.0.2.78' }))
    expect(authorized.status).toBe(302)
    const login = authorized.headers.get('location')!
    expect(login).toMatch(/^\/oauth\/login\?/)
    const signed = new URLSearchParams(signedQueryOf(login))
    expect(signed.get('client_id')).toBe(CLIENT)
    expect(signed.get('sig')).toEqual(expect.any(String))
    expect(asked).toEqual([CLIENT])

    const { consentUrl } = await toConsentPage(auth, uri, '192.0.2.78', challenge)
    expect(new URLSearchParams(signedQueryOf(consentUrl)).get('client_id')).toBe(CLIENT)
  })

  it('needs PKCE: without a code challenge the client is sent its error, not the login page', async () => {
    const { auth } = oauthAuth(oauthCore())
    const response = await auth.handler(get(authorizePath(), { address: '192.0.2.79' }))
    const location = new URL(response.headers.get('location')!, BASE_URL)
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT)
    expect(location.searchParams.get('error')).toBe('invalid_request')
    expect(location.searchParams.has('code')).toBe(false)
  })
})

// Before TOTP is enrolled the password alone makes a session; that session must not be able to authorize a client.
describe('an owner without TOTP', () => {
  it('gets a session from the password, but the authorization is refused: no consent page, no code', async () => {
    const core = oauthCore()
    const { auth } = oauthAuth(core)
    await createOwner(core)
    const address = '192.0.2.80'
    const { challenge } = pkce()
    const authorized = await auth.handler(get(authorizePath({ challenge }), { address }))
    const oauthQuery = signedQueryOf(authorized.headers.get('location')!)

    const password = await auth.handler(post('/sign-in/email', { email: EMAIL, password: PASSWORD, oauth_query: oauthQuery }, { address }))
    const session = cookiesOf(password)
    expect(session).toMatch(/session_token=/)
    expect(password.status).toBe(403)
    expect(await destination(password)).toBeNull()
    expect(await password.json()).toMatchObject({ code: 'TOTP_REQUIRED' })

    const again = await auth.handler(get(authorizePath({ challenge }), { cookie: session, address }))
    expect(again.status).toBe(403)
    expect(await again.json()).toMatchObject({ code: 'TOTP_REQUIRED' })
    expect(again.headers.get('location')).toBeNull()

    const none = await auth.handler(get(authorizePath({ challenge, prompt: 'none' }), { cookie: session, address }))
    expect(none.status).toBe(403)
    expect(count(core, 'oauth_consent')).toBe(0)
    expect(core.db.$client.prepare('select count(*) as n from verification where value like \'%authorization_code%\'').get()).toEqual({ n: 0 })
  })
})

// Homeline's consent screen is where the owner chooses what a connection may do: no earlier consent, and no prompt
// the client sends, may skip it.
describe('the consent page', () => {
  async function connected(core: TestCore, auth: Auth, address: string) {
    const owner = await totpOwner(core, auth, address)
    const { verifier, challenge } = pkce()
    const { consentUrl, session } = await toConsentPage(auth, owner.uri, address, challenge)
    const callback = await consent(auth, session, consentUrl, 'send read offline_access')
    return { ...owner, session, verifier, challenge, callback }
  }

  it('is shown again after an earlier connection, whatever prompt the client sends; prompt=none gets an error, never a code', async () => {
    const core = oauthCore()
    const { auth } = oauthAuth(core)
    const address = '192.0.2.81'
    const { session, callback } = await connected(core, auth, address)
    expect(callback.searchParams.get('code')).toEqual(expect.any(String))

    // Asking for exactly what was granted before, which the library alone would grant again without asking.
    const granted = 'send read offline_access'
    for (const prompt of [undefined, 'login', 'select_account']) {
      const response = await auth.handler(get(authorizePath({ challenge: pkce().challenge, scope: granted, ...(prompt ? { prompt } : {}) }), { cookie: session, address }))
      const next = await destination(response)
      expect(next, String(prompt)).not.toContain('code=')
      if (prompt === undefined) expect(next).toMatch(/^\/oauth\/consent\?/)
    }
    const none = await auth.handler(get(authorizePath({ challenge: pkce().challenge, scope: granted, prompt: 'none' }), { cookie: session, address }))
    const location = new URL((await destination(none))!, BASE_URL)
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT)
    expect(location.searchParams.get('error')).toBe('consent_required')
    expect(location.searchParams.has('code')).toBe(false)
  })

  it('is shown even when a consent for the client and owner is stored, on the direct request and after sign-in', async () => {
    const core = oauthCore()
    const { auth } = oauthAuth(core)
    const address = '192.0.2.82'
    const { session, uri } = await connected(core, auth, address)
    const userId = (core.db.$client.prepare('select id from user').get() as { id: string }).id
    const { adapter } = await auth.$context
    // A consent left from an earlier connection, covering everything the client asks for, stored as the library stores
    // it, and the only one there is.
    const store = async () => {
      core.db.$client.prepare('delete from oauth_consent').run()
      await adapter.create({ model: 'oauthConsent', data: { clientId: CLIENT, userId, scopes: ALL_SCOPES.split(' '), resources: [RESOURCE], requestedUserInfoClaims: [], createdAt: new Date(), updatedAt: new Date() } })
      expect(count(core, 'oauth_consent')).toBe(1)
    }

    await store()
    const direct = await auth.handler(get(authorizePath({ challenge: pkce().challenge }), { cookie: session, address }))
    expect(await destination(direct)).toMatch(/^\/oauth\/consent\?/)

    await store()
    const none = await auth.handler(get(authorizePath({ challenge: pkce().challenge, prompt: 'none' }), { cookie: session, address }))
    expect(new URL((await destination(none))!).searchParams.get('error')).toBe('consent_required')

    // Stored after the authorization began, before the browser signs in.
    const fresh = await auth.handler(get(authorizePath({ challenge: pkce().challenge }), { address: '192.0.2.83' }))
    const oauthQuery = signedQueryOf(fresh.headers.get('location')!)
    await store()
    const password = await auth.handler(post('/sign-in/email', { email: EMAIL, password: PASSWORD, oauth_query: oauthQuery }, { address: '192.0.2.83' }))
    const code = await auth.handler(post('/two-factor/verify-totp', { code: totp(uri), oauth_query: oauthQuery }, { cookie: jar('', password), address: '192.0.2.83' }))
    expect(await destination(code)).toMatch(/^\/oauth\/consent\?/)
  })

  it('keeps no consent once the code is issued', async () => {
    const core = oauthCore()
    const { auth } = oauthAuth(core)
    await connected(core, auth, '192.0.2.84')
    expect(count(core, 'oauth_consent')).toBe(0)
  })
})

describe('a full authorization', () => {
  it('exchanges the code for an access token bound to /api/mcp with the granted scopes, for an hour, with a refresh token', async () => {
    const core = oauthCore()
    const { auth } = oauthAuth(core)
    const address = '192.0.2.85'
    const owner = await totpOwner(core, auth, address)
    const { verifier, challenge } = pkce()
    const { consentUrl, session } = await toConsentPage(auth, owner.uri, address, challenge)
    const callback = await consent(auth, session, consentUrl, 'send read offline_access')
    expect(`${callback.origin}${callback.pathname}`).toBe(REDIRECT)
    expect(callback.searchParams.get('state')).toBe('state-1')
    expect(callback.searchParams.get('iss')).toBe(ISSUER)

    const response = await exchange(auth, callback.searchParams.get('code')!, verifier, address)
    expect(response.status).toBe(200)
    const tokens = await response.json() as { access_token: string; refresh_token?: string; expires_in: number; scope: string; token_type: string }
    expect(tokens).toMatchObject({ expires_in: 3600, token_type: 'Bearer' })
    expect(tokens.scope.split(' ').sort()).toEqual(['offline_access', 'read', 'send'])
    expect(tokens.refresh_token).toEqual(expect.any(String))

    const claims = claimsOf(tokens.access_token)
    expect([claims.aud].flat()).toEqual([RESOURCE])
    expect(claims).toMatchObject({ iss: ISSUER, azp: CLIENT })
    expect(String(claims.scope).split(' ').sort()).toEqual(['offline_access', 'read', 'send'])
    expect(Number(claims.exp) - Number(claims.iat)).toBe(3600)

    const refresh = core.db.$client.prepare('select expires_at as e, created_at as c from oauth_refresh_token').get() as { e: number; c: number }
    expect(Math.round((refresh.e - refresh.c) / 1000)).toBe(30 * 86_400)

    // The code cannot be used twice.
    expect((await exchange(auth, callback.searchParams.get('code')!, verifier, address)).status).toBe(400)

    expect(await verifyAccessToken(core, tokens.access_token)).toEqual({ clientId: CLIENT, scopes: expect.arrayContaining(['send', 'read', 'offline_access']) })
    expect((await verifyAccessToken(core, tokens.access_token))!.scopes).toHaveLength(3)

    // One character changed, anywhere in the token, is refused.
    for (const at of [10, tokens.access_token.indexOf('.') + 5, tokens.access_token.length - 3]) {
      const changed = tokens.access_token.slice(0, at) + (tokens.access_token[at] === 'A' ? 'B' : 'A') + tokens.access_token.slice(at + 1)
      expect(await verifyAccessToken(core, changed), `changed at ${at}`).toBeNull()
    }
    // Nothing a stranger sends as a token is printed, or makes verification fail noisily.
    const printed = await printedDuring(async () => {
      for (const bad of ['', 'not a token', 'a.b.c', 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.', 'x'.repeat(10_000), `${tokens.access_token}\nx`, `${tokens.access_token} x`]) {
        expect(await verifyAccessToken(core, bad), bad.slice(0, 40)).toBeNull()
      }
    })
    expect(printed).toEqual([])

    // Signed by another instance (another database and secret) with the same issuer, audience and client.
    const other = oauthCore()
    const { token: foreign } = await getAuth(other)!.api.signJWT({ body: { payload: { ...claims } } })
    expect(claimsOf(foreign)).toMatchObject({ aud: claims.aud, iss: ISSUER, azp: CLIENT })
    expect(await verifyAccessToken(other, foreign)).not.toBeNull()
    expect(await verifyAccessToken(core, foreign)).toBeNull()

    // Signed with this instance's own key, but for another resource, by another issuer, or for no client.
    const own = getAuth(core)!
    for (const payload of [{ ...claims, aud: `${BASE_URL}/api/v1` }, { ...claims, iss: 'https://homeline.example.com/api/auth' }, { ...claims, azp: undefined }]) {
      const { token } = await own.api.signJWT({ body: { payload } })
      expect(await verifyAccessToken(core, token), JSON.stringify(payload)).toBeNull()
    }
    const { token: resigned } = await own.api.signJWT({ body: { payload: { ...claims } } })
    expect(await verifyAccessToken(core, resigned)).not.toBeNull()

    // Expired: an hour and a second later.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(Date.now() + 3601 * 1000)
    expect(await verifyAccessToken(core, tokens.access_token)).toBeNull()
  })
})

describe('the jwt plugin', () => {
  it('adds no token header to a session response', async () => {
    const core = oauthCore()
    const { auth } = oauthAuth(core)
    const { session } = await totpOwner(core, auth, '192.0.2.86')
    const response = await auth.handler(get('/api/auth/get-session', { cookie: session, address: '192.0.2.86' }))
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ user: { email: EMAIL } })
    expect(response.headers.get('set-auth-jwt')).toBeNull()
    expect(response.headers.get('access-control-expose-headers') ?? '').not.toMatch(/set-auth-jwt/i)
  })

  // The plugin's own token route (kept unreachable by the gate) signs a session token with the same keys; it must not
  // pass for an access token.
  it('signs session tokens that are not accepted as access tokens', async () => {
    const core = oauthCore()
    const { auth } = oauthAuth(core)
    const { session } = await totpOwner(core, auth, '192.0.2.88')
    const response = await auth.handler(get('/api/auth/token', { cookie: session, address: '192.0.2.88' }))
    expect(response.status).toBe(200)
    const { token } = await response.json() as { token: string }
    expect(token.split('.')).toHaveLength(3)
    expect(await verifyAccessToken(core, token)).toBeNull()
  })
})

describe('with OAuth off', () => {
  it('serves none of it, and builds the instance as before', async () => {
    const core = createTestCore({ env: { HOMELINE_BASE_URL: BASE_URL, HOMELINE_AUTH_SECRET: randomBytes(32).toString('base64') } })
    const auth = getAuth(core)!
    expect(auth.options.plugins?.map(p => p.id)).toEqual(['two-factor'])
    for (const path of ['/.well-known/oauth-authorization-server/api/auth', '/.well-known/oauth-protected-resource/api/mcp', '/.well-known/oauth-protected-resource', authorizePath({ challenge: pkce().challenge }), '/api/auth/jwks']) {
      expect((await auth.handler(get(path, { address: '192.0.2.87' }))).status, path).toBe(404)
    }
    expect(oauthResource(core)).toBeNull()
    expect(await verifyAccessToken(core, 'eyJhbGciOiJub25lIn0.eyJzdWIiOiJ4In0.')).toBeNull()
  })
})
