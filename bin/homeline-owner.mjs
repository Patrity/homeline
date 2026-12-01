#!/usr/bin/env node
// Runs the owner command that the build bundles beside the server, so the owner account can be managed on a machine that
// holds only the built output. It works on the same database as bin/homeline.mjs, whatever directory it is run from.
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { resolveDataDir, resolveMigrationsDir } from './listen.mjs'

const command = fileURLToPath(new URL('../.output/server/owner.mjs', import.meta.url))
if (!existsSync(command)) {
  console.error(`The owner command has not been built: ${command} is missing. Run the build first.`)
  process.exit(1)
}

const result = spawnSync(process.execPath, [command, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: {
    ...process.env,
    HOMELINE_DATA_DIR: resolveDataDir(process.env, import.meta.url),
    HOMELINE_MIGRATIONS_DIR: resolveMigrationsDir(process.env, import.meta.url),
  },
})
if (result.error) {
  console.error(`The owner command could not be started: ${result.error.code ?? result.error.name}`)
  process.exit(1)
}
process.exit(result.status ?? 1)
