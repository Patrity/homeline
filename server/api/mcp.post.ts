import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server'
import { createMcpServer } from '../mcp/server'
import { mcpChallenge } from '../utils/auth'
import { requestLimiter } from '../utils/requests'
import { defineApiHandler, logUnexpected } from '../utils/respond'

/** The headers the transport reads. The key and any cookie stay out of the SDK. */
const FORWARDED_HEADERS = ['accept', 'content-type', 'mcp-protocol-version']

/** A JSON-RPC error answered before the MCP server is involved, in the transport's own shape. */
function jsonRpcError(status: number, code: number, message: string): Response {
  return Response.json({ jsonrpc: '2.0', error: { code, message }, id: null }, { status })
}

/**
 * MCP over Streamable HTTP, stateless, with JSON answers: no session, no event stream. Each request gets its own
 * server and transport for the caller the gate authenticated, and both are closed once the answer is ready. A request
 * with no caller (no key, or a bearer the gate passed on as an access token, not verified here yet) is refused 401 with
 * the challenge that names the resource's metadata when OAuth is on.
 */
export default defineApiHandler(async (event, caller, core) => {
  // The gate has capped the size and required JSON. The body is read here so a batch can be refused: one HTTP request
  // is one call, as the request limit counts it.
  const raw = await readRawBody(event, 'utf8')
  let body: unknown
  try {
    body = raw === undefined || raw.trim() === '' ? undefined : JSON.parse(raw)
  }
  catch {
    body = undefined
  }
  if (body === undefined) return jsonRpcError(400, -32700, 'Parse error: the body must be one JSON-RPC message.')
  if (Array.isArray(body)) return jsonRpcError(400, -32600, 'Invalid Request: batches are not accepted; send one message per request.')

  // A long check_inbox wait ends when the client's connection closes before the answer has been sent.
  const controller = new AbortController()
  const res = event.node.res
  const onClose = (): void => {
    if (!res.writableFinished) controller.abort()
  }
  res.on('close', onClose)
  // The connection may have closed while the body was being read, before the listener existed.
  if (res.destroyed && !res.writableFinished) controller.abort()

  const headers = new Headers()
  for (const name of FORWARDED_HEADERS) {
    const value = getRequestHeader(event, name)
    if (value !== undefined) headers.set(name, value)
  }
  const request = new Request('http://localhost/api/mcp', { method: 'POST', headers, signal: controller.signal })

  const server = createMcpServer(core, caller, {
    clientAddress: event.context.clientAddress ?? null,
    limiter: requestLimiter,
    signal: controller.signal,
    onError: err => logUnexpected(event, err),
  })
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  try {
    await server.connect(transport)
    return await transport.handleRequest(request, { parsedBody: body })
  }
  finally {
    res.off('close', onClose)
    await transport.close().catch(() => {})
    await server.close().catch(() => {})
  }
}, { challenge: mcpChallenge })
