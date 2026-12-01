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

const MIGRATIONS_DIR_IN_BUILD = 'homeline-migrations'
const MAX_PARENTS = 4

function hasJournal(dir: string): boolean {
  return existsSync(join(dir, 'meta', '_journal.json'))
}

/**
 * Locates the migrations folder, trying in order:
 * 1. `<startDir>/migrations` (running from source: core/db/migrations);
 * 2. `homeline-migrations` in `startDir` or up to 4 parents (the built server,
 *    where the build copies it to `.output/server/homeline-migrations`);
 * 3. `<cwd>/core/db/migrations` (`nuxt dev`, where the bundle lives under `.nuxt/`).
 * A plain `migrations` folder is accepted only directly beside `startDir`.
 */
export function findMigrationsFolder(startDir: string, cwd: string): string {
  const tried: string[] = []
  const check = (dir: string): string | undefined => {
    tried.push(dir)
    return hasJournal(dir) ? dir : undefined
  }
  const beside = check(join(startDir, 'migrations'))
  if (beside) return beside
  let dir = startDir
  for (let i = 0; i <= MAX_PARENTS; i++) {
    const found = check(join(dir, MIGRATIONS_DIR_IN_BUILD))
    if (found) return found
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  const dev = check(join(cwd, 'core', 'db', 'migrations'))
  if (dev) return dev
  throw new Error(`Database migrations not found. Looked in: ${tried.join(', ')}`)
}

/** Applies every migration in core/db/migrations (or `folder`). Idempotent. */
export function migrate(db: Db, folder?: string): void {
  const migrationsFolder = folder ?? findMigrationsFolder(dirname(fileURLToPath(import.meta.url)), process.cwd())
  runMigrations(db, { migrationsFolder })
}
