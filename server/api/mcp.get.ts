import { defineMcpHandler } from '../mcp/bearer'

/** The stateless endpoint offers no event stream: GET is not allowed. */
export default defineMcpHandler((event) => {
  setResponseStatus(event, 405)
  setResponseHeader(event, 'allow', 'POST')
  return { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null }
})
