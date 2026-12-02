import type { H3Event } from 'h3'
import { getCallerByOAuthClient, markCallerUsed, oauthTokensRevokedAt } from '../../core/callers/callers'
import type { Core } from '../../core/index'
import { READING_PERMISSIONS, SENDING_PERMISSIONS, type Caller, type Permission } from '../../core/types'
import { mcpChallenge, oauthResourceMetadata, verifyAccessToken } from '../utils/auth'
import { useCore } from '../utils/core'
import { failureLimiter, type FailureLimiter } from '../utils/failures'
import { bearerChallenge, jsonBodyRefusal, lockoutRefusal, requestLimitRefusal, UNKNOWN_CLIENT, type GateOutcome } from '../utils/gate'
import { recordRequestLimited, requestLimiter, type RequestLimiter } from '../utils/requests'
import { errorBody, internalError } from '../utils/respond'

const PERMISSIONS: readonly Permission[] = [...SENDING_PERMISSIONS, ...READING_PERMISSIONS]

/**
 * Why a token gives no caller. `invalid_token`: it did not verify, a failed credential. `unavailable`: the server could
 * not check it. Every other reason is a token that verified, so is the server's own, for a connection that cannot be
 * used now: it is not a guess.
 */
export type TokenRefusal = 'invalid_token' | 'unavailable' | 'not_listed' | 'no_connection' | 'revoked' | 'expired'

/**
 * The caller an access token acts as. The token proves only which client it was issued to and which scopes it
 * carries; Homeline's record for that client is the authority, read afresh on every call:
 * - a token that fails verification is refused before any caller is looked up;
 * - the client must be on the configured list (HOMELINE_OAUTH_CLIENTS) now: a client taken off it stops at once, though
 *   its connection and the tokens it holds are untouched, and works again when it is put back;
 * - the client must have a connection (a caller of kind `oauth` for its client id) that is neither revoked nor expired;
 * - a token issued at or before the connection was last ended is refused as revoked, even after the owner approves the
 *   client again (an ended connection starts clean). `iat` is in whole seconds, so a token issued in the same second as
 *   the ending, or with no `iat`, is refused too: that fails closed, and the client's next token works;
 * - the permissions are the record's that are also among the token's scopes (`offline_access` is not a permission);
 *   everything else (name, recipients, limits, prefix, expiry) is the record's.
 * A caller that is returned is marked as used, as a key's authentication marks it.
 */
export async function callerForToken(
  core: Core,
  token: string,
  deps: { verify: typeof verifyAccessToken },
): Promise<{ ok: true; caller: Caller } | { ok: false; reason: TokenRefusal }> {
  const verified = await deps.verify(core, token)
  if (!verified.ok) return { ok: false, reason: verified.reason === 'unavailable' ? 'unavailable' : 'invalid_token' }
  if (!core.config.oauthClients.includes(verified.clientId)) return { ok: false, reason: 'not_listed' }
  const record = getCallerByOAuthClient(core, verified.clientId)
  if (record === null) return { ok: false, reason: 'no_connection' }
  if (record.revokedAt !== null) return { ok: false, reason: 'revoked' }
  if (record.expiresAt !== null && record.expiresAt.getTime() <= core.clock().getTime()) return { ok: false, reason: 'expired' }
  const endedAt = oauthTokensRevokedAt(core, record.id)
  if (endedAt !== null && (verified.issuedAt === null || verified.issuedAt * 1000 <= endedAt)) return { ok: false, reason: 'revoked' }
  const scopes = new Set(verified.scopes)
  const permissions = new Set(PERMISSIONS.filter(p => record.permissions.has(p) && scopes.has(p)))
  return { ok: true, caller: { ...record, permissions, lastUsedAt: markCallerUsed(core, record.id) } }
}

export type Refusal = { status: number; headers: Record<string, string>; body: ReturnType<typeof errorBody> }

function refusal(outcome: Extract<GateOutcome, { action: 'reject' }>): Refusal {
  return { status: outcome.status, headers: outcome.headers ?? {}, body: errorBody(outcome.code, outcome.message) }
}

/** The request an access token came with, as admitAccessToken reads it. */
export interface TokenRequest { client: string | null; method: string; headers: Headers }

/** What admitAccessToken needs besides the request: the verifier, both limiters, the time, and a hook for the first refusal of a window. */
export interface TokenDeps {
  verify: typeof verifyAccessToken
  failures: FailureLimiter
  requests: RequestLimiter
  now: number
  onLimited(caller: Caller): void
}

/**
 * What the gate does for a key, done here for an access token, whose verification is asynchronous. The gate passes a
 * token on without applying the address lockout: a hosted client's address may be shared with strangers, and a
 * signed token is its own proof. In order:
 * - the token is verified, and becomes a caller (callerForToken);
 * - one that did not verify is a failed credential: from a locked-out address it is refused 429 as the gate would
 *   refuse it, otherwise it is counted against the address and refused 401;
 * - one the server could not check is answered 503 and counted nowhere;
 * - one that verified but names no usable connection (not listed, none, revoked, expired, ended) is refused 401 like
 *   an invalid one and not counted: it is the server's own token, not a guess;
 * - one that names a live connection is served whatever the address's lockout state; then the caller's request limit,
 *   and for POST the JSON rule.
 */
export async function admitAccessToken(core: Core, token: string, req: TokenRequest, deps: TokenDeps): Promise<{ ok: true; caller: Caller } | { ok: false; refusal: Refusal }> {
  const found = await callerForToken(core, token, { verify: deps.verify })
  if (!found.ok) {
    if (found.reason === 'unavailable') return { ok: false, refusal: { status: 503, headers: {}, body: errorBody('unavailable', 'Homeline is not available.') } }
    if (found.reason === 'invalid_token') {
      const locked = lockoutRefusal(deps.failures, req.client)
      if (locked?.action === 'reject') return { ok: false, refusal: refusal(locked) }
      deps.failures.fail(req.client ?? UNKNOWN_CLIENT)
    }
    return {
      ok: false,
      refusal: {
        status: 401,
        headers: { 'www-authenticate': bearerChallenge(oauthResourceMetadata(core), { invalidToken: true }) },
        body: errorBody('unauthenticated', 'The access token is not valid.'),
      },
    }
  }

  const limited = requestLimitRefusal(found.caller, deps)
  if (limited?.action === 'reject') return { ok: false, refusal: refusal(limited) }

  const notJson = jsonBodyRefusal(req.method, req.headers)
  if (notJson?.action === 'reject') return { ok: false, refusal: refusal(notJson) }

  return { ok: true, caller: found.caller }
}

/** admitAccessToken for an /api/mcp request, with the process's limiters. */
function acceptAccessToken(event: H3Event, core: Core, token: string) {
  const client = event.context.clientAddress ?? null
  return admitAccessToken(core, token, { client, method: event.method, headers: event.headers }, {
    verify: verifyAccessToken,
    failures: failureLimiter,
    requests: requestLimiter,
    now: Date.now(),
    onLimited: caller => recordRequestLimited(core, caller, client),
  })
}

/**
 * An /api/mcp route. A request reaches it from the gate with a key's caller, or, with OAuth on, with a bearer that is
 * not a key (`event.context.bearer`), which is verified here as an access token and becomes a caller exactly as a key
 * would: from then on the route, the tools, the long-poll slots and the audit entries cannot tell them apart. As
 * defineApiHandler does for the other routes, it waits for the core and turns anything unexpected into a bare 500.
 */
export function defineMcpHandler<T>(handler: (event: H3Event, caller: Caller, core: Core) => T | Promise<T>) {
  return defineEventHandler(async (event): Promise<T | ReturnType<typeof errorBody>> => {
    try {
      const core = await useCore().catch(() => null)
      let caller = event.context.caller
      if (caller === undefined) {
        const token = event.context.bearer
        if (token === undefined) {
          // The gate answers a request with no credential itself; this is only a guard.
          const oauth = core !== null && oauthResourceMetadata(core) !== null
          setResponseStatus(event, 401)
          setResponseHeader(event, 'www-authenticate', core === null ? 'Bearer' : mcpChallenge(core))
          return errorBody('unauthenticated', `An Authorization header with a Bearer key${oauth ? ' or access token' : ''} is required.`)
        }
        if (core !== null) {
          const accepted = await acceptAccessToken(event, core, token)
          if (!accepted.ok) {
            setResponseStatus(event, accepted.refusal.status)
            setResponseHeaders(event, accepted.refusal.headers)
            return accepted.refusal.body
          }
          caller = accepted.caller
          event.context.caller = caller
        }
      }
      if (core === null || caller === undefined) {
        setResponseStatus(event, 503)
        return errorBody('unavailable', 'Homeline is not available.')
      }
      return await handler(event, caller, core)
    }
    catch (err) {
      return internalError(event, err)
    }
  })
}
