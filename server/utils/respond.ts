import type { H3Event } from 'h3'
import type { OutEvent } from '../../core/events/read'
import type { Core } from '../../core/index'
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
 * arrived without a caller, waits for the core, and turns anything unexpected into a bare 500.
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
