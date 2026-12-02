import { and, eq, ne } from 'drizzle-orm'
import { cimd } from '@better-auth/cimd'
import { fetchClientMetadataResource } from '@better-auth/cimd/node'
import { drizzleAdapter } from '@better-auth/drizzle-adapter'
import { mcp, requireMcpAuth } from '@better-auth/mcp'
import type { ClientMetadataResourceFetch } from '@better-auth/oauth-provider'
import { betterAuth } from 'better-auth'
import { APIError, createAuthMiddleware, isAPIError } from 'better-auth/api'
import { jwt } from 'better-auth/plugins/jwt'
import { twoFactor } from 'better-auth/plugins/two-factor'
import { recordAudit, type Actor, type AuditInput } from '../../core/audit/audit'
import { oauthEnabled, webAppEnabled } from '../../core/config'
import * as schema from '../../core/db/schema'
import type { Core } from '../../core/index'
import { bearerChallenge } from './gate'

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

/** The path of the MCP endpoint, the one resource OAuth access tokens are issued for. */
const MCP_PATH = '/api/mcp'
/** The scopes a client may ask for: the five permissions, and offline_access for a refresh token. */
const OAUTH_SCOPES = ['send', 'react', 'presence', 'read', 'events', 'offline_access']
/** How long an access token lasts: an hour. Revoking the caller stops it at once anyway (Homeline's record is checked on every call). */
const ACCESS_TOKEN_SECONDS = 3600
/** How long a refresh token lasts: 30 days. */
const REFRESH_TOKEN_SECONDS = 30 * 86_400
/** The longest access token verified; anything longer is refused without being parsed. */
const MAX_ACCESS_TOKEN_LENGTH = 4096
/** The characters of a signed token (base64url parts joined by dots, and base64 for good measure); anything else is refused unread. */
const TOKEN_CHARACTERS = /^[\w.~+/=-]+$/
/** The start of the log line for a refused client. */
const REFUSED_CLIENT_LOG = 'OAuth client refused, not in HOMELINE_OAUTH_CLIENTS: '
/** The most characters of a refused client's URL that are logged. */
const MAX_LOGGED_CLIENT_URL = 200
/** How many different refused client URLs are logged in one period; after that none is until the period ends. */
const MAX_LOGGED_REFUSED_CLIENTS = 100
/** How long the refused-client log remembers what it has logged: an hour, after which it starts afresh. */
const REFUSED_CLIENT_LOG_PERIOD_MS = 3_600_000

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
 * The headers of a request handed to better-auth's routes: `replaceForwardedFor`, and no `DPoP` header. Homeline
 * issues plain bearer tokens; with the header present the library would bind the token to the client's key and call
 * it a DPoP token, which /api/mcp does not accept. Without it the library answers as a server that does not support
 * proof-of-possession, which is what Homeline is.
 */
export function libraryHeaders(headers: Headers, clientAddress: string | null): Headers {
  const copy = replaceForwardedFor(headers, clientAddress)
  copy.delete('dpop')
  return copy
}

/**
 * better-auth's log lines, without what it passes after the message (an error object, whose message and properties
 * can quote a query's parameters: a session token, a password hash) and with only the first line of the message.
 */
function logAuth(level: string, message: string): void {
  printAuthLine(level, String(message).split('\n')[0]!.slice(0, MAX_LOG_MESSAGE))
}

/** One line of the auth log, at `level`; `text` must already be a single line that quotes nothing secret. */
function printAuthLine(level: string, text: string): void {
  const line = `[homeline] auth ${level}: ${text}`
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)
}

/**
 * Characters that must not reach a log line from a stranger: C0 and C1 controls and the Unicode line and paragraph
 * separators (they could break the line), and the bidirectional embedding, override and isolate controls (they could
 * make the line read as something other than what was sent).
 */
function isUnsafeInLog(char: string): boolean {
  const code = char.codePointAt(0)!
  return code < 0x20 || (code >= 0x7F && code <= 0x9F) || code === 0x2028 || code === 0x2029
    || (code >= 0x202A && code <= 0x202E) || (code >= 0x2066 && code <= 0x2069)
}

/**
 * Logs a client id that is not on the configured list, so the owner can learn a new client's id and add it: once per
 * different URL, cut to 200 characters with unsafe characters removed (it is whatever a stranger sent). After
 * MAX_LOGGED_REFUSED_CLIENTS different URLs it says so once and logs no more. Every hour it forgets what it has logged
 * and starts again, so junk from a stranger hides a real client's first attempt for an hour at most; the log and the
 * memory it takes stay bounded.
 */
function createRefusedClientLog(): (clientId: string) => void {
  const logged = new Set<string>()
  let full = false
  let periodStart = Date.now()
  return (clientId) => {
    const now = Date.now()
    if (now - periodStart >= REFUSED_CLIENT_LOG_PERIOD_MS || now < periodStart) {
      logged.clear()
      full = false
      periodStart = now
    }
    const shown = [...clientId].filter(char => !isUnsafeInLog(char)).slice(0, MAX_LOGGED_CLIENT_URL).join('')
    if (logged.has(shown) || full) return
    if (logged.size >= MAX_LOGGED_REFUSED_CLIENTS) {
      full = true
      printAuthLine('warn', `${REFUSED_CLIENT_LOG}more than ${MAX_LOGGED_REFUSED_CLIENTS} different clients; no more are logged for up to an hour`)
      return
    }
    logged.add(shown)
    printAuthLine('warn', `${REFUSED_CLIENT_LOG}${shown}`)
  }
}

/**
 * The client id an HTTP Basic header names, decoded as the library decodes it (@better-auth/core
 * oauth2/basic-credentials.mjs:48-62: base64 in one alphabet, split at the first colon, each half form-url-decoded),
 * or null when it is not one the library would decode. Stricter than the library on the encoding, never looser: a
 * header refused here is refused, so the library never sees an id this function did not check.
 */
function basicClientId(authorization: string): string | null {
  const encoded = /^Basic +(.*)$/i.exec(authorization)?.[1]
  if (encoded === undefined || !/^(?:[A-Za-z0-9+/]*|[A-Za-z0-9_-]*)={0,2}$/.test(encoded)) return null
  const decoded = Buffer.from(encoded, 'base64').toString('utf8')
  const separator = decoded.indexOf(':')
  if (separator <= 0 || separator === decoded.length - 1) return null
  return new URLSearchParams(`v=${decoded.slice(0, separator)}`).get('v')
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
 * Every `resource` an authorization request from outside names. The parameter may be repeated (RFC 8707 section 2),
 * and a parsed query keeps only one of its values, so for a GET they are read from the request's own URL as well. A
 * value that is not a string, or is empty, is kept as an empty string: a resource that is not /api/mcp.
 */
function requestedResources(ctx: HookContext, params: Record<string, unknown>, fromBody: boolean): string[] {
  const parsed = params.resource
  const values: unknown[] = parsed === undefined ? [] : Array.isArray(parsed) ? parsed : [parsed]
  if (!fromBody && ctx.request) values.push(...new URL(ctx.request.url).searchParams.getAll('resource'))
  return values.map(value => (typeof value === 'string' ? value : ''))
}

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

/** The library's authorization route, and its consent route, as the hooks see their paths. */
const AUTHORIZE_PATH = '/oauth2/authorize'
const CONSENT_PATH = '/oauth2/consent'
/** The library's token route, as the hooks see its path. */
const TOKEN_PATH = '/oauth2/token'

/**
 * The OAuth plugins, for an instance with OAuth on. `jwt` signs the access tokens; `mcp` is the authorization server
 * (better-auth's oauth-provider) for the one resource, /api/mcp; `cimd` lets a client be known by the URL of its
 * metadata document, and only by a URL on the configured list.
 */
function oauthPlugins(baseUrl: string, clients: readonly string[], fetchClientMetadata: ClientMetadataResourceFetch) {
  const listed = new Set(clients)
  return [
    // A session lookup must never hand out a second credential: no `set-auth-jwt` header on get-session.
    jwt({ disableSettingJwtHeader: true }),
    mcp({
      resource: `${baseUrl}${MCP_PATH}`,
      loginPage: '/oauth/login',
      consentPage: '/oauth/consent',
      scopes: OAUTH_SCOPES,
      grantTypes: ['authorization_code', 'refresh_token'],
      accessTokenExpiresIn: ACCESS_TOKEN_SECONDS,
      refreshTokenExpiresIn: REFRESH_TOKEN_SECONDS,
      // Both are off by default; set here so that no later default can turn registration on.
      allowDynamicClientRegistration: false,
      allowUnauthenticatedClientRegistration: false,
    }),
    cimd({
      // Resolves the name once, refuses any address that is not public, pins it, and never follows a redirect.
      fetchClientMetadataResource: fetchClientMetadata,
      // Asked before any fetch: a URL not on the list is never fetched, so it never becomes a client row either.
      isMetadataDocumentUrlAllowed: url => listed.has(url),
    }),
  ] as const
}

/**
 * The better-auth instance for the owner's web app, over Homeline's database. Sign-up is closed unless
 * `allowSignUp` is set, which only the owner-creation command does; that instance is never served over HTTP.
 * With OAuth on (see oauthEnabled) it is also the authorization server for MCP clients on the configured list;
 * `fetchClientMetadata` replaces the network fetch of their metadata documents, for tests.
 */
export function createAuth(core: Core, overrides?: { allowSignUp?: boolean; fetchClientMetadata?: ClientMetadataResourceFetch }) {
  const { baseUrl, authSecret } = core.config
  if (baseUrl === null || authSecret === null) throw new Error('The web app is not configured: HOMELINE_BASE_URL and HOMELINE_AUTH_SECRET are both required')

  // Whom each audited request is attributed to, read before the endpoint runs (sign-out deletes the session, a verify
  // consumes the challenge); keyed by the request, which both hooks see.
  const attributed = new WeakMap<object, Attribution>()

  const oauth = oauthEnabled(core.config)
  const listedClients = new Set(core.config.oauthClients)
  const mcpResource = `${baseUrl}${MCP_PATH}`
  const logRefusedClient = createRefusedClientLog()

  /**
   * Runs before every pass through the library's authorization route: the request from outside, and each time the
   * library re-enters it after a sign-in, from its consent route or its continue route. Those re-entries carry
   * `authorizeSettings` (oauth-provider authorize-BNRNu0Vn.mjs:7558-7567); a request from outside does not.
   * - A client not on the list is refused here, before the library looks it up: nothing is fetched or stored.
   * - A session whose owner has not enrolled TOTP is refused, so the password alone never authorizes a client.
   * - From outside, every request is made to ask for consent (`prompt=consent`, kept in the signed query the login
   *   page passes on), so the library goes to the consent page whatever consent it has stored and whatever the client
   *   asked; only its own consent route takes `consent` out of the prompt before it issues the code.
   * - A request with `prompt=none` asks for a code without any page; Homeline always shows its consent page, so it is
   *   refused here with `interaction_required`, as an answer rather than a redirect: the library's check that a
   *   redirect URI is the client's own (`resolveTrustedRedirectUri`, authorize-BNRNu0Vn.mjs:8665) is not exported.
   * - From outside, the resource is /api/mcp, the one resource tokens are issued for. A request that names none is
   *   given it, in the query the library signs: the library keeps that query's `resource` with the code
   *   (redirectWithAuthorizationCode, authorize-BNRNu0Vn.mjs:8931-8944) and, when the token request names none,
   *   issues the token for it (checkVerificationValue, authorize-BNRNu0Vn.mjs:2289-2290), and a refresh token keeps it
   *   (authorize-BNRNu0Vn.mjs:1917). Without it the token would have no audience and never work at /api/mcp. A request
   *   that names any other resource, alone or beside /api/mcp, is refused with `invalid_target`, as an answer for the
   *   same reason as above. The library would accept its own userinfo address as a resource (resolveResourcePolicy,
   *   authorize-BNRNu0Vn.mjs:692-696 and 810), and a token for it would not work here either.
   */
  async function guardAuthorization(ctx: HookContext) {
    const fromOutside = (ctx as { authorizeSettings?: unknown }).authorizeSettings === undefined
    // From outside, a POST carries the parameters in its form body (authorize-BNRNu0Vn.mjs:8517-8519).
    const fromBody = fromOutside && (ctx.request?.method ?? ctx.method) === 'POST'
    const params = ((fromBody ? ctx.body : ctx.query) ?? {}) as Record<string, unknown>
    const clientId = params.client_id
    if (typeof clientId !== 'string' || !listedClients.has(clientId)) {
      if (typeof clientId === 'string') logRefusedClient(clientId)
      throw new APIError('BAD_REQUEST', { error: 'invalid_client', error_description: 'This client is not one this server accepts.' })
    }
    const found = ctx.context.session ?? await resolvedSession(ctx)
    if (found && (found.user as { twoFactorEnabled?: boolean | null }).twoFactorEnabled !== true) {
      throw new APIError('FORBIDDEN', { code: 'TOTP_REQUIRED', error: 'access_denied', message: 'Set up the authenticator code in the web app before connecting a client.' })
    }
    const prompt = params.prompt
    // Split as the library splits it (its prompt schema, authorize-BNRNu0Vn.mjs:480-481): on spaces, each part trimmed.
    const tokens = typeof prompt === 'string' ? prompt.split(' ').map(token => token.trim()).filter(Boolean) : []
    if (tokens.includes('none')) {
      throw new APIError('BAD_REQUEST', { error: 'interaction_required', error_description: 'This server shows its consent page for every authorization.' })
    }
    if (!fromOutside) return
    const resources = requestedResources(ctx, params, fromBody)
    if (resources.some(resource => resource !== mcpResource)) {
      throw new APIError('BAD_REQUEST', { error: 'invalid_target', error_description: 'This server issues tokens only for its MCP endpoint.' })
    }
    // A consent is removed as soon as its code is issued (see the after hook); one left by a failure in between is
    // removed here, but only for a request that carries the owner's session (with TOTP: any other was refused above). A
    // request without one changes no row: anyone may send it. A leftover consent cannot skip the consent page anyway,
    // as every request from outside carries prompt=consent and prompt=none is refused.
    if (found) await ctx.context.adapter.deleteMany({ model: 'oauthConsent', where: [{ field: 'clientId', value: clientId }] })
    const changed: Record<string, unknown> = { ...params }
    if (resources.length === 0) changed.resource = mcpResource
    // Anything but one string is left for the library to refuse.
    if (prompt === undefined || typeof prompt === 'string') {
      if (!tokens.includes('consent')) tokens.push('consent')
      changed.prompt = tokens.join(' ')
    }
    return { context: fromBody ? { body: changed } : { query: changed } }
  }

  /** Refuses a token request for a client not on the list (see guardTokenRequest). */
  function refuseClient(viaHeader: boolean): never {
    throw new APIError(
      'UNAUTHORIZED',
      { error: 'invalid_client', error_description: 'This client is not one this server accepts.' },
      // RFC 6749 section 5.2: a client that authenticated through the Authorization header gets a challenge.
      viaHeader ? { 'WWW-Authenticate': 'Basic realm="oauth"' } : undefined,
    )
  }

  /**
   * Runs before the token endpoint. The library resolves the client named by the request (validateClientCredentials,
   * resource-challenge-C6hgNsuG.mjs:802-803, called by each grant at authorize-BNRNu0Vn.mjs:2330 and 2484), and for an
   * unknown https id its metadata-document resolver takes a permit from a shared fetch budget (cimd index.mjs:798-813,
   * taken at 864) before it asks whether the URL is allowed (index.mjs:366-367). So every client id the library could
   * read from the request is checked against the list here first, wherever it would read it
   * (normalizeClientAuthenticationParameters and extractClientCredentials, resource-challenge-C6hgNsuG.mjs:688-722 and
   * 848-912): `client_id` in the parsed body and in the raw form, and the id of an HTTP Basic header. A client
   * assertion names its client in its own claims (verifyClientAssertion, authorize-BNRNu0Vn.mjs:5058-5067); Homeline's
   * clients are public and never send one, so any request carrying one is refused unread, as is any other kind of
   * Authorization header. A request that names no client is left to the library, which refuses it before any lookup.
   */
  async function guardTokenRequest(ctx: HookContext) {
    const body = (ctx.body ?? {}) as Record<string, unknown>
    const named: string[] = []
    let assertion = false
    const present = (value: unknown) => value !== undefined && value !== null && value !== ''
    if (present(body.client_id)) {
      if (typeof body.client_id !== 'string') refuseClient(false)
      named.push(body.client_id)
    }
    if (present(body.client_assertion) || present(body.client_assertion_type)) assertion = true
    const request = ctx.request
    if (request && (request.headers.get('content-type')?.toLowerCase() ?? '').includes('application/x-www-form-urlencoded')) {
      const form = new URLSearchParams(await request.clone().text())
      named.push(...form.getAll('client_id').filter(value => value.length > 0))
      if ([...form.getAll('client_assertion'), ...form.getAll('client_assertion_type')].some(value => value.length > 0)) assertion = true
    }
    const authorization = request?.headers.get('authorization')
    if (authorization) {
      const fromHeader = basicClientId(authorization)
      if (fromHeader === null) refuseClient(true)
      named.push(fromHeader)
    }
    if (assertion) refuseClient(Boolean(authorization))
    const unlisted = named.filter(clientId => !listedClients.has(clientId))
    if (unlisted.length === 0) return
    for (const clientId of new Set(unlisted)) logRefusedClient(clientId)
    refuseClient(Boolean(authorization))
  }

  const twoFactorPlugin = twoFactor({ issuer: 'Homeline' })
  // Typed as the full list either way, so the instance's type (its user fields, its api) does not depend on the
  // setting; with OAuth off the OAuth plugins are simply not there, and nor are their endpoints.
  const plugins = (oauth
    ? [twoFactorPlugin, ...oauthPlugins(baseUrl, core.config.oauthClients, overrides?.fetchClientMetadata ?? fetchClientMetadataResource)]
    : [twoFactorPlugin]) as [typeof twoFactorPlugin, ...ReturnType<typeof oauthPlugins>]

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
    plugins,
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
        if (oauth && ctx.path === AUTHORIZE_PATH) return await guardAuthorization(ctx)
        if (oauth && ctx.path === TOKEN_PATH) return await guardTokenRequest(ctx)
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
        // The consent route has issued its code (or refused): the consent it stored must not let a later authorization
        // skip the consent page, so it is removed. The body's signed query was checked by the library before it ran.
        if (oauth && ctx.path === CONSENT_PATH) {
          const clientId = new URLSearchParams(String((ctx.body as { oauth_query?: unknown } | undefined)?.oauth_query ?? '')).get('client_id')
          if (clientId) await ctx.context.adapter.deleteMany({ model: 'oauthConsent', where: [{ field: 'clientId', value: clientId }] })
          return
        }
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

/** The resource OAuth access tokens are issued for, `<base URL>/api/mcp`, or null when OAuth is off. */
export function oauthResource(core: Core): string | null {
  return oauthEnabled(core.config) ? `${core.config.baseUrl}${MCP_PATH}` : null
}

/**
 * The URL of the resource's metadata document, `<base URL>/.well-known/oauth-protected-resource/api/mcp` (RFC 9728
 * section 3.1, where the mcp plugin serves it), or null when OAuth is off. A 401 on /api/mcp names it.
 */
export function oauthResourceMetadata(core: Core): string | null {
  return oauthEnabled(core.config) ? `${core.config.baseUrl}/.well-known/oauth-protected-resource${MCP_PATH}` : null
}

/** The WWW-Authenticate value of a 401 on /api/mcp, as the gate sends it: it names the resource's metadata when OAuth is on. */
export function mcpChallenge(core: Core): string {
  return bearerChallenge(oauthResourceMetadata(core))
}

/** What a valid access token grants: the client it was issued to, its scopes, and its `iat` in seconds (null without one). */
export interface VerifiedToken { ok: true; clientId: string; scopes: string[]; issuedAt: number | null }
/**
 * Why a token was not accepted: `invalid`, it did not verify (bad signature, another issuer or audience, expired,
 * malformed, no client, or OAuth is off); `unavailable`, the server could not check it at all (its own key set could
 * not be read). Only the first is a failed credential.
 */
export type TokenNotVerified = { ok: false; reason: 'invalid' | 'unavailable' }

/**
 * Verifies an access token with the library's own verification: the signature against this instance's keys (read
 * in-process, never over the network), the issuer, the audience (the MCP resource, and nothing else), the expiry and
 * the `azp` claim. The library answers a token that fails any of these with a challenge (@better-auth/core
 * oauth2/verify.mjs:274-290, `invalidTokenError`; @better-auth/mcp index.mjs:80-87); a failure of the key set itself
 * (jose's JWKS infrastructure errors, or the key read failing) is thrown instead (verify.mjs:287 and 289; mcp
 * index.mjs:27-28), which is `unavailable` here. It does not throw. Whether the client's Homeline caller still allows
 * the call is for the caller to check.
 */
export async function verifyAccessToken(core: Core, token: string): Promise<VerifiedToken | TokenNotVerified> {
  const invalid: TokenNotVerified = { ok: false, reason: 'invalid' }
  const resource = oauthResource(core)
  const auth = getAuth(core)
  if (resource === null || auth === null || token.length > MAX_ACCESS_TOKEN_LENGTH || !TOKEN_CHARACTERS.test(token)) return invalid
  const verified: { claims?: { azp?: unknown; scope?: unknown; aud?: unknown; iat?: unknown } } = {}
  try {
    const verify = requireMcpAuth(auth, async (_request, claims) => {
      verified.claims = claims as { azp?: unknown; scope?: unknown; aud?: unknown; iat?: unknown }
      return new Response(null, { status: 204 })
    }, { resource })
    const answer = await verify(new Request(resource, { method: 'POST', headers: { authorization: `Bearer ${token}` } }))
    if (answer.status !== 204) return invalid
  }
  catch (error) {
    // Not a bad token (those are answered with a challenge) but a failure to verify at all; named, never quoted.
    printAuthLine('error', `access token verification failed: ${error instanceof Error ? error.name : 'unknown error'}`)
    return { ok: false, reason: 'unavailable' }
  }
  const { azp, scope, aud, iat } = verified.claims ?? {}
  if (typeof azp !== 'string' || azp === '') return invalid
  // The library accepts a token whose audience includes the resource among others; a token for the resource must be
  // for it alone, or whatever else it names could replay it here.
  if (!(aud === resource || (Array.isArray(aud) && aud.length === 1 && aud[0] === resource))) return invalid
  return {
    ok: true,
    clientId: azp,
    scopes: typeof scope === 'string' ? scope.split(' ').filter(Boolean) : [],
    // When the token was issued, in seconds: a token from before its connection was last ended is refused.
    issuedAt: typeof iat === 'number' && Number.isFinite(iat) ? iat : null,
  }
}

/** The start of the library's message when a signing key cannot be decrypted (better-auth plugins/jwt/sign.mjs:66-70). */
const UNDECRYPTABLE_KEY_MESSAGE = 'Failed to decrypt private key.'

/**
 * Whether an error is the library's failure to decrypt its signing key: the key set was made under another
 * HOMELINE_AUTH_SECRET. It is thrown on every signing, so every new token fails (a code exchange, a refresh) while
 * tokens already issued keep verifying with the public keys, which are stored in the clear. Recognised by the
 * library's own error class name and fixed message, which quote nothing from a request.
 */
export function signingKeyUnreadable(error: unknown): boolean {
  return error instanceof Error && error.name === 'BetterAuthError' && error.message.startsWith(UNDECRYPTABLE_KEY_MESSAGE)
}

/** The one line logged for signingKeyUnreadable, telling the operator what to do. */
export const SIGNING_KEY_UNREADABLE_LOG = '[homeline] auth error: the OAuth signing keys were made with another HOMELINE_AUTH_SECRET and cannot be read, so no new access token can be issued. Run "pnpm owner reset" (or "node bin/homeline-owner.mjs reset"), then create: it ends every application connection and removes the keys, and the applications connect again.'

/** The variable the test seam below reads. */
export const TEST_CLIENT_METADATA_VARIABLE = 'HOMELINE_TEST_CLIENT_METADATA'

/**
 * A test seam for the server tests, which run the built server and so cannot hand it a fetch function: with the fake
 * backend only, HOMELINE_TEST_CLIENT_METADATA may hold a JSON array of client metadata documents, and a document is
 * then served from it, by its `client_id`, in place of fetching it over the network. Anything else asked for fails as
 * an unreachable address would, so the server still never reaches the network for a document.
 *
 * It cannot change a real deployment: with the BlueBubbles backend the variable is never read, and a server with the
 * fake backend sends no message to anyone. Only the operator sets the environment, and a document served this way
 * still passes the client list and the library's own validation like a fetched one. Undefined when it does not apply.
 */
export function testClientMetadataFetch(core: Core, env: Record<string, string | undefined> = process.env): ClientMetadataResourceFetch | undefined {
  if (core.config.backend !== 'fake') return undefined
  const raw = env[TEST_CLIENT_METADATA_VARIABLE]
  if (raw === undefined || raw === '') return undefined
  const parsed: unknown = JSON.parse(raw)
  if (!Array.isArray(parsed)) throw new Error(`${TEST_CLIENT_METADATA_VARIABLE} must be a JSON array of client metadata documents`)
  const documents = new Map<string, unknown>()
  for (const document of parsed) {
    const id = (document as { client_id?: unknown } | null)?.client_id
    if (typeof id !== 'string') throw new Error(`each document in ${TEST_CLIENT_METADATA_VARIABLE} needs a client_id`)
    documents.set(id, document)
  }
  return async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const document = documents.get(url)
    if (document === undefined) throw new TypeError('fetch failed')
    return new Response(JSON.stringify(document), { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'max-age=300' } })
  }
}

/** The one auth instance for this core (so, for the process), or null when the web app is not configured. */
export function getAuth(core: Core): Auth | null {
  if (!webAppEnabled(core.config)) return null
  let auth = instances.get(core)
  if (!auth) {
    const fetchClientMetadata = testClientMetadataFetch(core)
    auth = createAuth(core, fetchClientMetadata ? { fetchClientMetadata } : {})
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
