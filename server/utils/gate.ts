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
export type GateOutcome =
  | { action: 'pass'; caller?: Caller }
  | { action: 'reject'; status: number; code: string; message: string; headers?: Record<string, string> }

/** Query parameter names that look like a credential, compared in lower case. */
const CREDENTIAL_PARAMS = new Set(['key', 'api_key', 'apikey', 'token', 'access_token', 'password', 'authorization'])
const MESSAGE_PATH = /^\/api\/v1\/messages\/[^/]+$/
const CHAT_GET_PATH = /^\/api\/v1\/chats\/[^/]+\/messages$/
const CHAT_POST_PATH = /^\/api\/v1\/chats\/[^/]+\/(?:typing|read)$/
const REACTIONS_PATH = /^\/api\/v1\/messages\/[^/]+\/reactions$/
const REACTION_PATH = /^\/api\/v1\/messages\/[^/]+\/reactions\/[^/]+$/
const BEARER = /^bearer\s+(\S+)$/i
const UNKNOWN_CLIENT = 'unknown'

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

function isKnownRoute(method: string, path: string): boolean {
  if (method === 'POST' && path === '/api/v1/messages') return true
  if (method === 'GET' && (path === '/api/v1/me' || path === '/api/v1/events' || path === '/api/v1/chats')) return true
  if (method === 'GET') return MESSAGE_PATH.test(path) || CHAT_GET_PATH.test(path)
  if (method === 'POST') return CHAT_POST_PATH.test(path) || REACTIONS_PATH.test(path)
  return method === 'DELETE' && REACTION_PATH.test(path)
}

/** Decides whether an HTTP request may reach a route. Pure: the framework adapter is server/middleware/gate.ts. */
/** What the gate needs besides the request: key lookup, both limiters, the time in milliseconds, and a hook for the first refusal of a window. */
export interface GateDeps {
  authenticate(key: string): Caller | null
  failures: FailureLimiter
  requests: RequestLimiter
  now: number
  onLimited(caller: Caller): void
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

  // 4. Unknown routes are refused before any credential is looked at.
  if (!isKnownRoute(method, path)) return reject(404, 'not_found', 'No such route.')

  // 5. A missing credential is not counted as a failure.
  const authorization = req.headers.get('authorization')
  if (authorization === null) {
    return reject(401, 'unauthenticated', 'An Authorization header with a Bearer key is required.', { 'www-authenticate': 'Bearer' })
  }

  // 6. An address locked out by failed credentials is refused without being counted again.
  const client = req.client ?? UNKNOWN_CLIENT
  const allowed = deps.failures.check(client)
  if (!allowed.ok) {
    return reject(429, 'rate_limited', 'Too many failed credentials from this address.', { 'retry-after': String(allowed.retryAfterSeconds) })
  }

  // 7. The credential itself.
  const token = BEARER.exec(authorization.trim())?.[1]
  const caller = token === undefined ? null : deps.authenticate(token)
  if (!caller) {
    deps.failures.fail(client)
    return reject(401, 'unauthenticated', 'The key is not valid.', { 'www-authenticate': 'Bearer' })
  }

  // 8. A request limit per caller. Only a request that got this far, with a valid key, is counted. Only the first refusal
  // of a window is reported, so a caller that keeps going cannot grow the audit log.
  const taken = deps.requests.take(caller.id, deps.now)
  if (!taken.ok) {
    if (taken.first) deps.onLimited(caller)
    return reject(429, 'too_many_requests', 'Too many requests from this key; try again later.', { 'retry-after': String(taken.retryAfterSeconds) })
  }

  // 9. A POST body must be JSON.
  if (method === 'POST' && length !== null && Number(length) > 0) {
    const type = (req.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
    if (type !== 'application/json') return reject(415, 'invalid', 'The request body must be application/json.')
  }

  // 10.
  return { action: 'pass', caller }
}

/** Thrown by `authenticate` when the core is not available; answered as 503. */
export class GateUnavailable extends Error {}

export type GateResponse =
  | { action: 'pass'; caller?: Caller }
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
  if (outcome.action === 'pass') return outcome
  return { action: 'respond', status: outcome.status, headers: outcome.headers ?? {}, body: errorBody(outcome.code, outcome.message) }
}

