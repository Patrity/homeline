import { and, eq, ne } from 'drizzle-orm'
import { drizzleAdapter } from '@better-auth/drizzle-adapter'
import { betterAuth } from 'better-auth'
import { APIError, createAuthMiddleware, getSessionFromCtx, isAPIError } from 'better-auth/api'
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

/** The owner's paths that are recorded in the audit log, and the action each records. */
const AUDITED: Record<string, AuditInput['action']> = {
  '/sign-in/email': 'owner.sign_in',
  '/two-factor/verify-totp': 'owner.totp',
  '/two-factor/verify-backup-code': 'owner.totp',
  '/two-factor/enable': 'owner.totp_enrol',
  '/change-password': 'owner.password_change',
  '/sign-out': 'owner.sign_out',
}

/** The routes that verify a second factor, where the two-factor plugin accepts `trustDevice`. */
const VERIFY_PATHS = new Set(['/two-factor/verify-totp', '/two-factor/verify-backup-code', '/two-factor/verify-otp'])
/** The sign-in routes where the two-factor plugin reads a trust-device cookie. */
const SIGN_IN_PATHS = new Set(['/sign-in/email', '/sign-in/username', '/sign-in/phone-number'])
/** The two-factor plugin's cookie name for a trusted device, before better-auth adds its prefixes. */
const TRUST_DEVICE_COOKIE = 'trust_device'
/** The longest part of a better-auth log message that is printed. */
const MAX_LOG_MESSAGE = 200

type SessionUser = { id: string; email: string }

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
 * The better-auth instance for the owner's web app, over Homeline's database. Sign-up is closed unless
 * `allowSignUp` is set, which only the owner-creation command does; that instance is never served over HTTP.
 */
export function createAuth(core: Core, overrides?: { allowSignUp?: boolean }) {
  const { baseUrl, authSecret } = core.config
  if (baseUrl === null || authSecret === null) throw new Error('The web app is not configured: HOMELINE_BASE_URL and HOMELINE_AUTH_SECRET are both required')

  // Who is signing out has to be read before the session is deleted; keyed by the request, which both hooks see.
  const signingOut = new WeakMap<object, SessionUser>()
  // A verify-totp request made with a session whose owner has not enrolled yet: the one that may complete enrolment.
  const enrolling = new WeakMap<object, SessionUser>()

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
      useSecureCookies: new URL(baseUrl).protocol === 'https:',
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
        // Homeline asks for the second factor at every sign-in, so no device is ever trusted to skip it.
        if (VERIFY_PATHS.has(ctx.path) && (ctx.body as { trustDevice?: unknown } | undefined)?.trustDevice) {
          recordAudit(core, {
            actor: UNKNOWN_OWNER,
            action: 'owner.totp',
            result: 'refused',
            reason: 'trust_device_not_allowed',
            clientAddress: ctx.headers?.get('x-forwarded-for') ?? null,
          })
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
        if (ctx.path === '/two-factor/verify-totp' && ctx.request) {
          const session = await resolvedSession(ctx)
          if (session && session.user.twoFactorEnabled !== true) enrolling.set(ctx.request, { id: session.user.id, email: session.user.email })
          return
        }
        if (ctx.path !== '/sign-out' || !ctx.request) return
        const session = await getSessionFromCtx(ctx).catch(() => null)
        if (session) signingOut.set(ctx.request, { id: session.user.id, email: session.user.email })
      }),
      after: createAuthMiddleware(async (ctx) => {
        const returned = ctx.context.returned
        const refused = isAPIError(returned)
        // Enrolment is complete: the flag went from off to on. A session made earlier with the password alone, in this
        // browser or another, would now pass for a full owner session, so every session but the one this request ends
        // with is deleted.
        const enroller = ctx.request ? enrolling.get(ctx.request) : undefined
        const kept = ctx.context.newSession
        if (enroller && !refused && kept && kept.user.id === enroller.id && (kept.user as { twoFactorEnabled?: boolean }).twoFactorEnabled === true) {
          core.db.delete(schema.session).where(and(eq(schema.session.userId, enroller.id), ne(schema.session.token, kept.session.token))).run()
        }
        const action = AUDITED[ctx.path]
        if (!action) return
        let actor: Actor = UNKNOWN_OWNER
        const user = ctx.context.newSession?.user ?? ctx.context.session?.user
        if (action === 'owner.sign_out') {
          const out = ctx.request ? signingOut.get(ctx.request) : undefined
          if (out) actor = ownerActor(out)
        }
        else if (user) {
          actor = ownerActor(user)
        }
        else if (action === 'owner.sign_in') {
          const attempted = (ctx.body as { email?: unknown } | undefined)?.email
          actor = { kind: 'owner', id: null, name: typeof attempted === 'string' ? attempted.slice(0, MAX_AUDIT_EMAIL) : '' }
        }
        const input: AuditInput = {
          actor,
          action,
          result: refused ? 'refused' : 'ok',
          clientAddress: ctx.headers?.get('x-forwarded-for') ?? null,
        }
        if (refused) input.reason = refusalReason(returned)
        if (action === 'owner.sign_in' && !refused && (ctx.context.newSession?.user as { twoFactorEnabled?: boolean } | undefined)?.twoFactorEnabled) {
          input.detail = { totpRequired: true }
        }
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
