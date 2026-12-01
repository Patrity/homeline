import { describe, expect, it } from 'vitest'
import { createTestCore, person, stranger } from '../testing'
import type { Core } from '../index'
import type { Caller } from '../types'
import { messages } from '../db/schema'
import { newId } from '../ids'
import { createCaller, revokeCaller, updateCaller } from './callers'
import { checkAction, checkSend, forgetAction, recheckBeforeAttempt, recordAction, unconfirmAction, usageToday } from './limits'

let counter = 0
/** Inserts an accepted message row directly, so counts can be set up at any time. */
function accept(core: Core, caller: Caller, at: Date): void {
  core.db.insert(messages).values({
    id: newId('msg'),
    callerId: caller.id,
    toKind: person.kind,
    toValue: person.address,
    text: 'hi',
    status: 'sent',
    tempId: `temp-${counter++}`,
    acceptedAt: at.getTime(),
    expiresAt: at.getTime() + 3_600_000,
    nextAttemptAt: at.getTime(),
  }).run()
}

describe('checkSend', () => {
  it('refuses in order: permission, recipient, empty, length', () => {
    const core = createTestCore()
    const none = createCaller(core, { kind: 'key', name: 'none', recipients: [person] }).caller
    expect(checkSend(core, none, person, 'hi')).toMatchObject({ ok: false, refusal: { status: 403, code: 'permission_denied' } })
    const c = createCaller(core, { kind: 'key', name: 'c', permissions: ['send'], recipients: [person], maxLength: 10, prefix: '[x] ' }).caller
    expect(checkSend(core, c, stranger, 'hi')).toMatchObject({ ok: false, refusal: { status: 403, code: 'recipient_not_allowed' } })
    expect(checkSend(core, c, person, '   ')).toMatchObject({ ok: false, refusal: { status: 400, code: 'empty_message' } })
    expect(checkSend(core, c, person, '123456')).toEqual({ ok: true }) // 4 + 6 = 10
    expect(checkSend(core, c, person, '1234567')).toMatchObject({ ok: false, refusal: { code: 'message_too_long' } })
  })
  it('counts length in code points, not UTF-16 units', () => {
    const core = createTestCore()
    const c = createCaller(core, { kind: 'key', name: 'c', permissions: ['send'], recipients: [person], maxLength: 3 }).caller
    expect(checkSend(core, c, person, '👍👍👍')).toEqual({ ok: true })
  })
  it('applies the per-minute rate with a retry time', () => {
    const core = createTestCore({ now: new Date(2026, 5, 15, 12, 0, 0) })
    const c = createCaller(core, { kind: 'key', name: 'c', permissions: ['send'], recipients: [person], ratePerMinute: 2 }).caller
    accept(core, c, new Date(2026, 5, 15, 11, 59, 20)); accept(core, c, new Date(2026, 5, 15, 11, 59, 50))
    expect(checkSend(core, c, person, 'hi')).toMatchObject({ ok: false, refusal: { status: 429, code: 'rate_limited', retryAfterSeconds: 20 } })
    core.advance(20_000)
    expect(checkSend(core, c, person, 'hi')).toEqual({ ok: true })
  })
  it('applies the daily cap by local calendar day', () => {
    const core = createTestCore({ now: new Date(2026, 5, 15, 23, 59, 0) })
    const c = createCaller(core, { kind: 'key', name: 'c', permissions: ['send'], recipients: [person], dailyCap: 2, ratePerMinute: 600 }).caller
    accept(core, c, new Date(2026, 5, 15, 0, 0, 0)); accept(core, c, new Date(2026, 5, 15, 9, 0, 0))
    expect(checkSend(core, c, person, 'hi')).toMatchObject({ ok: false, refusal: { status: 429, code: 'daily_cap_reached', retryAfterSeconds: 60 } })
    core.setNow(new Date(2026, 5, 16, 0, 0, 0))
    expect(checkSend(core, c, person, 'hi')).toEqual({ ok: true })
  })
})

describe('usageToday', () => {
  it('reports the counts and the limits', () => {
    const core = createTestCore({ now: new Date(2026, 5, 15, 12, 0, 0) })
    const c = createCaller(core, { kind: 'key', name: 'c', permissions: ['send'], recipients: [person], dailyCap: 9, ratePerMinute: 4 }).caller
    accept(core, c, new Date(2026, 5, 15, 8, 0, 0)); accept(core, c, new Date(2026, 5, 15, 11, 59, 30))
    expect(usageToday(core, c)).toEqual({ messagesToday: 2, tapbacksToday: 0, dailyCap: 9, lastMinute: 1, ratePerMinute: 4 })
  })
})

describe('actions', () => {
  const caller = (core: Core, extra: Record<string, unknown> = {}) =>
    createCaller(core, { kind: 'key', name: 'c', permissions: ['send', 'react', 'presence'], recipients: [person], ...extra }).caller

  it('refuses a tapback without react, and typing and read without presence', () => {
    const core = createTestCore()
    const c = createCaller(core, { kind: 'key', name: 'c', permissions: ['send'], recipients: [person] }).caller
    for (const kind of ['tapback', 'typing', 'read'] as const) {
      expect(checkAction(core, c, kind, person)).toMatchObject({ ok: false, refusal: { status: 403, code: 'permission_denied' } })
    }
  })
  it('refuses a chat not on the list, after the permission check', () => {
    const core = createTestCore()
    const c = caller(core)
    expect(checkAction(core, c, 'tapback', stranger)).toMatchObject({ ok: false, refusal: { status: 403, code: 'recipient_not_allowed' } })
    const none = createCaller(core, { kind: 'key', name: 'none', recipients: [person] }).caller
    expect(checkAction(core, none, 'typing', stranger)).toMatchObject({ ok: false, refusal: { code: 'permission_denied' } })
  })
  it('shares the per-minute rate with messages, and a minute later both pass', () => {
    const core = createTestCore({ now: new Date(2026, 5, 15, 12, 0, 0) })
    const c = caller(core, { ratePerMinute: 3 })
    accept(core, c, new Date(2026, 5, 15, 11, 59, 50)); accept(core, c, new Date(2026, 5, 15, 11, 59, 55))
    recordAction(core, c.id, 'typing')
    expect(checkAction(core, c, 'read', person)).toMatchObject({ ok: false, refusal: { status: 429, code: 'rate_limited' } })
    expect(checkSend(core, c, person, 'hi')).toMatchObject({ ok: false, refusal: { status: 429, code: 'rate_limited' } })
    core.advance(61_000)
    expect(checkAction(core, c, 'read', person)).toEqual({ ok: true })
    expect(checkSend(core, c, person, 'hi')).toEqual({ ok: true })
  })
  it('takes the retry time from the oldest counted row of either table', () => {
    const core = createTestCore({ now: new Date(2026, 5, 15, 12, 0, 0) })
    const c = caller(core, { ratePerMinute: 2 })
    core.setNow(new Date(2026, 5, 15, 11, 59, 30))
    recordAction(core, c.id, 'typing')
    accept(core, c, new Date(2026, 5, 15, 11, 59, 50))
    core.setNow(new Date(2026, 5, 15, 12, 0, 0))
    expect(checkAction(core, c, 'read', person)).toMatchObject({ refusal: { retryAfterSeconds: 30 } })
    expect(checkSend(core, c, person, 'hi')).toMatchObject({ refusal: { retryAfterSeconds: 30 } })
    // Now the message is the oldest.
    const core2 = createTestCore({ now: new Date(2026, 5, 15, 12, 0, 0) })
    const c2 = caller(core2, { ratePerMinute: 2 })
    accept(core2, c2, new Date(2026, 5, 15, 11, 59, 20))
    core2.setNow(new Date(2026, 5, 15, 11, 59, 45))
    recordAction(core2, c2.id, 'read')
    core2.setNow(new Date(2026, 5, 15, 12, 0, 0))
    expect(checkAction(core2, c2, 'typing', person)).toMatchObject({ refusal: { retryAfterSeconds: 20 } })
  })
  it('counts messages and tapbacks, not typing, toward the daily cap', () => {
    const core = createTestCore({ now: new Date(2026, 5, 15, 12, 0, 0) })
    const c = caller(core, { dailyCap: 2, ratePerMinute: 600 })
    accept(core, c, new Date(2026, 5, 15, 9, 0, 0))
    recordAction(core, c.id, 'typing')
    expect(checkAction(core, c, 'tapback', person)).toEqual({ ok: true })
    recordAction(core, c.id, 'tapback')
    expect(checkAction(core, c, 'tapback', person)).toMatchObject({ ok: false, refusal: { status: 429, code: 'daily_cap_reached' } })
    expect(checkSend(core, c, person, 'hi')).toMatchObject({ ok: false, refusal: { status: 429, code: 'daily_cap_reached' } })
    expect(checkAction(core, c, 'typing', person)).toEqual({ ok: true })
    expect(checkAction(core, c, 'read', person)).toEqual({ ok: true })
  })
  it('a recorded typing call alone does not use up the daily cap', () => {
    const core = createTestCore({ now: new Date(2026, 5, 15, 12, 0, 0) })
    const c = caller(core, { dailyCap: 1, ratePerMinute: 600 })
    recordAction(core, c.id, 'typing'); recordAction(core, c.id, 'read')
    expect(checkSend(core, c, person, 'hi')).toEqual({ ok: true })
  })
  it('forgetAction removes the row from both counts', () => {
    const core = createTestCore({ now: new Date(2026, 5, 15, 12, 0, 0) })
    const c = caller(core, { dailyCap: 1, ratePerMinute: 1 })
    const id = recordAction(core, c.id, 'tapback')
    expect(checkSend(core, c, person, 'hi')).toMatchObject({ ok: false })
    forgetAction(core, id)
    expect(checkSend(core, c, person, 'hi')).toEqual({ ok: true })
    expect(usageToday(core, c)).toMatchObject({ tapbacksToday: 0, lastMinute: 0 })
  })
  // A tapback of unknown outcome may have been applied, so it counts against the rate; it must not use up the daily cap that sends share.
  it('an unconfirmed action counts in the last minute and not in the day', () => {
    const core = createTestCore({ now: new Date(2026, 5, 15, 12, 0, 0) })
    const c = caller(core, { dailyCap: 1, ratePerMinute: 2 })
    unconfirmAction(core, recordAction(core, c.id, 'tapback'))
    expect(usageToday(core, c)).toMatchObject({ tapbacksToday: 0, lastMinute: 1 })
    expect(checkSend(core, c, person, 'hi')).toEqual({ ok: true })
    unconfirmAction(core, recordAction(core, c.id, 'tapback'))
    expect(checkSend(core, c, person, 'hi')).toMatchObject({ ok: false, refusal: { code: 'rate_limited' } })
    core.advance(60_000)
    expect(usageToday(core, c)).toMatchObject({ tapbacksToday: 0, lastMinute: 0 })
    expect(checkSend(core, c, person, 'hi')).toEqual({ ok: true })
  })
  it('usageToday reports tapbacksToday and a lastMinute that includes actions', () => {
    const core = createTestCore({ now: new Date(2026, 5, 15, 12, 0, 0) })
    const c = caller(core)
    accept(core, c, new Date(2026, 5, 15, 11, 59, 30))
    recordAction(core, c.id, 'tapback'); recordAction(core, c.id, 'typing')
    expect(usageToday(core, c)).toMatchObject({ messagesToday: 1, tapbacksToday: 1, lastMinute: 3 })
  })
})

// The remaining day is 23 or 25 hours long here, so seconds to midnight is not 86400 minus seconds since midnight.
describe('daily cap on daylight-saving days', () => {
  it('resets at local midnight on a 23-hour day (2026-03-08) and a 25-hour day (2026-11-01)', () => {
    for (const [y, m, d] of [[2026, 2, 8], [2026, 10, 1]] as const) {
      const core = createTestCore({ now: new Date(y, m, d, 0, 45, 0) })
      const c = createCaller(core, { kind: 'key', name: 'c', permissions: ['send'], recipients: [person], dailyCap: 1, ratePerMinute: 600 }).caller
      accept(core, c, new Date(y, m, d, 0, 30, 0))
      const r = checkSend(core, c, person, 'hi')
      expect(r).toMatchObject({ ok: false, refusal: { code: 'daily_cap_reached' } })
      const seconds = (new Date(y, m, d + 1, 0, 0, 0).getTime() - new Date(y, m, d, 0, 45, 0).getTime()) / 1000
      expect((r as { refusal: { retryAfterSeconds: number } }).refusal.retryAfterSeconds).toBe(seconds)
      core.setNow(new Date(y, m, d + 1, 0, 0, 0))
      expect(checkSend(core, c, person, 'hi')).toEqual({ ok: true })
    }
  })
})

describe('recheckBeforeAttempt', () => {
  it('names why a queued message must not go out', () => {
    const core = createTestCore({ now: new Date('2026-06-01T12:00:00Z') })
    const c = createCaller(core, { kind: 'key', name: 'c', permissions: ['send'], recipients: [person], expiresAt: new Date('2026-06-02T00:00:00Z') }).caller
    expect(recheckBeforeAttempt(core, c.id, person)).toBeNull()
    updateCaller(core, c.id, { recipients: [] })
    expect(recheckBeforeAttempt(core, c.id, person)).toBe('recipient_not_allowed')
    updateCaller(core, c.id, { recipients: [person], permissions: [] })
    expect(recheckBeforeAttempt(core, c.id, person)).toBe('permission_removed')
    updateCaller(core, c.id, { permissions: ['send'] })
    core.setNow(new Date('2026-06-02T00:00:01Z'))
    expect(recheckBeforeAttempt(core, c.id, person)).toBe('caller_expired')
    revokeCaller(core, c.id)
    expect(recheckBeforeAttempt(core, c.id, person)).toBe('caller_revoked')
  })
  it('reports a caller that no longer exists as revoked', () => {
    const core = createTestCore()
    expect(recheckBeforeAttempt(core, 'clr_missing', person)).toBe('caller_revoked')
  })
})
