import { isIP } from 'node:net'
import type { Clock } from '../../core/clock'

export const FAILURE_LIMIT = 10
export const FAILURE_WINDOW_MS = 600_000
/** Most buckets tracked at once; when full, the bucket whose last failure is oldest is dropped first. */
export const MAX_BUCKETS = 50_000
/** Buckets whose failures have all aged out are swept at most this often. */
export const SWEEP_INTERVAL_MS = 60_000

export interface FailureLimiter {
  check(address: string): { ok: true } | { ok: false; retryAfterSeconds: number }
  fail(address: string): void
  /** For diagnostics: buckets tracked now, and sweeps run so far. */
  stats(): { buckets: number; sweeps: number }
}

const IPV4_MAPPED = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i

/** The first four 16-bit groups of an IPv6 address, or null when it does not parse. */
function ipv6Prefix64(address: string): string | null {
  const halves = address.split('::')
  if (halves.length > 2) return null
  const groups = (part: string): string[] | null => {
    if (part === '') return []
    const out: string[] = []
    for (const g of part.split(':')) {
      if (g.includes('.')) {
        // An embedded IPv4 tail is two groups; it only ever falls in the last 64 bits.
        out.push('0', '0')
      }
      else {
        if (!/^[0-9a-f]{1,4}$/i.test(g)) return null
        out.push(g)
      }
    }
    return out
  }
  const head = groups(halves[0]!)
  const tail = halves.length === 2 ? groups(halves[1]!) : []
  if (!head || !tail) return null
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0
  if (fill < 0) return null
  const all = [...head, ...Array<string>(fill).fill('0'), ...tail]
  if (all.length !== 8) return null
  return all.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(':')
}

/** The bucket failures are counted in: an IPv4 address (plain or IPv4-mapped) as it is, an IPv6 address by its /64, anything else unchanged. */
export function failureBucket(address: string): string {
  const trimmed = address.trim().toLowerCase().replace(/%.*$/, '')
  const mapped = IPV4_MAPPED.exec(trimmed)
  if (mapped) return mapped[1]!
  if (isIP(trimmed) === 6) {
    const prefix = ipv6Prefix64(trimmed)
    if (prefix) return `${prefix}::/64`
  }
  return isIP(trimmed) === 4 ? trimmed : address
}

/** Counts failed credentials per bucket over a sliding window, in memory, with bounded size and work. */
export function createFailureLimiter(clock: Clock): FailureLimiter {
  // Insertion order is kept as "least recently failed first": a bucket is moved to the end on each failure.
  const buckets = new Map<string, number[]>()
  let lastSweep = clock().getTime()
  let sweeps = 0

  /** The bucket's failure times still inside the window, oldest first; forgets the bucket when none are left. */
  function recent(bucket: string, now: number): number[] {
    const kept = (buckets.get(bucket) ?? []).filter(at => at > now - FAILURE_WINDOW_MS)
    if (kept.length) buckets.set(bucket, kept)
    else buckets.delete(bucket)
    return kept
  }

  function sweepIfDue(now: number): void {
    if (now - lastSweep < SWEEP_INTERVAL_MS) return
    lastSweep = now
    sweeps++
    for (const [bucket, times] of buckets) {
      if (times[times.length - 1]! <= now - FAILURE_WINDOW_MS) buckets.delete(bucket)
    }
  }

  return {
    check(address) {
      const now = clock().getTime()
      const times = recent(failureBucket(address), now)
      if (times.length < FAILURE_LIMIT) return { ok: true }
      // Allowed again once enough of the oldest failures leave the window to drop below the limit.
      const freesAt = times[times.length - FAILURE_LIMIT]! + FAILURE_WINDOW_MS
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((freesAt - now) / 1000)) }
    },
    fail(address) {
      const now = clock().getTime()
      sweepIfDue(now)
      const bucket = failureBucket(address)
      const times = recent(bucket, now)
      buckets.delete(bucket)
      if (buckets.size >= MAX_BUCKETS) {
        const oldest = buckets.keys().next()
        if (!oldest.done) buckets.delete(oldest.value)
      }
      times.push(now)
      // Only the newest FAILURE_LIMIT times matter to check().
      if (times.length > FAILURE_LIMIT) times.splice(0, times.length - FAILURE_LIMIT)
      buckets.set(bucket, times)
    },
    stats() {
      return { buckets: buckets.size, sweeps }
    },
  }
}

/** The one failure limiter for the process: the gate counts bad keys on it, and /api/mcp counts bad access tokens on it. */
export const failureLimiter = createFailureLimiter(() => new Date())
