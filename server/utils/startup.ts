import type { HealthState } from '../../core/backend/health'
import type { Config } from '../../core/config'
import type { Core } from '../../core/index'
import { catchUp, CATCH_UP_INTERVAL_MS } from '../../core/inbound/catchup'
import { handleFeedEvent } from '../../core/inbound/feed'
import { tick } from '../../core/messages/queue'
import { prune, PRUNE_INTERVAL_MS } from '../../core/retention'

/** Where BlueBubbles is, without credentials or query string: safe to log. */
export function describeBackend(config: Config): string {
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
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return 'unknown error'
  const code = (err as { code?: unknown }).code
  return typeof code === 'string' ? `${err.name} (${code})` : err.name
}

/** The first line a start writes: the data directory in full, so a server reading an unexpected database is visible at once. */
export function startupLine(config: Config): string {
  return `[homeline] data directory ${config.dataDir}; using ${describeBackend(config)}`
}

const MAX_REASON = 300

/**
 * A backend error as one short line that is safe to log. The backend already scrubs and clips its errors;
 * this holds even if one arrives unscrubbed: no query string of any URL, no `password=` value, no line break.
 */
function safeReason(error: string): string {
  return error
    .replace(/\s+/g, ' ')
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s?"'<>]*)\?[^\s"'<>]*/gi, '$1')
    .replace(/password=[^&\s"']*/gi, 'password=[redacted]')
    .slice(0, MAX_REASON)
}

/** The backend's state at startup. A backend that is down is reported with its reason: a wrong password and an unreachable server need different fixes. */
export function healthLine(health: HealthState): string {
  if (health.state === 'down') return `[homeline] backend down: ${safeReason(health.error)}`
  return `[homeline] backend ${health.state} (version ${health.info.version})`
}

/**
 * What the server runs every two seconds: a queue tick, and a health check. The check is cached for 30 s, so it
 * asks the backend at most that often; without it, nothing would refresh an "unsupported" state while the queue
 * is empty, and sends would stay refused after the backend was upgraded. One check at a time: a backend that
 * does not answer must not collect a new request on every run.
 */
export function createQueueTimer(core: Core, onError: (err: unknown) => void): () => void {
  let checking = false
  return () => {
    if (!checking) {
      checking = true
      // check() never rejects.
      void core.health.check().finally(() => {
        checking = false
      })
    }
    tick(core).catch(onError)
  }
}

/**
 * Subscribes to the feed and runs the catch-up scan now and every CATCH_UP_INTERVAL_MS. Returns a stop function that
 * unsubscribes and clears the timer. One line is logged when the feed connects and one when it disconnects: no
 * payload, identifier or text.
 */
export function startInbound(core: Core, onError: (err: unknown) => void): () => void {
  let stopped = false
  let logged = false
  const run = (work: Promise<unknown>) => {
    work.catch(onError)
  }
  const unsubscribe = core.backend.subscribe((e) => {
    if (stopped) return
    run(handleFeedEvent(core, e).then(() => {
      if (core.state.feedConnected === logged) return
      logged = core.state.feedConnected
      console.info(`[homeline] feed ${logged ? 'connected' : 'disconnected'}`)
    }))
  })
  run(catchUp(core))
  const timer = setInterval(() => {
    if (!stopped) run(catchUp(core))
  }, CATCH_UP_INTERVAL_MS)
  timer.unref()
  return () => {
    stopped = true
    clearInterval(timer)
    unsubscribe()
  }
}

const FIRST_PRUNE_MS = 60_000

/**
 * Runs the retention pass 60 seconds after start and then every PRUNE_INTERVAL_MS. A pass that throws is reported
 * and the timer keeps going. One line is logged when something was deleted: counts only. Returns the stop function.
 */
export function createPruneTimer(core: Core, onError: (err: unknown) => void): () => void {
  let stopped = false
  let timer: ReturnType<typeof setTimeout>
  const run = () => {
    if (stopped) return
    try {
      const counts = prune(core)
      if (counts.events > 0 || counts.audit > 0 || counts.messages > 0) {
        console.info(`[homeline] pruned ${counts.events} events, ${counts.audit} audit entries, ${counts.messages} messages`)
      }
    }
    catch (err) {
      onError(err)
    }
    schedule(PRUNE_INTERVAL_MS)
  }
  const schedule = (ms: number) => {
    if (stopped) return
    timer = setTimeout(run, ms)
    timer.unref()
  }
  schedule(FIRST_PRUNE_MS)
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
