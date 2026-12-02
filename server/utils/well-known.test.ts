import { describe, expect, it } from 'vitest'
import { metadataAnswer, metadataPath, METADATA_PATHS } from './well-known'

const BASE = 'https://homeline.example.com'

/** A stand-in for the auth instance's handler that records each request it is given. */
function recorder() {
  const seen: Request[] = []
  return {
    seen,
    server: {
      baseUrl: BASE,
      async handler(request: Request) {
        seen.push(request)
        return Response.json({ ok: true })
      },
    },
  }
}

describe('metadataPath', () => {
  it('recognises exactly the three documents, with or without a query', () => {
    expect([...METADATA_PATHS]).toEqual([
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/api/mcp',
      '/.well-known/oauth-authorization-server/api/auth',
    ])
    for (const p of METADATA_PATHS) {
      expect(metadataPath(p)).toBe(p)
      expect(metadataPath(`${p}?x=1`)).toBe(p)
    }
    for (const p of ['/', '/.well-known', '/.well-known/oauth-protected-resource/', '/.well-known/oauth-authorization-server',
      '/.well-known/openid-configuration', '/.well-known/oauth-protected-resource/api/v1', '/.well-known/%6Fauth-protected-resource',
      '/api/auth/.well-known/oauth-authorization-server', '/.WELL-KNOWN/oauth-protected-resource']) {
      expect(metadataPath(p), p).toBeNull()
    }
  })
})

describe('metadataAnswer', () => {
  const path = '/.well-known/oauth-protected-resource/api/mcp'

  it('answers 404 when OAuth is off, whatever the method', async () => {
    for (const method of ['GET', 'HEAD', 'POST']) {
      expect(await metadataAnswer({ method, path, headers: new Headers(), client: '192.0.2.60' }, null))
        .toEqual({ status: 404, headers: {}, body: { error: { code: 'not_found', message: 'No such route.' } } })
    }
  })
  it('answers any method but GET 405, without asking the library', async () => {
    const { seen, server } = recorder()
    for (const method of ['HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS']) {
      expect(await metadataAnswer({ method, path, headers: new Headers(), client: '192.0.2.60' }, server))
        .toMatchObject({ status: 405, headers: { allow: 'GET' }, body: { error: { code: 'method_not_allowed' } } })
    }
    expect(seen).toEqual([])
  })
  // The documents are public: a credential the browser or client happens to send must not reach the library.
  it('hands the library a GET for the path at the base URL, with no cookie, no Authorization and the derived client address only', async () => {
    const { seen, server } = recorder()
    const headers = new Headers({
      'cookie': '__Host-homeline.session_token=signed.value',
      'authorization': 'Bearer hl_x',
      'x-forwarded-for': '203.0.113.9',
      'accept': 'application/json',
    })
    const answer = await metadataAnswer({ method: 'GET', path, headers, client: '192.0.2.60' }, server)
    expect(answer).toBeInstanceOf(Response)
    expect(seen).toHaveLength(1)
    const request = seen[0]!
    expect(request.method).toBe('GET')
    expect(request.url).toBe(`${BASE}${path}`)
    expect([...request.headers.keys()].sort()).toEqual(['accept', 'x-forwarded-for'])
    expect(request.headers.get('x-forwarded-for')).toBe('192.0.2.60')
    const none = await metadataAnswer({ method: 'GET', path, headers, client: null }, server)
    expect(none).toBeInstanceOf(Response)
    expect(seen[1]!.headers.has('x-forwarded-for')).toBe(false)
    expect(seen[1]!.headers.has('cookie')).toBe(false)
  })
})

// The library's own document also advertises endpoints and methods Homeline keeps closed.
describe('the authorization-server document', () => {
  const library = {
    issuer: `${BASE}/api/auth`,
    authorization_endpoint: `${BASE}/api/auth/oauth2/authorize`,
    token_endpoint: `${BASE}/api/auth/oauth2/token`,
    jwks_uri: `${BASE}/api/auth/jwks`,
    introspection_endpoint: `${BASE}/api/auth/oauth2/introspect`,
    revocation_endpoint: `${BASE}/api/auth/oauth2/revoke`,
    registration_endpoint: `${BASE}/api/auth/oauth2/register`,
    dpop_signing_alg_values_supported: ['ES256'],
    backchannel_logout_supported: true,
    token_endpoint_auth_methods_supported: ['client_secret_basic', 'private_key_jwt', 'none'],
    token_endpoint_auth_signing_alg_values_supported: ['ES256'],
    something_a_later_version_adds: true,
    scopes_supported: ['send'],
  }
  const server = { baseUrl: BASE, handler: async () => Response.json(library, { headers: { 'cache-control': 'public, max-age=15' } }) }
  const ask = (path: string) => metadataAnswer({ method: 'GET', path, headers: new Headers(), client: null }, server)

  it('keeps only the fields Homeline serves and says clients are public', async () => {
    const answer = await ask('/.well-known/oauth-authorization-server/api/auth') as Response
    expect(answer.status).toBe(200)
    expect(answer.headers.get('content-type')).toContain('application/json')
    expect(answer.headers.get('cache-control')).toBe('public, max-age=15')
    expect(await answer.json()).toEqual({
      issuer: library.issuer,
      authorization_endpoint: library.authorization_endpoint,
      token_endpoint: library.token_endpoint,
      jwks_uri: library.jwks_uri,
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['send'],
    })
  })

  // The library's resource document also advertises proof-of-possession (DPoP), which Homeline does not accept.
  it('keeps only the fields of the protected-resource document Homeline serves, and lists offline_access among its scopes', async () => {
    const resource = {
      resource: `${BASE}/api/mcp`,
      authorization_servers: [`${BASE}/api/auth`],
      bearer_methods_supported: ['header'],
      dpop_signing_alg_values_supported: ['ES256'],
      dpop_bound_access_tokens_required: false,
      scopes_supported: ['send', 'read'],
      resource_name: 'Homeline',
      something_a_later_version_adds: true,
    }
    const prm = { baseUrl: BASE, handler: async () => Response.json(resource, { headers: { 'cache-control': 'public, max-age=15' } }) }
    for (const path of ['/.well-known/oauth-protected-resource/api/mcp', '/.well-known/oauth-protected-resource']) {
      const answer = await metadataAnswer({ method: 'GET', path, headers: new Headers(), client: null }, prm) as Response
      expect(answer.headers.get('cache-control')).toBe('public, max-age=15')
      expect(await answer.json()).toEqual({
        resource: resource.resource,
        authorization_servers: resource.authorization_servers,
        bearer_methods_supported: ['header'],
        scopes_supported: ['send', 'read', 'offline_access'],
        resource_name: 'Homeline',
      })
    }
  })

  it('passes on an answer that is not a JSON object untouched', async () => {
    const broken = { baseUrl: BASE, handler: async () => new Response('nope', { status: 500 }) }
    const answer = await metadataAnswer({ method: 'GET', path: '/.well-known/oauth-authorization-server/api/auth', headers: new Headers(), client: null }, broken) as Response
    expect(answer.status).toBe(500)
    expect(await answer.text()).toBe('nope')
  })
})
