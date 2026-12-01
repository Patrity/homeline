import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fetch, setup } from '@nuxt/test-utils/e2e'
import { loadConfig } from '../../core/config'
import { openDb, type Db } from '../../core/db/client'
import { createCore, type Core } from '../../core/index'
import { totp } from '../testing/totp'
import { createAuth } from '../utils/auth'

const parent = mkdtempSync(join(tmpdir(), 'homeline-gate-'))
const dataDir = join(parent, 'data')
const BASE_URL = 'https://homeline.example.com'
/** The name better-auth gives the session cookie when the base URL is https. */
const SESSION_COOKIE = '__Secure-better-auth.session_token'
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
  it('refuses, after enrolment, a session another browser made with the password alone', async () => {
    const a = jar('', await post('/sign-in/email', { email: EMAIL, password: PASSWORD }))
    const b = jar('', await post('/sign-in/email', { email: EMAIL, password: PASSWORD }))
    expect((await me(a)).status).toBe(200)
    const enabled = await post('/two-factor/enable', { password: PASSWORD }, b)
    expect(enabled.status).toBe(200)
    const { totpURI } = await enabled.json() as { totpURI: string }
    const verified = await post('/two-factor/verify-totp', { code: totp(totpURI) }, b)
    expect(verified.status).toBe(200)

    expect((await me(a)).status).toBe(401)
    const own = await me(jar(b, verified))
    expect(own.status).toBe(200)
    expect(await own.json()).toEqual({ email: EMAIL, totp_enabled: true })
  })

  // A browser that still holds a cookie for a session that is gone must be told to drop it, or every page load
  // counts another failure against the owner's own address.
  it('expires a session cookie that resolves to no session, in a form a browser honours', async () => {
    const res = await fetch('/api/owner/me', { headers: { cookie: `${SESSION_COOKIE}=made-up.value` } })
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: { code: 'unauthenticated', message: expect.any(String) } })
    expect(res.headers.getSetCookie()).toEqual([`${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`])
  })
  it('sends no Set-Cookie when there is no cookie to expire, or the route is not listed', async () => {
    const none = await fetch('/api/owner/me')
    expect(none.status).toBe(401)
    expect(none.headers.getSetCookie()).toEqual([])
    const unlisted = await fetch('/api/owner/x', { headers: { cookie: `${SESSION_COOKIE}=made-up.value` } })
    expect(unlisted.status).toBe(404)
    expect(unlisted.headers.getSetCookie()).toEqual([])
  })
})
