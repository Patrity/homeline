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
  const answer = await server.handler(new Request(new URL(req.path, server.baseUrl), { method: 'GET', headers: replaceForwardedFor(headers, req.client) }))
  // Homeline's clients are public: they prove themselves with PKCE, not with a secret or a signed assertion.
  return req.path.startsWith(AUTHORIZATION_SERVER_PREFIX)
    ? await onlyFields(answer, SERVED_FIELDS, { token_endpoint_auth_methods_supported: ['none'] })
    : await onlyFields(answer, RESOURCE_FIELDS, {}, withOfflineAccess)
}

const AUTHORIZATION_SERVER_PREFIX = '/.well-known/oauth-authorization-server'

/**
 * The fields of the protected-resource document that describe what Homeline serves. The library's own also names the
 * proof-of-possession (DPoP) algorithms, which /api/mcp does not accept: a client that believed them would send
 * `Authorization: DPoP`, which is refused.
 */
const RESOURCE_FIELDS = ['resource', 'authorization_servers', 'scopes_supported', 'bearer_methods_supported', 'resource_name', 'resource_documentation'] as const

/**
 * The resource document's scopes with `offline_access` added. The library leaves it out as a scope of the
 * authorization server, not of the resource (@better-auth/mcp index.mjs:100-107 and 123). RFC 9728 section 2 lists
 * in `scopes_supported` the scope values used in authorization requests for the resource, and a client that asks for
 * exactly the listed scopes (as the MCP authorization specification suggests when the challenge names none) would
 * otherwise get no refresh token, and a connection that ends after an hour. The authorization-server document lists
 * it already, and the library accepts it beside the resource.
 */
function withOfflineAccess(document: Record<string, unknown>): void {
  const scopes = document.scopes_supported
  if (Array.isArray(scopes) && !scopes.includes('offline_access')) document.scopes_supported = [...scopes, 'offline_access']
}

/**
 * The fields of the authorization-server document that describe what Homeline serves. The library's own document also
 * names its introspection, revocation and logout endpoints, client authentication with secrets and keys, and
 * proof-of-possession (DPoP): all closed here. A client that believed them would call routes that answer 404, or send
 * `Authorization: DPoP`, which is not a bearer credential and would count against its own address. Anything not on
 * this list is left out, so a field a later version of the library adds is not advertised by accident.
 */
const SERVED_FIELDS = [
  'issuer',
  'authorization_endpoint',
  'token_endpoint',
  'jwks_uri',
  'scopes_supported',
  'response_types_supported',
  'response_modes_supported',
  'grant_types_supported',
  'code_challenge_methods_supported',
  'client_id_metadata_document_supported',
  'authorization_response_iss_parameter_supported',
] as const

/**
 * A document of the library's cut down to `fields`, with `fixed` set over it and then `adjust` applied, so a field a
 * later version of the library adds is not advertised by accident. An answer that is not a JSON object is passed on
 * untouched.
 */
async function onlyFields(answer: Response, fields: readonly string[], fixed: Record<string, unknown>, adjust?: (document: Record<string, unknown>) => void): Promise<Response> {
  if (!answer.ok) return answer
  let document: unknown
  try {
    document = await answer.clone().json()
  }
  catch {
    return answer
  }
  if (typeof document !== 'object' || document === null || Array.isArray(document)) return answer
  const from = document as Record<string, unknown>
  const served: Record<string, unknown> = {}
  for (const name of fields) {
    if (from[name] !== undefined) served[name] = from[name]
  }
  Object.assign(served, fixed)
  adjust?.(served)
  const headers = new Headers(answer.headers)
  headers.delete('content-length')
  return Response.json(served, { status: answer.status, headers })
}
