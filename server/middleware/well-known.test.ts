import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fetch, setup } from '@nuxt/test-utils/e2e'
import { createCaller } from '../../core/callers/callers'
import { loadConfig } from '../../core/config'
import { openDb, type Db } from '../../core/db/client'
import { createCore, type Core } from '../../core/index'
import { person } from '../../core/testing'

const parent = mkdtempSync(join(tmpdir(), 'homeline-oauth-gate-'))
const dataDir = join(parent, 'data')
const BASE_URL = 'https://homeline.example.com'
const CLIENT = 'https://client.example.com/metadata.json'
const UNLISTED = 'https://other.example.com/metadata.json'
const RESOURCE_METADATA = `${BASE_URL}/.well-known/oauth-protected-resource/api/mcp`
const CHALLENGE = `Bearer resource_metadata="${RESOURCE_METADATA}"`
const CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'"
/** Something a client would send as an access token: not a Homeline key. */
const NOT_A_KEY = 'eyJhbGciOiJFZERTQSJ9.eyJhenAiOiJ4In0.c2lnbmF0dXJl'

/** The path part of a URL on the base URL, to fetch it from the test server. */
function pathOf(url: string): string {
  const parsed = new URL(url)
  expect(parsed.origin).toBe(BASE_URL)
  return parsed.pathname
}

function form(fields: Record<string, string>): { method: string; headers: Record<string, string>; body: string } {
  return { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() }
}

describe('OAuth at the gate and the metadata documents, through the server', async () => {
  const env = {
    HOMELINE_BACKEND: 'fake',
    HOMELINE_DATA_DIR: dataDir,
    HOMELINE_BASE_URL: BASE_URL,
    HOMELINE_AUTH_SECRET: randomBytes(32).toString('hex'),
    HOMELINE_OAUTH_CLIENTS: CLIENT,
  }
  await setup({ rootDir: fileURLToPath(new URL('../..', import.meta.url)), env })

  let db: Db
  let core: Core
  beforeAll(() => {
    const file = join(dataDir, 'homeline.db')
    expect(existsSync(file)).toBe(true)
    db = openDb(file)
    core = createCore({ config: loadConfig(env), db })
  })

  afterAll(() => {
    db?.$client.close()
    rmSync(parent, { recursive: true, force: true })
  })

  // A client starts from a 401 on /api/mcp, follows its challenge to the resource's metadata, and from there to the
  // authorization server's: each must exist and agree with the others.
  it('points a client from the 401 on /api/mcp to the resource metadata, and from there to the authorization server', async () => {
    const refused = await fetch('/api/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    expect(refused.status).toBe(401)
    expect(refused.headers.get('www-authenticate')).toBe(CHALLENGE)

    const resource = await fetch(pathOf(RESOURCE_METADATA))
    expect(resource.status).toBe(200)
    expect(resource.headers.get('content-type')).toContain('application/json')
    const prm = await resource.json() as { resource: string; authorization_servers: string[]; scopes_supported: string[]; bearer_methods_supported: string[] }
    expect(prm.resource).toBe(`${BASE_URL}/api/mcp`)
    expect(prm.authorization_servers).toEqual([`${BASE_URL}/api/auth`])
    // offline_access too, so a client that asks for the listed scopes gets a connection that renews itself.
    expect(prm.scopes_supported).toEqual(['send', 'react', 'presence', 'read', 'events', 'offline_access'])
    expect(prm.bearer_methods_supported).toEqual(['header'])
    // No proof-of-possession: Homeline takes bearer tokens only.
    expect(Object.keys(prm).sort()).toEqual(['authorization_servers', 'bearer_methods_supported', 'resource', 'scopes_supported'])
    // The resource's metadata at the root path is the same document.
    expect(await (await fetch('/.well-known/oauth-protected-resource')).json()).toEqual(prm)

    // RFC 8414 section 3: the issuer's path goes after the well-known name.
    const issuer = new URL(prm.authorization_servers[0]!)
    const server = await fetch(`/.well-known/oauth-authorization-server${issuer.pathname}`)
    expect(server.status).toBe(200)
    const asm = await server.json() as Record<string, unknown>
    expect(asm.issuer).toBe(prm.authorization_servers[0])
    expect(asm.authorization_endpoint).toBe(`${BASE_URL}/api/auth/oauth2/authorize`)
    expect(asm.token_endpoint).toBe(`${BASE_URL}/api/auth/oauth2/token`)
    expect(asm.jwks_uri).toBe(`${BASE_URL}/api/auth/jwks`)
    expect(asm.registration_endpoint).toBeUndefined()
    expect(asm.client_id_metadata_document_supported).toBe(true)
    expect(asm.code_challenge_methods_supported).toEqual(['S256'])
    expect(asm.grant_types_supported).toEqual(['authorization_code', 'refresh_token'])
    // The document names only what Homeline serves: no introspection, revocation or logout endpoint, no proof-of-possession
    // (DPoP), and public clients only. A client that used anything else would fail, or lock its own address out.
    expect(Object.keys(asm).sort()).toEqual([
      'authorization_endpoint',
      'authorization_response_iss_parameter_supported',
      'client_id_metadata_document_supported',
      'code_challenge_methods_supported',
      'grant_types_supported',
      'issuer',
      'jwks_uri',
      'response_modes_supported',
      'response_types_supported',
      'scopes_supported',
      'token_endpoint',
      'token_endpoint_auth_methods_supported',
    ])
    expect(asm.token_endpoint_auth_methods_supported).toEqual(['none'])
    expect(asm.response_types_supported).toEqual(['code'])
    expect(asm.scopes_supported).toEqual(['send', 'react', 'presence', 'read', 'events', 'offline_access'])

    // The keys the document names are served.
    const jwks = await fetch(pathOf(asm.jwks_uri as string))
    expect(jwks.status).toBe(200)
    expect((await jwks.json() as { keys: unknown[] }).keys.length).toBeGreaterThan(0)
  })

  it('serves the documents with the security headers of every answer, and to GET only', async () => {
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/api/mcp', '/.well-known/oauth-authorization-server/api/auth']) {
      const res = await fetch(path, { headers: { cookie: '__Host-homeline.session_token=made-up.value', authorization: 'Bearer hl_x' } })
      expect(res.status, path).toBe(200)
      expect(res.headers.get('content-security-policy'), path).toBe(CSP)
      expect(res.headers.get('x-frame-options'), path).toBe('DENY')
      expect(res.headers.get('x-content-type-options'), path).toBe('nosniff')
      expect(res.headers.get('strict-transport-security'), path).toMatch(/^max-age=/)
      expect(res.headers.get('x-powered-by'), path).toBeNull()
      expect(res.headers.getSetCookie(), path).toEqual([])
      for (const method of ['POST', 'HEAD', 'PUT']) {
        const other = await fetch(path, { method })
        expect(other.status, `${method} ${path}`).toBe(405)
        expect(other.headers.get('allow')).toBe('GET')
      }
    }
    // The library's form of the authorization-server document is under /api/auth, and closed.
    expect((await fetch('/api/auth/.well-known/oauth-authorization-server')).status).toBe(404)
  })

  // A client probing for a document Homeline does not serve must get a plain 404 it can read, not the web app's page.
  it('answers any other path under /.well-known/ 404 with the JSON error body', async () => {
    for (const path of ['/.well-known/openid-configuration', '/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource/api/v1',
      '/.well-known/oauth-protected-resource/', '/.well-known/x?y=1', '/.well-known/']) {
      const res = await fetch(path)
      expect(res.status, path).toBe(404)
      expect(res.headers.get('content-type'), path).toContain('application/json')
      expect(res.headers.get('cache-control'), path).toBe('no-store')
      expect(await res.json(), path).toEqual({ error: { code: 'not_found', message: 'No such route.' } })
    }
  })

  it('keeps registration and the library\'s own consent and continue routes closed', async () => {
    for (const path of ['/api/auth/oauth2/register', '/api/auth/oauth2/consent', '/api/auth/oauth2/continue', '/api/auth/oauth2/revoke', '/api/auth/oauth2/introspect']) {
      const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', 'origin': BASE_URL }, body: JSON.stringify({ redirect_uris: ['https://client.example.com/cb'] }) })
      expect(res.status, path).toBe(404)
      expect(await res.json()).toEqual({ error: { code: 'not_found', message: 'No such route.' } })
    }
    expect((await fetch('/api/auth/token')).status).toBe(404)
    const rows = db.$client.prepare('select count(*) as n from oauth_client').get() as { n: number }
    expect(rows.n).toBe(0)
  })

  // The library reads the form body the mount route hands it: the client named in it is checked against the list.
  it('passes a form-encoded token request to the library, which refuses a client not on the list', async () => {
    const res = await fetch('/api/auth/oauth2/token', form({ grant_type: 'authorization_code', code: 'x', code_verifier: 'y', client_id: UNLISTED, redirect_uri: 'https://other.example.com/cb' }))
    expect(res.status).toBe(401)
    expect(await res.json()).toMatchObject({ error: 'invalid_client' })
    // No client named: the library refuses it before any lookup.
    const unnamed = await fetch('/api/auth/oauth2/token', form({ grant_type: 'authorization_code', code: 'x' }))
    expect(unnamed.status).toBe(400)
    expect(await unnamed.json()).toMatchObject({ error: 'invalid_request' })
    // A JSON body never reaches it.
    const json = await fetch('/api/auth/oauth2/token', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ grant_type: 'authorization_code', client_id: UNLISTED }) })
    expect(json.status).toBe(415)
    expect(await json.json()).toMatchObject({ error: { code: 'invalid' } })
  })

  it('passes an authorization request to the library, whose hook refuses a client not on the list', async () => {
    const query = new URLSearchParams({ response_type: 'code', client_id: UNLISTED, redirect_uri: 'https://other.example.com/cb', code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', code_challenge_method: 'S256', state: 's', scope: 'send' })
    const res = await fetch(`/api/auth/oauth2/authorize?${query}`, { redirect: 'manual' })
    expect(res.status).toBe(400)
    expect(res.headers.get('location')).toBeNull()
    // The library's shape, not the gate's.
    expect(await res.json()).toMatchObject({ error: 'invalid_client' })
    expect((await fetch(`/api/auth/oauth2/authorize?${query}`, { method: 'POST' })).status).toBe(404)
  })

  // The library limits token requests per address, by the address Homeline derived; a client's own X-Forwarded-For
  // must not give it a fresh allowance on each request.
  it('hands the library the client address the gate derived, not the client\'s own X-Forwarded-For', async () => {
    const statuses: number[] = []
    for (let i = 0; i < 25; i++) {
      const res = await fetch('/api/auth/oauth2/token', { ...form({ grant_type: 'authorization_code', code: 'x' }), headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': `198.51.100.${i + 1}` } })
      statuses.push(res.status)
    }
    expect(statuses).toContain(429)
  })

  // A bearer that is not a key is verified as an access token by the route; one that fails is refused with the
  // challenge, saying the token is invalid.
  it('refuses a bearer that is not a key on /api/mcp with the challenge, for every method', async () => {
    for (const method of ['POST', 'GET', 'DELETE']) {
      const res = await fetch('/api/mcp', { method, headers: { 'authorization': `Bearer ${NOT_A_KEY}`, 'content-type': 'application/json' }, ...(method === 'POST' ? { body: '{}' } : {}) })
      expect(res.status, method).toBe(401)
      expect(res.headers.get('www-authenticate'), method).toBe(`Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA}"`)
      expect(await res.json()).toMatchObject({ error: { code: 'unauthenticated' } })
    }
    for (const method of ['GET', 'DELETE']) {
      const res = await fetch('/api/mcp', { method })
      expect(res.status, method).toBe(401)
      expect(res.headers.get('www-authenticate'), method).toBe(CHALLENGE)
    }
    // A malformed Authorization header is answered like a missing one, so the client can still find the metadata.
    for (const authorization of ['Basic eDp5', 'Bearer', 'Token abc']) {
      const res = await fetch('/api/mcp', { method: 'GET', headers: { authorization, 'x-forwarded-for': '192.0.2.77' } })
      expect(res.status, authorization).toBe(401)
      expect(res.headers.get('www-authenticate'), authorization).toBe(CHALLENGE)
    }
  })

  it('still takes a service key on /api/mcp, and refuses a wrong one as before', async () => {
    const { key } = createCaller(core, { kind: 'key', name: 'agent', permissions: ['send'], recipients: [person] })
    const ok = await fetch('/api/mcp', { method: 'GET', headers: { authorization: `Bearer ${key}` } })
    expect(ok.status).toBe(405)
    const wrong = await fetch('/api/mcp', { method: 'GET', headers: { authorization: 'Bearer hl_wrong' } })
    expect(wrong.status).toBe(401)
    expect(wrong.headers.get('www-authenticate')).toBe('Bearer')
  })
})
