import type { Core } from '../index'
import { MIN_EXPIRY_SECONDS } from '../config'
import { parseRecipient } from '../addresses'
import { actorOf, recordAudit } from '../audit/audit'
import { checkSend, usageToday } from '../callers/limits'
import type { Caller, Message, Permission, Recipient } from '../types'
import { bodyHash, lookupIdempotent, rememberIdempotent } from './idempotency'
import { IMMEDIATE_WAIT_MS, attempt, enqueue, loadMessage } from './queue'

export interface SendInput { to: string; text: string; expiresInSeconds?: number }
export type SendResult =
  | { ok: true; message: Message; replay: boolean }
  | { ok: false; status: 400; code: 'invalid_recipient' | 'invalid_expiry' | 'invalid_idempotency_key' | 'message_too_long' | 'empty_message'; message: string }
  | { ok: false; status: 403; code: 'permission_denied' | 'recipient_not_allowed'; message: string }
  | { ok: false; status: 409; code: 'idempotency_conflict'; message: string }
  | { ok: false; status: 429; code: 'rate_limited' | 'daily_cap_reached'; message: string; retryAfterSeconds: number }
  | { ok: false; status: 503; code: 'backend_unsupported'; message: string }

type Ctx = { idempotencyKey?: string; clientAddress?: string | null }

const MAX_KEY_LENGTH = 255
/** How often the accept step is tried when another request holds the same Idempotency-Key at that moment. */
const MAX_ACCEPT_PASSES = 3

/** Thrown inside the accept transaction to roll it back when a concurrent request already holds the key. */
class KeyTaken extends Error {}

/** The name and code of an error, never its message: a message can quote message text or configuration. */
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown error'
  const code = (err as { code?: unknown }).code
  return typeof code === 'string' ? `${err.name} (${code})` : err.name
}

/**
 * Waits for the first attempt for at most `IMMEDIATE_WAIT_MS` of real time; the attempt keeps running if the wait ends first.
 * Never rejects: the message is already committed and the queue will try it again, so a failure of this attempt
 * (whenever it comes) is logged and must not turn an accepted message into an error for the caller.
 */
async function attemptWithin(core: Core, id: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const wait = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, IMMEDIATE_WAIT_MS)
    timer.unref()
  })
  const first = attempt(core, id).then(
    () => undefined,
    (err: unknown) => console.error(`[homeline] first send attempt failed: ${describeError(err)}`),
  )
  try {
    await Promise.race([first, wait])
  }
  finally {
    clearTimeout(timer)
  }
}

type Refused = Extract<SendResult, { ok: false }>

/** The most text, in Unicode code points, the audit log keeps for a send that was not accepted. */
export const MAX_REFUSED_TEXT = 4_000

/** `text` cut to MAX_REFUSED_TEXT code points, with its full length in code points when it was cut. */
function clipRefusedText(text: string): { text: string; cutFrom: number | null } {
  // A string has at least as many UTF-16 units as code points, so a short one needs no counting.
  if (text.length <= MAX_REFUSED_TEXT) return { text, cutFrom: null }
  const points = [...text]
  if (points.length <= MAX_REFUSED_TEXT) return { text, cutFrom: null }
  return { text: points.slice(0, MAX_REFUSED_TEXT).join(''), cutFrom: points.length }
}

/**
 * Records the one audit entry for a call that did not send: the text as the caller sent it, and the recipient when it parsed.
 * Refused text counts against no limit, so it is cut to MAX_REFUSED_TEXT code points; `detail` then says so and holds the full length.
 */
function refuse(core: Core, caller: Caller, input: SendInput, ctx: Ctx, outcome: Refused, to?: Recipient): Refused {
  const text = typeof input.text === 'string' ? clipRefusedText(input.text) : null
  const detail: Record<string, unknown> = {}
  if (to === undefined && typeof input.to === 'string') detail.to = input.to.slice(0, 200)
  if (text && text.cutFrom !== null) {
    detail.truncated = true
    detail.length = text.cutFrom
  }
  recordAudit(core, {
    actor: actorOf(caller),
    action: 'message.send',
    result: outcome.status === 503 ? 'error' : 'refused',
    reason: outcome.code,
    ...(to !== undefined ? { to } : {}),
    ...(text ? { text: text.text } : {}),
    clientAddress: ctx.clientAddress,
    ...(Object.keys(detail).length > 0 ? { detail } : {}),
  })
  return outcome
}

export async function sendMessage(core: Core, caller: Caller, input: SendInput, ctx: Ctx): Promise<SendResult> {
  /** The recipient for an audit entry written before the recipient step has run. */
  const recipientIfValid = (): Recipient | undefined => {
    const parsed = parseRecipient(input.to)
    return parsed.ok ? parsed.recipient : undefined
  }

  // 0. A key that was sent must be usable: ignoring it would leave the caller believing its retries are safe.
  const key = ctx.idempotencyKey
  if (key !== undefined && (key.trim() === '' || key.length > MAX_KEY_LENGTH)) {
    return refuse(core, caller, input, ctx, { ok: false, status: 400, code: 'invalid_idempotency_key', message: `the Idempotency-Key must be 1 to ${MAX_KEY_LENGTH} characters and not blank` }, recipientIfValid())
  }
  const hash = bodyHash(input)

  for (let pass = 1; pass <= MAX_ACCEPT_PASSES; pass++) {
    // 1. Idempotency lookup.
    if (key !== undefined) {
      const found = lookupIdempotent(core, caller.id, key)
      if (found) {
        if (found.bodyHash !== hash) {
          return refuse(core, caller, input, ctx, { ok: false, status: 409, code: 'idempotency_conflict', message: 'this Idempotency-Key was already used with a different request' }, recipientIfValid())
        }
        const original = loadMessage(core, found.messageId)
        if (original) {
          recordAudit(core, { actor: actorOf(caller), action: 'message.replay', result: 'ok', to: original.to, messageId: original.id, clientAddress: ctx.clientAddress })
          return { ok: true, message: original, replay: true }
        }
      }
    }

    // 2. Recipient.
    const parsed = parseRecipient(input.to)
    if (!parsed.ok) {
      return refuse(core, caller, input, ctx, { ok: false, status: 400, code: 'invalid_recipient', message: 'the recipient is not valid; phone numbers must be in E.164 form, for example +15555550100' })
    }
    const to = parsed.recipient

    // 3. Expiry.
    const expiresInSeconds = input.expiresInSeconds ?? core.config.defaultExpirySeconds
    if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < MIN_EXPIRY_SECONDS || expiresInSeconds > core.config.maxExpirySeconds) {
      return refuse(core, caller, input, ctx, { ok: false, status: 400, code: 'invalid_expiry', message: `expiresInSeconds must be a whole number from ${MIN_EXPIRY_SECONDS} to ${core.config.maxExpirySeconds}` }, to)
    }

    // 4. Unsupported server.
    if (core.health.last()?.state === 'unsupported') {
      return refuse(core, caller, input, ctx, { ok: false, status: 503, code: 'backend_unsupported', message: 'the BlueBubbles server is older than the supported version' }, to)
    }

    // 5. Limits.
    const text = `${caller.prefix ?? ''}${input.text}`
    const checked = checkSend(core, caller, to, input.text)
    if (!checked.ok) {
      return refuse(core, caller, input, ctx, { ok: false, ...checked.refusal }, to)
    }

    // 6. Accept: row, idempotency key and audit entry together (no await in here).
    let message: Message
    try {
      message = core.db.transaction(() => {
        const accepted = enqueue(core, { callerId: caller.id, to, text, expiresAt: new Date(core.clock().getTime() + expiresInSeconds * 1000) })
        if (key !== undefined && !rememberIdempotent(core, caller.id, key, hash, accepted.id)) throw new KeyTaken()
        recordAudit(core, { actor: actorOf(caller), action: 'message.send', result: 'ok', to, messageId: accepted.id, text, clientAddress: ctx.clientAddress })
        return accepted
      })
    }
    catch (err) {
      if (err instanceof KeyTaken) continue
      throw err
    }

    // 7. First attempt, waiting at most IMMEDIATE_WAIT_MS.
    await attemptWithin(core, message.id)
    return { ok: true, message: loadMessage(core, message.id) ?? message, replay: false }
  }

  // The key was held on every pass and never yielded a message to replay. Nothing was accepted.
  return refuse(core, caller, input, ctx, { ok: false, status: 409, code: 'idempotency_conflict', message: 'this Idempotency-Key is in use by another request; try again' }, recipientIfValid())
}

export type GetResult =
  | { ok: true; message: Message }
  | { ok: false; status: 403; code: 'permission_denied'; message: string }
  | { ok: false; status: 404; code: 'not_found'; message: string }

/**
 * A caller's own message. The caller needs the `send` or the `read` permission; without one it is refused before
 * the message is looked for, so the answer says nothing about whether the message exists. Records `message.read`.
 */
export function getMessage(core: Core, caller: Caller, id: string, ctx: { clientAddress?: string | null } = {}): GetResult {
  const actor = actorOf(caller)
  if (!caller.permissions.has('send') && !caller.permissions.has('read')) {
    recordAudit(core, { actor, action: 'message.read', result: 'refused', reason: 'permission_denied', clientAddress: ctx.clientAddress })
    return { ok: false, status: 403, code: 'permission_denied', message: 'this caller has neither the send nor the read permission' }
  }
  const found = loadMessage(core, id)
  if (!found || found.callerId !== caller.id) {
    recordAudit(core, { actor, action: 'message.read', result: 'refused', reason: 'not_found', clientAddress: ctx.clientAddress })
    return { ok: false, status: 404, code: 'not_found', message: 'No such message.' }
  }
  recordAudit(core, { actor, action: 'message.read', result: 'ok', to: found.to, messageId: found.id, clientAddress: ctx.clientAddress })
  return { ok: true, message: found }
}

/** Records `me.read`. */
export function whoami(core: Core, caller: Caller, ctx: { clientAddress?: string | null } = {}): {
  name: string; kind: 'key' | 'oauth'; permissions: Permission[]; anyone: boolean; recipients: string[]
  limits: { ratePerMinute: number; dailyCap: number; maxLength: number }; prefix: string | null; expiresAt: Date | null
  usage: { messagesToday: number; tapbacksToday: number; lastMinute: number }
} {
  recordAudit(core, { actor: actorOf(caller), action: 'me.read', result: 'ok', clientAddress: ctx.clientAddress })
  const usage = usageToday(core, caller)
  return {
    name: caller.name,
    kind: caller.kind,
    permissions: [...caller.permissions],
    anyone: caller.anyone,
    recipients: caller.recipients.map(r => (r.kind === 'address' ? r.address : `chat:${r.chatId}`)),
    limits: { ratePerMinute: caller.ratePerMinute, dailyCap: caller.dailyCap, maxLength: caller.maxLength },
    prefix: caller.prefix,
    expiresAt: caller.expiresAt,
    usage: { messagesToday: usage.messagesToday, tapbacksToday: usage.tapbacksToday, lastMinute: usage.lastMinute },
  }
}
