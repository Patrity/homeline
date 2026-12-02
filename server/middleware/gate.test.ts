import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fetch, setup } from '@nuxt/test-utils/e2e'
import { loadConfig } from '../../core/config'
import { openDb, type Db } from '../../core/db/client'
import { createCaller } from '../../core/callers/callers'
import { createCore, type Core } from '../../core/index'
import { totp } from '../testing/totp'
import { createAuth } from '../utils/auth'

const parent = mkdtempSync(join(tmpdir(), 'homeline-gate-'))
const dataDir = join(parent, 'data')
const BASE_URL = 'https://homeline.example.com'
/** The name of the session cookie when the base URL is https. */
const SESSION_COOKIE = '__Host-homeline.session_token'
const EMAIL = 'owner@example.com'
const PASSWORD = 'correct horse battery staple'

/** A cookie jar as a browser keeps it: later Set-Cookie lines replace or expire earlier cookies of the same name. */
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

/** A JSON POST to the auth routes as Homeline's own page sends it. */
function post(path: string, body: unknown, cookie = ''): Promise<Response> {
  return fetch(`/api/auth${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'origin': BASE_URL, ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  })
}

function me(cookie: string): Promise<Response> {
  return fetch('/api/owner/me', { headers: { cookie } })
}

describe('the gate in front of the owner routes, through the server', async () => {
  const env = {
    HOMELINE_BACKEND: 'fake',
    HOMELINE_DATA_DIR: dataDir,
    HOMELINE_BASE_URL: BASE_URL,
    HOMELINE_AUTH_SECRET: randomBytes(32).toString('hex'),
  }
  await setup({ rootDir: fileURLToPath(new URL('../..', import.meta.url)), env })

  let db: Db
  let core: Core
  beforeAll(async () => {
    // The server has created and migrated the database; the owner is created in it as the terminal command does.
    db = openDb(join(dataDir, 'homeline.db'))
    core = createCore({ config: loadConfig(env), db })
    await createAuth(core, { allowSignUp: true }).api.signUpEmail({ body: { name: 'Owner', email: EMAIL, password: PASSWORD } })
  })

  afterAll(() => {
    db?.$client.close()
    rmSync(parent, { recursive: true, force: true })
  })

  // Before enrolment the password alone makes a session; enrolling from one browser must end the sessions of all others.
  let enrolledUri = ''
  const enrolmentLines: string[] = []
  it('refuses, after enrolment, a session another browser made with the password alone', async () => {
    const signedInA = await post('/sign-in/email', { email: EMAIL, password: PASSWORD })
    const signedInB = await post('/sign-in/email', { email: EMAIL, password: PASSWORD })
    const a = jar('', signedInA)
    const b = jar('', signedInB)
    enrolmentLines.push(...signedInA.headers.getSetCookie(), ...signedInB.headers.getSetCookie())
    expect((await me(a)).status).toBe(200)
    const enabled = await post('/two-factor/enable', { password: PASSWORD }, b)
    expect(enabled.status).toBe(200)
    const { totpURI } = await enabled.json() as { totpURI: string }
    const verified = await post('/two-factor/verify-totp', { code: totp(totpURI) }, b)
    expect(verified.status).toBe(200)
    enrolledUri = totpURI
    enrolmentLines.push(...enabled.headers.getSetCookie(), ...verified.headers.getSetCookie())

    expect((await me(a)).status).toBe(401)
    const own = await me(jar(b, verified))
    expect(own.status).toBe(200)
    expect(await own.json()).toEqual({ email: EMAIL, totp_enabled: true })
  })

  // With an https base URL every cookie is __Host-: a browser accepts it only with Secure, Path=/ and no Domain, so a
  // sibling subdomain cannot plant one.
  it('sets only __Host- cookies, Secure, Path=/ and no Domain, through sign-in, the code step, an owner request and sign-out', async () => {
    const lines: string[] = []
    const keep = (response: Response) => {
      lines.push(...response.headers.getSetCookie())
      return response
    }
    // The owner enrolled in the first test, whose lines (two sign-ins, enable, the enrolling code) are checked here too.
    const signedIn = keep(await post('/sign-in/email', { email: EMAIL, password: PASSWORD }))
    expect(await signedIn.json()).toMatchObject({ twoFactorRedirect: true })
    const pending = jar('', signedIn)
    const uri = enrolledUri
    const verified = keep(await post('/two-factor/verify-totp', { code: totp(uri) }, pending))
    expect(verified.status).toBe(200)
    const session = jar(pending, verified)
    const owner = keep(await me(session))
    expect(owner.status).toBe(200)
    const out = keep(await post('/sign-out', {}, session))
    expect(out.status).toBe(200)
    expect((await me(session)).status).toBe(401)

    lines.push(...enrolmentLines)
    expect(lines.length).toBeGreaterThan(3)
    for (const line of lines) {
      expect(line).toMatch(/^__Host-homeline\./)
      expect(line).toMatch(/;\s*Secure(;|$)/)
      expect(line).toMatch(/;\s*Path=\/(;|$)/)
      expect(line).not.toMatch(/;\s*Domain=/i)
    }
  })

  // A cookie with the session cookie's name can be set for the parent domain by a sibling subdomain: it must neither
  // lock the owner's address out nor be answered with a Set-Cookie that deletes the owner's real cookie.
  it('refuses a session cookie that resolves to nothing 401, with no Set-Cookie and without counting it', async () => {
    const { key } = createCaller(core, { kind: 'key', name: 'probe' })
    for (let i = 0; i < 20; i++) {
      const res = await fetch('/api/owner/me', { headers: { cookie: `${SESSION_COOKIE}=made-up.value` } })
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ error: { code: 'unauthenticated', message: expect.any(String) } })
      expect(res.headers.getSetCookie()).toEqual([])
    }
    // Ten failed credentials lock an address out. Nine bad keys after the twenty cookies leave it open, so the cookies
    // counted nothing.
    for (let i = 0; i < 9; i++) expect((await fetch('/api/v1/me', { headers: { authorization: 'Bearer hl_not_a_key' } })).status).toBe(401)
    expect((await fetch('/api/v1/me', { headers: { authorization: `Bearer ${key}` } })).status).toBe(200)
  })
  // The pages run no script but their own; an answer from the API is never a page to run anything in.
  it('sends the Content-Security-Policy with pages and API answers alike, refusals included', async () => {
    const csp = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'"
    for (const path of ['/', '/keys', '/api/health', '/api/owner/me', '/api/v1/me', '/api/owner/x']) {
      const res = await fetch(path)
      expect(res.headers.get('content-security-policy'), path).toBe(csp)
    }
  })
  it('sends no Set-Cookie when there is no cookie, or the route is not listed', async () => {
    const none = await fetch('/api/owner/me')
    expect(none.status).toBe(401)
    expect(none.headers.getSetCookie()).toEqual([])
    const unlisted = await fetch('/api/owner/x', { headers: { cookie: `${SESSION_COOKIE}=made-up.value` } })
    expect(unlisted.status).toBe(404)
    expect(unlisted.headers.getSetCookie()).toEqual([])
  })
  // With the web app on but no OAuth client listed, OAuth is off: nothing of it is reachable and /api/mcp answers as it
  // always has. Last in the file: its one bad bearer is the tenth failed credential from this address.
  it('with OAuth off, answers 404 for the metadata documents and the OAuth routes, and /api/mcp as before', async () => {
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/api/mcp', '/.well-known/oauth-authorization-server/api/auth']) {
      const res = await fetch(path)
      expect(res.status, path).toBe(404)
      expect(await res.json()).toEqual({ error: { code: 'not_found', message: 'No such route.' } })
    }
    for (const [method, path] of [['GET', '/api/auth/oauth2/authorize?client_id=x'], ['POST', '/api/auth/oauth2/token'], ['GET', '/api/auth/jwks'], ['POST', '/api/auth/oauth2/register']] as const) {
      const res = await fetch(path, { method, headers: { 'content-type': 'application/x-www-form-urlencoded' }, ...(method === 'POST' ? { body: 'a=b' } : {}) })
      expect(res.status, path).toBe(404)
    }
    const none = await fetch('/api/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    expect(none.status).toBe(401)
    expect(none.headers.get('www-authenticate')).toBe('Bearer')
    const token = await fetch('/api/mcp', { method: 'POST', headers: { 'content-type': 'application/json', 'authorization': 'Bearer eyJhbGciOiJFZERTQSJ9.e30.c2ln' }, body: '{}' })
    expect(token.status).toBe(401)
    expect(token.headers.get('www-authenticate')).toBe('Bearer')
    expect(await token.json()).toEqual({ error: { code: 'unauthenticated', message: 'The key is not valid.' } })
  })
})
