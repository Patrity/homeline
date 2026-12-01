import { drizzleAdapter } from '@better-auth/drizzle-adapter'
import { betterAuth } from 'better-auth'
import { createAuthMiddleware, getSessionFromCtx, isAPIError } from 'better-auth/api'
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
 * The better-auth instance for the owner's web app, over Homeline's database. Sign-up is closed unless
 * `allowSignUp` is set, which only the owner-creation command does; that instance is never served over HTTP.
 */
export function createAuth(core: Core, overrides?: { allowSignUp?: boolean }) {
  const { baseUrl, authSecret } = core.config
  if (baseUrl === null || authSecret === null) throw new Error('The web app is not configured: HOMELINE_BASE_URL and HOMELINE_AUTH_SECRET are both required')

  // Who is signing out has to be read before the session is deleted; keyed by the request, which both hooks see.
  const signingOut = new WeakMap<object, SessionUser>()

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
    },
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
        if (ctx.path !== '/sign-out' || !ctx.request) return
        const session = await getSessionFromCtx(ctx).catch(() => null)
        if (session) signingOut.set(ctx.request, { id: session.user.id, email: session.user.email })
      }),
      after: createAuthMiddleware(async (ctx) => {
        const action = AUDITED[ctx.path]
        if (!action) return
        const returned = ctx.context.returned
        const refused = isAPIError(returned)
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

/** The signed-in owner for a request's headers, or null when there is no valid session or the web app is off. */
export async function ownerSession(core: Core, headers: Headers): Promise<{ userId: string; email: string; totpEnabled: boolean } | null> {
  const auth = getAuth(core)
  if (!auth) return null
  const session = await auth.api.getSession({ headers })
  if (!session) return null
  return { userId: session.user.id, email: session.user.email, totpEnabled: session.user.twoFactorEnabled === true }
}
