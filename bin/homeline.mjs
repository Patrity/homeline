#!/usr/bin/env node
// Nitro's node server listens on all interfaces unless told otherwise.
// Homeline listens on loopback by default.
import { resolveDataDir, resolveListen, resolveMigrationsDir } from './listen.mjs'

const { host, port } = resolveListen(process.env)
process.env.NITRO_HOST = host
process.env.NITRO_PORT = port
// The bundled server cannot see its own path while its plugins run, so it is told where its migrations are.
process.env.HOMELINE_MIGRATIONS_DIR = resolveMigrationsDir(process.env, import.meta.url)
// The database is found from where Homeline is installed, not from the directory it happens to be started in.
process.env.HOMELINE_DATA_DIR = resolveDataDir(process.env, import.meta.url)

await import('../.output/server/index.mjs')
