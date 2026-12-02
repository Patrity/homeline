import type { Core } from '../../../core/index'
import { getAuth, libraryHeaders, SIGNING_KEY_UNREADABLE_LOG, signingKeyUnreadable } from '../../utils/auth'
import { useCore } from '../../utils/core'
import { errorBody, internalError } from '../../utils/respond'

/**
 * better-auth's routes under /api/auth. The request is rebuilt against the configured base URL, with
 * X-Forwarded-For replaced by the client address the gate derived, so better-auth never sees a client's own value,
 * and without a DPoP header (see libraryHeaders).
 * better-auth answers refusals itself and throws anything unexpected (`onAPIError.throw`), which becomes a bare 500
 * logged by name and code only: the error can quote a failed query's parameters. A signing key that cannot be
 * decrypted (HOMELINE_AUTH_SECRET was changed) is logged as one line telling the operator what to do, and answered
 * the same bare 500.
 */
export default defineEventHandler(async (event) => {
  try {
    let core: Core
    try {
      core = await useCore()
    }
    catch {
      setResponseStatus(event, 503)
      return errorBody('unavailable', 'Homeline is not available.')
    }
    const auth = getAuth(core)
    if (!auth || core.config.baseUrl === null) {
      setResponseStatus(event, 503)
      return errorBody('web_app_disabled', 'The web app is off: set HOMELINE_BASE_URL and HOMELINE_AUTH_SECRET to turn it on.')
    }
    const method = event.method
    const body = method === 'GET' || method === 'HEAD' ? undefined : await readRawBody(event, false)
    const request = new Request(new URL(event.path, core.config.baseUrl), {
      method,
      headers: libraryHeaders(new Headers(event.headers), event.context.clientAddress ?? null),
      body: body ? new Uint8Array(body) : undefined,
    })
    return await auth.handler(request)
  }
  catch (err) {
    if (signingKeyUnreadable(err)) {
      console.error(SIGNING_KEY_UNREADABLE_LOG)
      setResponseStatus(event, 500)
      return errorBody('internal', 'Internal error')
    }
    return internalError(event, err)
  }
})
