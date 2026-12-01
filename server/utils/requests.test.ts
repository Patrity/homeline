import { describe, expect, it } from 'vitest'
import { createRequestLimiter, MAX_OPEN_WAITS, REQUESTS_PER_MINUTE } from './requests'

const T0 = 1_000_000

describe('createRequestLimiter: take', () => {
  it('lets 120 requests through in a window and refuses the 121st, once flagged as first', () => {
    expect(REQUESTS_PER_MINUTE).toBe(120)
    const limiter = createRequestLimiter()
    for (let i = 0; i < 120; i++) expect(limiter.take('c1', T0 + i)).toEqual({ ok: true })
    const refused = limiter.take('c1', T0 + 1_000)
    expect(refused).toMatchObject({ ok: false, first: true })
    if (!refused.ok) {
      expect(refused.retryAfterSeconds).toBeGreaterThanOrEqual(1)
      expect(refused.retryAfterSeconds).toBeLessThanOrEqual(60)
      expect(refused.retryAfterSeconds).toBe(59)
    }
    expect(limiter.take('c1', T0 + 2_000)).toMatchObject({ ok: false, first: false })
    expect(limiter.take('c1', T0 + 3_000)).toMatchObject({ ok: false, first: false })
  })

  it('starts a new window 60 seconds after the first request, and flags the next refusal as first again', () => {
    const limiter = createRequestLimiter({ perMinute: 2 })
    limiter.take('c1', T0)
    limiter.take('c1', T0 + 10_000)
    expect(limiter.take('c1', T0 + 59_999)).toMatchObject({ ok: false, first: true })
    expect(limiter.take('c1', T0 + 60_000)).toEqual({ ok: true })
    expect(limiter.take('c1', T0 + 61_000)).toEqual({ ok: true })
    expect(limiter.take('c1', T0 + 62_000)).toMatchObject({ ok: false, first: true })
  })

  // The clock can step backwards (a time correction); a caller must not stay refused until it catches up.
  it('starts a new window when the clock is earlier than the window it holds', () => {
    const limiter = createRequestLimiter({ perMinute: 1 })
    const t = 10_000_000
    expect(limiter.take('c1', t).ok).toBe(true)
    expect(limiter.take('c1', t + 1).ok).toBe(false)
    expect(limiter.take('c1', t - 3_600_000).ok).toBe(true)
  })

  it('does not share a count between callers', () => {
    const limiter = createRequestLimiter({ perMinute: 1 })
    expect(limiter.take('a', T0)).toEqual({ ok: true })
    expect(limiter.take('a', T0 + 1)).toMatchObject({ ok: false })
    expect(limiter.take('b', T0 + 2)).toEqual({ ok: true })
  })
})

describe('createRequestLimiter: holdWait', () => {
  it('gives two slots and then null, and a freed slot can be taken again', () => {
    expect(MAX_OPEN_WAITS).toBe(2)
    const limiter = createRequestLimiter()
    const a = limiter.holdWait('c1')
    const b = limiter.holdWait('c1')
    expect(a).toBeTypeOf('function')
    expect(b).toBeTypeOf('function')
    expect(limiter.holdWait('c1')).toBeNull()
    expect(limiter.holdWait('c2')).toBeTypeOf('function')
    a!()
    expect(limiter.holdWait('c1')).toBeTypeOf('function')
  })

  it('frees a slot once however many times its function is called', () => {
    const limiter = createRequestLimiter()
    const a = limiter.holdWait('c1')!
    limiter.holdWait('c1')
    a()
    a()
    a()
    expect(limiter.holdWait('c1')).toBeTypeOf('function')
    expect(limiter.holdWait('c1')).toBeNull()
  })
})
