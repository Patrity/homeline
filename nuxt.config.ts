import { cpSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const require = createRequire(import.meta.url)

export default defineNuxtConfig({
  compatibilityDate: '2026-11-30',
  modules: ['@nuxt/eslint'],
  devtools: { enabled: false },
  telemetry: false,
  // The owner's pages run in the browser only: nothing is rendered on the server, so no cookie is forwarded anywhere.
  ssr: false,
  css: ['~/assets/app.css'],
  app: {
    head: {
      title: 'Homeline',
      htmlAttrs: { lang: 'en' },
      meta: [{ name: 'color-scheme', content: 'light dark' }],
    },
  },
  routeRules: {
    // On every path: an /api/** pattern cannot be left out of /**, and an unknown path is answered with the page
    // shell, whose router then reaches every page; a frame of it would be as dangerous as a frame of /keys.
    '/**': {
      headers: {
        'x-frame-options': 'DENY',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        // The pages load nothing from elsewhere. 'unsafe-inline' is for the inline script and styles the built page
        // shell carries; there is no eval and no other origin.
        'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'",
      },
    },
  },
  nitro: {
    // Keep the native SQLite driver out of the bundle; Nitro ships it, with its
    // .node binary, in .output/server/node_modules.
    externals: {
      external: ['better-sqlite3'],
      // The launcher's helpers are plain .mjs outside the server folder; the server uses one of them
      // (server/plugins/core.ts), and the dev server would otherwise leave that import pointing at a wrong path.
      inline: [fileURLToPath(new URL('./bin/', import.meta.url))],
      // Nothing imports it yet at build time, so name it for the tracer.
      traceInclude: [require.resolve('better-sqlite3')],
    },
    hooks: {
      async compiled(nitro) {
        const { rootDir, output } = nitro.options
        // The migration SQL files are read from disk at run time, so they are
        // copied beside the server output (core/db/client.ts looks for homeline-migrations there).
        cpSync(join(rootDir, 'core/db/migrations'), join(output.serverDir, 'homeline-migrations'), { recursive: true })
        // The key and owner commands, so a machine that holds only the built output can manage keys and the owner account
        // (bin/homeline-key.mjs and bin/homeline-owner.mjs run them).
        // They sit beside the server entry so that better-sqlite3 resolves from the server's own node_modules.
        for (const command of ['key', 'owner']) {
          await build({
            entryPoints: [join(rootDir, `scripts/${command}.ts`)],
            outfile: join(output.serverDir, `${command}.mjs`),
            bundle: true,
            platform: 'node',
            format: 'esm',
            target: 'node22',
            external: ['better-sqlite3'],
            // The live feed's client (reached through the core) carries CommonJS requires of Node built-ins, which an ES module bundle needs a require for.
            banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
            logLevel: 'warning',
          })
        }
      },
    },
  },
})
