import { loadConfig } from './config'
import { migrate, openDb } from './db/client'
import { createFakeBackend } from './backend/fake'
import { createCore, type Core } from './index'

/** In-memory migrated DB and a clock the test can move. `core.backend` is the fake. `env` adds settings, read as loadConfig reads them. */
export function createTestCore(opts: { now?: Date; env?: Record<string, string> } = {}): Core & { setNow(d: Date): void; advance(ms: number): void } {
  let now = opts.now ?? new Date('2026-06-01T12:00:00Z')
  const db = openDb(':memory:')
  migrate(db)
  const clock = () => new Date(now)
  const core = createCore({ config: loadConfig({ ...opts.env, HOMELINE_BACKEND: 'fake' }), db, clock, backend: createFakeBackend(clock) })
  return Object.assign(core, {
    setNow(d: Date) { now = new Date(d) },
    advance(ms: number) { now = new Date(now.getTime() + ms) },
  })
}

/** Recipients every test file shares. */
export const person = { kind: 'address', address: '+15555550100' } as const
export const stranger = { kind: 'address', address: '+15555550199' } as const
