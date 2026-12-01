import { beforeEach, describe, expect, it } from 'vitest'
import { createCaller, authenticateKey } from '../../core/callers/callers'
import { createTestCore, person } from '../../core/testing'
import { clientAddress } from './client-address'
import { createFailureLimiter, type FailureLimiter } from './failures'
import { gateResponse, GateUnavailable, MAX_BODY_BYTES, runGate, type GateOutcome } from './gate'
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
