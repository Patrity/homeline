import { and, eq, inArray } from 'drizzle-orm'
import type { Core } from '../index'
import { parseRecipient, recipientAllowed, recipientKey } from '../addresses'
import { actorOf, recordAudit } from '../audit/audit'
import { BackendUnavailable } from '../backend/types'
import { getCaller } from '../callers/callers'
import { callers, messages } from '../db/schema'
import { inboundMessageId } from '../events/ids'
import type { Address, BackendMessage, Caller, Recipient, Tapback } from '../types'

export const THREAD_PAGE_DEFAULT = 25
export const THREAD_PAGE_MAX = 50

export interface ThreadItem {
  id: string // `msg_…` when Homeline sent it, otherwise `in_…`
  type: 'message' | 'tapback'
  at: Date
  fromMe: boolean
  from: Address | null // the other person's address when !fromMe
  sentBy: string | null // name of the caller that sent it through Homeline
  text: string | null // null for a tapback
  /** True for every text except a message this same caller sent through Homeline: anyone else may have written it. */
  untrusted: boolean
  targetMessageId: string | null
  tapback: Tapback | null
  removed: boolean
}

export type ChatsResult =
  | { ok: true; chats: Recipient[]; anyone: boolean }
  | { ok: false; status: 403; code: 'permission_denied'; message: string }

export type ThreadResult =
  | { ok: true; items: ThreadItem[]; nextBefore: number | null }
  | { ok: false; status: 400; code: 'invalid_chat' | 'invalid'; message: string }
  | { ok: false; status: 403; code: 'permission_denied' | 'recipient_not_allowed'; message: string }
  | { ok: false; status: 503; code: 'backend_unavailable'; message: string; retryAfterSeconds: number }

type Ctx = { clientAddress?: string | null }

/** The same value the events read gives a caller to wait before retrying. */
const RETRY_AFTER_SECONDS = 5

const PERMISSION_MESSAGE = 'this caller does not have the read permission'
const NOT_ALLOWED_MESSAGE = 'this chat is not on the caller\'s list'

/** Lists the chats this caller may read: its own list as stored. The backend's chats are not listed in this version. */
export function listChats(core: Core, caller: Caller, ctx: Ctx = {}): ChatsResult {
  const actor = actorOf(caller)
  if (!caller.permissions.has('read')) {
    recordAudit(core, { actor, action: 'chats.list', result: 'refused', reason: 'permission_denied', clientAddress: ctx.clientAddress })
    return { ok: false, status: 403, code: 'permission_denied', message: PERMISSION_MESSAGE }
  }
  recordAudit(core, { actor, action: 'chats.list', result: 'ok', clientAddress: ctx.clientAddress, detail: { count: caller.recipients.length } })
  return { ok: true, chats: caller.recipients.map(r => ({ ...r })), anyone: caller.anyone }
}

function isWhole(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

/** Why the caller as stored now may not read `chat`, or null when it may. */
function refusal(core: Core, callerId: string, chat: Recipient): 'permission_denied' | 'recipient_not_allowed' | null {
  const fresh = getCaller(core, callerId)
  if (!fresh || fresh.id !== callerId || fresh.revokedAt !== null) return 'permission_denied'
  if (fresh.expiresAt !== null && fresh.expiresAt.getTime() <= core.clock().getTime()) return 'permission_denied'
  if (!fresh.permissions.has('read')) return 'permission_denied'
  return recipientAllowed(chat, fresh.recipients, fresh.anyone) ? null : 'recipient_not_allowed'
}

/**
 * One page of a chat's thread for `caller`, newest first. The whole thread is visible, including what other callers
 * sent, each message labelled with the caller that sent it. The chat is the boundary, not the caller. The backend is
 * asked only after the caller has been checked, and the caller is checked again before any text is returned.
 * Text is never logged or stored; the audit entry holds a count only.
 */
export async function readChat(
  core: Core,
  caller: Caller,
  chat: string,
  opts: { limit?: number; before?: number },
  ctx: Ctx = {},
): Promise<ThreadResult> {
  const actor = actorOf(caller)
  const audit = (result: 'ok' | 'refused' | 'error', extra: { reason?: string; to?: Recipient; detail?: Record<string, unknown> }) =>
    recordAudit(core, { actor, action: 'chat.read', result, clientAddress: ctx.clientAddress, ...extra })
  const refuse = (code: 'permission_denied' | 'recipient_not_allowed', to?: Recipient): ThreadResult => {
    audit('refused', { reason: code, ...(to ? { to } : {}) })
    return { ok: false, status: 403, code, message: code === 'permission_denied' ? PERMISSION_MESSAGE : NOT_ALLOWED_MESSAGE }
  }

  // 1. permission
  if (!caller.permissions.has('read')) return refuse('permission_denied')

  // 2. input
  const parsed = parseRecipient(chat)
  if (!parsed.ok) {
    audit('refused', { reason: 'invalid_chat' })
    return { ok: false, status: 400, code: 'invalid_chat', message: 'chat must be an address in international form, an email address, or chat:<id>' }
  }
  const recipient = parsed.recipient
  const { limit = THREAD_PAGE_DEFAULT, before } = opts
  if (!isWhole(limit, 1, THREAD_PAGE_MAX)) {
    audit('refused', { reason: 'invalid', to: recipient })
    return { ok: false, status: 400, code: 'invalid', message: `limit must be a whole number from 1 to ${THREAD_PAGE_MAX}` }
  }
  if (before !== undefined && !isWhole(before, 1, Number.MAX_SAFE_INTEGER)) {
    audit('refused', { reason: 'invalid', to: recipient })
    return { ok: false, status: 400, code: 'invalid', message: 'before must be a whole number of milliseconds greater than 0' }
  }

  // 3. the chat is on the caller's list
  if (!recipientAllowed(recipient, caller.recipients, caller.anyone)) return refuse('recipient_not_allowed', recipient)

  // 4. the backend
  let found: BackendMessage[]
  try {
    found = await core.backend.chatMessages(recipient, { limit, ...(before !== undefined ? { before: new Date(before) } : {}) })
  } catch (err) {
    if (err instanceof BackendUnavailable) {
      audit('error', { reason: 'backend_unavailable', to: recipient })
      return { ok: false, status: 503, code: 'backend_unavailable', message: 'the messaging server cannot be reached; try again shortly', retryAfterSeconds: RETRY_AFTER_SECONDS }
    }
    throw err
  }

  // 5. judge the caller as stored now
  const why = refusal(core, caller.id, recipient)
  if (why) return refuse(why, recipient)

  // 6. only this chat, and nothing that is neither a message nor a tapback
  const key = recipientKey(recipient)
  const kept = found.filter(m => m.chat !== null && recipientKey(m.chat) === key && m.association?.kind !== 'other')

  // 7. map
  const guids = new Set<string>()
  for (const m of kept) {
    if (m.isFromMe) guids.add(m.guid)
    if (m.association?.kind === 'tapback') guids.add(m.association.targetGuid)
  }
  const ours = new Map<string, { id: string; callerId: string }>()
  if (guids.size > 0) {
    const rows = core.db.select({ id: messages.id, callerId: messages.callerId, guid: messages.backendGuid }).from(messages)
      // Only messages sent in this chat: a tapback may name a message of another chat, whose id and sender are not this reader's to see.
      .where(and(
        inArray(messages.backendGuid, [...guids]),
        eq(messages.toKind, recipient.kind),
        eq(messages.toValue, recipient.kind === 'address' ? recipient.address : recipient.chatId),
      )).all()
    for (const r of rows) if (r.guid !== null) ours.set(r.guid, { id: r.id, callerId: r.callerId })
  }
  const names = new Map<string, string>()
  for (const id of new Set([...ours.values()].map(o => o.callerId))) {
    const row = core.db.select({ name: callers.name }).from(callers).where(eq(callers.id, id)).get()
    if (row) names.set(id, row.name)
  }
  const idFor = (guid: string) => ours.get(guid)?.id ?? inboundMessageId(guid)

  const items: ThreadItem[] = kept.map((m) => {
    const own = m.isFromMe ? ours.get(m.guid) : undefined
    const tapback = m.association?.kind === 'tapback' ? m.association : null
    return {
      id: idFor(m.guid),
      type: tapback ? 'tapback' : 'message',
      at: m.createdAt,
      fromMe: m.isFromMe,
      from: m.isFromMe ? null : m.sender,
      sentBy: own ? (names.get(own.callerId) ?? null) : null,
      text: tapback ? null : m.text,
      untrusted: !tapback && own?.callerId !== caller.id,
      targetMessageId: tapback ? idFor(tapback.targetGuid) : null,
      tapback: tapback ? tapback.tapback : null,
      removed: tapback ? tapback.removed : false,
    }
  })

  // 8. paging: the oldest message the backend returned, when it filled the page
  const nextBefore = found.length === limit ? Math.min(...found.map(m => m.createdAt.getTime())) : null

  // 9. audit: a count, never text
  audit('ok', { to: recipient, detail: { count: items.length } })
  return { ok: true, items, nextBefore }
}
