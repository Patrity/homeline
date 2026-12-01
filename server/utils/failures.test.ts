import { describe, expect, it } from 'vitest'
import { createFailureLimiter, failureBucket, FAILURE_LIMIT, MAX_BUCKETS, SWEEP_INTERVAL_MS } from './failures'

function movableClock(start = Date.UTC(2026, 5, 1)) {
  let now = start
  return { clock: () => new Date(now), advance(ms: number) { now += ms } }
}

function lockOut(limiter: ReturnType<typeof createFailureLimiter>, address: string) {
  for (let i = 0; i < FAILURE_LIMIT; i++) limiter.fail(address)
}

describe('failureBucket', () => {
  // One host on IPv6 usually holds a whole /64, so counting per address would let it rotate without limit.
  it('buckets IPv6 by /64', () => {
    expect(failureBucket('2001:db8:1:2::1')).toBe(failureBucket('2001:db8:1:2:ffff:ffff:ffff:ffff'))
    expect(failureBucket('2001:db8:1:2::1')).not.toBe(failureBucket('2001:db8:1:3::1'))
    expect(failureBucket('2001:DB8:0001:0002:0:0:0:1')).toBe(failureBucket('2001:db8:1:2::1'))
  })
  it('buckets IPv4 and IPv4-mapped IPv6 by the full address', () => {
    expect(failureBucket('::ffff:192.0.2.10')).toBe(failureBucket('192.0.2.10'))
    expect(failureBucket('192.0.2.10')).not.toBe(failureBucket('192.0.2.11'))
  })
  it('keeps anything that is not an IP address as it is', () => {
    expect(failureBucket('unknown')).toBe('unknown')
  })
})

describe('createFailureLimiter', () => {
  it('locks out a whole IPv6 /64 together', () => {
    const { clock } = movableClock()
    const limiter = createFailureLimiter(clock)
    for (let i = 0; i < FAILURE_LIMIT; i++) limiter.fail(`2001:db8:1:2::${i + 1}`)
    expect(limiter.check('2001:db8:1:2::abcd').ok).toBe(false)
    expect(limiter.check('2001:db8:1:3::1').ok).toBe(true)
  })
  it('locks out an IPv4 address whether it arrives plain or IPv4-mapped', () => {
    const { clock } = movableClock()
    const limiter = createFailureLimiter(clock)
    for (let i = 0; i < FAILURE_LIMIT; i++) limiter.fail(i % 2 ? '192.0.2.10' : '::ffff:192.0.2.10')
    expect(limiter.check('192.0.2.10').ok).toBe(false)
    expect(limiter.check('::ffff:192.0.2.10').ok).toBe(false)
  })
  // Memory is bounded however many addresses an attacker uses.
  it(`tracks at most ${MAX_BUCKETS} buckets, evicting the oldest first`, () => {
    const { clock } = movableClock()
    const limiter = createFailureLimiter(clock)
    lockOut(limiter, '192.0.2.10')
    expect(limiter.check('192.0.2.10').ok).toBe(false)
    // Distinct /64s inside the documentation prefix 2001:db8::/32.
    for (let i = 0; i < MAX_BUCKETS; i++) limiter.fail(`2001:db8:${(i >> 16).toString(16)}:${(i & 0xffff).toString(16)}::1`)
    expect(limiter.stats().buckets).toBe(MAX_BUCKETS)
    expect(limiter.check('192.0.2.10').ok).toBe(true)
  })
  // A sweep walks every bucket; doing it on every failure would make each bad request cost time proportional to the map.
  it('sweeps expired buckets at most once a minute', () => {
    const { clock, advance } = movableClock()
    const limiter = createFailureLimiter(clock)
    for (let i = 0; i < 100; i++) limiter.fail(`192.0.2.${i}`)
    expect(limiter.stats().sweeps).toBe(0)
    advance(SWEEP_INTERVAL_MS)
    limiter.fail('198.51.100.1')
    limiter.fail('198.51.100.2')
    expect(limiter.stats().sweeps).toBe(1)
    advance(SWEEP_INTERVAL_MS - 1)
    limiter.fail('198.51.100.3')
    expect(limiter.stats().sweeps).toBe(1)
    advance(1)
    limiter.fail('198.51.100.4')
    expect(limiter.stats().sweeps).toBe(2)
  })
  it('drops buckets whose failures have all aged out when it sweeps', () => {
    const { clock, advance } = movableClock()
    const limiter = createFailureLimiter(clock)
    for (let i = 0; i < 100; i++) limiter.fail(`192.0.2.${i}`)
    advance(600_001)
    limiter.fail('198.51.100.1')
    expect(limiter.stats().buckets).toBe(1)
  })
})
