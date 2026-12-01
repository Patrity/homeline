import { mkdirSync } from 'node:fs'
import { openDb, migrate, type Db } from './db/client'
import type { Config } from './config'
import type { Clock } from './clock'
import type { Backend } from './backend/types'
import { createFakeBackend } from './backend/fake'
import { createBlueBubblesBackend } from './backend/bluebubbles/client'
import { createHealth, type Health } from './backend/health'

export interface Core {
  config: Config
  db: Db
  clock: Clock
  backend: Backend
  health: Health
  /** Per-instance flags; used by the queue in Task 8. */
  state: { ticking: boolean }
}

export function createCore(opts: { config: Config; db?: Db; clock?: Clock; backend?: Backend }): Core {
  let db = opts.db
  if (!db) {
    // Created owner-only when missing; an existing directory keeps its mode.
    mkdirSync(opts.config.dataDir, { recursive: true, mode: 0o700 })
    db = openDb(`${opts.config.dataDir}/homeline.db`)
    migrate(db, opts.config.migrationsDir ?? undefined)
  }
  const clock = opts.clock ?? (() => new Date())
  let backend = opts.backend
  if (!backend) {
    if (opts.config.backend === 'fake') backend = createFakeBackend(clock)
    else backend = createBlueBubblesBackend({ url: opts.config.blueBubblesUrl, password: opts.config.blueBubblesPassword })
  }
  return {
    config: opts.config,
    db,
    clock,
    backend,
    health: createHealth(backend, clock),
    state: { ticking: false },
  }
}
