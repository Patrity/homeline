import { errorBody } from '../../utils/respond'

/**
 * Anything under /api/owner that reaches the router without a handler of its own. The gate lets through only the
 * listed routes, so this is a safety net: a listed route that lacked a handler would otherwise be answered with the
 * app's HTML page.
 */
export default defineEventHandler((event) => {
  setResponseStatus(event, 404)
  setResponseHeader(event, 'cache-control', 'no-store')
  return errorBody('not_found', 'No such route.')
})
