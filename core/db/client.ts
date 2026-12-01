import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { migrate as runMigrations } from 'drizzle-orm/better-sqlite3/migrator'
import * as schema from './schema'

export type Db = BetterSQLite3Database<typeof schema> & { $client: Database.Database }

/** Opens (creating if needed) the SQLite file, or ':memory:'. Sets journal_mode=WAL, foreign_keys=ON, busy_timeout=5000. */
export function openDb(path: string): Db {
  const sqlite = new Database(path)
  sqlite.pragma('journal_mode = WAL')
  sqlite.pragma('foreign_keys = ON')
  sqlite.pragma('busy_timeout = 5000')
  return drizzle(sqlite, { schema })
}

/**
 * The migrations folder. From source it is `migrations/` beside this file. In
 * the built server this module is bundled into a chunk somewhere under
 * `.output/server/`, where the build copies the folder (`.output/server/migrations`),
 * so the search walks up from the running file until it finds one.
 */
function migrationsFolder(): string {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (;;) {
    const candidate = join(dir, 'migrations')
    if (existsSync(join(candidate, 'meta', '_journal.json'))) return candidate
    const parent = dirname(dir)
    if (parent === dir) throw new Error('Database migrations not found')
    dir = parent
  }
}

/** Applies every migration in core/db/migrations. Idempotent. */
export function migrate(db: Db): void {
  runMigrations(db, { migrationsFolder: migrationsFolder() })
}
