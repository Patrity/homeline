import { chmodSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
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
  /** Per-instance state. `ticking`: the queue is running a tick. `eventWaiters`: called once, then removed, when an event is next recorded. `catchingUp`: a catch-up scan is running. `feedConnected`: the live feed is up. `lastFeedEventAt`: when the feed last delivered a message or update. */
  state: { ticking: boolean; eventWaiters: Set<() => void>; catchingUp: boolean; feedConnected: boolean; lastFeedEventAt: Date | null }
}

/** Sets a database file, and its `-wal` and `-shm` files when they exist, to mode 0600. */
function restrictToOwner(file: string): void {
  for (const path of [file, `${file}-wal`, `${file}-shm`]) {
    if (existsSync(path)) chmodSync(path, 0o600)
  }
}

export function createCore(opts: { config: Config; db?: Db; clock?: Clock; backend?: Backend }): Core {
  let db = opts.db
  if (!db) {
    // Created owner-only when missing; an existing directory keeps its mode.
    const created = mkdirSync(opts.config.dataDir, { recursive: true, mode: 0o700 }) !== undefined
    if (created) chmodSync(opts.config.dataDir, 0o700)
    const file = join(opts.config.dataDir, 'homeline.db')
    db = openDb(file)
    // The database holds key hashes and message text. SQLite gives its write-ahead files the mode of the main
    // file, so that is set first; files left by an earlier run are set as well.
    restrictToOwner(file)
    migrate(db, opts.config.migrationsDir ?? undefined)
    restrictToOwner(file)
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
    state: { ticking: false, eventWaiters: new Set(), catchingUp: false, feedConnected: false, lastFeedEventAt: null },
  }
}
