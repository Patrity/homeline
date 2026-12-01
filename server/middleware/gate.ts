import { actorOf, recordAudit } from '../../core/audit/audit'
import { authenticateKey } from '../../core/callers/callers'
import type { Core } from '../../core/index'
import type { Caller } from '../../core/types'
import { getAuth, ownerSession, replaceForwardedFor } from '../utils/auth'
import { clientAddress } from '../utils/client-address'
import { useCore } from '../utils/core'
import { createFailureLimiter } from '../utils/failures'
import { gateWithSession, GateUnavailable, isApiBound, webAppFamily, type OwnerSession, type WebApp } from '../utils/gate'
import { requestLimiter } from '../utils/requests'
import { internalError, logUnexpected } from '../utils/respond'

declare module 'h3' {
  interface H3EventContext {
    /** Set by the gate when a request carried a valid key. */
    caller?: Caller
    /** Set by the gate when a request to an owner route carried the owner's valid session. */
    owner?: OwnerSession
    /** The client's address as the gate determined it, or null when there is no socket peer. */
    clientAddress?: string | null
  }
}

const failures = createFailureLimiter(() => new Date())

/**
 * The web app as the gate needs it, or null when it is off. The session cookie's name is read from the auth
 * instance's own context, which is what its session lookup reads: the name carries a `__Secure-` prefix when the base
 * URL is https.
 */
async function webAppOf(core: Core): Promise<WebApp | null> {
  const auth = getAuth(core)
  if (!auth || core.config.baseUrl === null) return null
  const context = await auth.$context
  return { origin: core.config.baseUrl, sessionCookie: context.authCookies.sessionToken.name }
}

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

    // Read only for a path under /api/auth or /api/owner; the gate asks for it only once the route is known to be listed.
    let webApp: WebApp | null | GateUnavailable = new GateUnavailable()
    if (core && webAppFamily(url.split('?')[0]!) !== null) {
      webApp = await webAppOf(core).catch((err: unknown) => {
        logUnexpected(event, err)
        return new GateUnavailable()
      })
    }

    const response = await gateWithSession({ method: event.method, url, routerPath, headers: event.headers, client }, {
      authenticate(key) {
        if (!core) throw new GateUnavailable()
        return authenticateKey(core, key)
      },
      webApp() {
        if (webApp instanceof GateUnavailable) throw webApp
        return webApp
      },
      // Only after the route is known, the web app is on, and the request is for /api/owner with a session cookie
      // and no key. better-auth sees the client address the gate derived, never a client's own X-Forwarded-For.
      lookupSession() {
        if (!core) throw new GateUnavailable()
        return ownerSession(core, replaceForwardedFor(event.headers, client))
      },
      failures,
      requests: requestLimiter,
      now: Date.now(),
      onLimited(caller) {
        if (core) recordAudit(core, { actor: actorOf(caller), action: 'request.limited', result: 'refused', reason: 'too_many_requests', clientAddress: client })
      },
      onError: err => logUnexpected(event, err),
    })
    if (response.action === 'pass') {
      if (response.caller) event.context.caller = response.caller
      if (response.owner) event.context.owner = response.owner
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
