import { oauthEnabled } from '../../core/config'
import { getAuth } from '../utils/auth'
import { clientAddress } from '../utils/client-address'
import { useCore } from '../utils/core'
import { errorBody, internalError } from '../utils/respond'
import { metadataAnswer, metadataPath } from '../utils/well-known'

/**
 * The OAuth discovery documents (see METADATA_PATHS), which live outside /api, so the gate does not see them. With
 * OAuth on, the auth instance answers a GET; with it off, 404. Every other path is left alone.
 */
export default defineEventHandler(async (event) => {
  const path = metadataPath(event.node.req.url ?? '/')
  if (path === null) return
  try {
    const core = await useCore().catch(() => null)
    if (!core) {
      setResponseStatus(event, 503)
      setResponseHeader(event, 'cache-control', 'no-store')
      return errorBody('unavailable', 'Homeline is not available.')
    }
    const auth = oauthEnabled(core.config) ? getAuth(core) : null
    const client = clientAddress(event.node.req.socket.remoteAddress ?? null, getRequestHeader(event, 'x-forwarded-for') ?? null, core.config.trustedProxies)
    const answer = await metadataAnswer(
      { method: event.method, path, headers: event.headers, client },
      auth && core.config.baseUrl !== null ? { baseUrl: core.config.baseUrl, handler: request => auth.handler(request) } : null,
    )
    if (answer instanceof Response) return answer
    setResponseStatus(event, answer.status)
    setResponseHeader(event, 'cache-control', 'no-store')
    setResponseHeaders(event, answer.headers)
    return answer.body
  }
  catch (err) {
    return internalError(event, err)
  }
})
