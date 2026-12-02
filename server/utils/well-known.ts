import { replaceForwardedFor } from './auth'
import { errorBody } from './respond'

/**
 * The OAuth discovery documents Homeline serves, outside /api, while OAuth is on. The auth instance answers them in
 * its plugins' `onRequest`, before its router: the protected-resource metadata at both of these paths
 * (@better-auth/mcp index.mjs:192-214), and the authorization-server metadata at the RFC 8414 path for its issuer,
 * `<base URL>/api/auth` (@better-auth/oauth-provider authorize-BNRNu0Vn.mjs:7393-7427). A 401 on /api/mcp names the
 * second; that document names the issuer, whose metadata is the third. The library's other form of the third,
 * /api/auth/.well-known/oauth-authorization-server, is under /api/auth and stays closed at the gate.
 */
export const METADATA_PATHS: ReadonlySet<string> = new Set([
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/api/mcp',
  '/.well-known/oauth-authorization-server/api/auth',
])

/** The headers passed on to the library; nothing else of the request is, no cookie and no Authorization. */
const FORWARDED = ['accept']

/** The metadata document a raw request target asks for (its query ignored), or null for any other path. */
export function metadataPath(url: string): string | null {
  const path = url.split('?')[0]!
  return METADATA_PATHS.has(path) ? path : null
}

export type MetadataRefusal = { status: number; headers: Record<string, string>; body: ReturnType<typeof errorBody> }

/**
 * The answer to a request for a metadata document: 404 when OAuth is off (`server` null), 405 for any method but GET,
 * otherwise the library's own answer to a GET for the same path at the base URL, carrying only `accept` and the client
 * address Homeline derived.
 */
export async function metadataAnswer(
  req: { method: string; path: string; headers: Headers; client: string | null },
  server: { baseUrl: string; handler(request: Request): Promise<Response> } | null,
): Promise<Response | MetadataRefusal> {
  if (server === null) return { status: 404, headers: {}, body: errorBody('not_found', 'No such route.') }
  if (req.method.toUpperCase() !== 'GET') return { status: 405, headers: { allow: 'GET' }, body: errorBody('method_not_allowed', 'Only GET is allowed.') }
  const headers = new Headers()
  for (const name of FORWARDED) {
    const value = req.headers.get(name)
    if (value !== null) headers.set(name, value)
  }
  return await server.handler(new Request(new URL(req.path, server.baseUrl), { method: 'GET', headers: replaceForwardedFor(headers, req.client) }))
}
