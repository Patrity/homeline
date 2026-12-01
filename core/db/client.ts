import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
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

/** The migrations folder could not be found. The message names only paths, so it is safe to log. */
export class MigrationsNotFound extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MigrationsNotFound'
  }
}

const MIGRATIONS_DIR_IN_BUILD = 'homeline-migrations'
const MAX_PARENTS = 4

function hasJournal(dir: string): boolean {
  return existsSync(join(dir, 'meta', '_journal.json'))
}

/**
 * Locates the migrations folder, trying in order:
 * 1. `<startDir>/migrations` (running from source: core/db/migrations);
 * 2. `<entryDir>/homeline-migrations`, when `entryDir` is given (the built server started as
 *    `node .output/server/index.mjs`: while Nitro runs its plugins the bundle's own path is a
 *    placeholder, but the entry script's directory is `.output/server`);
 * 3. `homeline-migrations` in `startDir` or up to 4 parents (the built server,
 *    where the build copies it to `.output/server/homeline-migrations`);
 * 4. `<cwd>/core/db/migrations` (`nuxt dev`, where the bundle lives under `.nuxt/`).
 * A plain `migrations` folder is accepted only directly beside `startDir`.
 */
export function findMigrationsFolder(startDir: string, cwd: string, entryDir?: string): string {
  const tried: string[] = []
  const check = (dir: string): string | undefined => {
    tried.push(dir)
    return hasJournal(dir) ? dir : undefined
  }
  const beside = check(join(startDir, 'migrations'))
  if (beside) return beside
  if (entryDir !== undefined) {
    const entry = check(join(entryDir, MIGRATIONS_DIR_IN_BUILD))
    if (entry) return entry
  }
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
  throw new MigrationsNotFound(`Database migrations not found. Looked in: ${tried.join(', ')}`)
}

/**
 * Applies every migration in `folder`, used as given, or else in the folder `findMigrationsFolder` locates
 * (with the directory of the entry script, `process.argv[1]`, when there is one). Idempotent.
 */
export function migrate(db: Db, folder?: string): void {
  let migrationsFolder: string
  if (folder !== undefined) {
    if (!hasJournal(folder)) throw new MigrationsNotFound(`Database migrations not found in ${folder}: it has no meta/_journal.json`)
    migrationsFolder = folder
  }
  else {
    const entryDir = process.argv[1] ? dirname(resolve(process.argv[1])) : undefined
    migrationsFolder = findMigrationsFolder(dirname(fileURLToPath(import.meta.url)), process.cwd(), entryDir)
  }
  runMigrations(db, { migrationsFolder })
}
