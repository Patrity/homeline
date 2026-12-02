import type { H3Event } from 'h3'
import { recordAudit, type Actor } from '../../core/audit/audit'
import { CallerError, listCallers } from '../../core/callers/callers'
import { usageToday } from '../../core/callers/limits'
import { parseRecipient, recipientKey } from '../../core/addresses'
import type { Core } from '../../core/index'
import type { Caller, Permission, Recipient } from '../../core/types'
import { useCore } from './core'
import type { OwnerSession } from './gate'
import { errorBody, internalError, recipientText } from './respond'

/**
 * A route for the signed-in owner. The gate has already checked the session, TOTP and origin; this refuses a request
 * that somehow arrived without an owner (the gate was bypassed), waits for the core, and turns anything unexpected
 * into a bare 500.
 */
export function defineOwnerHandler<T>(handler: (event: H3Event, owner: OwnerSession, core: Core) => T | Promise<T>) {
  return defineEventHandler(async (event) => {
    try {
      const owner = event.context.owner
      if (!owner) {
        setResponseStatus(event, 401)
        return errorBody('unauthenticated', 'Sign in as the owner first.')
      }
      let core: Core
      try {
        core = await useCore()
      }
      catch {
        setResponseStatus(event, 503)
        return errorBody('unavailable', 'Homeline is not available.')
      }
      return await handler(event, owner, core)
    }
    catch (err) {
      return internalError(event, err)
    }
  })
}

/** The audit actor for everything the owner does. */
export function ownerActor(owner: OwnerSession): Actor {
  return { kind: 'owner', id: owner.userId, name: owner.email }
}

/**
 * A caller as the owner's API shows it. `all` is every caller, for the callers that share an event feed with this one.
 * For an OAuth connection, `client_id` is the client's id (the URL of its metadata document) and `client_host` its
 * host, which is what identifies the client; both are null for a key. `client_listed` says whether that client is on the
 * configured list (HOMELINE_OAUTH_CLIENTS) now: a connection whose client is not cannot be used. Null for a key.
 */
export function serialiseCaller(core: Core, caller: Caller, all: readonly Caller[]) {
  const usage = usageToday(core, caller)
  return {
    id: caller.id,
    name: caller.name,
    kind: caller.kind,
    client_id: caller.oauthClientId,
    client_host: caller.oauthClientId === null ? null : hostOf(caller.oauthClientId),
    client_listed: caller.oauthClientId === null ? null : core.config.oauthClients.includes(caller.oauthClientId),
    permissions: [...caller.permissions],
    anyone: caller.anyone,
    recipients: caller.recipients.map(recipientText),
    limits: { rate_per_minute: caller.ratePerMinute, daily_cap: caller.dailyCap, max_length: caller.maxLength },
    prefix: caller.prefix,
    expires_at: caller.expiresAt ? caller.expiresAt.toISOString() : null,
    revoked_at: caller.revokedAt ? caller.revokedAt.toISOString() : null,
    created_at: caller.createdAt.toISOString(),
    last_used_at: caller.lastUsedAt ? caller.lastUsedAt.toISOString() : null,
    usage: { messages_today: usage.messagesToday, tapbacks_today: usage.tapbacksToday },
    shares_events_with: sharesEventsWith(core, caller, all),
  }
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).host
  }
  catch {
    return null
  }
}

/** Two callers can see the same chat when either is set to anyone or their lists have an entry in common. */
function overlap(a: Caller, b: Caller): boolean {
  if (a.anyone || b.anyone) return true
  const keys = new Set(a.recipients.map(recipientKey))
  return b.recipients.some(r => keys.has(recipientKey(r)))
}

/** The names of the other active callers that hold `events` and can see a chat this one can: each of them answers the same inbound message. Empty unless this caller holds `events`. */
function sharesEventsWith(core: Core, caller: Caller, all: readonly Caller[]): string[] {
  if (!caller.permissions.has('events')) return []
  const now = core.clock().getTime()
  return all
    .filter(other => other.id !== caller.id
      && other.permissions.has('events')
      && other.revokedAt === null
      && (other.expiresAt === null || other.expiresAt.getTime() > now)
      && overlap(caller, other))
    .map(other => other.name)
}

/** Every caller, serialised. */
export function serialiseAllCallers(core: Core) {
  const all = listCallers(core)
  return all.map(c => serialiseCaller(core, c, all))
}

export type CallerFields = {
  name?: string
  permissions?: Permission[]
  recipients?: Recipient[]
  anyone?: boolean
  ratePerMinute?: number
  dailyCap?: number
  maxLength?: number
  prefix?: string | null
  expiresAt?: Date | null
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/

/**
 * The caller fields in a request body: unknown fields and wrong types are refused, and a recipient that is not an
 * address or `chat:<id>` is refused naming its position (never its text). Values are validated further by the core.
 */
export function parseCallerFields(body: Record<string, unknown>, opts: { name: boolean; now: number }): { ok: true; fields: CallerFields } | { ok: false; message: string } {
  const allowed = new Set(['permissions', 'recipients', 'anyone', 'rate_per_minute', 'daily_cap', 'max_length', 'prefix', 'expires_at', ...(opts.name ? ['name'] : [])])
  for (const field of Object.keys(body)) {
    if (!allowed.has(field)) return { ok: false, message: `unknown field ${JSON.stringify(field.slice(0, 40))}` }
  }
  const out: CallerFields = {}
  const bad = (message: string) => ({ ok: false as const, message })
  if (opts.name) {
    if (typeof body.name !== 'string') return bad('name must be text')
    out.name = body.name
  }
  if (body.permissions !== undefined) {
    if (!Array.isArray(body.permissions) || !body.permissions.every(p => typeof p === 'string')) return bad('permissions must be a list of text')
    out.permissions = body.permissions as Permission[]
  }
  if (body.recipients !== undefined) {
    if (!Array.isArray(body.recipients) || !body.recipients.every(r => typeof r === 'string')) return bad('recipients must be a list of text')
    const parsed: Recipient[] = []
    for (const [index, entry] of (body.recipients as string[]).entries()) {
      const result = parseRecipient(entry)
      if (!result.ok) return bad(`recipients entry ${index} is not an address or a chat:<id> reference`)
      parsed.push(result.recipient)
    }
    out.recipients = parsed
  }
  if (body.anyone !== undefined) {
    if (typeof body.anyone !== 'boolean') return bad('anyone must be true or false')
    out.anyone = body.anyone
  }
  for (const [field, key] of [['rate_per_minute', 'ratePerMinute'], ['daily_cap', 'dailyCap'], ['max_length', 'maxLength']] as const) {
    const value = body[field]
    if (value === undefined) continue
    if (typeof value !== 'number') return bad(`${field} must be a number`)
    out[key] = value
  }
  if (body.prefix !== undefined) {
    if (body.prefix !== null && typeof body.prefix !== 'string') return bad('prefix must be text or null')
    out.prefix = body.prefix
  }
  if (body.expires_at !== undefined) {
    if (body.expires_at === null) out.expiresAt = null
    else if (typeof body.expires_at === 'string' && ISO_DATE.test(body.expires_at) && Number.isFinite(new Date(body.expires_at).getTime())) {
      // A key that is already expired is a mistake; revoking is how a key is ended.
      if (new Date(body.expires_at).getTime() <= opts.now) return bad('expires_at must be in the future')
      out.expiresAt = new Date(body.expires_at)
    }
    else return bad('expires_at must be an ISO 8601 date and time with a zone, such as 2027-01-31T12:00:00Z, or null')
  }
  return { ok: true, fields: out }
}

/** The status and body for a failed create, update or revoke, with the owner's audit entry for the refusal. */
export function callerFailure(event: H3Event, core: Core, owner: OwnerSession, action: 'caller.create' | 'caller.update' | 'caller.revoke' | 'oauth.revoke', error: unknown, callerId?: string) {
  if (!(error instanceof CallerError)) throw error
  recordAudit(core, {
    actor: ownerActor(owner), action, result: 'refused', reason: error.code,
    clientAddress: event.context.clientAddress ?? null,
    ...(callerId !== undefined ? { detail: { callerId } } : {}),
  })
  setResponseStatus(event, error.code === 'name_taken' || error.code === 'revoked' ? 409 : error.code === 'not_found' ? 404 : 400)
  // CallerError's message is "<code>: <text>"; the code travels on its own.
  return errorBody(error.code, error.message.slice(error.code.length + 2))
}
