import type { H3Event } from 'h3'
import { actorOf, recordAudit, type AuditInput } from '../../core/audit/audit'
import { getCaller } from '../../core/callers/callers'
import type { ThreadItem } from '../../core/chats/read'
import type { OutEvent } from '../../core/events/read'
import type { Core } from '../../core/index'
import type { whoami } from '../../core/messages/send'
import type { Caller, Message, MessageStatus, Recipient } from '../../core/types'
import { useCore } from './core'

type ErrorBody = { error: { code: string; message: string } }

export function errorBody(code: string, message: string): ErrorBody {
  return { error: { code, message } }
}

/** Logs an unexpected error by name and code only: its message can quote message text or configuration. */
export function logUnexpected(event: H3Event, err: unknown): void {
  const name = err instanceof Error ? err.name : 'unknown error'
  const code = err instanceof Error ? (err as { code?: unknown }).code : undefined
  console.error(`[homeline] ${event.method} ${event.path.split('?')[0]} failed: ${name}${typeof code === 'string' ? ` (${code})` : ''}`)
}

/** Logs an unexpected error (see logUnexpected) and answers 500 without detail. */
export function internalError(event: H3Event, err: unknown): ErrorBody {
  logUnexpected(event, err)
  setResponseStatus(event, 500)
  return errorBody('internal', 'Internal error')
}

/**
 * An authenticated API route. The gate has already checked the key; this refuses a request that somehow
 * arrived without a caller, waits for the core, and turns anything unexpected into a bare 500. (The /api/mcp
 * routes, which also take an access token, use defineMcpHandler in server/mcp/bearer.ts.)
 */
export function defineApiHandler<T>(handler: (event: H3Event, caller: Caller, core: Core) => T | Promise<T>) {
  return defineEventHandler(async (event): Promise<T | ErrorBody> => {
    try {
      const caller = event.context.caller
      if (!caller) {
        setResponseStatus(event, 401)
        setResponseHeader(event, 'www-authenticate', 'Bearer')
        return errorBody('unauthenticated', 'An Authorization header with a Bearer key is required.')
      }
      let core: Core
      try {
        core = await useCore()
      }
      catch {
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

/** The answer to "who am I", as GET /api/v1/me and the MCP whoami tool give it. */
export function serialiseMe(me: ReturnType<typeof whoami>): Record<string, unknown> {
  return {
    name: me.name,
    kind: me.kind,
    permissions: me.permissions,
    anyone: me.anyone,
    recipients: me.recipients,
    limits: { rate_per_minute: me.limits.ratePerMinute, daily_cap: me.limits.dailyCap, max_length: me.limits.maxLength },
    prefix: me.prefix,
    expires_at: me.expiresAt ? me.expiresAt.toISOString() : null,
    usage: { messages_today: me.usage.messagesToday, tapbacks_today: me.usage.tapbacksToday, last_minute: me.usage.lastMinute },
  }
}

/** How a recipient is shown to callers: the address, or `chat:<id>` for a group. */
export function recipientText(r: Recipient): string {
  return r.kind === 'address' ? r.address : `chat:${r.chatId}`
}

export interface SerialisedMessage {
  id: string; status: MessageStatus; to: string; text: string; failure_reason: string | null
  created_at: string; expires_at: string; sent_at: string | null
  delivered_at: string | null; read_at: string | null
}

export function serialiseMessage(m: Message): SerialisedMessage {
  return {
    id: m.id,
    status: m.status,
    to: recipientText(m.to),
    text: m.text,
    failure_reason: m.failureReason,
    created_at: m.acceptedAt.toISOString(),
    expires_at: m.expiresAt.toISOString(),
    sent_at: m.sentAt ? m.sentAt.toISOString() : null,
    delivered_at: m.deliveredAt ? m.deliveredAt.toISOString() : null,
    read_at: m.readAt ? m.readAt.toISOString() : null,
  }
}

/**
 * The answer to a send that was accepted. 201 for a new message and 200 for a replay, while the message is sent
 * or still queued. A message that has already failed answers 502 with the reason and the message, so a script
 * that looks only at the status code does not read a text that never went as a success.
 */
export function sendResponse(message: Message, replay: boolean):
  | { status: 200 | 201; body: SerialisedMessage }
  | { status: 502; body: ErrorBody & { message: SerialisedMessage } } {
  const serialised = serialiseMessage(message)
  if (message.status === 'failed') {
    return { status: 502, body: { ...errorBody('send_failed', message.failureReason ?? 'failed'), message: serialised } }
  }
  return { status: replay ? 200 : 201, body: serialised }
}

/** An event as it goes on the wire: snake_case keys, dates as ISO strings, fields an event does not have left out. */
export function serialiseEvent(e: OutEvent): Record<string, unknown> {
  const out: Record<string, unknown> = {
    seq: e.seq,
    type: e.type,
    at: e.at.toISOString(),
    chat: e.chat,
    from: e.from,
    message_id: e.messageId,
  }
  if (e.text !== undefined) out.text = e.text
  if (e.untrusted !== undefined) out.untrusted = e.untrusted
  if (e.tapback !== undefined) out.tapback = e.tapback
  if (e.removed !== undefined) out.removed = e.removed
  if (e.targetMessageId !== undefined) out.target_message_id = e.targetMessageId
  if (e.targetSentBy !== undefined) out.target_sent_by = e.targetSentBy
  return out
}

/** A thread item as it goes on the wire. `untrusted` appears only when true, and a tapback carries no `text`. */
export function serialiseThreadItem(item: ThreadItem): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: item.id,
    type: item.type,
    at: item.at.toISOString(),
    from_me: item.fromMe,
    from: item.from,
    sent_by: item.sentBy,
  }
  if (item.type === 'message') {
    out.text = item.text
    if (item.untrusted) out.untrusted = true
  }
  else {
    out.tapback = item.tapback
    out.removed = item.removed
    out.target_message_id = item.targetMessageId
  }
  return out
}

/** Sets the status of a failed core result, and Retry-After when it carries one; returns the error body. */
export function failureBody(
  event: H3Event,
  result: { status: number; code: string; message: string; retryAfterSeconds?: number },
): ErrorBody {
  setResponseStatus(event, result.status)
  if (result.retryAfterSeconds !== undefined && (result.status === 429 || result.status === 503)) {
    setResponseHeader(event, 'retry-after', result.retryAfterSeconds)
  }
  return errorBody(result.code, result.message)
}

/**
 * The JSON object in a request body: `{ ok: true, value: undefined }` for no body, `{ ok: false }` when the body is
 * not JSON or not an object. Reading the body is an await, so a caller must be reloaded afterwards (see freshCaller).
 */
export async function readJsonObject(event: H3Event): Promise<{ ok: true; value: Record<string, unknown> | undefined } | { ok: false }> {
  const raw = await readRawBody(event, 'utf8')
  if (raw === undefined || raw.trim() === '') return { ok: true, value: undefined }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  }
  catch {
    return { ok: false }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { ok: false }
  return { ok: true, value: parsed as Record<string, unknown> }
}

/**
 * The caller as stored now, or null when it is gone, revoked or expired. A route that has awaited anything since
 * authentication (reading a body) calls this before handing the caller to a core function that trusts it. A refusal
 * is audited here, since the core function never runs.
 *
 * Its permissions are those stored now that `caller` also held: a caller can be narrower than its record (an access
 * token grants only the record's permissions that are among its scopes), and reloading may take a permission away but
 * never gives one back.
 */
export function freshCaller(core: Core, caller: Caller, action: AuditInput['action'], clientAddress: string | null): Caller | null {
  const fresh = getCaller(core, caller.id)
  const usable = fresh !== null && fresh.id === caller.id && fresh.revokedAt === null
    && (fresh.expiresAt === null || fresh.expiresAt.getTime() > core.clock().getTime())
  if (usable) return { ...fresh, permissions: new Set([...fresh.permissions].filter(p => caller.permissions.has(p))) }
  recordAudit(core, { actor: actorOf(caller), action, result: 'refused', reason: 'permission_denied', clientAddress })
  return null
}

export const REVOKED_BODY = errorBody('permission_denied', 'this caller is no longer allowed to make this request')
