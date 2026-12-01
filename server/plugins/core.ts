import { resolveServerListen } from '../../bin/listen.mjs'
import { ConfigError, configWarnings, loadConfig } from '../../core/config'
import { MigrationsNotFound } from '../../core/db/client'
import { createCore, type Core } from '../../core/index'
import { recoverInterrupted } from '../../core/messages/queue'
import { setCoreStartup } from '../utils/core'
import { createPruneTimer, createQueueTimer, describeError, healthLine, startInbound, startupLine } from '../utils/startup'

const TICK_MS = 2000

/**
 * First settles where the server listens. Nitro runs its plugins before its entry reads NITRO_HOST, HOST,
 * NITRO_PORT and PORT, and with none of them set it would listen on every interface, port 3000. So the default
 * (loopback, 4747) is applied here, and holds however the server is started; the launcher applies the same rule.
 *
 * Then builds the core synchronously, and runs the health check and the recovery of interrupted sends.
 * The queue (and so every route) waits for that recovery: taking over a send that is in flight could send it twice.
 * If any of it fails, the failure is logged once and the process exits non-zero, for the supervisor to see.
 */
export default defineNitroPlugin((nitroApp) => {
  const listen = resolveServerListen(process.env)
  process.env.NITRO_HOST = listen.host
  process.env.NITRO_PORT = listen.port

  let closed = false

  function startupFailed(err: unknown): never {
    // These two messages name a variable or a path, never a secret; anything else is logged by name and code.
    const safe = err instanceof ConfigError || err instanceof MigrationsNotFound
    console.error(`[homeline] startup failed: ${safe ? err.message : describeError(err)}`)
    process.exit(1)
  }

  let core: Core
  try {
    const config = loadConfig(process.env)
    for (const warning of configWarnings(config)) console.warn(`[homeline] warning: ${warning}`)
    console.info(startupLine(config))
    core = createCore({ config })
  }
  catch (err) {
    startupFailed(err)
  }

  let timer: ReturnType<typeof setInterval> | undefined
  let stopInbound: (() => void) | undefined
  let stopPrune: (() => void) | undefined

  const ready = (async () => {
    console.info(healthLine(await core.health.check(true)))
    await recoverInterrupted(core)
    if (!closed) {
      timer = setInterval(createQueueTimer(core, err => console.error(`[homeline] queue tick failed: ${describeError(err)}`)), TICK_MS)
      timer.unref()
      stopPrune = createPruneTimer(core, err => console.error(`[homeline] retention failed: ${describeError(err)}`))
      stopInbound = startInbound(core, err => console.error(`[homeline] inbound failed: ${describeError(err)}`))
    }
    return core
  })()
  // A failure caused by shutting down while starting is not a startup failure.
  ready.catch((err) => {
    if (!closed) startupFailed(err)
  })
  setCoreStartup(ready)

  nitroApp.hooks.hook('close', () => {
    closed = true
    stopInbound?.()
    stopPrune?.()
    if (timer) clearInterval(timer)
    core.db.$client.close()
  })
})
