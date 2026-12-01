#!/usr/bin/env node
// Nitro's node server listens on all interfaces unless told otherwise.
// Homeline listens on loopback by default.
import { resolveListen } from './listen.mjs'

const { host, port } = resolveListen(process.env)
process.env.NITRO_HOST = host
process.env.NITRO_PORT = port

await import('../.output/server/index.mjs')
