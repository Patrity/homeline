import { and, eq, ne } from 'drizzle-orm'
import { drizzleAdapter } from '@better-auth/drizzle-adapter'
import { betterAuth } from 'better-auth'
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api'
import { twoFactor } from 'better-auth/plugins/two-factor'
import { recordAudit, type Actor, type AuditInput } from '../../core/audit/audit'
import { webAppEnabled } from '../../core/config'
import * as schema from '../../core/db/schema'
import type { Core } from '../../core/index'

/** Sign-in, second-factor and password-change attempts allowed per address in RATE_WINDOW_SECONDS. */
const ATTEMPTS_PER_WINDOW = 5
const RATE_WINDOW_SECONDS = 60
/** The longest attempted email kept in the audit log for a failed sign-in. */
const MAX_AUDIT_EMAIL = 200

/**
 * The owner's paths that are recorded in the audit log, and the action each records. Only a sign-in is recorded for
 * anyone; the others only when the request carried a session that resolved or, for a code, the challenge the password
 * step set (see `attributionOf`). An enrolling verify records `owner.totp_enrol` instead of `owner.totp`.
 */
const AUDITED: Record<string, AuditInput['action']> = {
  '/sign-in/email': 'owner.sign_in',
  '/two-factor/verify-totp': 'owner.totp',
  '/two-factor/verify-backup-code': 'owner.totp',
  '/two-factor/enable': 'owner.totp_start',
  '/change-password': 'owner.password_change',
  '/sign-out': 'owner.sign_out',
}

/** The second factor each verify route takes, as the audit log names it. */
const VERIFY_METHOD: Record<string, string> = {
  '/two-factor/verify-totp': 'totp',
  '/two-factor/verify-backup-code': 'backup_code',
  '/two-factor/verify-otp': 'otp',
}

/** The sign-in routes where the two-factor plugin reads a trust-device cookie. */
const SIGN_IN_PATHS = new Set(['/sign-in/email', '/sign-in/username', '/sign-in/phone-number'])
/** The two-factor plugin's cookie name for a trusted device, before better-auth adds its prefixes. */
const TRUST_DEVICE_COOKIE = 'trust_device'
/** The two-factor plugin's cookie for the challenge the password step sets, before better-auth adds its prefixes. */
const TWO_FACTOR_COOKIE = 'two_factor'
/** The start of every cookie name when the base URL is https; the library adds `.<cookie>` (`__Host-homeline.session_token`). */
const HOST_COOKIE_PREFIX = '__Host-homeline'
/** The longest part of a better-auth log message that is printed. */
const MAX_LOG_MESSAGE = 200

type SessionUser = { id: string; email: string }

/**
 * Whom a request to an audited route other than sign-in can be attributed to: the owner of the session it carried, or,
 * for a code, the challenge it carried (whose owner is not named). `enrolling` is set for a verify-totp request whose
 * session's owner has not enrolled yet, the one that may complete enrolment.
 */
type Attribution = { user: SessionUser; enrolling: boolean } | { user: null; enrolling: false }

/** Whoever made a request that has no session: the one owner, unnamed. */
const UNKNOWN_OWNER: Actor = { kind: 'owner', id: null, name: 'owner' }

function ownerActor(user: SessionUser): Actor {
  return { kind: 'owner', id: user.id, name: user.email }
}

/**
 * A copy of `headers` whose X-Forwarded-For holds only `clientAddress`, the address Homeline derived from its
 * trusted-proxy list, or holds nothing when that is null. better-auth reads the client address for its rate limit
 * from this header, so whatever a client sent in it must never reach better-auth.
 */
export function replaceForwardedFor(headers: Headers, clientAddress: string | null): Headers {
  const copy = new Headers(headers)
  copy.delete('x-forwarded-for')
  if (clientAddress !== null) copy.set('x-forwarded-for', clientAddress)
  return copy
}

/**
 * better-auth's log lines, without what it passes after the message (an error object, whose message and properties
 * can quote a query's parameters: a session token, a password hash) and with only the first line of the message.
 */
function logAuth(level: string, message: string): void {
  const line = `[homeline] auth ${level}: ${String(message).split('\n')[0]!.slice(0, MAX_LOG_MESSAGE)}`
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)
}

/** A Cookie header without the cookie named `name`, or null when the header has no such cookie. */
function withoutCookie(cookie: string, name: string): string | null {
  const pairs = cookie.split(';').map(pair => pair.trim()).filter(pair => pair !== '')
  // The name is trimmed, as the library trims it when it reads the header.
  const kept = pairs.filter(pair => pair.split('=')[0]!.trim() !== name)
  return kept.length === pairs.length ? null : kept.join('; ')
}

type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0]

/**
 * The session the request's session cookie resolves to, or null. Read-only: unlike the library's own lookup it does
 * not refresh the session, set a cookie or remember the session on the request's context.
 */
async function resolvedSession(ctx: HookContext) {
  const token = await ctx.getSignedCookie(ctx.context.authCookies.sessionToken.name, ctx.context.secret)
  if (!token) return null
  const found = await ctx.context.internalAdapter.findSession(token)
  if (!found || found.session.expiresAt.getTime() <= Date.now()) return null
  return found
}

/**
 * True when the request carries a two-factor challenge that is still open: the signed cookie the password step sets,
 * naming a verification row that has not expired. Read-only, like the plugin's own check before it consumes the row
 * (better-auth plugins/two-factor/verify-two-factor.mjs:18-24).
 */
async function hasOpenChallenge(ctx: HookContext): Promise<boolean> {
  const signed = await ctx.getSignedCookie(ctx.context.createAuthCookie(TWO_FACTOR_COOKIE).name, ctx.context.secret)
  if (!signed) return false
  const row = await ctx.context.internalAdapter.findVerificationValue(signed)
  return row !== null && row !== undefined && new Date(row.expiresAt).getTime() > Date.now()
}

/** Whom an audited request other than sign-in is attributed to, or null when it carried neither a session nor, for a code, a challenge. */
async function attributionOf(ctx: HookContext): Promise<Attribution | null> {
  const session = await resolvedSession(ctx)
  if (session) {
    const user = { id: session.user.id, email: session.user.email }
    return { user, enrolling: ctx.path === '/two-factor/verify-totp' && session.user.twoFactorEnabled !== true }
  }
  if (ctx.path in VERIFY_METHOD && await hasOpenChallenge(ctx)) return { user: null, enrolling: false }
  return null
}

/**
 * The better-auth instance for the owner's web app, over Homeline's database. Sign-up is closed unless
 * `allowSignUp` is set, which only the owner-creation command does; that instance is never served over HTTP.
 */
export function createAuth(core: Core, overrides?: { allowSignUp?: boolean }) {
  const { baseUrl, authSecret } = core.config
  if (baseUrl === null || authSecret === null) throw new Error('The web app is not configured: HOMELINE_BASE_URL and HOMELINE_AUTH_SECRET are both required')

  // Whom each audited request is attributed to, read before the endpoint runs (sign-out deletes the session, a verify
  // consumes the challenge); keyed by the request, which both hooks see.
  const attributed = new WeakMap<object, Attribution>()

  const attemptLimit = { window: RATE_WINDOW_SECONDS, max: ATTEMPTS_PER_WINDOW }

  return betterAuth({
    appName: 'Homeline',
    baseURL: baseUrl,
    basePath: '/api/auth',
    secret: authSecret,
    database: drizzleAdapter(core.db, { provider: 'sqlite', schema }),
    emailAndPassword: {
      enabled: true,
      disableSignUp: !overrides?.allowSignUp,
      minPasswordLength: 12,
      maxPasswordLength: 128,
    },
    plugins: [twoFactor({ issuer: 'Homeline' })],
    advanced: {
      // Every cookie the library sets is named by `cookiePrefix` (better-auth cookies/index.mjs, createCookieGetter). On
      // https the prefix is `__Host-`, which a browser accepts only with Secure, Path=/ and no Domain, so a sibling
      // subdomain cannot set a cookie under one of these names. The library's own `__Secure-` prefix is turned off, as
      // it would come first and hide `__Host-`. On http the names stay `better-auth.<name>`.
      ...(new URL(baseUrl).protocol === 'https:'
        ? { useSecureCookies: false, cookiePrefix: HOST_COOKIE_PREFIX, defaultCookieAttributes: { secure: true } }
        : { useSecureCookies: false }),
      // The only header read for the client address; the route handler replaces it (see replaceForwardedFor).
      ipAddress: { ipAddressHeaders: ['x-forwarded-for'] },
      // On in every environment: better-auth turns the origin check off by default when NODE_ENV is "test".
      disableOriginCheck: false,
      disableCSRFCheck: false,
    },
    // An unexpected error is thrown to the route handler, which logs only its name and code; better-auth would
    // otherwise log the whole error, and a failed query's error can quote its parameters.
    onAPIError: { throw: true },
    logger: { log: logAuth },
    rateLimit: {
      enabled: true,
      storage: 'memory',
      window: 60,
      max: 120,
      customRules: {
        '/sign-in/email': attemptLimit,
        '/two-factor/verify-totp': attemptLimit,
        '/two-factor/verify-backup-code': attemptLimit,
        '/change-password': attemptLimit,
      },
    },
    telemetry: { enabled: false },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.request && ctx.path in AUDITED && ctx.path !== '/sign-in/email') {
          const attribution = await attributionOf(ctx)
          if (attribution) attributed.set(ctx.request, attribution)
        }
        // Homeline asks for the second factor at every sign-in, so no device is ever trusted to skip it.
        if (ctx.path in VERIFY_METHOD && (ctx.body as { trustDevice?: unknown } | undefined)?.trustDevice) {
          const attribution = ctx.request ? attributed.get(ctx.request) : undefined
          if (attribution) {
            recordAudit(core, {
              actor: attribution.user ? ownerActor(attribution.user) : UNKNOWN_OWNER,
              action: 'owner.totp',
              result: 'refused',
              reason: 'trust_device_not_allowed',
              clientAddress: ctx.headers?.get('x-forwarded-for') ?? null,
              detail: { method: VERIFY_METHOD[ctx.path] },
            })
          }
          throw new APIError('BAD_REQUEST', { code: 'TRUST_DEVICE_NOT_ALLOWED', message: 'Homeline does not trust devices: the code is asked for at every sign-in.' })
        }
        // A trust-device cookie, from anywhere, must not let the password alone sign in: drop it before the plugin reads it.
        if (SIGN_IN_PATHS.has(ctx.path) && ctx.headers) {
          const kept = withoutCookie(ctx.headers.get('cookie') ?? '', ctx.context.createAuthCookie(TRUST_DEVICE_COOKIE).name)
          if (kept === null) return
          const headers = new Headers(ctx.headers)
          headers.set('cookie', kept)
          return { context: { headers } }
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        let action = AUDITED[ctx.path]
        if (!action) return
        const returned = ctx.context.returned
        const refused = isAPIError(returned)
        const newUser = ctx.context.newSession?.user as (SessionUser & { twoFactorEnabled?: boolean | null }) | undefined
        const clientAddress = ctx.headers?.get('x-forwarded-for') ?? null

        if (action === 'owner.sign_in') {
          const attempted = (ctx.body as { email?: unknown } | undefined)?.email
          const input: AuditInput = {
            actor: newUser ? ownerActor(newUser) : { kind: 'owner', id: null, name: typeof attempted === 'string' ? attempted.slice(0, MAX_AUDIT_EMAIL) : '' },
            action,
            result: refused ? 'refused' : 'ok',
            clientAddress,
          }
          if (refused) input.reason = refusalReason(returned)
          if (!refused && newUser?.twoFactorEnabled) input.detail = { totpRequired: true }
          recordAudit(core, input)
          return
        }

        const attribution = ctx.request ? attributed.get(ctx.request) : undefined
        if (!attribution) return
        if (attribution.enrolling) {
          action = 'owner.totp_enrol'
          // Enrolment is complete: the flag went from off to on. A session made earlier with the password alone, in
          // this browser or another, would now pass for a full owner session, so every session of the owner but the
          // one this request ends with is deleted.
          const kept = ctx.context.newSession
          if (!refused && kept && kept.user.id === attribution.user.id && newUser?.twoFactorEnabled === true) {
            core.db.delete(schema.session).where(and(eq(schema.session.userId, attribution.user.id), ne(schema.session.token, kept.session.token))).run()
          }
        }
        const user = newUser ?? attribution.user
        const input: AuditInput = {
          actor: user ? ownerActor(user) : UNKNOWN_OWNER,
          action,
          result: refused ? 'refused' : 'ok',
          clientAddress,
        }
        if (refused) input.reason = refusalReason(returned)
        if (ctx.path in VERIFY_METHOD) input.detail = { method: VERIFY_METHOD[ctx.path] }
        recordAudit(core, input)
      }),
    },
  })
}

/** The error's code, in lower case: better-auth's codes are fixed names and never quote the request. */
function refusalReason(error: { body?: { code?: unknown }; statusCode: number }): string {
  const code = error.body?.code
  return typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code) ? code.toLowerCase() : `status_${error.statusCode}`
}

export type Auth = ReturnType<typeof createAuth>

const instances = new WeakMap<Core, Auth>()

/** The one auth instance for this core (so, for the process), or null when the web app is not configured. */
export function getAuth(core: Core): Auth | null {
  if (!webAppEnabled(core.config)) return null
  let auth = instances.get(core)
  if (!auth) {
    auth = createAuth(core)
    instances.set(core, auth)
  }
  return auth
}

/**
 * The signed-in owner for a request's headers, or null when there is no valid session or the web app is off. The
 * lookup does not extend the session: the gate does not pass on the library's renewed cookie, so a refresh here would
 * keep the session alive in the database after the browser's cookie had run out.
 */
export async function ownerSession(core: Core, headers: Headers): Promise<{ userId: string; email: string; totpEnabled: boolean } | null> {
  const auth = getAuth(core)
  if (!auth) return null
  const session = await auth.api.getSession({ headers, query: { disableRefresh: true } })
  if (!session) return null
  return { userId: session.user.id, email: session.user.email, totpEnabled: session.user.twoFactorEnabled === true }
}
