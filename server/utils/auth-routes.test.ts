import { randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { createTestCore } from '../../core/testing'
import { getAuth } from './auth'
import { createFailureLimiter } from './failures'
import { AUTH_ROUTES, OAUTH_ROUTES, runGate, type OAuthGate } from './gate'
import { createRequestLimiter } from './requests'

const BASE_PATH = '/api/auth'
/** Every method a router could be asked to match, for an endpoint that accepts any. */
const ALL_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']

/**
 * Every endpoint the real auth instance exposes, read the way better-call's router reads them: each entry of
 * `auth.api` carries `path` and `options.method` (a method, a list of methods, or `*`), and the router registers each
 * entry that has a path. Server-only endpoints are kept in the list: the gate must refuse them too.
 */
function endpoints(auth: NonNullable<ReturnType<typeof getAuth>>): Array<{ method: string; path: string; serverOnly: boolean }> {
  const out: Array<{ method: string; path: string; serverOnly: boolean }> = []
  for (const endpoint of Object.values(auth.api) as Array<{ path?: unknown; options?: { method?: unknown; metadata?: { SERVER_ONLY?: unknown } } }>) {
    if (typeof endpoint.path !== 'string') continue
    const declared = endpoint.options?.method
    const methods = (Array.isArray(declared) ? declared : [declared]).flatMap(m => (m === '*' || m === undefined ? ALL_METHODS : [String(m)]))
    for (const method of methods) out.push({ method, path: `${BASE_PATH}${endpoint.path}`, serverOnly: endpoint.options?.metadata?.SERVER_ONLY === true })
  }
  return out
}

/** A request path for a router pattern: each parameter or wildcard becomes one plain segment. */
function concrete(pattern: string): string {
  return pattern.split('/').map(segment => (segment.startsWith(':') || segment.includes('*') ? 'x' : segment)).join('/')
}

function gate(method: string, path: string, opts: { oauth?: OAuthGate; contentType?: string } = {}) {
  const core = createTestCore()
  return runGate(
    { method, url: path, routerPath: path, headers: new Headers({ 'content-type': opts.contentType ?? 'application/json' }), client: '192.0.2.40' },
    {
      ...(opts.oauth ? { oauth: opts.oauth } : {}),
      authenticate: () => null,
      failures: createFailureLimiter(core.clock),
      requests: createRequestLimiter(),
      now: core.clock().getTime(),
      onLimited: () => {},
      webApp: () => ({ origin: 'https://homeline.example.com', sessionCookie: '__Host-homeline.session_token' }),
    },
  )
}

// The gate is the only thing between the internet and better-auth: any endpoint the library or a plugin adds,
// now or in a later version, must stay unreachable unless it is put on the list on purpose.
describe('the auth routes the gate admits', () => {
  const core = createTestCore({ env: { HOMELINE_BASE_URL: 'https://homeline.example.com', HOMELINE_AUTH_SECRET: randomBytes(32).toString('base64') } })
  const auth = getAuth(core)!
  const all = endpoints(auth)
  const listed = (method: string, path: string) => AUTH_ROUTES.some(r => r.method === method && r.path === path)

  it('mounts better-auth where the gate expects it', () => {
    expect(auth.options.basePath).toBe(BASE_PATH)
    expect(all.length).toBeGreaterThan(AUTH_ROUTES.length)
  })
  it('lists only endpoints the instance really serves, with that method', () => {
    for (const route of AUTH_ROUTES) {
      const match = all.find(e => e.method === route.method && e.path === route.path)
      expect(match, `${route.method} ${route.path}`).toBeDefined()
      expect(match!.serverOnly, `${route.method} ${route.path} is server-only`).toBe(false)
    }
  })
  it('refuses every other endpoint the instance exposes with 404, and passes the listed ones', () => {
    for (const e of all) {
      const outcome = gate(e.method, concrete(e.path))
      if (listed(e.method, e.path)) expect(outcome, `${e.method} ${e.path}`).toEqual({ action: 'pass' })
      else expect(outcome, `${e.method} ${e.path}`).toMatchObject({ action: 'reject', status: 404, code: 'not_found' })
    }
    // The endpoints a stranger would reach for first are among those refused.
    for (const [method, path] of [['POST', '/api/auth/sign-up/email'], ['POST', '/api/auth/two-factor/disable'], ['POST', '/api/auth/get-session'], ['POST', '/api/auth/update-user']]) {
      expect(all.some(e => e.method === method && e.path === path), `${method} ${path} exists`).toBe(true)
      expect(gate(method!, path!)).toMatchObject({ status: 404 })
    }
  })
})

// With OAuth on, the plugins add some forty endpoints. Exactly three are meant to be reachable; the library's own
// consent and continue routes in particular would issue a code without Homeline's consent screen.
describe('the auth routes the gate admits with OAuth on', () => {
  const core = createTestCore({ env: {
    HOMELINE_BASE_URL: 'https://homeline.example.com',
    HOMELINE_AUTH_SECRET: randomBytes(32).toString('base64'),
    HOMELINE_OAUTH_CLIENTS: 'https://client.example.com/metadata.json',
  } })
  const auth = getAuth(core)!
  const all = endpoints(auth)
  const oauth: OAuthGate = { resourceMetadata: 'https://homeline.example.com/.well-known/oauth-protected-resource/api/mcp' }
  const listed = (method: string, path: string) => [...AUTH_ROUTES, ...OAUTH_ROUTES].some(r => r.method === method && r.path === path)
  /** The content type a real client sends to the route: the token route takes a form. */
  const typeFor = (path: string) => (path === '/api/auth/oauth2/token' ? 'application/x-www-form-urlencoded' : 'application/json')

  it('builds the instance with the OAuth plugins and their endpoints', () => {
    for (const [method, path] of [['POST', '/api/auth/oauth2/consent'], ['POST', '/api/auth/oauth2/continue'], ['POST', '/api/auth/oauth2/register'], ['GET', '/api/auth/token']]) {
      expect(all.some(e => e.method === method && e.path === path), `${method} ${path} exists`).toBe(true)
    }
  })
  it('lists only OAuth endpoints the instance really serves, with that method, and none server-only', () => {
    for (const route of OAUTH_ROUTES) {
      const match = all.find(e => e.method === route.method && e.path === route.path)
      expect(match, `${route.method} ${route.path}`).toBeDefined()
      expect(match!.serverOnly, `${route.method} ${route.path} is server-only`).toBe(false)
    }
  })
  it('refuses every endpoint outside the two lists with 404, and passes the listed ones', () => {
    const refused: string[] = []
    for (const e of all) {
      const outcome = gate(e.method, concrete(e.path), { oauth, contentType: typeFor(e.path) })
      if (listed(e.method, e.path)) expect(outcome, `${e.method} ${e.path}`).toEqual({ action: 'pass' })
      else {
        expect(outcome, `${e.method} ${e.path}`).toMatchObject({ action: 'reject', status: 404, code: 'not_found' })
        refused.push(`${e.method} ${e.path}`)
      }
    }
    // The library's consent and continue routes, registration, and the jwt plugin's session token are among them.
    for (const route of ['POST /api/auth/oauth2/consent', 'POST /api/auth/oauth2/continue', 'POST /api/auth/oauth2/register', 'GET /api/auth/token', 'POST /api/auth/oauth2/authorize']) {
      expect(refused, route).toContain(route)
    }
  })
  it('admits none of the OAuth endpoints with OAuth off at the gate', () => {
    for (const route of OAUTH_ROUTES) expect(gate(route.method, route.path, { contentType: typeFor(route.path) })).toMatchObject({ status: 404 })
  })
})
