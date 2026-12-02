import { mcpChallenge } from '../utils/auth'
import { defineApiHandler } from '../utils/respond'

/** The stateless endpoint has no session to end: DELETE is not allowed. */
export default defineApiHandler((event) => {
  setResponseStatus(event, 405)
  setResponseHeader(event, 'allow', 'POST')
  return { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }
}, { challenge: mcpChallenge })
