import { authenticateKey } from '../../core/callers/callers'
import type { Core } from '../../core/index'
import type { Caller } from '../../core/types'
import { clientAddress } from '../utils/client-address'
import { useCore } from '../utils/core'
import { createFailureLimiter } from '../utils/failures'
import { runGate } from '../utils/gate'
import { errorBody, internalError } from '../utils/respond'

declare module 'h3' {
  interface H3EventContext {
    /** Set by the gate when a request carried a valid key. */
    caller?: Caller
    /** The client's address as the gate determined it, or null when there is no socket peer. */
    clientAddress?: string | null
  }
}

/** Thrown from the gate's authenticate step when the core did not start; answered as 503. */
class CoreUnavailable extends Error {}

const failures = createFailureLimiter(() => new Date())

function isApiPath(path: string): boolean {
  return path === '/api' || path.startsWith('/api/')
}

/** The HTTP adapter for runGate: every request passes through it before any route. */
export default defineEventHandler(async (event) => {
  const url = event.node.req.url ?? '/'
  const queryAt = url.indexOf('?')
  const path = queryAt === -1 ? url : url.slice(0, queryAt)
  if (!isApiPath(path)) return

  setResponseHeader(event, 'cache-control', 'no-store')
  try {
    // Health answers while the core is still starting; every other API path waits for it (or for its failure).
    let core: Core | null = null
    if (path !== '/api/health') core = await useCore().catch(() => null)
    const trusted = core?.config.trustedProxies ?? []
    const client = clientAddress(event.node.req.socket.remoteAddress ?? null, getRequestHeader(event, 'x-forwarded-for') ?? null, trusted)
    event.context.clientAddress = client

    const outcome = runGate({ method: event.method, url, headers: event.headers, client }, {
      authenticate(key) {
        if (!core) throw new CoreUnavailable()
        return authenticateKey(core, key)
      },
      failures,
    })
    if (outcome.action === 'pass') {
      if (outcome.caller) event.context.caller = outcome.caller
      return
    }
    setResponseStatus(event, outcome.status)
    if (outcome.headers) setResponseHeaders(event, outcome.headers)
    return errorBody(outcome.code, outcome.message)
  }
  catch (err) {
    if (err instanceof CoreUnavailable) {
      setResponseStatus(event, 503)
      return errorBody('unavailable', 'Homeline is not available.')
    }
    return internalError(event, err)
  }
})
