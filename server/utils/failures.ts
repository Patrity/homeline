import type { Clock } from '../../core/clock'

export const FAILURE_LIMIT = 10
export const FAILURE_WINDOW_MS = 600_000
/** Above this many tracked addresses, a failure also sweeps addresses whose failures have all aged out. */
const SWEEP_ABOVE = 10_000

export interface FailureLimiter {
  check(address: string): { ok: true } | { ok: false; retryAfterSeconds: number }
  fail(address: string): void
}

/** Counts failed credentials per client address over a sliding window, in memory. */
export function createFailureLimiter(clock: Clock): FailureLimiter {
  const failures = new Map<string, number[]>()

  /** The address's failure times still inside the window, oldest first; forgets the address when none are left. */
  function recent(address: string, now: number): number[] {
    const kept = (failures.get(address) ?? []).filter(at => at > now - FAILURE_WINDOW_MS)
    if (kept.length) failures.set(address, kept)
    else failures.delete(address)
    return kept
  }

  return {
    check(address) {
      const now = clock().getTime()
      const times = recent(address, now)
      if (times.length < FAILURE_LIMIT) return { ok: true }
      // Allowed again once enough of the oldest failures leave the window to drop below the limit.
      const freesAt = times[times.length - FAILURE_LIMIT]! + FAILURE_WINDOW_MS
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((freesAt - now) / 1000)) }
    },
    fail(address) {
      const now = clock().getTime()
      const times = recent(address, now)
      times.push(now)
      failures.set(address, times)
      if (failures.size > SWEEP_ABOVE) {
        for (const other of [...failures.keys()]) recent(other, now)
      }
    },
  }
}
