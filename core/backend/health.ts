import type { Clock } from '../clock'
import type { Backend, BackendInfo } from './types'

export const MIN_BACKEND_VERSION = '1.9.12'

export type HealthState =
  | { state: 'ok'; info: BackendInfo }
  | { state: 'down'; error: string }
  | { state: 'unsupported'; info: BackendInfo } // version below MIN_BACKEND_VERSION
  | { state: 'helper_disconnected'; info: BackendInfo } // Private API off or helper not connected

export interface Health {
  /** Cached for 30 s; `force` bypasses the cache. Never throws. */
  check(force?: boolean): Promise<HealthState>
  last(): HealthState | null
  /** When `last()` was checked, or null before the first check. */
  checkedAt(): Date | null
}

const CACHE_MS = 30_000

function parseVersion(v: string): number[] | null {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v.trim())
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}

export function versionAtLeast(version: string, minimum: string): boolean {
  const a = parseVersion(version)
  const b = parseVersion(minimum)
  if (!a || !b) return false
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i]! > b[i]!
  }
  return true
}

export function createHealth(backend: Backend, clock: Clock): Health {
  let latest: HealthState | null = null
  let checkedAt = 0

  return {
    async check(force = false) {
      const now = clock().getTime()
      if (!force && latest && now - checkedAt >= 0 && now - checkedAt < CACHE_MS) return latest
      let state: HealthState
      try {
        const info = await backend.info()
        if (!versionAtLeast(info.version, MIN_BACKEND_VERSION)) state = { state: 'unsupported', info }
        else if (!info.privateApi || !info.helperConnected) state = { state: 'helper_disconnected', info }
        else state = { state: 'ok', info }
      } catch (err) {
        state = { state: 'down', error: err instanceof Error ? err.message : String(err) }
      }
      latest = state
      checkedAt = now
      return state
    },
    last() {
      return latest
    },
    checkedAt() {
      return latest === null ? null : new Date(checkedAt)
    },
  }
}
