import { createHmac, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { listAudit } from '../../core/audit/audit'
import { createTestCore } from '../../core/testing'
import { createAuth, getAuth, ownerSession, replaceForwardedFor } from './auth'

const BASE_URL = 'http://127.0.0.1:4747'
const EMAIL = 'owner@example.com'
const PASSWORD = 'correct horse battery staple'
const WRONG_PASSWORD = 'not the password at all'

function webAppCore() {
  return createTestCore({ env: { HOMELINE_BASE_URL: BASE_URL, HOMELINE_AUTH_SECRET: randomBytes(32).toString('base64') } })
}

type Auth = NonNullable<ReturnType<typeof getAuth>>

/** A JSON POST as the browser sends it from Homeline's own page, from `address`. */
function post(path: string, body: unknown, opts: { cookie?: string; address: string }): Request {
  const headers = new Headers({ 'content-type': 'application/json', 'origin': BASE_URL, 'x-forwarded-for': opts.address })
  if (opts.cookie) headers.set('cookie', opts.cookie)
  return new Request(`${BASE_URL}/api/auth${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
}

/** The `name=value` pairs of a response's Set-Cookie headers, as a Cookie header; expired cookies are dropped. */
function cookiesOf(response: Response): string {
  return response.headers.getSetCookie()
    .filter(line => !/max-age=0\b/i.test(line))
    .map(line => line.split(';')[0]!)
    .join('; ')
}

/** RFC 4648 base32, as used in an otpauth:// URI. */
function base32Decode(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const char of input.replace(/=+$/, '').toUpperCase()) {
    const index = alphabet.indexOf(char)
    if (index === -1) throw new Error('not base32')
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xFF)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

/** RFC 6238 TOTP: HMAC-SHA1, 30-second step, 6 digits, at real time (better-auth checks codes against Date.now()). */
function totp(uri: string, at = Date.now()): string {
  const secret = new URL(uri).searchParams.get('secret')
  if (!secret) throw new Error('no secret in the URI')
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)))
  const mac = createHmac('sha1', base32Decode(secret)).update(counter).digest()
  const offset = mac[mac.length - 1]! & 0x0F
  const code = ((mac[offset]! & 0x7F) << 24 | mac[offset + 1]! << 16 | mac[offset + 2]! << 8 | mac[offset + 3]!) % 1_000_000
  return String(code).padStart(6, '0')
}

async function createOwner(core: ReturnType<typeof webAppCore>): Promise<void> {
  await createAuth(core, { allowSignUp: true }).api.signUpEmail({ body: { name: 'Owner', email: EMAIL, password: PASSWORD } })
}

async function signIn(auth: Auth, address: string, password = PASSWORD): Promise<Response> {
  return auth.handler(post('/sign-in/email', { email: EMAIL, password }, { address }))
}

/** Signs in with the password and enrols TOTP; returns the TOTP URI and the session cookie. */
async function enrol(core: ReturnType<typeof webAppCore>, auth: Auth, address: string): Promise<{ uri: string; cookie: string }> {
  const signedIn = await signIn(auth, address)
  expect(signedIn.status).toBe(200)
  const cookie = cookiesOf(signedIn)
  const enabled = await auth.handler(post('/two-factor/enable', { password: PASSWORD }, { cookie, address }))
  expect(enabled.status).toBe(200)
  const { totpURI } = await enabled.json() as { totpURI: string }
  expect(totpURI).toMatch(/^otpauth:\/\/totp\//)
  const verified = await auth.handler(post('/two-factor/verify-totp', { code: totp(totpURI) }, { cookie, address }))
  expect(verified.status).toBe(200)
  return { uri: totpURI, cookie: cookiesOf(verified) || cookie }
}

function userCount(core: ReturnType<typeof webAppCore>): number {
  return (core.db.$client.prepare('select count(*) as n from user').get() as { n: number }).n
}

describe('the auth instance', () => {
  it('refuses sign-up over HTTP and creates no user', async () => {
    const core = webAppCore()
    const response = await getAuth(core)!.handler(post('/sign-up/email', { name: 'Someone', email: EMAIL, password: PASSWORD }, { address: '192.0.2.11' }))
    expect(response.status).toBeGreaterThanOrEqual(400)
    expect(response.status).toBeLessThan(500)
    expect(userCount(core)).toBe(0)
  })

  it('signs in an owner created with sign-up allowed, with a session cookie and TOTP not yet enabled', async () => {
    const core = webAppCore()
    await createOwner(core)
    const response = await signIn(getAuth(core)!, '192.0.2.12')
    expect(response.status).toBe(200)
    const cookie = cookiesOf(response)
    expect(cookie).toMatch(/session_token=/)
    const owner = await ownerSession(core, new Headers({ cookie }))
    expect(owner).toMatchObject({ email: EMAIL, totpEnabled: false })
    expect(owner?.userId).toEqual(expect.any(String))
  })

  it('enrols TOTP: enable with the password returns a URI, and a correct code turns TOTP on', async () => {
    const core = webAppCore()
    await createOwner(core)
    const auth = getAuth(core)!
    const { cookie } = await enrol(core, auth, '192.0.2.13')
    expect(await ownerSession(core, new Headers({ cookie }))).toMatchObject({ email: EMAIL, totpEnabled: true })
    const owner = expect.objectContaining({ kind: 'owner', name: EMAIL, id: expect.any(String) })
    expect(listAudit(core, { action: 'owner.totp_enrol' })).toEqual([expect.objectContaining({ result: 'ok', actor: owner, clientAddress: '192.0.2.13' })])
    expect(listAudit(core, { action: 'owner.totp' })).toEqual([expect.objectContaining({ result: 'ok', actor: owner })])
  })

  it('after enrolment, a password alone gives no session until the TOTP code is verified', async () => {
    const core = webAppCore()
    await createOwner(core)
    const auth = getAuth(core)!
    const { uri } = await enrol(core, auth, '192.0.2.14')

    const passwordOnly = await signIn(auth, '192.0.2.14')
    expect(passwordOnly.status).toBe(200)
    expect(await passwordOnly.json()).toMatchObject({ twoFactorRedirect: true })
    const pending = cookiesOf(passwordOnly)
    expect(await ownerSession(core, new Headers({ cookie: pending }))).toBeNull()
    expect(listAudit(core, { action: 'owner.sign_in', limit: 1 })).toEqual([expect.objectContaining({ result: 'ok', detail: { totpRequired: true } })])

    const wrong = await auth.handler(post('/two-factor/verify-totp', { code: totp(uri, Date.now() - 10 * 60_000) }, { cookie: pending, address: '192.0.2.14' }))
    expect(wrong.status).toBe(401)

    const verified = await auth.handler(post('/two-factor/verify-totp', { code: totp(uri) }, { cookie: pending, address: '192.0.2.14' }))
    expect(verified.status).toBe(200)
    expect(await ownerSession(core, new Headers({ cookie: cookiesOf(verified) }))).toMatchObject({ email: EMAIL, totpEnabled: true })
    expect(listAudit(core, { action: 'owner.totp' }).map(e => [e.result, e.reason, e.actor])).toEqual([
      ['ok', undefined, expect.objectContaining({ name: EMAIL })],
      ['refused', 'invalid_code', { kind: 'owner', id: null, name: 'owner' }],
      ['ok', undefined, expect.objectContaining({ name: EMAIL })],
    ])
  })

  it('answers 429 to the sixth wrong password within a minute from one address', async () => {
    const core = webAppCore()
    await createOwner(core)
    const auth = getAuth(core)!
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) statuses.push((await signIn(auth, '192.0.2.15', WRONG_PASSWORD)).status)
    expect(statuses.slice(0, 5)).toEqual([401, 401, 401, 401, 401])
    expect(statuses[5]).toBe(429)
  })

  // A client that sends its own X-Forwarded-For must not escape the limit: the route replaces the header
  // with the address Homeline derived, so six attempts with six different claimed addresses still share one bucket.
  it('limits by the address Homeline derived, whatever X-Forwarded-For the client sent', async () => {
    const core = webAppCore()
    await createOwner(core)
    const auth = getAuth(core)!
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) {
      const spoofed = post('/sign-in/email', { email: EMAIL, password: WRONG_PASSWORD }, { address: `198.51.100.${i + 1}` })
      const request = new Request(spoofed.url, { method: 'POST', headers: replaceForwardedFor(spoofed.headers, '192.0.2.16'), body: await spoofed.text() })
      statuses.push((await auth.handler(request)).status)
    }
    expect(statuses[5]).toBe(429)
  })

  it('replaces X-Forwarded-For with the client address, or removes it when there is none', () => {
    const headers = new Headers({ 'X-Forwarded-For': '198.51.100.1, 198.51.100.2', 'cookie': 'a=b' })
    const replaced = replaceForwardedFor(headers, '192.0.2.10')
    expect(replaced.get('x-forwarded-for')).toBe('192.0.2.10')
    expect(replaced.get('cookie')).toBe('a=b')
    expect(replaceForwardedFor(headers, null).has('x-forwarded-for')).toBe(false)
    expect(headers.get('x-forwarded-for')).toBe('198.51.100.1, 198.51.100.2')
  })

  it('marks the session cookie Secure and HttpOnly exactly when the base URL is https', async () => {
    const secure = createTestCore({ env: { HOMELINE_BASE_URL: 'https://homeline.example.com', HOMELINE_AUTH_SECRET: randomBytes(32).toString('base64') } })
    await createAuth(secure, { allowSignUp: true }).api.signUpEmail({ body: { name: 'Owner', email: EMAIL, password: PASSWORD } })
    const request = new Request('https://homeline.example.com/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'origin': 'https://homeline.example.com', 'x-forwarded-for': '192.0.2.19' },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    })
    const response = await getAuth(secure)!.handler(request)
    const session = response.headers.getSetCookie().find(line => line.includes('session_token='))
    expect(session).toMatch(/^__Secure-/)
    expect(session).toMatch(/;\s*Secure/i)
    expect(session).toMatch(/;\s*HttpOnly/i)

    const plain = webAppCore()
    await createOwner(plain)
    const plainCookie = (await signIn(getAuth(plain)!, '192.0.2.19')).headers.getSetCookie().find(line => line.includes('session_token='))
    expect(plainCookie).not.toMatch(/;\s*Secure/i)
    expect(plainCookie).toMatch(/;\s*HttpOnly/i)
  })

  it('is off, and no session is found, when the web app is not configured', async () => {
    const core = createTestCore()
    expect(getAuth(core)).toBeNull()
    expect(await ownerSession(core, new Headers({ cookie: 'better-auth.session_token=anything' }))).toBeNull()
  })

  it('records sign-in results in the audit log, never with the password', async () => {
    const core = webAppCore()
    await createOwner(core)
    const auth = getAuth(core)!
    expect((await signIn(auth, '192.0.2.17', WRONG_PASSWORD)).status).toBe(401)
    const signedIn = await signIn(auth, '192.0.2.17')
    expect(signedIn.status).toBe(200)
    expect((await auth.handler(post('/sign-out', {}, { cookie: cookiesOf(signedIn), address: '192.0.2.17' }))).status).toBe(200)

    const signIns = listAudit(core, { action: 'owner.sign_in' })
    expect(signIns).toEqual([
      expect.objectContaining({ result: 'ok', actor: expect.objectContaining({ kind: 'owner', name: EMAIL }), clientAddress: '192.0.2.17' }),
      expect.objectContaining({ result: 'refused', actor: { kind: 'owner', id: null, name: EMAIL }, clientAddress: '192.0.2.17' }),
    ])
    expect(signIns[0]!.actor).toMatchObject({ id: expect.any(String) })
    expect(listAudit(core, { action: 'owner.sign_out' })).toEqual([expect.objectContaining({ result: 'ok', actor: expect.objectContaining({ name: EMAIL }) })])

    const rows = core.db.$client.prepare('select * from audit').all()
    expect(JSON.stringify(rows)).not.toContain(PASSWORD)
    expect(JSON.stringify(rows)).not.toContain(WRONG_PASSWORD)
  })

  it('cuts the attempted email of a failed sign-in to 200 characters', async () => {
    const core = webAppCore()
    const auth = getAuth(core)!
    const long = `${'a'.repeat(250)}@example.com`
    await auth.handler(post('/sign-in/email', { email: long, password: WRONG_PASSWORD }, { address: '192.0.2.18' }))
    const [entry] = listAudit(core, { action: 'owner.sign_in' })
    expect(entry).toMatchObject({ result: 'refused' })
    expect(entry!.actor).toMatchObject({ kind: 'owner', id: null })
    expect((entry!.actor as { name: string }).name).toHaveLength(200)
  })
})
