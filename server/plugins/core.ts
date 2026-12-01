import { ConfigError, configWarnings, loadConfig, type Config } from '../../core/config'
import { MigrationsNotFound } from '../../core/db/client'
import { createCore, type Core } from '../../core/index'
import { recoverInterrupted, tick } from '../../core/messages/queue'
import { setCoreStartup } from '../utils/core'

const TICK_MS = 2000

/** Where BlueBubbles is, without credentials or query string: safe to log. */
function describeBackend(config: Config): string {
  if (config.backend === 'fake') return 'the fake backend'
  try {
    const url = new URL(config.blueBubblesUrl)
    return `BlueBubbles at ${url.protocol}//${url.host}${url.pathname === '/' ? '' : url.pathname}`
  }
  catch {
    return 'BlueBubbles (URL not valid)'
  }
}

/** The name and code of an error, never its message: messages can carry configuration or message text. */
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown error'
  const code = (err as { code?: unknown }).code
  return typeof code === 'string' ? `${err.name} (${code})` : err.name
}

/**
 * Builds the core synchronously, then runs the health check and the recovery of interrupted sends.
 * The queue (and so every route) waits for that recovery: taking over a send that is in flight could send it twice.
 */
export default defineNitroPlugin((nitroApp) => {
  let core: Core
  try {
    const config = loadConfig(process.env)
    for (const warning of configWarnings(config)) console.warn(`[homeline] warning: ${warning}`)
    core = createCore({ config })
    console.info(`[homeline] database at ${config.dataDir}/homeline.db; using ${describeBackend(config)}`)
  }
  catch (err) {
    // These two messages name a variable or a path, never a secret.
    const safe = err instanceof ConfigError || err instanceof MigrationsNotFound
    console.error(`[homeline] startup failed: ${safe ? err.message : describeError(err)}`)
    const failed = Promise.reject(new Error('Homeline did not start'))
    failed.catch(() => {})
    setCoreStartup(failed)
    return
  }

  let timer: ReturnType<typeof setInterval> | undefined
  let closed = false

  const ready = (async () => {
    const health = await core.health.check(true)
    console.info(`[homeline] backend ${health.state}${'info' in health ? ` (version ${health.info.version})` : ''}`)
    await recoverInterrupted(core)
    if (!closed) {
      timer = setInterval(() => {
        tick(core).catch(err => console.error(`[homeline] queue tick failed: ${describeError(err)}`))
      }, TICK_MS)
      timer.unref()
    }
    return core
  })()
  ready.catch(err => console.error(`[homeline] startup failed: ${describeError(err)}`))
  setCoreStartup(ready)

  nitroApp.hooks.hook('close', () => {
    closed = true
    if (timer) clearInterval(timer)
    core.db.$client.close()
  })
})
