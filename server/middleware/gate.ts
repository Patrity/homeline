import { authenticateKey } from '../../core/callers/callers'
import type { Core } from '../../core/index'
import type { Caller } from '../../core/types'
import { clientAddress } from '../utils/client-address'
import { useCore } from '../utils/core'
import { createFailureLimiter } from '../utils/failures'
import { gateResponse, GateUnavailable, isApiBound } from '../utils/gate'
import { internalError, logUnexpected } from '../utils/respond'

declare module 'h3' {
  interface H3EventContext {
    /** Set by the gate when a request carried a valid key. */
    caller?: Caller
    /** The client's address as the gate determined it, or null when there is no socket peer. */
    clientAddress?: string | null
  }
}

const failures = createFailureLimiter(() => new Date())

/** The HTTP adapter for the gate: every request passes through it before any route. */
export default defineEventHandler(async (event) => {
  // The raw request target, and the percent-decoded path the router will match.
  const url = event.node.req.url ?? '/'
  const routerPath = event.path
  if (!isApiBound(url, routerPath)) return

  setResponseHeader(event, 'cache-control', 'no-store')
  try {
    // Health answers while the core is still starting; every other API path waits for it.
    let core: Core | null = null
    if (url.split('?')[0] !== '/api/health') core = await useCore().catch(() => null)
    const trusted = core?.config.trustedProxies ?? []
    const client = clientAddress(event.node.req.socket.remoteAddress ?? null, getRequestHeader(event, 'x-forwarded-for') ?? null, trusted)
    event.context.clientAddress = client

    const response = gateResponse({ method: event.method, url, routerPath, headers: event.headers, client }, {
      authenticate(key) {
        if (!core) throw new GateUnavailable()
        return authenticateKey(core, key)
      },
      failures,
      onError: err => logUnexpected(event, err),
    })
    if (response.action === 'pass') {
      if (response.caller) event.context.caller = response.caller
      return
    }
    setResponseStatus(event, response.status)
    setResponseHeaders(event, response.headers)
    return response.body
  }
  catch (err) {
    return internalError(event, err)
  }
})
