import { randomBytes } from 'node:crypto'
import { drizzleAdapter } from '@better-auth/drizzle-adapter'
import { betterAuth } from 'better-auth'
import { twoFactor } from 'better-auth/plugins/two-factor'
import type { H3Event } from 'h3'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { listAudit } from '../../core/audit/audit'
import * as schema from '../../core/db/schema'
import { createTestCore } from '../../core/testing'
import { totp } from '../testing/totp'
import { createAuth, getAuth, libraryHeaders, ownerSession, replaceForwardedFor } from './auth'
import { logUnexpected } from './respond'

const BASE_URL = 'http://127.0.0.1:4747'
const FOREIGN_ORIGIN = 'https://evil.example.com'
const EMAIL = 'owner@example.com'
const PASSWORD = 'correct horse battery staple'
const WRONG_PASSWORD = 'not the password at all'
const NEW_PASSWORD = 'a different long passphrase'

function webAppCore(secret = randomBytes(32).toString('base64')) {
  return createTestCore({ env: { HOMELINE_BASE_URL: BASE_URL, HOMELINE_AUTH_SECRET: secret } })
}

type Auth = NonNullable<ReturnType<typeof getAuth>>

/**
 * A JSON POST as the browser sends it from Homeline's own page, from `address`. The origin is the base URL's
 * unless the test names another: better-auth refuses a cookie-carrying POST from any other origin.
 */
function post(path: string, body: unknown, opts: { cookie?: string; address: string; origin?: string }): Request {
  const headers = new Headers({ 'content-type': 'application/json', 'origin': opts.origin ?? BASE_URL, 'x-forwarded-for': opts.address })
  if (opts.cookie) headers.set('cookie', opts.cookie)
  return new Request(`${BASE_URL}/api/auth${path}`, { method: 'POST', headers, body: JSON.stringify(body) })
}

/** Everything written to the console while `fn` runs, as one string, with the console kept quiet. */
async function consoleDuring<T>(fn: () => Promise<T>): Promise<{ result: PromiseSettledResult<T>; printed: string }> {
  const lines: unknown[][] = []
  const spies = (['error', 'warn', 'log', 'info', 'debug'] as const)
    .map(level => vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { lines.push(args) }))
  try {
    const [result] = await Promise.allSettled([fn()])
    return { result: result!, printed: lines.map(args => args.map(printable).join(' ')).join('\n') }
  }
  finally {
    for (const spy of spies) spy.mockRestore()
  }
}

/** What console.* would show for a value: errors with their message, stack and cause, objects as JSON. */
function printable(value: unknown): string {
  if (value instanceof Error) return `${value.name}: ${value.message}\n${value.stack}\n${value.cause === undefined ? '' : printable(value.cause)}`
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  }
  catch {
    return String(value)
  }
}

/**
 * Makes every insert into the session table fail inside the driver, after its parameters are bound, with an error
 * whose message quotes them, as drizzle's DrizzleQueryError does ("Failed query: ... params: ..."). Returns the
 * parameters each failed insert was given (the new session's token among them).
 */
function failSessionInserts(core: ReturnType<typeof webAppCore>): unknown[][] {
  const client = core.db.$client
  const prepare = client.prepare.bind(client)
  const bound: unknown[][] = []
  const failing = (args: unknown[]) => {
    bound.push(args)
    throw Object.assign(new Error(`disk I/O error\nparams: ${args.map(String).join(',')}`), { code: 'SQLITE_IOERR' })
  }
  client.prepare = ((sql: string) => {
    const statement = prepare(sql)
    if (!/^insert into "session"/i.test(sql)) return statement
    const proxy: unknown = new Proxy(statement, {
      get(target, property) {
        if (property === 'run' || property === 'all' || property === 'get' || property === 'iterate') return (...args: unknown[]) => failing(args)
        if (property === 'raw' || property === 'pluck' || property === 'expand') return () => proxy
        const value: unknown = Reflect.get(target, property)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    return proxy
  }) as typeof client.prepare
  return bound
}

afterEach(() => {
  vi.restoreAllMocks()
})

/** The `name=value` pairs of a response's Set-Cookie headers, as a Cookie header; expired cookies are dropped. */
function cookiesOf(response: Response): string {
  return response.headers.getSetCookie()
    .filter(line => !/max-age=0\b/i.test(line))
    .map(line => line.split(';')[0]!)
    .join('; ')
}

async function createOwner(core: ReturnType<typeof webAppCore>): Promise<void> {
  await createAuth(core, { allowSignUp: true }).api.signUpEmail({ body: { name: 'Owner', email: EMAIL, password: PASSWORD } })
}

async function signIn(auth: Auth, address: string, password = PASSWORD): Promise<Response> {
  return auth.handler(post('/sign-in/email', { email: EMAIL, password }, { address }))
}

/** Signs in with the password and enrols TOTP; returns the TOTP URI and the session cookie. */
async function enrol(core: ReturnType<typeof webAppCore>, auth: Auth, address: string): Promise<{ uri: string; cookie: string; backupCodes: string[] }> {
  const signedIn = await signIn(auth, address)
  expect(signedIn.status).toBe(200)
  const cookie = cookiesOf(signedIn)
  const enabled = await auth.handler(post('/two-factor/enable', { password: PASSWORD }, { cookie, address }))
  expect(enabled.status).toBe(200)
  const { totpURI, backupCodes } = await enabled.json() as { totpURI: string; backupCodes: string[] }
  expect(totpURI).toMatch(/^otpauth:\/\/totp\//)
  const verified = await auth.handler(post('/two-factor/verify-totp', { code: totp(totpURI) }, { cookie, address }))
  expect(verified.status).toBe(200)
  return { uri: totpURI, cookie: cookiesOf(verified) || cookie, backupCodes }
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

/** The names of the cookies a response sets. */
function cookieNamesSet(response: Response): string[] {
  return response.headers.getSetCookie().map(line => line.split('=')[0]!)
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
    // Issuing the secret is the start; the verify that turns TOTP on is the enrolment.
    expect(listAudit(core, { action: 'owner.totp_start' })).toEqual([expect.objectContaining({ result: 'ok', actor: owner, clientAddress: '192.0.2.13' })])
    expect(listAudit(core, { action: 'owner.totp_enrol' })).toEqual([expect.objectContaining({ result: 'ok', actor: owner, clientAddress: '192.0.2.13' })])
    expect(listAudit(core, { action: 'owner.totp' })).toEqual([])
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

  // With a DPoP header the library would issue a key-bound token and call it a DPoP token; Homeline serves bearer tokens only.
  it('hands the library no DPoP header, and still the derived client address only', () => {
    const headers = new Headers({ 'dpop': 'a.proof.jwt', 'x-forwarded-for': '203.0.113.9', 'content-type': 'application/x-www-form-urlencoded' })
    const handed = libraryHeaders(headers, '192.0.2.10')
    expect(handed.has('dpop')).toBe(false)
    expect(handed.get('x-forwarded-for')).toBe('192.0.2.10')
    expect(handed.get('content-type')).toBe('application/x-www-form-urlencoded')
    expect(headers.get('dpop')).toBe('a.proof.jwt')
  })

  // A cookie named __Host- is accepted by a browser only with Secure, Path=/ and no Domain: a sibling subdomain cannot set it.
  it('names the session cookie __Host- and marks it Secure and HttpOnly exactly when the base URL is https', async () => {
    const secure = createTestCore({ env: { HOMELINE_BASE_URL: 'https://homeline.example.com', HOMELINE_AUTH_SECRET: randomBytes(32).toString('base64') } })
    await createAuth(secure, { allowSignUp: true }).api.signUpEmail({ body: { name: 'Owner', email: EMAIL, password: PASSWORD } })
    const request = new Request('https://homeline.example.com/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'origin': 'https://homeline.example.com', 'x-forwarded-for': '192.0.2.19' },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    })
    const response = await getAuth(secure)!.handler(request)
    const session = response.headers.getSetCookie().find(line => line.includes('session_token='))
    expect(session).toMatch(/^__Host-homeline\.session_token=/)
    expect(session).toMatch(/;\s*Secure/i)
    expect(session).toMatch(/;\s*Path=\/(;|$)/)
    expect(session).not.toMatch(/;\s*Domain=/i)
    expect(session).toMatch(/;\s*HttpOnly/i)

    const plain = webAppCore()
    await createOwner(plain)
    const plainCookie = (await signIn(getAuth(plain)!, '192.0.2.19')).headers.getSetCookie().find(line => line.includes('session_token='))
    expect(plainCookie).toMatch(/^better-auth\.session_token=/)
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

describe('an unexpected failure inside better-auth', () => {
  // drizzle quotes a failed query's parameters in its message (here the new session's token); the library must not
  // print that error, and Homeline's own log line for it carries only a name and a code.
  it('prints no password, password hash or session token when a query fails during a sign-in', async () => {
    const core = webAppCore()
    await createOwner(core)
    const auth = getAuth(core)!
    const { password: hash } = core.db.$client.prepare('select password from account').get() as { password: string }
    const bound = failSessionInserts(core)

    const { result, printed } = await consoleDuring(() => signIn(auth, '192.0.2.20'))
    expect(result.status).toBe('rejected')
    const thrown = (result as PromiseRejectedResult).reason as unknown
    const event = { method: 'POST', path: '/api/auth/sign-in/email' } as H3Event
    const logged = await consoleDuring(async () => logUnexpected(event, thrown))
    expect(logged.printed).toBe('[homeline] POST /api/auth/sign-in/email failed: Error (SQLITE_IOERR)')

    const secrets = [PASSWORD, hash, ...bound.flat().filter((v): v is string => typeof v === 'string' && v.length >= 16)]
    expect(bound.length).toBeGreaterThan(0)
    expect(secrets.length).toBeGreaterThan(2)
    // The thrown error does carry the token: what matters is that nobody prints it.
    expect(printable(thrown)).toContain(secrets[2])
    for (const secret of secrets) {
      expect(printed).not.toContain(secret)
      expect(logged.printed).not.toContain(secret)
    }
  })

  // better-auth passes error objects after its log messages; those can quote a query's parameters.
  it('prints only the first line of better-auth\'s own log messages, never what is passed with them', async () => {
    const context = await getAuth(webAppCore())!.$context
    const { printed } = await consoleDuring(async () => {
      context.logger.error('Something failed\nparams: first-secret-value', new Error('second-secret-value'))
      context.logger.warn('A warning', { token: 'third-secret-value' })
    })
    expect(printed).toBe('[homeline] auth error: Something failed\n[homeline] auth warn: A warning')
  })

  it('still answers a wrong password with 401 and audits it as refused', async () => {
    const core = webAppCore()
    await createOwner(core)
    const { result, printed } = await consoleDuring(() => signIn(getAuth(core)!, '192.0.2.21', WRONG_PASSWORD))
    expect(result.status).toBe('fulfilled')
    expect((result as PromiseFulfilledResult<Response>).value.status).toBe(401)
    expect(printed).not.toContain(WRONG_PASSWORD)
    expect(listAudit(core, { action: 'owner.sign_in' })).toEqual([expect.objectContaining({ result: 'refused', reason: 'invalid_email_or_password' })])
  })
})

// better-auth turns its origin check off by default under NODE_ENV=test, which vitest sets: these tests pass only
// because Homeline turns it on explicitly.
// The gate drops the library's Set-Cookie, so a lookup that pushed the expiry forward in the database would leave the
// browser's cookie to run out first; the session must end for both at the same time.
describe('the gate\'s session lookup', () => {
  it('does not extend the session, even past the library\'s update age', async () => {
    const core = webAppCore()
    await createOwner(core)
    const cookie = cookiesOf(await signIn(getAuth(core)!, '192.0.2.40'))
    // Creating the owner signed it in too, so there are two sessions; the one in the cookie is among them.
    const expiry = () => core.db.$client.prepare('select id, expires_at as e from session order by id').all()
    const before = expiry()
    expect(before).toHaveLength(2)
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      // Two days on: past the default update age of one day, well inside the default lifetime of seven.
      vi.setSystemTime(Date.now() + 2 * 86_400_000)
      expect(await ownerSession(core, new Headers({ cookie }))).toMatchObject({ email: EMAIL })
      expect(expiry()).toEqual(before)
    }
    finally {
      vi.useRealTimers()
    }
  })
})

// Before TOTP is enrolled the password alone makes a session. Enrolling from one browser must not turn a session
// another browser made with the password alone into a full owner session.
describe('enrolment', () => {
  it('ends every other session of the owner, and leaves the enrolling one and later sign-ins working', async () => {
    const core = webAppCore()
    await createOwner(core)
    const auth = getAuth(core)!
    const address = '192.0.2.42'
    const a = cookiesOf(await signIn(auth, address))
    const b = cookiesOf(await signIn(auth, address))
    expect(await ownerSession(core, new Headers({ cookie: a }))).toMatchObject({ totpEnabled: false })

    const enabled = await auth.handler(post('/two-factor/enable', { password: PASSWORD }, { cookie: b, address }))
    expect(enabled.status).toBe(200)
    const { totpURI } = await enabled.json() as { totpURI: string }
    // Issuing the secret is not yet enrolment: A still resolves.
    expect(await ownerSession(core, new Headers({ cookie: a }))).toMatchObject({ totpEnabled: false })
    const verified = await auth.handler(post('/two-factor/verify-totp', { code: totp(totpURI) }, { cookie: b, address }))
    expect(verified.status).toBe(200)
    const enrolled = jar(b, verified)

    expect(await ownerSession(core, new Headers({ cookie: a }))).toBeNull()
    expect(await ownerSession(core, new Headers({ cookie: enrolled }))).toMatchObject({ email: EMAIL, totpEnabled: true })
    // Only the enrolling browser's session is left.
    expect((core.db.$client.prepare('select count(*) as n from session').get() as { n: number }).n).toBe(1)

    // A later sign-in with the password and a code is a session of its own, and does not end the enrolling one.
    const pending = cookiesOf(await signIn(auth, '192.0.2.43'))
    const later = await auth.handler(post('/two-factor/verify-totp', { code: totp(totpURI) }, { cookie: pending, address: '192.0.2.43' }))
    expect(later.status).toBe(200)
    expect(await ownerSession(core, new Headers({ cookie: jar(pending, later) }))).toMatchObject({ totpEnabled: true })
    expect(await ownerSession(core, new Headers({ cookie: enrolled }))).toMatchObject({ totpEnabled: true })
  })
})

// The TOTP secret and the backup codes are stored encrypted with HOMELINE_AUTH_SECRET. The README and .env.example say
// what a changed secret does; this pins it, so they cannot drift from it unnoticed.
describe('a changed auth secret', () => {
  it('still accepts the password, but no TOTP code or backup code can complete a sign-in', async () => {
    const core = webAppCore()
    await createOwner(core)
    const { uri, backupCodes } = await enrol(core, getAuth(core)!, '192.0.2.60')
    const changed = createAuth({ ...core, config: { ...core.config, authSecret: randomBytes(32).toString('base64') } })
    const address = '192.0.2.61'

    const byCode = await changed.handler(post('/sign-in/email', { email: EMAIL, password: PASSWORD }, { address }))
    expect(byCode.status).toBe(200)
    expect(await byCode.json()).toMatchObject({ twoFactorRedirect: true })
    // The stored secret cannot be decrypted: the library throws, and the route answers 500.
    const code = await Promise.allSettled([changed.handler(post('/two-factor/verify-totp', { code: totp(uri) }, { cookie: cookiesOf(byCode), address }))])
    expect(code[0]!.status).toBe('rejected')

    const byBackup = await changed.handler(post('/sign-in/email', { email: EMAIL, password: PASSWORD }, { address }))
    const backup = await Promise.allSettled([changed.handler(post('/two-factor/verify-backup-code', { code: backupCodes[0] }, { cookie: cookiesOf(byBackup), address }))])
    expect(backup[0]!.status).toBe('rejected')

    // With the secret it was enrolled under, the same code still signs in.
    const auth = getAuth(core)!
    const control = cookiesOf(await signIn(auth, '192.0.2.62'))
    expect((await auth.handler(post('/two-factor/verify-totp', { code: totp(uri) }, { cookie: control, address: '192.0.2.62' }))).status).toBe(200)
  })
})

function auditCount(core: ReturnType<typeof webAppCore>): number {
  return (core.db.$client.prepare('select count(*) as n from audit').get() as { n: number }).n
}

// Anyone can reach the sign-in routes. An entry is written only when there is someone to attribute it to (a session,
// or the challenge the password step set), so a stranger cannot fill the audit log; sign-in itself is the exception,
// limited to 5 a minute per address.
describe('what the auth routes audit', () => {
  it('writes nothing for sign-out, enable, change-password or a code without a session or a challenge', async () => {
    const core = webAppCore()
    await createOwner(core)
    const auth = getAuth(core)!
    const address = '192.0.2.50'
    const before = auditCount(core)
    const forged = 'better-auth.session_token=made-up.value; better-auth.two_factor=made-up.value'
    for (const cookie of [undefined, forged]) {
      const opts = { address, ...(cookie ? { cookie } : {}) }
      expect((await auth.handler(post('/sign-out', {}, opts))).status).toBeLessThan(500)
      expect((await auth.handler(post('/two-factor/enable', { password: PASSWORD }, opts))).status).toBe(401)
      expect((await auth.handler(post('/change-password', { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }, opts))).status).toBe(401)
      expect((await auth.handler(post('/two-factor/verify-totp', { code: '123456' }, opts))).status).toBe(401)
      expect((await auth.handler(post('/two-factor/verify-backup-code', { code: 'abcde-fghij' }, opts))).status).toBe(401)
      expect((await auth.handler(post('/two-factor/verify-totp', { code: '123456', trustDevice: true }, opts))).status).toBe(400)
    }
    expect(auditCount(core)).toBe(before)
  })

  it('writes the entries it can attribute, with the second factor used, and never a code, a password or a cookie', async () => {
    const core = webAppCore()
    await createOwner(core)
    const auth = getAuth(core)!
    const address = '192.0.2.51'
    const first = cookiesOf(await signIn(auth, address))
    const wrongEnable = await auth.handler(post('/two-factor/enable', { password: WRONG_PASSWORD }, { cookie: first, address }))
    expect(wrongEnable.status).toBe(400)
    const enabled = await auth.handler(post('/two-factor/enable', { password: PASSWORD }, { cookie: first, address }))
    const { totpURI: uri, backupCodes } = await enabled.json() as { totpURI: string; backupCodes: string[] }
    expect(listAudit(core, { action: 'owner.totp_start' }).map(e => e.result)).toEqual(['ok', 'refused'])
    expect(listAudit(core, { action: 'owner.totp_enrol' })).toEqual([])

    const enrolCode = totp(uri)
    const enrolled = await auth.handler(post('/two-factor/verify-totp', { code: enrolCode }, { cookie: first, address }))
    expect(enrolled.status).toBe(200)
    const session = jar(first, enrolled)
    expect(listAudit(core, { action: 'owner.totp_enrol' })).toEqual([expect.objectContaining({ result: 'ok', actor: expect.objectContaining({ name: EMAIL }), clientAddress: address })])

    const wrongChange = await auth.handler(post('/change-password', { currentPassword: WRONG_PASSWORD, newPassword: NEW_PASSWORD }, { cookie: session, address }))
    expect(wrongChange.status).toBe(400)
    expect(listAudit(core, { action: 'owner.password_change' })).toEqual([expect.objectContaining({ result: 'refused', actor: expect.objectContaining({ name: EMAIL }) })])

    const byCode = cookiesOf(await signIn(auth, address))
    expect((await auth.handler(post('/two-factor/verify-totp', { code: totp(uri, Date.now() - 10 * 60_000) }, { cookie: byCode, address }))).status).toBe(401)
    const signedInByCode = await auth.handler(post('/two-factor/verify-totp', { code: totp(uri) }, { cookie: byCode, address }))
    expect(signedInByCode.status).toBe(200)
    const byBackup = cookiesOf(await signIn(auth, '192.0.2.52'))
    const signedInByBackup = await auth.handler(post('/two-factor/verify-backup-code', { code: backupCodes[0] }, { cookie: byBackup, address: '192.0.2.52' }))
    expect(signedInByBackup.status).toBe(200)
    expect(listAudit(core, { action: 'owner.totp' }).map(e => [e.result, e.detail])).toEqual([
      ['ok', { method: 'backup_code' }],
      ['ok', { method: 'totp' }],
      ['refused', { method: 'totp' }],
    ])

    const out = await auth.handler(post('/sign-out', {}, { cookie: jar(byBackup, signedInByBackup), address }))
    expect(out.status).toBe(200)
    expect(listAudit(core, { action: 'owner.sign_out' })).toEqual([expect.objectContaining({ result: 'ok', actor: expect.objectContaining({ name: EMAIL }) })])

    const rows = JSON.stringify(core.db.$client.prepare('select * from audit').all())
    const cookieValues = [first, session, byCode, byBackup, jar(byCode, signedInByCode)].flatMap(c => c.split('; ').map(pair => pair.slice(pair.indexOf('=') + 1)))
    for (const secret of [PASSWORD, WRONG_PASSWORD, NEW_PASSWORD, enrolCode, ...backupCodes, ...cookieValues]) expect(rows).not.toContain(secret)
  })
})

describe('the origin check', () => {
  it('refuses a sign-out with the session cookie from a foreign origin, and accepts it from the base URL', async () => {
    const core = webAppCore()
    await createOwner(core)
    const auth = getAuth(core)!
    const cookie = cookiesOf(await signIn(auth, '192.0.2.22'))

    const foreign = await auth.handler(post('/sign-out', {}, { cookie, address: '192.0.2.22', origin: FOREIGN_ORIGIN }))
    expect(foreign.status).toBe(403)
    expect(await foreign.json()).toMatchObject({ code: 'INVALID_ORIGIN' })
    expect(await ownerSession(core, new Headers({ cookie }))).toMatchObject({ email: EMAIL })

    const own = await auth.handler(post('/sign-out', {}, { cookie, address: '192.0.2.22' }))
    expect(own.status).toBe(200)
    expect(await ownerSession(core, new Headers({ cookie }))).toBeNull()
  })

  it('refuses a password change with the session cookie from a foreign origin, and accepts it from the base URL', async () => {
    const core = webAppCore()
    await createOwner(core)
    const auth = getAuth(core)!
    const cookie = cookiesOf(await signIn(auth, '192.0.2.23'))
    const change = { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }

    const foreign = await auth.handler(post('/change-password', change, { cookie, address: '192.0.2.23', origin: FOREIGN_ORIGIN }))
    expect(foreign.status).toBe(403)
    expect((await signIn(auth, '192.0.2.23')).status).toBe(200)
    expect((await signIn(auth, '192.0.2.23', NEW_PASSWORD)).status).toBe(401)

    const own = await auth.handler(post('/change-password', change, { cookie, address: '192.0.2.24' }))
    expect(own.status).toBe(200)
    expect((await signIn(auth, '192.0.2.24', NEW_PASSWORD)).status).toBe(200)
  })

  it('refuses a sign-in with no cookie from a foreign origin, and creates no session', async () => {
    const core = webAppCore()
    await createOwner(core)
    const response = await getAuth(core)!.handler(post('/sign-in/email', { email: EMAIL, password: PASSWORD }, { address: '192.0.2.25', origin: FOREIGN_ORIGIN }))
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ code: 'INVALID_ORIGIN' })
    expect(response.headers.getSetCookie().filter(line => line.includes('session_token='))).toEqual([])
    expect(listAudit(core, { action: 'owner.sign_in' })).toEqual([expect.objectContaining({ result: 'refused', reason: 'invalid_origin' })])
  })
})

// Homeline asks for the TOTP code at every sign-in: a "trust this device" cookie would let the password alone
// sign in for 30 days.
describe('trusted devices', () => {
  it('refuses verify-totp and verify-backup-code with trustDevice, and signs nobody in', async () => {
    const core = webAppCore()
    await createOwner(core)
    const auth = getAuth(core)!
    const address = '192.0.2.26'
    const { uri, backupCodes } = await enrol(core, auth, address)
    const pending = cookiesOf(await signIn(auth, address))

    const byCode = await auth.handler(post('/two-factor/verify-totp', { code: totp(uri), trustDevice: true }, { cookie: pending, address }))
    expect(byCode.status).toBe(400)
    expect(await byCode.json()).toMatchObject({ code: 'TRUST_DEVICE_NOT_ALLOWED' })
    expect(cookieNamesSet(byCode).filter(name => name.includes('trust'))).toEqual([])
    expect(await ownerSession(core, new Headers({ cookie: jar(pending, byCode) }))).toBeNull()

    const byBackup = await auth.handler(post('/two-factor/verify-backup-code', { code: backupCodes[0], trustDevice: true }, { cookie: pending, address }))
    expect(byBackup.status).toBe(400)
    expect(cookieNamesSet(byBackup).filter(name => name.includes('trust'))).toEqual([])
    expect(await ownerSession(core, new Headers({ cookie: jar(pending, byBackup) }))).toBeNull()
    expect(listAudit(core, { action: 'owner.totp', limit: 2 })).toEqual([
      expect.objectContaining({ result: 'refused', reason: 'trust_device_not_allowed', clientAddress: address }),
      expect.objectContaining({ result: 'refused', reason: 'trust_device_not_allowed', clientAddress: address }),
    ])
  })

  it('asks for the code again at the next sign-in from the same browser', async () => {
    const core = webAppCore()
    await createOwner(core)
    const auth = getAuth(core)!
    const address = '192.0.2.27'
    const { uri } = await enrol(core, auth, address)

    const first = await signIn(auth, address)
    let cookies = jar('', first)
    const verified = await auth.handler(post('/two-factor/verify-totp', { code: totp(uri) }, { cookie: cookies, address }))
    expect(verified.status).toBe(200)
    cookies = jar(cookies, verified)
    expect(await ownerSession(core, new Headers({ cookie: cookies }))).toMatchObject({ email: EMAIL })

    const again = await auth.handler(post('/sign-in/email', { email: EMAIL, password: PASSWORD }, { cookie: cookies, address }))
    expect(again.status).toBe(200)
    expect(await again.json()).toMatchObject({ twoFactorRedirect: true })
    for (const response of [first, verified, again]) expect(cookieNamesSet(response).filter(name => name.includes('trust'))).toEqual([])
  })

  it('ignores a genuine trust-device cookie at sign-in', async () => {
    const secret = randomBytes(32).toString('base64')
    const core = webAppCore(secret)
    await createOwner(core)
    const auth = getAuth(core)!
    const address = '192.0.2.28'
    const { uri } = await enrol(core, auth, address)

    // A plain better-auth over the same database and secret, without Homeline's refusal, issues a real cookie.
    const plain = betterAuth({
      baseURL: BASE_URL,
      basePath: '/api/auth',
      secret,
      database: drizzleAdapter(core.db, { provider: 'sqlite', schema }),
      emailAndPassword: { enabled: true },
      plugins: [twoFactor({ issuer: 'Homeline' })],
      rateLimit: { enabled: false },
      telemetry: { enabled: false },
    })
    let cookies = jar('', await plain.handler(post('/sign-in/email', { email: EMAIL, password: PASSWORD }, { address })))
    const trusted = await plain.handler(post('/two-factor/verify-totp', { code: totp(uri), trustDevice: true }, { cookie: cookies, address }))
    expect(trusted.status).toBe(200)
    expect(cookieNamesSet(trusted)).toContain('better-auth.trust_device')
    cookies = jar(cookies, trusted)
    // The cookie works where it was issued: the password alone signs in.
    const plainAgain = await plain.handler(post('/sign-in/email', { email: EMAIL, password: PASSWORD }, { cookie: cookies, address }))
    expect(await plainAgain.json()).not.toHaveProperty('twoFactorRedirect')
    // Each use replaces the cookie with a new one, as a browser would store it.
    cookies = jar(cookies, plainAgain)
    expect(cookies).toMatch(/better-auth\.trust_device=/)

    const homeline = await auth.handler(post('/sign-in/email', { email: EMAIL, password: PASSWORD }, { cookie: cookies, address }))
    expect(homeline.status).toBe(200)
    expect(await homeline.json()).toMatchObject({ twoFactorRedirect: true })
    // A cookie may be expired (Max-Age=0), never set.
    expect(homeline.headers.getSetCookie().filter(line => line.includes('trust') && !/max-age=0\b/i.test(line))).toEqual([])
    expect(await ownerSession(core, new Headers({ cookie: jar(cookies, homeline) }))).toBeNull()

    // The library trims a cookie's name before reading it, so a name written with a space before `=` is the same cookie.
    const spaced = cookies.replace('better-auth.trust_device=', 'better-auth.trust_device =')
    expect(spaced).not.toBe(cookies)
    const spacedTry = await auth.handler(post('/sign-in/email', { email: EMAIL, password: PASSWORD }, { cookie: spaced, address }))
    expect(await spacedTry.json()).toMatchObject({ twoFactorRedirect: true })
  })
})
