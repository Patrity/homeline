import { beforeEach, describe, expect, it } from 'vitest'
import { createCaller, authenticateKey } from '../../core/callers/callers'
import { createTestCore, person } from '../../core/testing'
import { clientAddress } from './client-address'
import { createFailureLimiter, type FailureLimiter } from './failures'
import { AUTH_ROUTES, bearerChallenge, gateResponse, GateUnavailable, gateWithSession, isListedWebAppRoute, MAX_BODY_BYTES, OAUTH_ROUTES, OWNER_ROUTES, runGate, type GateOutcome, type OAuthGate, type OwnerSession, type WebApp } from './gate'
import { createRequestLimiter, type RequestLimiter } from './requests'

let clock: ReturnType<typeof createTestCore>
let goodKey: string
let failures: FailureLimiter & { failed: string[] }
let authenticate: (key: string) => ReturnType<typeof authenticateKey>
let requests: RequestLimiter
let limited: string[]
let now: number

beforeEach(() => {
  const core = createTestCore()
  clock = core
  goodKey = createCaller(core, { kind: 'key', name: 'alerts', permissions: ['send'], recipients: [person] }).key
  const real = createFailureLimiter(core.clock)
  const failed: string[] = []
  failures = {
    failed,
    check: address => real.check(address),
    stats: () => real.stats(),
    fail(address) {
      failed.push(address)
      real.fail(address)
    },
  }
  authenticate = key => authenticateKey(core, key)
  requests = createRequestLimiter()
  limited = []
  now = core.clock().getTime()
})

/** The members of the gate's deps that every call needs. */
function deps() {
  return { authenticate, failures, requests, now, onLimited: (caller: { name: string }) => { limited.push(caller.name) } }
}

/** The path as h3's router sees it: the raw path, percent-decoded. */
function routerView(url: string): string {
  const path = url.split('?')[0]!
  try {
    return decodeURI(path)
  }
  catch {
    return path
  }
}

function gate(method: string, url: string, headers: Record<string, string> = {}, client: string | null = null, routerPath = routerView(url)): GateOutcome {
  return runGate({ method, url, routerPath, headers: new Headers(headers), client }, deps())
}

const pass = (o: GateOutcome) => expect(o.action).toBe('pass')
const rejected = (o: GateOutcome, status: number, code: string) => expect(o).toMatchObject({ action: 'reject', status, code })
/** The response headers of a rejection. */
const headersOf = (o: GateOutcome): Record<string, string> => (o.action === 'reject' && o.headers) || {}

describe('runGate', () => {
  it('leaves non-API paths alone', () => {
    pass(gate('GET', '/'))
    pass(gate('GET', '/settings/keys'))
    pass(gate('GET', '/apiary'))
  })
  // The router decodes the path before matching, so a path the gate reads differently could reach a route ungated.
  it('refuses an API path the router would read differently, before anything else', () => {
    for (const url of ['/%61pi/v1/me', '/ap%69/v1/messages', '/%61pi/health', '/api/v1/%6De', '/api/v1/me/', '/api/', '/api//v1/me',
      '/api/./v1/me', '/api/v1/../v1/me', '/api/v1\\me', '/api/v1/messages/msg%2Fx', '/api/health/']) {
      const o = gate('GET', url, { 'authorization': `Bearer ${goodKey}`, 'content-length': '99999999' })
      rejected(o, 400, 'invalid')
      expect(o).toMatchObject({ message: 'Malformed request path' })
    }
    // Same raw path, but the router was handed something else.
    rejected(gate('GET', '/api/v1/me', { authorization: `Bearer ${goodKey}` }, null, '/api/v1/other'), 400, 'invalid')
    // Upper case is well formed, the same to both views, and not a known route.
    rejected(gate('GET', '/API/v1/me', { authorization: `Bearer ${goodKey}` }), 404, 'not_found')
    expect(failures.failed).toEqual([])
  })
  it('still reads percent signs in the query string as query, not path', () => {
    rejected(gate('GET', '/api/health?x=%41&token=1'), 400, 'credential_in_url')
    pass(gate('GET', '/api/health?x=%41'))
  })
  it('rejects a credential in the URL before anything else, even on health', () => {
    for (const p of ['key', 'API_KEY', 'token', 'access_token', 'password', 'Authorization'])
      rejected(gate('GET', `/api/health?${p}=hl_abc`), 400, 'credential_in_url')
  })
  it('caps and frames bodies from the headers', () => {
    expect(MAX_BODY_BYTES).toBe(262_144)
    rejected(gate('POST', '/api/v1/messages', { 'content-length': '262145', 'authorization': `Bearer ${goodKey}` }), 413, 'too_large')
    pass(gate('POST', '/api/v1/messages', { 'content-length': '262144', 'content-type': 'application/json', 'authorization': `Bearer ${goodKey}` }))
    rejected(gate('POST', '/api/v1/messages', { 'transfer-encoding': 'chunked' }), 411, 'length_required')
    rejected(gate('POST', '/api/v1/messages', { 'content-length': 'abc' }), 400, 'invalid')
  })
  it('passes the events read with its query parameters, and refuses other methods on it', () => {
    const auth = { authorization: `Bearer ${goodKey}` }
    const o = gate('GET', '/api/v1/events?after=3&wait=5&limit=10', auth)
    pass(o)
    expect(o).toMatchObject({ caller: { name: 'alerts' } })
    rejected(gate('POST', '/api/v1/events', { ...auth, 'content-type': 'application/json' }), 404, 'not_found')
  })
  it('passes the chat, tapback, typing and mark-as-read routes by method and exact shape, and no other', () => {
    const auth = { authorization: `Bearer ${goodKey}` }
    const json = { ...auth, 'content-type': 'application/json' }
    pass(gate('GET', '/api/v1/chats', auth))
    pass(gate('GET', '/api/v1/chats/+15555550100/messages?limit=5&before=9', auth))
    pass(gate('GET', '/api/v1/chats/chat:abc123/messages', auth))
    pass(gate('GET', '/api/v1/chats/name@example.com/messages', auth))
    pass(gate('POST', '/api/v1/chats/+15555550100/typing', json))
    pass(gate('POST', '/api/v1/chats/+15555550100/read', json))
    pass(gate('POST', '/api/v1/messages/msg_1/reactions', json))
    pass(gate('DELETE', '/api/v1/messages/msg_1/reactions/like', auth))
    for (const [method, path] of [
      ['PUT', '/api/v1/chats/x/typing'], ['GET', '/api/v1/chats/x'], ['GET', '/api/v1/chats/x/messages/y'],
      ['POST', '/api/v1/messages/x/reactions/like'], ['POST', '/api/v1/chats'], ['GET', '/api/v1/chats/x/typing'],
      ['GET', '/api/v1/messages/x/reactions'], ['DELETE', '/api/v1/messages/x/reactions'], ['DELETE', '/api/v1/messages/x'],
      ['DELETE', '/api/v1/chats/x/messages'], ['POST', '/api/v1/chats/x/y/typing'],
    ] as const) rejected(gate(method, path, auth), 404, 'not_found')
    rejected(gate('GET', '/api/v1/chats/%2B15555550100/messages', auth), 400, 'invalid')
  })
  describe('the MCP endpoint', () => {
    const auth = () => ({ authorization: `Bearer ${goodKey}` })
    it('knows POST, GET and DELETE on /api/mcp, each authenticated by a key like a /api/v1 route', () => {
      for (const method of ['POST', 'GET', 'DELETE']) {
        const o = gate(method, '/api/mcp', auth())
        expect(o).toMatchObject({ action: 'pass', caller: { name: 'alerts' } })
        rejected(gate(method, '/api/mcp'), 401, 'unauthenticated')
      }
    })
    it('knows no other method or shape', () => {
      for (const [method, path] of [['PUT', '/api/mcp'], ['PATCH', '/api/mcp'], ['POST', '/api/mcp/x'], ['GET', '/api/mcp/x'], ['POST', '/api/mcps']] as const) {
        rejected(gate(method, path, auth()), 404, 'not_found')
      }
      expect(failures.failed).toEqual([])
    })
    it('counts a wrong key as a failed credential, as on /api/v1', () => {
      rejected(gate('POST', '/api/mcp', { authorization: 'Bearer hl_wrong' }, '192.0.2.10'), 401, 'unauthenticated')
      expect(failures.failed).toEqual(['192.0.2.10'])
    })
    it('refuses a key in the URL, a body over the cap and a body that is not JSON, as on /api/v1', () => {
      rejected(gate('POST', `/api/mcp?key=${goodKey}`, auth()), 400, 'credential_in_url')
      rejected(gate('POST', '/api/mcp', { ...auth(), 'content-length': String(MAX_BODY_BYTES + 1) }), 413, 'too_large')
      rejected(gate('POST', '/api/mcp', { ...auth(), 'content-length': '5', 'content-type': 'text/plain' }), 415, 'invalid')
    })
  })
  it('lets health through without a credential', () => pass(gate('GET', '/api/health')))
  it('404s an unknown API path before looking at any credential', () => {
    const o = gate('GET', '/api/v1/nope', { authorization: 'Bearer hl_wrong' })
    rejected(o, 404, 'not_found')
    expect(failures.failed).toEqual([])
  })
  it('401s a missing credential without counting it', () => {
    const o = gate('GET', '/api/v1/me')
    rejected(o, 401, 'unauthenticated')
    expect(headersOf(o)['www-authenticate']).toBe('Bearer')
    expect(failures.failed).toEqual([])
  })
  it('authenticates a key, tolerating scheme case and spacing', () => {
    for (const h of [`Bearer ${goodKey}`, `bearer ${goodKey}`, `  Bearer   ${goodKey}  `]) {
      const o = gate('GET', '/api/v1/me', { authorization: h })
      expect(o).toMatchObject({ action: 'pass', caller: { name: 'alerts' } })
    }
  })
  it('counts a bad key against the address and locks it out after 10', () => {
    for (let i = 0; i < 10; i++) rejected(gate('GET', '/api/v1/me', { authorization: 'Bearer hl_wrong' }, '192.0.2.10'), 401, 'unauthenticated')
    const locked = gate('GET', '/api/v1/me', { authorization: `Bearer ${goodKey}` }, '192.0.2.10')
    rejected(locked, 429, 'rate_limited')
    expect(Number(headersOf(locked)['retry-after'])).toBeGreaterThan(0)
    pass(gate('GET', '/api/v1/me', { authorization: `Bearer ${goodKey}` }, '192.0.2.11')) // another address is unaffected
    clock.advance(600_001)
    pass(gate('GET', '/api/v1/me', { authorization: `Bearer ${goodKey}` }, '192.0.2.10'))
  })
  it('requires JSON for a POST body', () => rejected(gate('POST', '/api/v1/messages', { 'authorization': `Bearer ${goodKey}`, 'content-length': '5', 'content-type': 'text/plain' }), 415, 'invalid'))
})

describe('clientAddress', () => {
  it('ignores forwarded headers from an untrusted peer', () => expect(clientAddress('203.0.113.5', '198.51.100.1', [])).toBe('203.0.113.5'))
  it('takes the right-most untrusted hop behind a trusted proxy', () => expect(clientAddress('192.0.2.10', '198.51.100.1, 203.0.113.7', ['192.0.2.10'])).toBe('203.0.113.7'))
  it('skips trusted hops in the chain', () => expect(clientAddress('192.0.2.10', '203.0.113.7, 192.0.2.11', ['192.0.2.10', '192.0.2.11'])).toBe('203.0.113.7'))
  it('falls back to the peer when the header is absent or all trusted', () => expect(clientAddress('192.0.2.10', null, ['192.0.2.10'])).toBe('192.0.2.10'))
  // Node reports an IPv4 peer on a dual-stack socket in IPv4-mapped IPv6 form; it must still match a trusted IPv4 entry.
  it('treats an IPv4-mapped IPv6 peer as the IPv4 address', () => {
    expect(clientAddress('::ffff:192.0.2.10', '203.0.113.7', ['192.0.2.10'])).toBe('203.0.113.7')
    expect(clientAddress('192.0.2.10', '203.0.113.7, ::ffff:192.0.2.11', ['::ffff:192.0.2.10', '192.0.2.11'])).toBe('203.0.113.7')
  })
})

describe('gateResponse', () => {
  const req = (url: string, headers: Record<string, string> = {}) => ({ method: 'GET', url, routerPath: routerView(url), headers: new Headers(headers), client: '192.0.2.10' })

  // An unexpected failure inside the gate must not leak its message or a stack trace.
  it('answers 500 internal with the fixed body when authenticate throws, and reports the error', () => {
    const seen: unknown[] = []
    const boom = new Error('secret detail')
    const r = gateResponse(req('/api/v1/me', { authorization: 'Bearer hl_x' }), {
      ...deps(),
      authenticate() { throw boom },
      onError: err => seen.push(err),
    })
    expect(r).toEqual({ action: 'respond', status: 500, headers: {}, body: { error: { code: 'internal', message: 'Internal error' } } })
    expect(seen).toEqual([boom])
  })
  it('answers 503 unavailable when the core is not available', () => {
    const r = gateResponse(req('/api/v1/me', { authorization: 'Bearer hl_x' }), {
      ...deps(),
      authenticate() { throw new GateUnavailable() },
      onError: () => { throw new Error('not an unexpected error') },
    })
    expect(r).toMatchObject({ action: 'respond', status: 503, body: { error: { code: 'unavailable' } } })
  })
  it('maps a rejection to its status, headers and error body, and a pass to its caller', () => {
    expect(gateResponse(req('/api/v1/me'), { ...deps(), onError: () => {} }))
      .toEqual({ action: 'respond', status: 401, headers: { 'www-authenticate': 'Bearer' }, body: { error: { code: 'unauthenticated', message: expect.any(String) } } })
    expect(gateResponse(req('/api/v1/me', { authorization: `Bearer ${goodKey}` }), { ...deps(), onError: () => {} }))
      .toMatchObject({ action: 'pass', caller: { name: 'alerts' } })
  })
})

describe('the request limit', () => {
  const me = (headers: Record<string, string> = { authorization: `Bearer ${goodKey}` }) => gate('GET', '/api/v1/me', headers)

  it('rejects an authenticated request over the limit with 429, a retry-after and the caller to onLimited once', () => {
    requests = createRequestLimiter({ perMinute: 3 })
    for (let i = 0; i < 3; i++) pass(me())
    for (let i = 0; i < 5; i++) {
      const o = me()
      rejected(o, 429, 'too_many_requests')
      expect(Number(headersOf(o)['retry-after'])).toBeGreaterThanOrEqual(1)
    }
    expect(limited).toEqual(['alerts'])
  })
  it('counts a request that fails later checks, but not one refused for its credential, route or path', () => {
    requests = createRequestLimiter({ perMinute: 2 })
    for (let i = 0; i < 5; i++) {
      rejected(me({ authorization: 'Bearer hl_wrong' }), 401, 'unauthenticated')
      rejected(me({}), 401, 'unauthenticated')
      rejected(gate('GET', '/api/v1/nothing', { authorization: `Bearer ${goodKey}` }), 404, 'not_found')
      rejected(gate('GET', '/api/v1/me/', { authorization: `Bearer ${goodKey}` }), 400, 'invalid')
    }
    pass(me())
    pass(me())
    rejected(me(), 429, 'too_many_requests')
  })
  it('does not limit /api/health', () => {
    requests = createRequestLimiter({ perMinute: 1 })
    for (let i = 0; i < 10; i++) pass(gate('GET', '/api/health'))
    pass(me())
    rejected(me(), 429, 'too_many_requests')
    pass(gate('GET', '/api/health'))
  })
})

describe('the web app routes', () => {
  const ORIGIN = 'https://homeline.example.com'
  const COOKIE = '__Host-homeline.session_token'
  const SESSION_COOKIE = `${COOKIE}=signed.value`
  const OWNER: OwnerSession = { userId: 'user_1', email: 'owner@example.com', totpEnabled: true }
  const NO_TOTP: OwnerSession = { ...OWNER, totpEnabled: false }
  const ADDRESS = '192.0.2.20'
  const webApp: WebApp = { origin: ORIGIN, sessionCookie: COOKIE }

  /** The gate for a web-app path. `session` absent: not looked up yet; null: the cookie resolves to nobody. */
  function web(method: string, url: string, headers: Record<string, string> = {}, opts: { on?: boolean; session?: OwnerSession | null; client?: string } = {}): GateOutcome {
    return runGate(
      { method, url, routerPath: routerView(url), headers: new Headers(headers), client: opts.client ?? ADDRESS },
      { ...deps(), webApp: () => (opts.on === false ? null : webApp), ...('session' in opts ? { session: opts.session } : {}) },
    )
  }
  /** A concrete path for an OWNER_ROUTES entry: each `:id` becomes one segment. */
  const concrete = (path: string) => path.replace(/:[a-z]+/g, 'clr_1')
  /** Headers a same-origin browser request with the session cookie carries. */
  const own = (extra: Record<string, string> = {}) => ({ 'cookie': SESSION_COOKIE, 'origin': ORIGIN, 'content-type': 'application/json', ...extra })

  it('lists exactly the sign-in routes and the owner routes', () => {
    expect(AUTH_ROUTES.map(r => `${r.method} ${r.path}`)).toEqual([
      'POST /api/auth/sign-in/email', 'POST /api/auth/sign-out', 'GET /api/auth/get-session', 'POST /api/auth/two-factor/enable',
      'POST /api/auth/two-factor/verify-totp', 'POST /api/auth/two-factor/verify-backup-code', 'POST /api/auth/change-password',
    ])
    expect(OWNER_ROUTES.map(r => `${r.method} ${r.path}`)).toEqual([
      'GET /api/owner/me', 'GET /api/owner/callers', 'POST /api/owner/callers', 'PATCH /api/owner/callers/:id',
      'POST /api/owner/callers/:id/revoke', 'GET /api/owner/audit', 'GET /api/owner/status', 'POST /api/owner/passthrough',
      'POST /api/owner/oauth/describe', 'POST /api/owner/oauth/consent', 'POST /api/owner/callers/:id/disconnect',
    ])
  })

  describe('rule 1: a route not on either list is 404 before anything is looked up', () => {
    it('refuses unknown paths and known paths with another method, with the web app off and on', () => {
      const unknown = [
        ['POST', '/api/auth/x'], ['POST', '/api/auth/sign-up/email'], ['POST', '/api/auth/get-session'], ['GET', '/api/auth/sign-in/email'],
        ['POST', '/api/auth/two-factor/disable'], ['POST', '/api/auth'], ['GET', '/api/owner/x'], ['GET', '/api/owner'],
        ['DELETE', '/api/owner/callers/clr_1'], ['GET', '/api/owner/callers/clr_1'], ['POST', '/api/owner/callers/a/b/revoke'],
        ['PATCH', '/api/owner/callers'], ['HEAD', '/api/owner/me'], ['GET', '/API/owner/me'], ['GET', '/api/Owner/me'],
      ] as const
      for (const on of [true, false]) {
        for (const [method, path] of unknown) {
          const o = web(method, path, { cookie: SESSION_COOKIE, authorization: `Bearer ${goodKey}` }, { on, session: OWNER })
          rejected(o, 404, 'not_found')
        }
      }
      expect(failures.failed).toEqual([])
    })
    it('refuses an unknown route even when the web app cannot be asked about', () => {
      const o = runGate({ method: 'GET', url: '/api/owner/x', routerPath: '/api/owner/x', headers: new Headers(), client: ADDRESS },
        { ...deps(), webApp: () => { throw new GateUnavailable() } })
      rejected(o, 404, 'not_found')
    })
    it('still applies the path, credential-in-URL and body checks first', () => {
      rejected(web('GET', '/api/owner/callers/a%2Fb', own()), 400, 'invalid')
      rejected(web('GET', '/api/owner/me/', own()), 400, 'invalid')
      rejected(web('GET', '/api/owner/me?token=x', own()), 400, 'credential_in_url')
      rejected(web('POST', '/api/auth/sign-in/email?password=x', {}), 400, 'credential_in_url')
      rejected(web('POST', '/api/auth/sign-in/email', { 'content-length': String(MAX_BODY_BYTES + 1) }), 413, 'too_large')
      rejected(web('POST', '/api/owner/callers', own({ 'transfer-encoding': 'chunked' })), 411, 'length_required')
      // Step 0 comes before rule 1, so even an unlisted path is a malformed one first.
      rejected(web('POST', '/api/auth/sign-up/email/', {}), 400, 'invalid')
    })
  })

  describe('rule 2: the web app is off', () => {
    it('answers 503 for every listed route', () => {
      for (const r of [...AUTH_ROUTES, ...OWNER_ROUTES]) rejected(web(r.method, concrete(r.path), own(), { on: false, session: OWNER }), 503, 'web_app_disabled')
    })
    it('answers 503 unavailable through gateResponse when the core is not available', () => {
      const r = gateResponse({ method: 'GET', url: '/api/owner/me', routerPath: '/api/owner/me', headers: new Headers(own()), client: ADDRESS },
        { ...deps(), webApp: () => { throw new GateUnavailable() }, onError: () => { throw new Error('not an unexpected error') } })
      expect(r).toMatchObject({ action: 'respond', status: 503, body: { error: { code: 'unavailable' } } })
    })
    it('is off when the gate is given no web app at all', () => {
      rejected(runGate({ method: 'GET', url: '/api/owner/me', routerPath: '/api/owner/me', headers: new Headers(own()), client: ADDRESS }, deps()), 503, 'web_app_disabled')
    })
  })

  describe('rule 3: the sign-in routes', () => {
    it('passes each listed route with no session, no cookie and no origin check of its own', () => {
      for (const r of AUTH_ROUTES) {
        const o = web(r.method, r.path, { 'content-type': 'application/json', 'origin': 'https://evil.example' })
        expect(o).toEqual({ action: 'pass' })
      }
    })
    it('refuses a locked-out address with 429 and a retry time', () => {
      for (let i = 0; i < 10; i++) failures.fail(ADDRESS)
      const o = web('POST', '/api/auth/sign-in/email', { 'content-type': 'application/json' })
      rejected(o, 429, 'rate_limited')
      expect(Number(headersOf(o)['retry-after'])).toBeGreaterThan(0)
      pass(web('POST', '/api/auth/sign-in/email', {}, { client: '192.0.2.21' }))
    })
  })

  describe('rule 4: the owner routes, in order', () => {
    it('refuses an Authorization header first, whatever else is wrong', () => {
      for (let i = 0; i < 10; i++) failures.fail(ADDRESS)
      const o = web('POST', '/api/owner/callers', own({ authorization: `Bearer ${goodKey}`, origin: 'https://evil.example' }), { session: NO_TOTP })
      rejected(o, 403, 'owner_session_required')
    })
    it('refuses a key on the owner routes, even a valid one, without looking at it', () => {
      rejected(web('GET', '/api/owner/callers', { authorization: `Bearer ${goodKey}` }), 403, 'owner_session_required')
      rejected(web('GET', '/api/owner/me', { authorization: 'Bearer hl_wrong', cookie: SESSION_COOKIE }, { session: OWNER }), 403, 'owner_session_required')
      expect(failures.failed).toEqual([])
    })
    it('refuses a locked-out address next, before the cookie is looked at', () => {
      for (let i = 0; i < 10; i++) failures.fail(ADDRESS)
      for (const headers of [own(), {}]) {
        const o = web('GET', '/api/owner/me', headers, { session: OWNER })
        rejected(o, 429, 'rate_limited')
        expect(Number(headersOf(o)['retry-after'])).toBeGreaterThan(0)
      }
    })
    it('refuses a request with no session cookie without counting it, and never asks for a lookup', () => {
      for (const cookie of [undefined, 'other=1', `x${COOKIE}=v`, 'better-auth.session_token=v']) {
        const o = web('GET', '/api/owner/me', cookie === undefined ? {} : { cookie })
        rejected(o, 401, 'unauthenticated')
      }
      expect(failures.failed).toEqual([])
    })
    it('asks for the session to be looked up once the cookie is there and nothing before it refused', () => {
      expect(web('GET', '/api/owner/me', { cookie: `other=1; ${SESSION_COOKIE}` })).toEqual({ action: 'session' })
      expect(web('POST', '/api/owner/callers', { cookie: ` ${COOKIE} =v`, origin: 'https://evil.example' })).toEqual({ action: 'session' })
      expect(failures.failed).toEqual([])
    })
    // A sibling subdomain can set a cookie with this name for the parent domain; counting it would lock the owner out.
    it('refuses a cookie that resolves to no session 401, exactly as no cookie: not counted', () => {
      rejected(web('GET', '/api/owner/me', own(), { session: null }), 401, 'unauthenticated')
      expect(failures.failed).toEqual([])
    })
    it('refuses a write that fails the same-origin rule before checking TOTP', () => {
      rejected(web('POST', '/api/owner/callers', own({ origin: 'https://evil.example' }), { session: NO_TOTP }), 403, 'bad_origin')
    })
    it('refuses every owner route but GET /api/owner/me while TOTP is not enabled', () => {
      for (const r of OWNER_ROUTES) {
        const o = web(r.method, concrete(r.path), own(), { session: NO_TOTP })
        if (r.method === 'GET' && r.path === '/api/owner/me') expect(o).toEqual({ action: 'pass', owner: NO_TOTP })
        else rejected(o, 403, 'totp_required')
      }
    })
    it('requires a JSON body on a POST or PATCH, after TOTP', () => {
      rejected(web('POST', '/api/owner/callers', own({ 'content-length': '5', 'content-type': 'text/plain' }), { session: NO_TOTP }), 403, 'totp_required')
      for (const [method, path] of [['POST', '/api/owner/callers'], ['PATCH', '/api/owner/callers/clr_1'], ['POST', '/api/owner/passthrough']] as const) {
        rejected(web(method, path, own({ 'content-length': '5', 'content-type': 'text/plain' }), { session: OWNER }), 415, 'invalid')
        rejected(web(method, path, own({ 'content-length': '5', 'content-type': '' }), { session: OWNER }), 415, 'invalid')
        pass(web(method, path, own({ 'content-length': '5', 'content-type': 'application/json; charset=utf-8' }), { session: OWNER }))
      }
      // No body: nothing to check.
      pass(web('POST', '/api/owner/callers/clr_1/revoke', { cookie: SESSION_COOKIE, origin: ORIGIN, 'content-length': '0' }, { session: OWNER }))
    })
    it('passes every owner route with the owner set', () => {
      for (const r of OWNER_ROUTES) expect(web(r.method, concrete(r.path), own(), { session: OWNER })).toEqual({ action: 'pass', owner: OWNER })
      expect(failures.failed).toEqual([])
    })
  })

  // A cookie-authenticated write must come from Homeline's own pages, or another site could make the owner's browser send it.
  describe('the same-origin rule for cookie-authenticated writes', () => {
    const create = (headers: Record<string, string>) => web('POST', '/api/owner/callers', { 'cookie': SESSION_COOKIE, 'content-type': 'application/json', ...headers }, { session: OWNER })
    it('refuses a foreign Origin', () => rejected(create({ origin: 'https://evil.example' }), 403, 'bad_origin'))
    it('compares the whole origin exactly', () => {
      for (const origin of ['null', 'http://homeline.example.com', 'https://homeline.example.com:444', 'https://homeline.example.com.evil.example', `${ORIGIN}/`, 'HTTPS://HOMELINE.EXAMPLE.COM'])
        rejected(create({ origin }), 403, 'bad_origin')
      pass(create({ origin: ORIGIN }))
    })
    it('a foreign Origin is not excused by Sec-Fetch-Site', () => rejected(create({ 'origin': 'https://evil.example', 'sec-fetch-site': 'same-origin' }), 403, 'bad_origin'))
    it('without an Origin, refuses Sec-Fetch-Site cross-site, same-site or none at all', () => {
      rejected(create({ 'sec-fetch-site': 'cross-site' }), 403, 'bad_origin')
      rejected(create({ 'sec-fetch-site': 'same-site' }), 403, 'bad_origin')
      rejected(create({}), 403, 'bad_origin')
    })
    it('without an Origin, accepts Sec-Fetch-Site same-origin or none', () => {
      pass(create({ 'sec-fetch-site': 'same-origin' }))
      pass(create({ 'sec-fetch-site': 'none' }))
    })
    it('applies to PATCH too', () => rejected(web('PATCH', '/api/owner/callers/clr_1', own({ origin: 'https://evil.example' }), { session: OWNER }), 403, 'bad_origin'))
    // A read has no side effect, so a foreign page gains nothing it could not get by reading the response, which the browser withholds.
    it('does not apply to a GET', () => {
      pass(web('GET', '/api/owner/callers', { cookie: SESSION_COOKIE, origin: 'https://evil.example' }, { session: OWNER }))
      pass(web('GET', '/api/owner/audit', { 'cookie': SESSION_COOKIE, 'sec-fetch-site': 'cross-site' }, { session: OWNER }))
    })
  })

  describe('the boundary between keys and the session', () => {
    it('ignores a session cookie on /api/v1', () => {
      rejected(web('GET', '/api/v1/me', own(), { session: OWNER }), 401, 'unauthenticated')
      const o = web('GET', '/api/v1/me', { cookie: SESSION_COOKIE, authorization: `Bearer ${goodKey}` }, { session: OWNER })
      expect(o).toEqual({ action: 'pass', caller: expect.objectContaining({ name: 'alerts' }) })
    })
  })

  describe('gateWithSession', () => {
    function run(method: string, url: string, headers: Record<string, string>, lookup: () => Promise<OwnerSession | null>, opts: { on?: boolean; client?: string } = {}) {
      const looked: number[] = []
      const errors: unknown[] = []
      const result = gateWithSession(
        { method, url, routerPath: routerView(url), headers: new Headers(headers), client: opts.client ?? ADDRESS },
        {
          ...deps(),
          webApp: () => (opts.on === false ? null : webApp),
          onError: err => errors.push(err),
          lookupSession: () => {
            looked.push(1)
            return lookup()
          },
        },
      )
      return { result, looked, errors }
    }
    const found = async () => OWNER

    it('looks the session up only for a listed owner route, with the web app on, after the checks that need no lookup', async () => {
      const never = [
        run('GET', '/api/owner/x', own(), found),
        run('GET', '/api/owner/me', own(), found, { on: false }),
        run('POST', '/api/auth/sign-out', own(), found),
        run('GET', '/api/owner/me', own({ authorization: `Bearer ${goodKey}` }), found),
        run('GET', '/api/owner/me', {}, found),
        run('GET', '/api/v1/me', own(), found),
        run('GET', '/api/health', own(), found),
      ]
      for (const n of never) {
        await n.result
        expect(n.looked).toEqual([])
      }
      for (let i = 0; i < 10; i++) failures.fail(ADDRESS)
      const locked = run('GET', '/api/owner/me', own(), found)
      expect(await locked.result).toMatchObject({ action: 'respond', status: 429 })
      expect(locked.looked).toEqual([])
    })
    it('passes with the owner after one lookup', async () => {
      const r = run('GET', '/api/owner/me', own(), found)
      expect(await r.result).toEqual({ action: 'pass', owner: OWNER })
      expect(r.looked).toEqual([1])
    })
    it('answers 401 without counting a failure when the cookie resolves to nobody', async () => {
      const r = run('GET', '/api/owner/me', own(), async () => null)
      expect(await r.result).toMatchObject({ action: 'respond', status: 401, body: { error: { code: 'unauthenticated' } } })
      expect(failures.failed).toEqual([])
    })
    // A database fault must not sign the owner out or count against their address.
    it('answers 503 when the lookup throws, never 401, counts nothing and reports the error', async () => {
      const boom = Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' })
      const r = run('GET', '/api/owner/me', own(), async () => { throw boom })
      expect(await r.result).toEqual({ action: 'respond', status: 503, headers: {}, body: { error: { code: 'unavailable', message: expect.any(String) } } })
      expect(r.errors).toEqual([boom])
      expect(failures.failed).toEqual([])
      const down = run('GET', '/api/owner/me', own(), async () => { throw new GateUnavailable() })
      expect(await down.result).toMatchObject({ action: 'respond', status: 503, body: { error: { code: 'unavailable' } } })
      expect(down.errors).toEqual([])
    })
    it('twenty unresolvable cookies or missing cookies lock nothing; ten bad keys lock the owner routes too', async () => {
      for (let i = 0; i < 20; i++) rejected(web('GET', '/api/owner/me', {}, { client: '192.0.2.30' }), 401, 'unauthenticated')
      for (let i = 0; i < 20; i++) {
        const r = run('GET', '/api/owner/me', own(), async () => null)
        expect(await r.result).toMatchObject({ action: 'respond', status: 401, headers: {} })
      }
      expect(failures.failed).toEqual([])
      pass(gate('GET', '/api/v1/me', { authorization: `Bearer ${goodKey}` }, '192.0.2.30'))
      pass(gate('GET', '/api/v1/me', { authorization: `Bearer ${goodKey}` }, ADDRESS))
      for (let i = 0; i < 10; i++) rejected(gate('GET', '/api/v1/me', { authorization: 'Bearer hl_not_a_key' }, ADDRESS), 401, 'unauthenticated')
      const locked = run('GET', '/api/owner/me', own(), found)
      expect(await locked.result).toMatchObject({ action: 'respond', status: 429, headers: { 'retry-after': expect.any(String) } })
      expect(locked.looked).toEqual([])
      rejected(gate('GET', '/api/v1/me', { authorization: `Bearer ${goodKey}` }, ADDRESS), 429, 'rate_limited')
      rejected(web('POST', '/api/auth/sign-in/email', {}), 429, 'rate_limited')
    })
    it('maps a refusal after the lookup to its response', async () => {
      const r = run('POST', '/api/owner/callers', own({ origin: 'https://evil.example' }), found)
      expect(await r.result).toEqual({ action: 'respond', status: 403, headers: {}, body: { error: { code: 'bad_origin', message: expect.any(String) } } })
    })
  })

  // A cookie with the session cookie's name can be set for the parent domain by a sibling subdomain. The gate neither
  // counts it (that would lock the owner's address out) nor answers with a Set-Cookie (that would delete the owner's
  // real cookie): it is refused exactly as a request with no cookie.
  describe('a cookie that resolves to no session', () => {
    const PLAIN = 'better-auth.session_token'
    function withApp(app: WebApp, method: string, url: string, headers: Record<string, string>, opts: { session?: OwnerSession | null; on?: boolean } = {}): GateOutcome {
      return runGate(
        { method, url, routerPath: routerView(url), headers: new Headers(headers), client: ADDRESS },
        { ...deps(), webApp: () => (opts.on === false ? null : app), ...('session' in opts ? { session: opts.session } : {}) },
      )
    }

    it('is refused 401 with no Set-Cookie and not counted, under either cookie name', () => {
      const o = web('GET', '/api/owner/me', own(), { session: null })
      rejected(o, 401, 'unauthenticated')
      expect(headersOf(o)['set-cookie']).toBeUndefined()
      const plain = withApp({ origin: 'http://127.0.0.1:4747', sessionCookie: PLAIN }, 'GET', '/api/owner/callers', { cookie: `${PLAIN}=made.up` }, { session: null })
      rejected(plain, 401, 'unauthenticated')
      expect(headersOf(plain)['set-cookie']).toBeUndefined()
      expect(failures.failed).toEqual([])
    })
    it('no refusal sends a Set-Cookie', () => {
      const others: GateOutcome[] = [
        web('GET', '/api/owner/me', {}, {}),
        web('GET', '/api/owner/me', own(), { session: null }),
        web('GET', '/api/owner/x', own(), { session: null }),
        web('GET', '/api/owner/me', own(), { on: false, session: null }),
        web('GET', '/api/owner/me', own({ authorization: `Bearer ${goodKey}` }), { session: null }),
        web('POST', '/api/owner/callers', own({ origin: 'https://evil.example' }), { session: OWNER }),
        web('GET', '/api/owner/callers', own(), { session: NO_TOTP }),
        web('POST', '/api/owner/callers', own({ 'content-length': '5', 'content-type': 'text/plain' }), { session: OWNER }),
      ]
      for (let i = 0; i < 10; i++) failures.fail('192.0.2.40')
      others.push(runGate({ method: 'GET', url: '/api/owner/me', routerPath: '/api/owner/me', headers: new Headers(own()), client: '192.0.2.40' }, { ...deps(), webApp: () => webApp, session: null }))
      for (const o of others) {
        expect(o.action).toBe('reject')
        expect(headersOf(o)['set-cookie']).toBeUndefined()
      }
      expect(others.map(o => o.action === 'reject' && o.status)).toEqual([401, 401, 404, 503, 403, 403, 403, 415, 429])
    })
    it('is not sent when the lookup fails (503)', async () => {
      const r = await gateWithSession(
        { method: 'GET', url: '/api/owner/me', routerPath: '/api/owner/me', headers: new Headers(own()), client: ADDRESS },
        { ...deps(), webApp: () => webApp, onError: () => {}, lookupSession: async () => { throw new Error('disk I/O error') } },
      )
      expect(r).toMatchObject({ action: 'respond', status: 503, headers: {} })
    })
    it('reaches the response through gateWithSession the same way', async () => {
      const r = await gateWithSession(
        { method: 'GET', url: '/api/owner/me', routerPath: '/api/owner/me', headers: new Headers(own()), client: ADDRESS },
        { ...deps(), webApp: () => webApp, onError: () => {}, lookupSession: async () => null },
      )
      expect(r).toEqual({ action: 'respond', status: 401, headers: {}, body: { error: { code: 'unauthenticated', message: expect.any(String) } } })
      expect(failures.failed).toEqual([])
    })
  })

  describe('isListedWebAppRoute', () => {
    it('is true for every entry of both lists', () => {
      for (const r of AUTH_ROUTES) expect(isListedWebAppRoute(r.method, r.path)).toBe(true)
      for (const r of OWNER_ROUTES) expect(isListedWebAppRoute(r.method, concrete(r.path))).toBe(true)
    })
    it('is false for near misses', () => {
      for (const [method, path] of [
        ['GET', '/api/auth/sign-in/email'], ['POST', '/api/auth/get-session'], ['DELETE', '/api/owner/callers/clr_1'], ['GET', '/api/owner/passthrough'],
        ['GET', '/api/owner/me/x'], ['POST', '/api/owner/callers/clr_1/revoke/x'], ['POST', '/api/auth/sign-in/email/x'], ['PATCH', '/api/owner/callers/a/b'],
        ['GET', '/api/owner/me/'], ['POST', '/api/auth/sign-out/'], ['PATCH', '/api/owner/callers/'], ['POST', '/api/owner/callers//revoke'],
        ['GET', '/API/owner/me'], ['GET', '/api/owner/ME'], ['POST', '/api/auth/Sign-In/email'],
        ['GET', '/api/owner/x'], ['POST', '/api/auth/x'], ['GET', '/api/owner'], ['GET', '/api/v1/me'], ['GET', '/api/health'],
      ] as const) expect(isListedWebAppRoute(method, path), `${method} ${path}`).toBe(false)
    })
  })

  // Building the auth instance or reading the database for a route that will be refused 404 is work an anonymous
  // client could make the server do for nothing.
  describe('the web app is resolved only for a listed route', () => {
    function load(method: string, url: string, headers: Record<string, string> = {}) {
      const calls = { load: 0, lookup: 0 }
      const result = gateWithSession(
        { method, url, routerPath: routerView(url), headers: new Headers(headers), client: ADDRESS },
        {
          ...deps(),
          onError: () => {},
          loadWebApp: async () => {
            calls.load++
            return webApp
          },
          lookupSession: async () => {
            calls.lookup++
            return OWNER
          },
        },
      )
      return { result, calls }
    }
    it('answers 404 to an unlisted route without loading the web app or looking a session up', async () => {
      for (const [method, url] of [['GET', '/api/owner/x'], ['POST', '/api/auth/x'], ['DELETE', '/api/owner/callers/clr_1'], ['POST', '/api/auth/sign-up/email']] as const) {
        const r = load(method, url, own())
        expect(await r.result).toMatchObject({ action: 'respond', status: 404, body: { error: { code: 'not_found' } } })
        expect(r.calls).toEqual({ load: 0, lookup: 0 })
      }
    })
    it('does not load it for /api/v1 or health', async () => {
      for (const url of ['/api/v1/me', '/api/health']) {
        const r = load('GET', url, { authorization: `Bearer ${goodKey}` })
        expect((await r.result).action).toBe('pass')
        expect(r.calls).toEqual({ load: 0, lookup: 0 })
      }
    })
    it('loads it once for a listed route and uses it', async () => {
      const owner = load('GET', '/api/owner/me', own())
      expect(await owner.result).toEqual({ action: 'pass', owner: OWNER })
      expect(owner.calls).toEqual({ load: 1, lookup: 1 })
      const signIn = load('POST', '/api/auth/sign-in/email', { 'content-type': 'application/json' })
      expect(await signIn.result).toEqual({ action: 'pass' })
      expect(signIn.calls).toEqual({ load: 1, lookup: 0 })
    })
    it('answers 503 when loading fails, reporting an unexpected error, and keeps the earlier checks first', async () => {
      const errors: unknown[] = []
      const boom = new Error('cannot build')
      const run = (url: string, fail: unknown) => gateWithSession(
        { method: 'GET', url, routerPath: routerView(url), headers: new Headers(own()), client: ADDRESS },
        { ...deps(), onError: err => errors.push(err), loadWebApp: async () => { throw fail }, lookupSession: async () => OWNER },
      )
      expect(await run('/api/owner/me', boom)).toMatchObject({ action: 'respond', status: 503, body: { error: { code: 'unavailable' } } })
      expect(errors).toEqual([boom])
      expect(await run('/api/owner/me', new GateUnavailable())).toMatchObject({ action: 'respond', status: 503 })
      expect(errors).toEqual([boom])
      expect(await run('/api/owner/me?token=x', boom)).toMatchObject({ action: 'respond', status: 400, body: { error: { code: 'credential_in_url' } } })
    })
  })

  describe('two rule pairs', () => {
    it('web app off, a listed owner route with an Authorization header: 503 web_app_disabled, not 403', () => {
      rejected(web('GET', '/api/owner/callers', { authorization: `Bearer ${goodKey}` }, { on: false }), 503, 'web_app_disabled')
      rejected(web('POST', '/api/owner/callers', own({ authorization: `Bearer ${goodKey}` }), { on: false, session: OWNER }), 503, 'web_app_disabled')
      expect(failures.failed).toEqual([])
    })
    it('an unresolvable cookie and a foreign Origin on a POST: 401 unauthenticated, not counted', () => {
      const o = web('POST', '/api/owner/callers', own({ origin: 'https://evil.example' }), { session: null })
      rejected(o, 401, 'unauthenticated')
      expect(failures.failed).toEqual([])
    })
  })
})

describe('OAuth for MCP clients', () => {
  const ORIGIN = 'https://homeline.example.com'
  const COOKIE = '__Host-homeline.session_token'
  const SESSION_COOKIE = `${COOKIE}=signed.value`
  const OWNER: OwnerSession = { userId: 'user_1', email: 'owner@example.com', totpEnabled: true }
  const NO_TOTP: OwnerSession = { ...OWNER, totpEnabled: false }
  const ADDRESS = '192.0.2.50'
  const webApp: WebApp = { origin: ORIGIN, sessionCookie: COOKIE }
  const OAUTH: OAuthGate = { resourceMetadata: `${ORIGIN}/.well-known/oauth-protected-resource/api/mcp` }
  const CHALLENGE = `Bearer resource_metadata="${OAUTH.resourceMetadata}"`
  /** What a client sends as its access token: anything that is not a Homeline key. */
  const ACCESS_TOKEN = 'eyJhbGciOiJFZERTQSJ9.eyJhenAiOiJ4In0.c2lnbmF0dXJl'
  const FORM = { 'content-type': 'application/x-www-form-urlencoded', 'content-length': '40' }

  /** The gate with OAuth on (`on`, the default) or off, the web app on. */
  function run(method: string, url: string, headers: Record<string, string> = {}, opts: { on?: boolean; session?: OwnerSession | null; client?: string } = {}): GateOutcome {
    return runGate(
      { method, url, routerPath: routerView(url), headers: new Headers(headers), client: opts.client ?? ADDRESS },
      {
        ...deps(),
        webApp: () => webApp,
        ...(opts.on === false ? {} : { oauth: OAUTH }),
        ...('session' in opts ? { session: opts.session } : {}),
      },
    )
  }
  /** The headers each admitted route is sent with by a real client. */
  const sent = (r: { method: string; path: string }) => (r.path === '/api/auth/oauth2/token' ? FORM : {})

  it('admits exactly three library routes', () => {
    expect(OAUTH_ROUTES.map(r => `${r.method} ${r.path}`)).toEqual([
      'GET /api/auth/oauth2/authorize', 'POST /api/auth/oauth2/token', 'GET /api/auth/jwks',
    ])
  })
  it('passes each with OAuth on, and answers 404 with it off, without looking anything up', () => {
    for (const r of OAUTH_ROUTES) {
      expect(run(r.method, r.path, sent(r)), `${r.method} ${r.path}`).toEqual({ action: 'pass' })
      rejected(run(r.method, r.path, sent(r), { on: false }), 404, 'not_found')
      // Absent means off too.
      rejected(runGate({ method: r.method, url: r.path, routerPath: r.path, headers: new Headers(sent(r)), client: ADDRESS }, { ...deps(), webApp: () => webApp }), 404, 'not_found')
    }
    expect(failures.failed).toEqual([])
  })
  it('refuses each with another method, or another shape, with 404', () => {
    for (const [method, path] of [
      ['POST', '/api/auth/oauth2/authorize'], ['HEAD', '/api/auth/oauth2/authorize'], ['GET', '/api/auth/oauth2/token'], ['PUT', '/api/auth/oauth2/token'],
      ['POST', '/api/auth/jwks'], ['HEAD', '/api/auth/jwks'], ['GET', '/api/auth/oauth2/authorize/x'], ['POST', '/api/auth/oauth2/token/x'],
      ['GET', '/api/auth/JWKS'], ['GET', '/api/auth/oauth2/Authorize'],
    ] as const) rejected(run(method, path, FORM), 404, 'not_found')
  })
  // The library's own consent and continue routes would issue a code without Homeline's consent screen; consent is
  // recorded only by Homeline's owner route.
  it('keeps every other route of the OAuth plugins unreachable, the consent and continue routes among them', () => {
    for (const [method, path] of [
      ['POST', '/api/auth/oauth2/consent'], ['POST', '/api/auth/oauth2/continue'], ['POST', '/api/auth/oauth2/register'],
      ['POST', '/api/auth/oauth2/revoke'], ['POST', '/api/auth/oauth2/introspect'], ['GET', '/api/auth/oauth2/userinfo'],
      ['GET', '/api/auth/oauth2/end-session'], ['POST', '/api/auth/oauth2/end-session/confirm'], ['GET', '/api/auth/token'],
      ['GET', '/api/auth/oauth2/public-client'], ['POST', '/api/auth/oauth2/public-client-prelogin'], ['GET', '/api/auth/oauth2/get-client'],
      ['POST', '/api/auth/oauth2/update-client'], ['GET', '/api/auth/oauth2/get-consents'], ['POST', '/api/auth/oauth2/update-consent'],
      ['GET', '/api/auth/.well-known/oauth-authorization-server'], ['POST', '/api/auth/admin/oauth2/create-client'],
    ] as const) {
      rejected(run(method, path, { ...FORM, cookie: SESSION_COOKIE, origin: ORIGIN }, { session: OWNER }), 404, 'not_found')
    }
    expect(failures.failed).toEqual([])
  })
  it('takes a form-encoded body, and only that, at the token route', () => {
    const token = (headers: Record<string, string>) => run('POST', '/api/auth/oauth2/token', headers)
    rejected(token({ 'content-type': 'application/json', 'content-length': '40' }), 415, 'invalid')
    rejected(token({ 'content-type': 'text/plain', 'content-length': '40' }), 415, 'invalid')
    rejected(token({ 'content-type': 'multipart/form-data; boundary=x', 'content-length': '40' }), 415, 'invalid')
    rejected(token({ 'content-length': '40' }), 415, 'invalid')
    rejected(token({ 'content-type': 'application/json', 'content-length': '0' }), 415, 'invalid')
    pass(token({ 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8', 'content-length': '40' }))
    pass(token({ 'content-type': 'Application/X-WWW-Form-Urlencoded', 'content-length': '40' }))
  })
  it('caps the token route\'s body and refuses a chunked one, as everywhere', () => {
    rejected(run('POST', '/api/auth/oauth2/token', { ...FORM, 'content-length': String(MAX_BODY_BYTES + 1) }), 413, 'too_large')
    rejected(run('POST', '/api/auth/oauth2/token', { 'content-type': FORM['content-type'], 'transfer-encoding': 'chunked' }), 411, 'length_required')
  })
  // Their callers are the connected applications, whose addresses strangers may share; the library limits each of
  // these routes per address itself. The sign-in routes stay refused.
  it('passes all three from a locked-out address, which is still refused on the sign-in routes', () => {
    for (let i = 0; i < 10; i++) failures.fail(ADDRESS)
    for (const r of OAUTH_ROUTES) expect(run(r.method, r.path, sent(r)), `${r.method} ${r.path}`).toEqual({ action: 'pass' })
    const signIn = run('POST', '/api/auth/sign-in/email')
    rejected(signIn, 429, 'rate_limited')
    expect(Number(headersOf(signIn)['retry-after'])).toBeGreaterThan(0)
  })
  // An authorization request is a browser navigation with its parameters in the query; none of the names the
  // protocol or the library's signed query uses is taken for a credential, and the rule still holds for the rest.
  it('passes an authorization request with every parameter a client and the library send, and still refuses a credential in its URL', () => {
    const query = new URLSearchParams({
      response_type: 'code', client_id: 'https://client.example.com/metadata.json', redirect_uri: 'http://127.0.0.1:33418/callback',
      code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', code_challenge_method: 'S256', state: 'xyz', scope: 'send read offline_access',
      resource: `${ORIGIN}/api/mcp`, prompt: 'consent', login_hint: 'owner@example.com', nonce: 'n', exp: '1764600000', ba_iat: '1764599400000',
      ba_param: 'client_id', sig: 'c2lnbmF0dXJl',
    })
    pass(run('GET', `/api/auth/oauth2/authorize?${query}`))
    for (const name of ['token', 'access_token', 'key', 'password']) {
      rejected(run('GET', `/api/auth/oauth2/authorize?${query}&${name}=x`), 400, 'credential_in_url')
    }
  })
  it('is on the web app\'s list only with OAuth on', () => {
    for (const r of OAUTH_ROUTES) {
      expect(isListedWebAppRoute(r.method, r.path, true)).toBe(true)
      expect(isListedWebAppRoute(r.method, r.path, false)).toBe(false)
      expect(isListedWebAppRoute(r.method, r.path)).toBe(false)
    }
    expect(isListedWebAppRoute('POST', '/api/auth/oauth2/consent', true)).toBe(false)
  })
  it('loads the web app for an admitted route only when OAuth is on', async () => {
    for (const on of [true, false]) {
      let loads = 0
      const r = await gateWithSession(
        { method: 'GET', url: '/api/auth/jwks', routerPath: '/api/auth/jwks', headers: new Headers(), client: ADDRESS },
        {
          ...deps(),
          ...(on ? { oauth: OAUTH } : {}),
          onError: () => {},
          lookupSession: async () => OWNER,
          loadWebApp: async () => {
            loads++
            return webApp
          },
        },
      )
      expect(r).toMatchObject(on ? { action: 'pass' } : { action: 'respond', status: 404 })
      expect(loads).toBe(on ? 1 : 0)
    }
  })

  describe('the owner routes the consent page uses', () => {
    const NEW = [['POST', '/api/owner/oauth/describe'], ['POST', '/api/owner/oauth/consent'], ['POST', '/api/owner/callers/clr_1/disconnect']] as const
    const own = (extra: Record<string, string> = {}) => ({ 'cookie': SESSION_COOKIE, 'origin': ORIGIN, 'content-type': 'application/json', ...extra })
    it('follow every owner rule, with OAuth on or off', () => {
      for (const on of [true, false]) {
        for (const [method, path] of NEW) {
          expect(run(method, path, own(), { on, session: OWNER })).toEqual({ action: 'pass', owner: OWNER })
          expect(run(method, path, own(), { on })).toEqual({ action: 'session' })
          rejected(run(method, path, own({ authorization: `Bearer ${goodKey}` }), { on, session: OWNER }), 403, 'owner_session_required')
          rejected(run(method, path, {}, { on }), 401, 'unauthenticated')
          rejected(run(method, path, own(), { on, session: null }), 401, 'unauthenticated')
          rejected(run(method, path, own({ origin: 'https://evil.example' }), { on, session: OWNER }), 403, 'bad_origin')
          rejected(run(method, path, own(), { on, session: NO_TOTP }), 403, 'totp_required')
          rejected(run(method, path, own({ 'content-length': '5', 'content-type': 'application/x-www-form-urlencoded' }), { on, session: OWNER }), 415, 'invalid')
          rejected(run('GET', path, own(), { on, session: OWNER }), 404, 'not_found')
        }
      }
      expect(failures.failed).toEqual([])
    })
  })

  describe('/api/mcp', () => {
    it('answers a request with no credential 401 with a challenge naming the resource metadata, not counted', () => {
      for (const method of ['POST', 'GET', 'DELETE']) {
        const o = run(method, '/api/mcp')
        rejected(o, 401, 'unauthenticated')
        expect(headersOf(o)['www-authenticate']).toBe(CHALLENGE)
      }
      expect(failures.failed).toEqual([])
    })
    it('passes a bearer that is not a key with the token and no caller, looking nothing up and counting nothing', () => {
      requests = createRequestLimiter({ perMinute: 1 })
      let looked = 0
      for (let i = 0; i < 3; i++) {
        const o = runGate(
          { method: 'POST', url: '/api/mcp', routerPath: '/api/mcp', headers: new Headers({ 'authorization': `Bearer ${ACCESS_TOKEN}`, 'content-type': 'application/json', 'content-length': '20' }), client: ADDRESS },
          { ...deps(), oauth: OAUTH, authenticate: (key) => {
            looked++
            return authenticate(key)
          } },
        )
        expect(o).toEqual({ action: 'pass', bearer: ACCESS_TOKEN })
      }
      for (const method of ['GET', 'DELETE']) expect(run(method, '/api/mcp', { authorization: `bearer  ${ACCESS_TOKEN} ` })).toEqual({ action: 'pass', bearer: ACCESS_TOKEN })
      expect(looked).toBe(0)
      expect(failures.failed).toEqual([])
      // The token took nothing from the request limit: the one request a minute is still there for a key.
      pass(run('GET', '/api/mcp', { authorization: `Bearer ${goodKey}` }))
    })
    // The route applies the lockout to a token that does not verify, and serves one that does: an address a hosted
    // client shares with strangers must not cut the owner's connection off. A key is refused as on every route.
    it('passes a token from a locked-out address, and refuses a key or any other credential from it', () => {
      for (let i = 0; i < 10; i++) failures.fail(ADDRESS)
      expect(run('POST', '/api/mcp', { authorization: `Bearer ${ACCESS_TOKEN}` })).toEqual({ action: 'pass', bearer: ACCESS_TOKEN })
      rejected(run('POST', '/api/mcp', { authorization: `Bearer ${goodKey}` }), 429, 'rate_limited')
      rejected(run('POST', '/api/mcp', { authorization: 'Basic eDp5' }), 429, 'rate_limited')
      rejected(run('POST', '/api/mcp', { authorization: `Bearer ${ACCESS_TOKEN}` }, { on: false }), 429, 'rate_limited')
      expect(failures.failed).toHaveLength(10)
    })
    it('handles a key exactly as with OAuth off', () => {
      expect(run('POST', '/api/mcp', { authorization: `Bearer ${goodKey}` })).toMatchObject({ action: 'pass', caller: { name: 'alerts' } })
      const o = run('POST', '/api/mcp', { authorization: 'Bearer hl_wrong' })
      rejected(o, 401, 'unauthenticated')
      expect(headersOf(o)['www-authenticate']).toBe('Bearer')
      expect(failures.failed).toEqual([ADDRESS])
    })
    it('counts an Authorization header that is not a bearer as a failed credential, and answers it with the resource\'s challenge', () => {
      for (const authorization of ['Basic eDp5', 'Bearer']) {
        const o = run('POST', '/api/mcp', { authorization })
        rejected(o, 401, 'unauthenticated')
        expect(headersOf(o)['www-authenticate'], authorization).toBe(CHALLENGE)
      }
      expect(failures.failed).toEqual([ADDRESS, ADDRESS])
      // With OAuth off there is no resource metadata to name.
      expect(headersOf(run('POST', '/api/mcp', { authorization: 'Basic eDp5' }, { on: false }))['www-authenticate']).toBe('Bearer')
    })
    it('still knows no other method or shape', () => {
      for (const [method, path] of [['PUT', '/api/mcp'], ['PATCH', '/api/mcp'], ['POST', '/api/mcp/x'], ['GET', '/api/mcps']] as const) {
        rejected(run(method, path, { authorization: `Bearer ${ACCESS_TOKEN}` }), 404, 'not_found')
      }
    })
    it('passes no token on any other route: there a bearer that is not a key is a failed key', () => {
      const o = run('GET', '/api/v1/me', { authorization: `Bearer ${ACCESS_TOKEN}` })
      rejected(o, 401, 'unauthenticated')
      expect(headersOf(o)['www-authenticate']).toBe('Bearer')
      const none = run('GET', '/api/v1/me')
      expect(headersOf(none)['www-authenticate']).toBe('Bearer')
      expect(failures.failed).toEqual([ADDRESS])
    })
    it('with OAuth off, answers and counts exactly as before', () => {
      const none = run('POST', '/api/mcp', {}, { on: false })
      rejected(none, 401, 'unauthenticated')
      expect(headersOf(none)['www-authenticate']).toBe('Bearer')
      const token = run('POST', '/api/mcp', { authorization: `Bearer ${ACCESS_TOKEN}` }, { on: false })
      rejected(token, 401, 'unauthenticated')
      expect(headersOf(token)['www-authenticate']).toBe('Bearer')
      expect(failures.failed).toEqual([ADDRESS])
    })
  })

  it('builds the challenge from the resource metadata URL', () => {
    expect(bearerChallenge(null)).toBe('Bearer')
    expect(bearerChallenge(OAUTH.resourceMetadata)).toBe(CHALLENGE)
    // A refused access token: the error first, then where to find the resource's metadata (RFC 6750 section 3).
    expect(bearerChallenge(OAUTH.resourceMetadata, { invalidToken: true })).toBe(`Bearer error="invalid_token", resource_metadata="${OAUTH.resourceMetadata}"`)
    expect(bearerChallenge(null, { invalidToken: true })).toBe('Bearer error="invalid_token"')
  })
})
