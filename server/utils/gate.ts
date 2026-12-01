import type { Caller } from '../../core/types'
import type { FailureLimiter } from './failures'

export const MAX_BODY_BYTES = 1_048_576

export interface GateRequest { method: string; url: string; headers: Headers; client: string | null }
export type GateOutcome =
  | { action: 'pass'; caller?: Caller }
  | { action: 'reject'; status: number; code: string; message: string; headers?: Record<string, string> }

/** Query parameter names that look like a credential, compared in lower case. */
const CREDENTIAL_PARAMS = new Set(['key', 'api_key', 'apikey', 'token', 'access_token', 'password', 'authorization'])
const MESSAGE_PATH = /^\/api\/v1\/messages\/[^/]+$/
const BEARER = /^bearer\s+(\S+)$/i
const UNKNOWN_CLIENT = 'unknown'

function reject(status: number, code: string, message: string, headers?: Record<string, string>): GateOutcome {
  return { action: 'reject', status, code, message, ...(headers ? { headers } : {}) }
}

function isApiPath(path: string): boolean {
  return path === '/api' || path.startsWith('/api/')
}

function isKnownRoute(method: string, path: string): boolean {
  if (method === 'POST' && path === '/api/v1/messages') return true
  if (method === 'GET' && path === '/api/v1/me') return true
  return method === 'GET' && MESSAGE_PATH.test(path)
}

/** Decides whether an HTTP request may reach a route. Pure: the framework adapter is server/middleware/gate.ts. */
export function runGate(req: GateRequest, deps: { authenticate(key: string): Caller | null; failures: FailureLimiter }): GateOutcome {
  const queryAt = req.url.indexOf('?')
  const path = queryAt === -1 ? req.url : req.url.slice(0, queryAt)
  if (!isApiPath(path)) return { action: 'pass' }
  const method = req.method.toUpperCase()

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

  // 8. A POST body must be JSON.
  if (method === 'POST' && length !== null && Number(length) > 0) {
    const type = (req.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
    if (type !== 'application/json') return reject(415, 'invalid', 'The request body must be application/json.')
  }

  // 9.
  return { action: 'pass', caller }
}
