import { and, count, eq, gt, gte, inArray, min } from 'drizzle-orm'
import type { Core } from '../index'
import { actions, messages } from '../db/schema'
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

export type ActionKind = 'tapback' | 'typing' | 'read'

/** What an `actions` row can hold: a caller's kind, or 'unconfirmed' for a tapback whose outcome is unknown. */
type StoredActionKind = ActionKind | 'unconfirmed'

/** Counts a caller's messages and actions since a time. `actionKinds` limits which actions count. */
function countSince(
  core: Core, callerId: string, since: number, inclusive: boolean, actionKinds: readonly StoredActionKind[] = ['tapback', 'typing', 'read', 'unconfirmed'],
): { n: number; oldest: number | null; messages: number; actions: number } {
  const bound = inclusive ? gte(messages.acceptedAt, since) : gt(messages.acceptedAt, since)
  const m = core.db
    .select({ n: count(), oldest: min(messages.acceptedAt) })
    .from(messages)
    .where(and(eq(messages.callerId, callerId), bound))
    .get()
  const actionBound = inclusive ? gte(actions.at, since) : gt(actions.at, since)
  const a = actionKinds.length === 0
    ? { n: 0, oldest: null }
    : core.db
        .select({ n: count(), oldest: min(actions.at) })
        .from(actions)
        .where(and(eq(actions.callerId, callerId), actionBound, inArray(actions.kind, [...actionKinds])))
        .get()
  const times = [m?.oldest, a?.oldest].filter((t): t is number => typeof t === 'number')
  return {
    n: (m?.n ?? 0) + (a?.n ?? 0),
    oldest: times.length ? Math.min(...times) : null,
    messages: m?.n ?? 0,
    actions: a?.n ?? 0,
  }
}

function rateAndCap(core: Core, caller: Caller, includeDaily: boolean): { ok: true } | { ok: false; refusal: Refusal } {
  const now = core.clock()
  const nowMs = now.getTime()
  const minute = countSince(core, caller.id, nowMs - MINUTE_MS, false)
  if (minute.n >= caller.ratePerMinute && minute.oldest !== null) {
    return { ok: false, refusal: {
      status: 429,
      code: 'rate_limited',
      message: `rate limit of ${caller.ratePerMinute} a minute reached`,
      retryAfterSeconds: secondsUntil(minute.oldest + MINUTE_MS, nowMs),
    } }
  }
  if (includeDaily) {
    const today = countSince(core, caller.id, startOfLocalDay(now).getTime(), true, ['tapback'])
    if (today.n >= caller.dailyCap) {
      return { ok: false, refusal: {
        status: 429,
        code: 'daily_cap_reached',
        message: `daily cap of ${caller.dailyCap} reached`,
        retryAfterSeconds: secondsUntil(nextLocalMidnight(now).getTime(), nowMs),
      } }
    }
  }
  return { ok: true }
}

/** Checks, in this order: permission, recipient, empty text, length, per-minute rate, daily cap. Reads counts from `messages` and `actions`. Writes nothing. */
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
  return rateAndCap(core, caller, true)
}

/** Checks, in this order: permission, recipient, per-minute rate, and for a tapback the daily cap. Writes nothing. */
export function checkAction(core: Core, caller: Caller, kind: ActionKind, chat: Recipient): { ok: true } | { ok: false; refusal: Refusal } {
  const needed = kind === 'tapback' ? 'react' : 'presence'
  if (!caller.permissions.has(needed)) {
    return { ok: false, refusal: { status: 403, code: 'permission_denied', message: `this caller does not have the ${needed} permission` } }
  }
  if (!recipientAllowed(chat, caller.recipients, caller.anyone)) {
    return { ok: false, refusal: { status: 403, code: 'recipient_not_allowed', message: 'this caller may not use that chat' } }
  }
  return rateAndCap(core, caller, kind === 'tapback')
}

/** Counts one action against the caller's limits, at the clock's now. Returns its id. */
export function recordAction(core: Core, callerId: string, kind: ActionKind): number {
  return core.db.insert(actions).values({ callerId, kind, at: core.clock().getTime() }).returning({ id: actions.id }).get().id
}

/** Takes an action back out of the counts, for a call that did not go through. */
export function forgetAction(core: Core, id: number): void {
  core.db.delete(actions).where(eq(actions.id, id)).run()
}

/**
 * Marks a counted tapback whose outcome is unknown (the backend could not be reached). It keeps counting against the
 * per-minute rate, and stops counting toward the daily cap.
 */
export function unconfirmAction(core: Core, id: number): void {
  core.db.update(actions).set({ kind: 'unconfirmed' }).where(eq(actions.id, id)).run()
}

/** Counts for GET /me. */
export function usageToday(core: Core, caller: Caller): { messagesToday: number; tapbacksToday: number; dailyCap: number; lastMinute: number; ratePerMinute: number } {
  const now = core.clock()
  const today = countSince(core, caller.id, startOfLocalDay(now).getTime(), true, ['tapback'])
  return {
    messagesToday: today.messages,
    tapbacksToday: today.actions,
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
