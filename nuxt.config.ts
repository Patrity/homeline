import { cpSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const require = createRequire(import.meta.url)

export default defineNuxtConfig({
  compatibilityDate: '2026-11-30',
  modules: ['@nuxt/eslint'],
  devtools: { enabled: false },
  telemetry: false,
  nitro: {
    // Keep the native SQLite driver out of the bundle; Nitro ships it, with its
    // .node binary, in .output/server/node_modules.
    externals: {
      external: ['better-sqlite3'],
      // Nothing imports it yet at build time, so name it for the tracer.
      traceInclude: [require.resolve('better-sqlite3')],
    },
    hooks: {
      // The migration SQL files are read from disk at run time, so they are
      // copied beside the server output (core/db/client.ts looks for homeline-migrations there).
      compiled(nitro) {
        cpSync(join(nitro.options.rootDir, 'core/db/migrations'), join(nitro.options.output.serverDir, 'homeline-migrations'), { recursive: true })
      },
    },
  },
})
