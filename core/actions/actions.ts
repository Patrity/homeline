import { eq } from 'drizzle-orm'
import type { Core } from '../index'
import { parseRecipient, recipientAllowed } from '../addresses'
import { actorOf, recordAudit } from '../audit/audit'
import { BackendUnavailable } from '../backend/types'
import { getCaller } from '../callers/callers'
import { checkAction, forgetAction, recordAction, unconfirmAction, type ActionKind } from '../callers/limits'
import { messages } from '../db/schema'
import { MAX_MESSAGE_ID_LENGTH, guidFromInboundId } from '../events/ids'
import type { Caller, Recipient, Tapback } from '../types'

export type ActionResult =
  | { ok: true }
  | { ok: false; status: 400; code: 'invalid_chat' | 'invalid_tapback'; message: string }
  | { ok: false; status: 403; code: 'permission_denied' | 'recipient_not_allowed'; message: string }
  | { ok: false; status: 404; code: 'not_found'; message: string }
  | { ok: false; status: 429; code: 'rate_limited' | 'daily_cap_reached'; message: string; retryAfterSeconds: number }
  | { ok: false; status: 502; code: 'backend_refused'; message: string }
  | { ok: false; status: 503; code: 'backend_unavailable'; message: string; retryAfterSeconds: number }

type Ctx = { clientAddress?: string | null }

/** The same value the events read gives a caller to wait before retrying. */
const RETRY_AFTER_SECONDS = 5

const TAPBACKS: readonly Tapback[] = ['love', 'like', 'dislike', 'laugh', 'emphasize', 'question']

const NOT_FOUND_MESSAGE = 'no such message'
const UNAVAILABLE_MESSAGE = 'the messaging server cannot be reached; try again shortly'

function permissionMessage(permission: string): string {
  return `this caller does not have the ${permission} permission`
}

/** The caller as stored now, or null when it is gone, revoked, expired or without `permission`. */
function currentCaller(core: Core, callerId: string, permission: 'react' | 'presence'): Caller | null {
  const fresh = getCaller(core, callerId)
  if (!fresh || fresh.id !== callerId || fresh.revokedAt !== null) return null
  if (fresh.expiresAt !== null && fresh.expiresAt.getTime() <= core.clock().getTime()) return null
  if (!fresh.permissions.has(permission)) return null
  return fresh
}

/** Turns a limits refusal into a result. The 400 forms belong to sends and cannot arise for an action. */
function fromRefusal(r: Extract<ReturnType<typeof checkAction>, { ok: false }>['refusal']): ActionResult {
  if (r.status === 429) return { ok: false, status: 429, code: r.code, message: r.message, retryAfterSeconds: r.retryAfterSeconds }
  if (r.status === 403) return { ok: false, status: 403, code: r.code, message: r.message }
  return { ok: false, status: 403, code: 'permission_denied', message: r.message }
}

/**
 * Adds or removes a tapback on a message. The target's chat must be on the caller's list; a message in any other
 * chat answers 404 exactly as a message that does not exist, so the answer never confirms it.
 */
export async function react(core: Core, caller: Caller, messageId: string, tapback: string, remove: boolean, ctx: Ctx = {}): Promise<ActionResult> {
  const actor = actorOf(caller)
  // The caller chooses the id, so one too long to be any message's is never stored.
  const overlong = messageId.length > MAX_MESSAGE_ID_LENGTH
  const audit = (result: 'refused' | 'error' | 'ok', extra: { reason?: string; to?: Recipient; detail?: Record<string, unknown> } = {}) =>
    recordAudit(core, { actor, action: remove ? 'reaction.remove' : 'reaction.add', result, ...(overlong ? {} : { messageId }), clientAddress: ctx.clientAddress, ...extra })
  const denied = (): ActionResult => {
    audit('refused', { reason: 'permission_denied' })
    return { ok: false, status: 403, code: 'permission_denied', message: permissionMessage('react') }
  }
  const notFound = (reason: string, to?: Recipient): ActionResult => {
    audit('refused', { reason, ...(to ? { to } : {}) })
    return { ok: false, status: 404, code: 'not_found', message: NOT_FOUND_MESSAGE }
  }
  const unavailable = (to: Recipient): ActionResult => {
    audit('error', { reason: 'backend_unavailable', to })
    return { ok: false, status: 503, code: 'backend_unavailable', message: UNAVAILABLE_MESSAGE, retryAfterSeconds: RETRY_AFTER_SECONDS }
  }

  // 1. permission
  if (!caller.permissions.has('react')) return denied()

  // 2. input
  if (!(TAPBACKS as readonly string[]).includes(tapback)) {
    audit('refused', { reason: 'invalid_tapback' })
    return { ok: false, status: 400, code: 'invalid_tapback', message: `tapback must be one of ${TAPBACKS.join(', ')}` }
  }

  // 3. the target and its chat
  let guid: string
  let chat: Recipient
  if (overlong) return notFound('not_found')
  if (messageId.startsWith('msg_')) {
    const row = core.db.select({ guid: messages.backendGuid, toKind: messages.toKind, toValue: messages.toValue })
      .from(messages).where(eq(messages.id, messageId)).get()
    if (!row || row.guid === null) return notFound('not_found')
    guid = row.guid
    chat = row.toKind === 'group' ? { kind: 'group', chatId: row.toValue } : { kind: 'address', address: row.toValue }
  } else {
    const decoded = guidFromInboundId(messageId)
    if (decoded === null) return notFound('not_found')
    guid = decoded
    let found
    try {
      found = await core.backend.getMessage(guid)
    } catch (err) {
      if (err instanceof BackendUnavailable) {
        audit('error', { reason: 'backend_unavailable' })
        return { ok: false, status: 503, code: 'backend_unavailable', message: UNAVAILABLE_MESSAGE, retryAfterSeconds: RETRY_AFTER_SECONDS }
      }
      throw err
    }
    if (!found || found.chat === null) return notFound('not_found')
    chat = found.chat
  }

  // 4. judge the caller as stored now
  const fresh = currentCaller(core, caller.id, 'react')
  if (!fresh) return denied()

  // 5. the chat is on the list; otherwise the message is not there as far as this caller can tell
  if (!recipientAllowed(chat, fresh.recipients, fresh.anyone)) return notFound('recipient_not_allowed', chat)

  // 6. limits; check and record with nothing awaited between them
  const checked = checkAction(core, fresh, 'tapback', chat)
  if (!checked.ok) {
    audit('refused', { reason: checked.refusal.code, to: chat })
    return fromRefusal(checked.refusal)
  }
  const counted = recordAction(core, fresh.id, 'tapback')

  // 7. the backend
  let outcome
  try {
    outcome = await core.backend.sendTapback({ chat, targetGuid: guid, tapback: tapback as Tapback, remove })
  } catch (err) {
    // The outcome is unknown: the tapback may have been applied. It stays counted against the per-minute rate, so a slow
    // backend cannot be used to exceed it, but not toward the daily cap, so retries during an outage do not use up the cap sends share.
    if (err instanceof BackendUnavailable) {
      unconfirmAction(core, counted)
      return unavailable(chat)
    }
    audit('error', { reason: 'internal', to: chat })
    throw err
  }
  if (!outcome.ok) {
    forgetAction(core, counted)
    audit('error', { reason: 'backend_refused', to: chat })
    return { ok: false, status: 502, code: 'backend_refused', message: 'the messaging server refused the tapback' }
  }

  // 8. audit
  audit('ok', { to: chat, detail: { tapback } })
  return { ok: true }
}

async function presence(
  core: Core, caller: Caller, chat: string, kind: Extract<ActionKind, 'typing' | 'read'>, ctx: Ctx,
  call: (to: Recipient) => Promise<void>, detail?: Record<string, unknown>,
): Promise<ActionResult> {
  const actor = actorOf(caller)
  const action = kind === 'typing' ? 'presence.typing' : 'presence.read'
  const audit = (result: 'refused' | 'error' | 'ok', extra: { reason?: string; to?: Recipient }) =>
    recordAudit(core, { actor, action, result, clientAddress: ctx.clientAddress, ...(detail ? { detail } : {}), ...extra })

  if (!caller.permissions.has('presence')) {
    audit('refused', { reason: 'permission_denied' })
    return { ok: false, status: 403, code: 'permission_denied', message: permissionMessage('presence') }
  }
  const parsed = parseRecipient(chat)
  if (!parsed.ok) {
    audit('refused', { reason: 'invalid_chat' })
    return { ok: false, status: 400, code: 'invalid_chat', message: 'chat must be an address in international form, an email address, or chat:<id>' }
  }
  const to = parsed.recipient

  // check and record with nothing awaited between them
  const checked = checkAction(core, caller, kind, to)
  if (!checked.ok) {
    audit('refused', { reason: checked.refusal.code, to })
    return fromRefusal(checked.refusal)
  }
  recordAction(core, caller.id, kind)

  try {
    await call(to)
  } catch (err) {
    // The outcome is unknown, so the call stays counted.
    if (err instanceof BackendUnavailable) {
      audit('error', { reason: 'backend_unavailable', to })
      return { ok: false, status: 503, code: 'backend_unavailable', message: UNAVAILABLE_MESSAGE, retryAfterSeconds: RETRY_AFTER_SECONDS }
    }
    audit('error', { reason: 'internal', to })
    throw err
  }
  audit('ok', { to })
  return { ok: true }
}

/** Shows or hides the typing indicator in a chat on the caller's list. */
export function setTyping(core: Core, caller: Caller, chat: string, on: boolean, ctx: Ctx = {}): Promise<ActionResult> {
  return presence(core, caller, chat, 'typing', ctx, to => core.backend.setTyping(to, on), { on })
}

/** Marks a chat on the caller's list as read. */
export function markRead(core: Core, caller: Caller, chat: string, ctx: Ctx = {}): Promise<ActionResult> {
  return presence(core, caller, chat, 'read', ctx, to => core.backend.markRead(to))
}
