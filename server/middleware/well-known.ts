import { oauthEnabled } from '../../core/config'
import { getAuth } from '../utils/auth'
import { clientAddress } from '../utils/client-address'
import { useCore } from '../utils/core'
import { errorBody, internalError } from '../utils/respond'
import { metadataAnswer, metadataPath } from '../utils/well-known'

/** Every path under it is a document for programs, never a page. */
const WELL_KNOWN_PREFIX = '/.well-known/'

/**
 * The OAuth discovery documents (see METADATA_PATHS), which live outside /api, so the gate does not see them. With
 * OAuth on, the auth instance answers a GET; with it off, 404. Any other path under /.well-known/ is answered 404 with
 * the JSON error body, so a client probing for a document gets an answer it can read rather than the web app's page.
 * Every other path is left alone.
 */
export default defineEventHandler(async (event) => {
  const url = event.node.req.url ?? '/'
  const path = metadataPath(url)
  if (path === null) {
    if (!url.split('?')[0]!.startsWith(WELL_KNOWN_PREFIX)) return
    setResponseStatus(event, 404)
    setResponseHeader(event, 'cache-control', 'no-store')
    return errorBody('not_found', 'No such route.')
  }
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
