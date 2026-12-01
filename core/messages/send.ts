import type { Core } from '../index'
import { parseRecipient } from '../addresses'
import { actorOf, recordAudit } from '../audit/audit'
import { checkSend, usageToday } from '../callers/limits'
import type { Caller, Message, Permission, Recipient } from '../types'
import { bodyHash, lookupIdempotent, rememberIdempotent } from './idempotency'
import { IMMEDIATE_WAIT_MS, attempt, enqueue, loadMessage } from './queue'

export interface SendInput { to: string; text: string; expiresInSeconds?: number }
export type SendResult =
  | { ok: true; message: Message; replay: boolean }
  | { ok: false; status: 400; code: 'invalid_recipient' | 'invalid_expiry' | 'message_too_long' | 'empty_message'; message: string }
  | { ok: false; status: 403; code: 'permission_denied' | 'recipient_not_allowed'; message: string }
  | { ok: false; status: 409; code: 'idempotency_conflict'; message: string }
  | { ok: false; status: 429; code: 'rate_limited' | 'daily_cap_reached'; message: string; retryAfterSeconds: number }
  | { ok: false; status: 503; code: 'backend_unsupported'; message: string }

type Ctx = { idempotencyKey?: string; clientAddress?: string | null }

const MIN_EXPIRY_SECONDS = 10
const MAX_KEY_LENGTH = 255

/** Thrown inside the accept transaction to roll it back when a concurrent request already holds the key. */
class KeyTaken extends Error {}

/** Waits for the first attempt for at most `IMMEDIATE_WAIT_MS` of real time; the attempt keeps running if the wait ends first. */
async function attemptWithin(core: Core, id: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const wait = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, IMMEDIATE_WAIT_MS)
    timer.unref()
  })
  try {
    await Promise.race([attempt(core, id).then(() => undefined), wait])
  }
  finally {
    clearTimeout(timer)
  }
}

type Refused = Extract<SendResult, { ok: false }>

/** Records the one audit entry for a call that did not send: the text as the caller sent it, and the recipient when it parsed. */
function refuse(core: Core, caller: Caller, input: SendInput, ctx: Ctx, outcome: Refused, to?: Recipient): Refused {
  const detail = to === undefined && typeof input.to === 'string' ? { to: input.to.slice(0, 200) } : undefined
  recordAudit(core, {
    actor: actorOf(caller),
    action: 'message.send',
    result: outcome.status === 503 ? 'error' : 'refused',
    reason: outcome.code,
    ...(to !== undefined ? { to } : {}),
    ...(typeof input.text === 'string' ? { text: input.text } : {}),
    clientAddress: ctx.clientAddress,
    ...(detail ? { detail } : {}),
  })
  return outcome
}

export async function sendMessage(core: Core, caller: Caller, input: SendInput, ctx: Ctx): Promise<SendResult> {
  const key = ctx.idempotencyKey !== undefined && ctx.idempotencyKey.length >= 1 && ctx.idempotencyKey.length <= MAX_KEY_LENGTH
    ? ctx.idempotencyKey
    : undefined
  const hash = bodyHash(input)

  for (;;) {
    // 1. Idempotency lookup.
    if (key !== undefined) {
      const found = lookupIdempotent(core, caller.id, key)
      if (found) {
        if (found.bodyHash !== hash) {
          const parsedTo = parseRecipient(input.to)
          return refuse(core, caller, input, ctx, { ok: false, status: 409, code: 'idempotency_conflict', message: 'this Idempotency-Key was already used with a different request' }, parsedTo.ok ? parsedTo.recipient : undefined)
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
}

/** A caller's own message, or null. Records `message.read`. */
export function getMessage(core: Core, caller: Caller, id: string, ctx: { clientAddress?: string | null } = {}): Message | null {
  const found = loadMessage(core, id)
  const own = found && found.callerId === caller.id ? found : null
  recordAudit(core, own
    ? { actor: actorOf(caller), action: 'message.read', result: 'ok', to: own.to, messageId: own.id, clientAddress: ctx.clientAddress }
    : { actor: actorOf(caller), action: 'message.read', result: 'refused', reason: 'not_found', clientAddress: ctx.clientAddress })
  return own
}

/** Records `me.read`. */
export function whoami(core: Core, caller: Caller, ctx: { clientAddress?: string | null } = {}): {
  name: string; kind: 'key' | 'oauth'; permissions: Permission[]; anyone: boolean; recipients: string[]
  limits: { ratePerMinute: number; dailyCap: number; maxLength: number }; prefix: string | null; expiresAt: Date | null
  usage: { messagesToday: number; lastMinute: number }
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
    usage: { messagesToday: usage.messagesToday, lastMinute: usage.lastMinute },
  }
}
