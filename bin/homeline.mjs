#!/usr/bin/env node
// Nitro's node server listens on all interfaces unless told otherwise.
// Homeline listens on loopback by default.
process.env.NITRO_HOST ??= process.env.HOMELINE_HOST ?? '127.0.0.1'
process.env.NITRO_PORT ??= process.env.HOMELINE_PORT ?? '4747'

await import('../.output/server/index.mjs')
