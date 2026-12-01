import { and, count, eq, gt, gte, min } from 'drizzle-orm'
import type { Core } from '../index'
import { messages } from '../db/schema'
import { recipientAllowed } from '../addresses'
import { nextLocalMidnight, startOfLocalDay } from '../clock'
import type { Caller, Recipient } from '../types'
import { getCaller } from './callers'

export type Refusal =
  | { status: 403; code: 'permission_denied' | 'recipient_not_allowed'; message: string }
  | { status: 400; code: 'message_too_long' | 'empty_message'; message: string }
  | { status: 429; code: 'rate_limited' | 'daily_cap_reached'; message: string; retryAfterSeconds: number }

const MINUTE_MS = 60_000

function secondsUntil(target: number, now: number): number {
  return Math.max(1, Math.ceil((target - now) / 1000))
}

function countSince(core: Core, callerId: string, since: number, inclusive: boolean): { n: number; oldest: number | null } {
  const bound = inclusive ? gte(messages.acceptedAt, since) : gt(messages.acceptedAt, since)
  const row = core.db
    .select({ n: count(), oldest: min(messages.acceptedAt) })
    .from(messages)
    .where(and(eq(messages.callerId, callerId), bound))
    .get()
  return { n: row?.n ?? 0, oldest: row?.oldest ?? null }
}

/** Checks, in this order: permission, recipient, empty text, length, per-minute rate, daily cap. Reads counts from `messages`. Writes nothing. */
export function checkSend(core: Core, caller: Caller, to: Recipient, text: string): { ok: true } | { ok: false; refusal: Refusal } {
  const refuse = (refusal: Refusal) => ({ ok: false as const, refusal })
  if (!caller.permissions.has('send')) {
    return refuse({ status: 403, code: 'permission_denied', message: 'this caller does not have the send permission' })
  }
  if (!recipientAllowed(to, caller.recipients, caller.anyone)) {
    return refuse({ status: 403, code: 'recipient_not_allowed', message: 'this caller may not message that recipient' })
  }
  if (text.trim() === '') {
    return refuse({ status: 400, code: 'empty_message', message: 'the message is empty' })
  }
  const length = [...(caller.prefix ?? '') + text].length
  if (length > caller.maxLength) {
    return refuse({ status: 400, code: 'message_too_long', message: `the message is ${length} characters with its prefix; the limit is ${caller.maxLength}` })
  }
  const now = core.clock()
  const nowMs = now.getTime()
  const minute = countSince(core, caller.id, nowMs - MINUTE_MS, false)
  if (minute.n >= caller.ratePerMinute && minute.oldest !== null) {
    return refuse({
      status: 429,
      code: 'rate_limited',
      message: `rate limit of ${caller.ratePerMinute} a minute reached`,
      retryAfterSeconds: secondsUntil(minute.oldest + MINUTE_MS, nowMs),
    })
  }
  const today = countSince(core, caller.id, startOfLocalDay(now).getTime(), true)
  if (today.n >= caller.dailyCap) {
    return refuse({
      status: 429,
      code: 'daily_cap_reached',
      message: `daily cap of ${caller.dailyCap} reached`,
      retryAfterSeconds: secondsUntil(nextLocalMidnight(now).getTime(), nowMs),
    })
  }
  return { ok: true }
}

/** Counts for GET /me. */
export function usageToday(core: Core, caller: Caller): { messagesToday: number; dailyCap: number; lastMinute: number; ratePerMinute: number } {
  const now = core.clock()
  return {
    messagesToday: countSince(core, caller.id, startOfLocalDay(now).getTime(), true).n,
    dailyCap: caller.dailyCap,
    lastMinute: countSince(core, caller.id, now.getTime() - MINUTE_MS, false).n,
    ratePerMinute: caller.ratePerMinute,
  }
}

/** Before each send attempt: the reason this queued message must not go out now, or null. Caps are NOT rechecked. */
export function recheckBeforeAttempt(core: Core, callerId: string, to: Recipient): null | 'caller_revoked' | 'caller_expired' | 'permission_removed' | 'recipient_not_allowed' {
  const caller = getCaller(core, callerId)
  if (!caller || caller.revokedAt !== null) return 'caller_revoked'
  if (caller.expiresAt !== null && caller.expiresAt.getTime() <= core.clock().getTime()) return 'caller_expired'
  if (!caller.permissions.has('send')) return 'permission_removed'
  if (!recipientAllowed(to, caller.recipients, caller.anyone)) return 'recipient_not_allowed'
  return null
}
