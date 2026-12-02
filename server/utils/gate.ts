import { KEY_PREFIX } from '../../core/callers/keys'
import type { Caller } from '../../core/types'
import type { FailureLimiter } from './failures'
import type { RequestLimiter } from './requests'
import { errorBody } from './respond'

/** The largest request body, in bytes. A send is a recipient and a text; the text of a refused send is kept in the audit log, so the cap is small. */
export const MAX_BODY_BYTES = 262_144

/**
 * `url` is the raw request target. `routerPath` is the path the router will match (h3's `event.path`, which is
 * percent-decoded); anything from a `?` on is ignored.
 */
export interface GateRequest { method: string; url: string; routerPath: string; headers: Headers; client: string | null }
/** The signed-in owner, as the session cookie resolves. */
export interface OwnerSession { userId: string; email: string; totpEnabled: boolean }
/** What the gate needs to know about the web app when it is on. */
export interface WebApp {
  /** The origin of HOMELINE_BASE_URL: a cookie-authenticated write must come from it. */
  origin: string
  /** The name of the cookie the auth instance reads the session from. */
  sessionCookie: string
}
/** What the gate needs to know about OAuth for MCP clients when it is on. */
export interface OAuthGate {
  /** The URL of the protected-resource metadata for /api/mcp, named in the challenge of a 401 there. */
  resourceMetadata: string
}

export type GateOutcome =
  /** `bearer`: on /api/mcp with OAuth on, a bearer that is not a key, for the route to verify as an access token. */
  | { action: 'pass'; caller?: Caller; owner?: OwnerSession; bearer?: string }
  | { action: 'reject'; status: number; code: string; message: string; headers?: Record<string, string> }
  /** An owner route has passed every check that needs no session: look the session up and run the gate again with it. */
  | { action: 'session' }

/** The sign-in routes of better-auth that anyone may reach while the web app is on. Every other path under /api/auth is refused. */
export const AUTH_ROUTES: ReadonlyArray<{ method: 'GET' | 'POST'; path: string }> = [
  { method: 'POST', path: '/api/auth/sign-in/email' },
  { method: 'POST', path: '/api/auth/sign-out' },
  { method: 'GET', path: '/api/auth/get-session' },
  { method: 'POST', path: '/api/auth/two-factor/enable' },
  { method: 'POST', path: '/api/auth/two-factor/verify-totp' },
  { method: 'POST', path: '/api/auth/two-factor/verify-backup-code' },
  { method: 'POST', path: '/api/auth/change-password' },
]

/** The owner's routes, by method and shape. A segment starting with `:` stands for exactly one path segment. */
export const OWNER_ROUTES: ReadonlyArray<{ method: 'GET' | 'POST' | 'PATCH'; path: string }> = [
  { method: 'GET', path: '/api/owner/me' },
  { method: 'GET', path: '/api/owner/callers' },
  { method: 'POST', path: '/api/owner/callers' },
  { method: 'PATCH', path: '/api/owner/callers/:id' },
  { method: 'POST', path: '/api/owner/callers/:id/revoke' },
  { method: 'GET', path: '/api/owner/audit' },
  { method: 'GET', path: '/api/owner/status' },
  { method: 'POST', path: '/api/owner/passthrough' },
  // The consent page of an OAuth authorization, and disconnecting a client.
  { method: 'POST', path: '/api/owner/oauth/describe' },
  { method: 'POST', path: '/api/owner/oauth/consent' },
  { method: 'POST', path: '/api/owner/callers/:id/disconnect' },
]

/**
 * The OAuth plugins' routes that anyone may reach while OAuth is on, and only then: the authorization request (a
 * browser navigation), the token exchange (a form-encoded POST) and the signing keys. Every other route of the plugins
 * is refused like any unlisted /api/auth path: dynamic registration, the library's own consent and continue routes,
 * revocation, introspection, userinfo, end-session, the client and consent management routes and the jwt plugin's
 * session token.
 */
export const OAUTH_ROUTES: ReadonlyArray<{ method: 'GET' | 'POST'; path: string }> = [
  { method: 'GET', path: '/api/auth/oauth2/authorize' },
  { method: 'POST', path: '/api/auth/oauth2/token' },
  { method: 'GET', path: '/api/auth/jwks' },
]
/** The token route, the one route whose body is form-encoded. */
const TOKEN_ROUTE = '/api/auth/oauth2/token'
const FORM_TYPE = 'application/x-www-form-urlencoded'
const MCP_PATH = '/api/mcp'

/** The one owner route open before TOTP is enabled, so the pages can tell the owner to enrol. */
const BEFORE_TOTP = { method: 'GET', path: '/api/owner/me' }

/** Query parameter names that look like a credential, compared in lower case. */
const CREDENTIAL_PARAMS = new Set(['key', 'api_key', 'apikey', 'token', 'access_token', 'password', 'authorization'])
const MESSAGE_PATH = /^\/api\/v1\/messages\/[^/]+$/
const CHAT_GET_PATH = /^\/api\/v1\/chats\/[^/]+\/messages$/
const CHAT_POST_PATH = /^\/api\/v1\/chats\/[^/]+\/(?:typing|read)$/
const REACTIONS_PATH = /^\/api\/v1\/messages\/[^/]+\/reactions$/
const REACTION_PATH = /^\/api\/v1\/messages\/[^/]+\/reactions\/[^/]+$/
const BEARER = /^bearer\s+(\S+)$/i

function reject(status: number, code: string, message: string, headers?: Record<string, string>): GateOutcome {
  return { action: 'reject', status, code, message, ...(headers ? { headers } : {}) }
}

function beforeQuery(s: string): string {
  const at = s.indexOf('?')
  return at === -1 ? s : s.slice(0, at)
}

function isApiPath(path: string): boolean {
  const lower = path.toLowerCase()
  return lower === '/api' || lower.startsWith('/api/')
}

function safeDecode(path: string): string {
  try {
    return decodeURIComponent(path)
  }
  catch {
    return path
  }
}

/** True when the request is for the API by any reading: the raw path, the router's path, or the raw path decoded. */
export function isApiBound(url: string, routerPath: string): boolean {
  const raw = beforeQuery(url)
  return isApiPath(raw) || isApiPath(beforeQuery(routerPath)) || isApiPath(safeDecode(raw))
}

/** A path both the gate and the router read the same way, with nothing that would need normalising. */
function isWellFormed(raw: string, routerPath: string): boolean {
  if (raw !== routerPath) return false
  if (raw.includes('%') || raw.includes('\\')) return false
  if (raw.length > 1 && raw.endsWith('/')) return false
  return raw.split('/').slice(1).every(segment => segment !== '' && segment !== '.' && segment !== '..')
}

/** Which web-app family a path (without its query) belongs to, read exactly as the router reads it, case included; or null. */
export function webAppFamily(path: string): 'auth' | 'owner' | null {
  if (path === '/api/auth' || path.startsWith('/api/auth/')) return 'auth'
  if (path === '/api/owner' || path.startsWith('/api/owner/')) return 'owner'
  return null
}

/** True when `path` matches the route `pattern`, where a `:name` segment matches any one non-empty segment. */
function matchesShape(pattern: string, path: string): boolean {
  const want = pattern.split('/')
  const got = path.split('/')
  return want.length === got.length && want.every((segment, i) => (segment.startsWith(':') ? got[i] !== '' : segment === got[i]))
}

/**
 * True when `method` and `path` (without its query) are on AUTH_ROUTES or OWNER_ROUTES, or, when `oauth` is true, on
 * OAUTH_ROUTES, read as the router reads the path, case included. The method is compared in upper case, as the gate
 * reads it. The gate decides rule 1 with this, and the web app is resolved only when it is true, so the two cannot
 * disagree.
 */
export function isListedWebAppRoute(method: string, path: string, oauth = false): boolean {
  const m = method.toUpperCase()
  return AUTH_ROUTES.some(r => r.method === m && r.path === path)
    || OWNER_ROUTES.some(r => r.method === m && matchesShape(r.path, path))
    || (oauth && OAUTH_ROUTES.some(r => r.method === m && r.path === path))
}

/**
 * The WWW-Authenticate value of a 401 on /api/mcp: with OAuth on it names the protected-resource metadata (RFC 9728
 * section 5.1). `invalidToken` adds `error="invalid_token"` (RFC 6750 section 3.1), for an access token that was refused.
 */
export function bearerChallenge(resourceMetadata: string | null, opts: { invalidToken?: boolean } = {}): string {
  const params = [
    ...(opts.invalidToken ? ['error="invalid_token"'] : []),
    ...(resourceMetadata === null ? [] : [`resource_metadata="${resourceMetadata}"`]),
  ]
  return params.length === 0 ? 'Bearer' : `Bearer ${params.join(', ')}`
}

/** The address failures are counted against when the request has no socket peer. */
export const UNKNOWN_CLIENT = 'unknown'

/** The refusal of an address locked out by failed credentials, or null when it is not locked out. Counts nothing. */
export function lockoutRefusal(failures: FailureLimiter, client: string | null): GateOutcome | null {
  const allowed = failures.check(client ?? UNKNOWN_CLIENT)
  return allowed.ok ? null : reject(429, 'rate_limited', 'Too many failed credentials from this address.', { 'retry-after': String(allowed.retryAfterSeconds) })
}

/**
 * Counts one request for an authenticated caller: the refusal once it is over its limit, or null. Only the first
 * refusal of a window is reported to `onLimited`, so a caller that keeps going cannot grow the audit log.
 */
export function requestLimitRefusal(caller: Caller, deps: Pick<GateDeps, 'requests' | 'now' | 'onLimited'>): GateOutcome | null {
  const taken = deps.requests.take(caller.id, deps.now)
  if (taken.ok) return null
  if (taken.first) deps.onLimited(caller)
  return reject(429, 'too_many_requests', 'Too many requests from this key; try again later.', { 'retry-after': String(taken.retryAfterSeconds) })
}

/** The refusal of a POST whose body, announced by Content-Length, is not JSON; or null. */
export function jsonBodyRefusal(method: string, headers: Headers): GateOutcome | null {
  const length = headers.get('content-length')
  if (method.toUpperCase() !== 'POST' || length === null || Number(length) === 0) return null
  const type = (headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
  return type === 'application/json' ? null : reject(415, 'invalid', 'The request body must be application/json.')
}

/** True when the Cookie header carries a cookie named `name`, whatever its value; names are trimmed, as better-auth reads them. */
function hasCookie(headers: Headers, name: string): boolean {
  const cookie = headers.get('cookie')
  if (cookie === null) return false
  return cookie.split(';').some((pair) => {
    const eq = pair.indexOf('=')
    return eq !== -1 && pair.slice(0, eq).trim() === name
  })
}

/** Homeline's same-origin rule for a cookie-authenticated write: Origin equal to the web app's, or, with no Origin, Sec-Fetch-Site same-origin or none. */
function isSameOrigin(headers: Headers, origin: string): boolean {
  const sent = headers.get('origin')
  if (sent !== null) return sent === origin
  const site = headers.get('sec-fetch-site')
  return site === 'same-origin' || site === 'none'
}

/** The media type of the request body, in lower case, without parameters; empty when there is none. */
function mediaType(headers: Headers): string {
  return (headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
}

/** True when a body announced by Content-Length is anything but JSON. */
function isNonJsonBody(headers: Headers): boolean {
  const length = headers.get('content-length')
  if (length === null || Number(length) === 0) return false
  const type = (headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
  return type !== 'application/json'
}

function isKnownRoute(method: string, path: string): boolean {
  // The MCP endpoint. GET and DELETE are known so that an authenticated client gets the transport's 405, not a 404.
  if (path === MCP_PATH) return method === 'POST' || method === 'GET' || method === 'DELETE'
  if (method === 'POST' && path === '/api/v1/messages') return true
  if (method === 'GET' && (path === '/api/v1/me' || path === '/api/v1/events' || path === '/api/v1/chats')) return true
  if (method === 'GET') return MESSAGE_PATH.test(path) || CHAT_GET_PATH.test(path)
  if (method === 'POST') return CHAT_POST_PATH.test(path) || REACTIONS_PATH.test(path)
  return method === 'DELETE' && REACTION_PATH.test(path)
}

/** Decides whether an HTTP request may reach a route. Pure: the framework adapter is server/middleware/gate.ts. */
/**
 * What the gate needs besides the request: key lookup, both limiters, the time in milliseconds, a hook for the first
 * refusal of a window, and, for the web app's routes, the web app and the session.
 */
export interface GateDeps {
  authenticate(key: string): Caller | null
  failures: FailureLimiter
  requests: RequestLimiter
  now: number
  onLimited(caller: Caller): void
  /**
   * The web app, or null when it is off. Asked only for a listed /api/auth or /api/owner route; throws GateUnavailable
   * when the core is not available. Without it the web app counts as off.
   */
  webApp?(): WebApp | null
  /** The owner the session cookie resolves to, or null for none. Absent until it has been looked up (see the `session` outcome). */
  session?: OwnerSession | null
  /** OAuth for MCP clients, or null or absent when it is off. Read from the configuration: nothing is looked up. */
  oauth?: OAuthGate | null
}

export function runGate(req: GateRequest, deps: GateDeps): GateOutcome {
  const queryAt = req.url.indexOf('?')
  const path = beforeQuery(req.url)
  if (!isApiBound(req.url, req.routerPath)) return { action: 'pass' }
  const method = req.method.toUpperCase()

  // 0. One path, read the same way by the gate and the router; nothing is normalised.
  if (!isWellFormed(path, beforeQuery(req.routerPath))) return reject(400, 'invalid', 'Malformed request path')

  // 1. No credential in the URL, on any API path.
  if (queryAt !== -1) {
    for (const name of new URLSearchParams(req.url.slice(queryAt + 1)).keys()) {
      if (CREDENTIAL_PARAMS.has(name.toLowerCase())) {
        return reject(400, 'credential_in_url', 'Credentials are accepted only in the Authorization header.')
      }
    }
  }

  // 2. Body framing and size, from the headers alone.
  const close = { connection: 'close' }
  if (req.headers.has('transfer-encoding')) {
    return reject(411, 'length_required', 'A request body must be sent with Content-Length.', close)
  }
  const length = req.headers.get('content-length')
  if (length !== null) {
    if (!/^\d+$/.test(length)) return reject(400, 'invalid', 'Content-Length must be a whole number.', close)
    if (Number(length) > MAX_BODY_BYTES) return reject(413, 'too_large', `The request body must not exceed ${MAX_BODY_BYTES} bytes.`, close)
  }

  // 3. Health needs no credential.
  if ((method === 'GET' || method === 'HEAD') && path === '/api/health') return { action: 'pass' }

  // 3a. The web app's routes: the sign-in routes and the owner's API.
  const family = webAppFamily(path)
  if (family !== null) return webAppGate(req, method, path, family, deps)

  // 4. Unknown routes are refused before any credential is looked at.
  if (!isKnownRoute(method, path)) return reject(404, 'not_found', 'No such route.')

  // With OAuth on, /api/mcp takes an access token as well as a key.
  const oauth = path === MCP_PATH ? deps.oauth ?? null : null

  // 5. A missing credential is not counted as a failure.
  const authorization = req.headers.get('authorization')
  if (authorization === null) {
    if (oauth) return reject(401, 'unauthenticated', 'An Authorization header with a Bearer key or access token is required.', { 'www-authenticate': bearerChallenge(oauth.resourceMetadata) })
    return reject(401, 'unauthenticated', 'An Authorization header with a Bearer key is required.', { 'www-authenticate': 'Bearer' })
  }

  // 6. On /api/mcp with OAuth on, a bearer that is not a key is an access token: it is not looked up as a key, not
  // counted here, and not refused for the address's lockout. Verifying it is asynchronous, which the gate is not, so it
  // is the route's job, as are the lockout and counting a failure for a token that does not verify, and the request
  // limit and the JSON rule for the caller it resolves to; a route that does not verify it refuses the request, as there
  // is no caller. A hosted client's address may be shared with strangers, so a locked-out address must not cut off a
  // token that verifies.
  const token = BEARER.exec(authorization.trim())?.[1]
  if (oauth && token !== undefined && !token.startsWith(KEY_PREFIX)) return { action: 'pass', bearer: token }

  // 7. An address locked out by failed credentials is refused without being counted again.
  const client = req.client ?? UNKNOWN_CLIENT
  const locked = lockoutRefusal(deps.failures, client)
  if (locked) return locked

  // 8. The key itself.
  const caller = token === undefined ? null : deps.authenticate(token)
  if (!caller) {
    deps.failures.fail(client)
    // A header that is not a bearer at all, on /api/mcp with OAuth on, is answered like a missing one, naming the
    // resource's metadata, so an OAuth client can still find where to connect.
    const challenge = oauth && token === undefined ? bearerChallenge(oauth.resourceMetadata) : 'Bearer'
    return reject(401, 'unauthenticated', 'The key is not valid.', { 'www-authenticate': challenge })
  }

  // 9. A request limit per caller. Only a request that got this far, with a valid key, is counted. Only the first refusal
  // of a window is reported, so a caller that keeps going cannot grow the audit log.
  const limited = requestLimitRefusal(caller, deps)
  if (limited) return limited

  // 10. A POST body must be JSON.
  const notJson = jsonBodyRefusal(method, req.headers)
  if (notJson) return notJson

  // 11.
  return { action: 'pass', caller }
}

/** The rules for /api/auth and /api/owner, in order. Steps 0 to 2 of runGate have already run. */
function webAppGate(req: GateRequest, method: string, path: string, family: 'auth' | 'owner', deps: GateDeps): GateOutcome {
  // 1. Only the listed routes, before anything is looked up; the OAuth routes only while OAuth is on.
  if (!isListedWebAppRoute(method, path, Boolean(deps.oauth))) return reject(404, 'not_found', 'No such route.')

  // 2. The web app is on.
  const webApp = deps.webApp?.() ?? null
  if (webApp === null) return reject(503, 'web_app_disabled', 'The web app is off: set HOMELINE_BASE_URL and HOMELINE_AUTH_SECRET to turn it on.')

  const client = req.client ?? UNKNOWN_CLIENT
  const lockedOut = (): GateOutcome | null => lockoutRefusal(deps.failures, client)

  // 3. The sign-in routes and the OAuth routes: better-auth applies its own limit and origin check. The sign-in routes
  // are refused for a locked-out address. The OAuth routes are not: their callers are the applications the owner
  // connected, whose addresses may be shared with strangers, and the library limits each route per address itself
  // (oauth-provider: 20 a minute on the token route, 30 on the authorization route; the jwks route under the general
  // 120). The token route takes a form-encoded body (RFC 6749 section 4.1.3) and nothing else.
  if (family === 'auth') {
    const oauthRoute = OAUTH_ROUTES.some(r => r.method === method && r.path === path)
    if (!oauthRoute) {
      const locked = lockedOut()
      if (locked) return locked
    }
    if (path === TOKEN_ROUTE && mediaType(req.headers) !== FORM_TYPE) return reject(415, 'invalid', `The request body must be ${FORM_TYPE}.`)
    return { action: 'pass' }
  }

  // 4. The owner's API, by the owner's session only.
  if (req.headers.has('authorization')) return reject(403, 'owner_session_required', 'The owner API takes the owner\'s signed-in session, not a key.')
  const locked = lockedOut()
  if (locked) return locked
  // A missing cookie and one that resolves to no session are answered alike, never counted and never expired: a
  // sibling subdomain can set a cookie with this name for the parent domain, so counting it would lock the owner's
  // address out, and expiring it could delete the owner's real cookie. The session cookie itself cannot be guessed.
  if (!hasCookie(req.headers, webApp.sessionCookie)) return reject(401, 'unauthenticated', 'Sign in first.')
  if (deps.session === undefined) return { action: 'session' }
  if (deps.session === null) return reject(401, 'unauthenticated', 'Sign in first.')
  if (method !== 'GET' && !isSameOrigin(req.headers, webApp.origin)) return reject(403, 'bad_origin', 'A change must come from Homeline\'s own pages.')
  if (!deps.session.totpEnabled && !(method === BEFORE_TOTP.method && path === BEFORE_TOTP.path)) {
    return reject(403, 'totp_required', 'Set up a second factor (TOTP) before anything else.')
  }
  if ((method === 'POST' || method === 'PATCH') && isNonJsonBody(req.headers)) return reject(415, 'invalid', 'The request body must be application/json.')
  return { action: 'pass', owner: deps.session }
}

/** Thrown by `authenticate` when the core is not available; answered as 503. */
export class GateUnavailable extends Error {}

export type GateResponse =
  | { action: 'pass'; caller?: Caller; owner?: OwnerSession; bearer?: string }
  | { action: 'session' }
  | { action: 'respond'; status: number; headers: Record<string, string>; body: { error: { code: string; message: string } } }

/**
 * runGate, with its outcome turned into a response. An exception never escapes: GateUnavailable is 503,
 * anything else is reported to `onError` and answered 500 with a fixed body.
 */
export function gateResponse(
  req: GateRequest,
  deps: GateDeps & { onError(err: unknown): void },
): GateResponse {
  let outcome: GateOutcome
  try {
    outcome = runGate(req, deps)
  }
  catch (err) {
    if (err instanceof GateUnavailable) return { action: 'respond', status: 503, headers: {}, body: errorBody('unavailable', 'Homeline is not available.') }
    deps.onError(err)
    return { action: 'respond', status: 500, headers: {}, body: errorBody('internal', 'Internal error') }
  }
  if (outcome.action !== 'reject') return outcome
  return { action: 'respond', status: outcome.status, headers: outcome.headers ?? {}, body: errorBody(outcome.code, outcome.message) }
}

/**
 * gateResponse, with the web app loaded and the owner's session looked up when they are needed, and the gate run again
 * with the session.
 * - `loadWebApp`, when given, is called once, and only for a listed /api/auth or /api/owner route (isListedWebAppRoute);
 *   its result answers the gate's `webApp()`. When it throws, the gate's `webApp()` throws GateUnavailable (503), and
 *   an error other than GateUnavailable goes to `onError`. Without it, `webApp` from the deps is used as given.
 * - `lookupSession` is called at most once, and only when the gate asks for it. A lookup that throws (the database is
 *   unavailable) answers 503: it must neither sign the owner out nor count against the address. An error other than
 *   GateUnavailable goes to `onError`.
 */
export async function gateWithSession(
  req: GateRequest,
  deps: GateDeps & { onError(err: unknown): void; lookupSession(): Promise<OwnerSession | null>; loadWebApp?(): Promise<WebApp | null> },
): Promise<Exclude<GateResponse, { action: 'session' }>> {
  if (deps.loadWebApp && isListedWebAppRoute(req.method, beforeQuery(req.url), Boolean(deps.oauth))) {
    let loaded: WebApp | null | GateUnavailable
    try {
      loaded = await deps.loadWebApp()
    }
    catch (err) {
      if (!(err instanceof GateUnavailable)) deps.onError(err)
      loaded = new GateUnavailable()
    }
    deps = {
      ...deps,
      webApp() {
        if (loaded instanceof GateUnavailable) throw loaded
        return loaded
      },
    }
  }
  const first = gateResponse(req, deps)
  if (first.action !== 'session') return first
  let session: OwnerSession | null
  try {
    session = await deps.lookupSession()
  }
  catch (err) {
    if (!(err instanceof GateUnavailable)) deps.onError(err)
    return { action: 'respond', status: 503, headers: {}, body: errorBody('unavailable', 'Homeline is not available.') }
  }
  const second = gateResponse(req, { ...deps, session })
  // With the session given, the gate never asks for it again.
  if (second.action === 'session') throw new Error('the gate asked for the session twice')
  return second
}

