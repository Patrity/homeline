import { actorOf, recordAudit } from '../../core/audit/audit'
import type { Core } from '../../core/index'
import type { Caller } from '../../core/types'

export const REQUESTS_PER_MINUTE = 120
export const MAX_OPEN_WAITS = 2
const WINDOW_MS = 60_000

export interface RequestLimiter {
  /** Counts one request. `first` is true for the first refusal of a window. */
  take(callerId: string, now: number): { ok: true } | { ok: false; retryAfterSeconds: number; first: boolean }
  /** Reserves one long-poll for the caller. Returns the function that frees it, or null when the caller holds MAX_OPEN_WAITS. */
  holdWait(callerId: string): (() => void) | null
}

interface Window {
  start: number
  count: number
  refused: boolean
}

/** Counts requests per caller in fixed 60-second windows, and the long-polls each caller holds open. In memory. */
export function createRequestLimiter(opts: { perMinute?: number; maxWaits?: number } = {}): RequestLimiter {
  const perMinute = opts.perMinute ?? REQUESTS_PER_MINUTE
  const maxWaits = opts.maxWaits ?? MAX_OPEN_WAITS
  const windows = new Map<string, Window>()
  const waits = new Map<string, number>()

  return {
    take(callerId, now) {
      // Windows that have ended are dropped whenever the map is touched; so is one that starts after `now`,
      // which means the clock stepped backwards.
      for (const [id, w] of windows) {
        if (now - w.start >= WINDOW_MS || now < w.start) windows.delete(id)
      }
      let w = windows.get(callerId)
      if (!w) {
        w = { start: now, count: 0, refused: false }
        windows.set(callerId, w)
      }
      if (w.count < perMinute) {
        w.count++
        return { ok: true }
      }
      const first = !w.refused
      w.refused = true
      const retryAfterSeconds = Math.min(60, Math.max(1, Math.ceil((w.start + WINDOW_MS - now) / 1000)))
      return { ok: false, retryAfterSeconds, first }
    },
    holdWait(callerId) {
      const open = waits.get(callerId) ?? 0
      if (open >= maxWaits) return null
      waits.set(callerId, open + 1)
      let freed = false
      return () => {
        if (freed) return
        freed = true
        const left = (waits.get(callerId) ?? 1) - 1
        if (left <= 0) waits.delete(callerId)
        else waits.set(callerId, left)
      }
    },
  }
}

/** The one limiter for the process: the gate counts requests on it and the events route holds long-polls on it. */
export const requestLimiter = createRequestLimiter()

/** The audit entry for the first request of a window that a caller's request limit refused. */
export function recordRequestLimited(core: Core, caller: Caller, clientAddress: string | null): void {
  recordAudit(core, { actor: actorOf(caller), action: 'request.limited', result: 'refused', reason: 'too_many_requests', clientAddress })
}
