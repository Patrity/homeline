import { fileURLToPath } from 'node:url'

const present = value => (value?.trim() ? value.trim() : undefined)

/** Where to listen. A missing, empty or whitespace-only value counts as unset. */
export function resolveListen(env) {
  return {
    host: present(env.NITRO_HOST) ?? present(env.HOMELINE_HOST) ?? '127.0.0.1',
    port: present(env.NITRO_PORT) ?? present(env.HOMELINE_PORT) ?? '4747',
  }
}

/**
 * Where the built server's migrations are: an explicit HOMELINE_MIGRATIONS_DIR, or else
 * `../.output/server/homeline-migrations` beside the launcher (`launcherUrl` is its import.meta.url).
 * A missing, empty or whitespace-only value counts as unset.
 */
export function resolveMigrationsDir(env, launcherUrl) {
  return present(env.HOMELINE_MIGRATIONS_DIR) ?? fileURLToPath(new URL('../.output/server/homeline-migrations', launcherUrl))
}
