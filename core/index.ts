import { openDb, migrate, type Db } from './db/client'
import type { Config } from './config'
import type { Clock } from './clock'

// Placeholders until the backend arrives in Task 7, which replaces both.
export type Backend = object
export type Health = object

export interface Core {
  config: Config
  db: Db
  clock: Clock
  backend: Backend
  health: Health
  /** Per-instance flags; used by the queue in Task 8. */
  state: { ticking: boolean }
}

function notYet(name: string): never {
  throw new Error(`core.${name} is not available yet: the backend arrives in Task 7`)
}

function stub(name: string): object {
  return new Proxy({}, {
    get: () => notYet(name),
    set: () => notYet(name),
    has: () => notYet(name),
    ownKeys: () => notYet(name),
    getOwnPropertyDescriptor: () => notYet(name),
  })
}

export function createCore(opts: { config: Config; db?: Db; clock?: Clock; backend?: Backend }): Core {
  let db = opts.db
  if (!db) {
    db = openDb(`${opts.config.dataDir}/homeline.db`)
    migrate(db)
  }
  return {
    config: opts.config,
    db,
    clock: opts.clock ?? (() => new Date()),
    backend: opts.backend ?? stub('backend'),
    health: stub('health'),
    state: { ticking: false },
  }
}
