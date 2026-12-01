import { fileURLToPath } from 'node:url'

/** @typedef {Record<string, string | undefined>} Env */

const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_PORT = '4747'

/** @param {string | undefined} value */
const present = value => (value?.trim() ? value.trim() : undefined)

/**
 * The first of `names` that is set in `env`. A missing, empty or whitespace-only value counts as unset.
 * @param {Env} env
 * @param {string[]} names
 * @param {string} fallback
 * @returns {string}
 */
function firstPresent(env, names, fallback) {
  for (const name of names) {
    const value = present(env[name])
    if (value !== undefined) return value
  }
  return fallback
}

/**
 * Where the launcher tells the server to listen. A missing, empty or whitespace-only value counts as unset.
 * @param {Env} env
 * @returns {{ host: string, port: string }}
 */
export function resolveListen(env) {
  return {
    host: firstPresent(env, ['NITRO_HOST', 'HOMELINE_HOST'], DEFAULT_HOST),
    port: firstPresent(env, ['NITRO_PORT', 'HOMELINE_PORT'], DEFAULT_PORT),
  }
}

/**
 * Where the server listens when it is started without the launcher. Nitro's own entry listens on
 * `NITRO_HOST || HOST` and `NITRO_PORT || PORT`, and on every interface and port 3000 when neither is set.
 * This keeps a non-blank value of those in charge and otherwise falls back to HOMELINE_HOST and
 * HOMELINE_PORT, then to loopback and 4747, so the server never listens on every interface by omission.
 * @param {Env} env
 * @returns {{ host: string, port: string }}
 */
export function resolveServerListen(env) {
  return {
    host: firstPresent(env, ['NITRO_HOST', 'HOST', 'HOMELINE_HOST'], DEFAULT_HOST),
    port: firstPresent(env, ['NITRO_PORT', 'PORT', 'HOMELINE_PORT'], DEFAULT_PORT),
  }
}

/**
 * Where the built server's migrations are: an explicit HOMELINE_MIGRATIONS_DIR, or else
 * `../.output/server/homeline-migrations` beside the launcher (`launcherUrl` is its import.meta.url).
 * A missing, empty or whitespace-only value counts as unset.
 * @param {Env} env
 * @param {string} launcherUrl
 * @returns {string}
 */
export function resolveMigrationsDir(env, launcherUrl) {
  return present(env.HOMELINE_MIGRATIONS_DIR) ?? fileURLToPath(new URL('../.output/server/homeline-migrations', launcherUrl))
}

/**
 * Where the database lives: an explicit HOMELINE_DATA_DIR, or else `../data` beside the launcher, as an
 * absolute path. Both launchers use it, so the server and the key command open the same database whatever
 * directory they are started from. A missing, empty or whitespace-only value counts as unset.
 * @param {Env} env
 * @param {string} launcherUrl
 * @returns {string}
 */
export function resolveDataDir(env, launcherUrl) {
  return present(env.HOMELINE_DATA_DIR) ?? fileURLToPath(new URL('../data', launcherUrl))
}
