import { createHash, randomBytes } from 'node:crypto'
import { createCaller } from '../../core/callers/callers'
import type { Core } from '../../core/index'
import type { Caller, Permission, Recipient } from '../../core/types'
import { createAuth, TEST_CLIENT_METADATA_VARIABLE, testClientMetadataFetch } from '../utils/auth'

/** Sends a request to the running test server: a path and fetch options, as @nuxt/test-utils' `fetch` takes them. */
export type Send = (path: string, init: { method: string; headers: Record<string, string>; body?: string; redirect?: 'manual' }) => Promise<Response>

/** A test client: its id (the URL of its metadata document) and where it receives the code. */
export interface TestClient { id: string; redirectUri: string }

/** The metadata document of a test client: a public client using the authorization-code and refresh grants. */
export function clientMetadataDocument(client: TestClient): Record<string, unknown> {
  return {
    client_id: client.id,
    client_name: 'Example client',
    redirect_uris: [client.redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  }
}

/**
 * The environment that makes a server started with the fake backend serve these clients' metadata documents without
 * fetching them (see testClientMetadataFetch in server/utils/auth.ts).
 */
export function clientMetadataEnv(clients: TestClient[]): Record<string, string> {
  return { [TEST_CLIENT_METADATA_VARIABLE]: JSON.stringify(clients.map(clientMetadataDocument)) }
}

/** What the owner grants a client in the consent step. */
export interface Grant {
  /** The scopes the consent grants; `offline_access` among them gets a refresh token. */
  scopes: string[]
  /** The connection's record. Its permissions are normally the granted scopes; a test may set them apart. */
  permissions: Permission[]
  recipients: Recipient[]
  name?: string
}

/**
 * The owner's consent for one authorization, as Homeline's consent route will record it: the library's own
 * server-side consent call for the granted scopes, and the `oauth` caller for the client. Returns the URL the browser
 * is sent back to, carrying the code. Until the consent route exists, this runs in the test's own process on the
 * server's database (`core` is opened on the same file with the same settings); it is the one step to replace with a
 * request to that route.
 */
export async function approve(core: Core, session: string, consentUrl: string, client: TestClient, grant: Grant): Promise<{ callback: URL; caller: Caller }> {
  const { baseUrl } = core.config
  if (baseUrl === null) throw new Error('the web app is not configured')
  const fetchClientMetadata = testClientMetadataFetch(core, clientMetadataEnv([client]))
  if (!fetchClientMetadata) throw new Error('the test core must use the fake backend')
  const auth = createAuth(core, { fetchClientMetadata })
  const { caller } = createCaller(core, { kind: 'oauth', name: grant.name ?? new URL(client.id).host, oauthClientId: client.id, permissions: grant.permissions, recipients: grant.recipients })
  const answer = await auth.api.oauth2Consent({
    headers: new Headers({ cookie: session, origin: baseUrl }),
    body: { accept: true, scope: grant.scopes.join(' '), oauth_query: new URL(consentUrl, baseUrl).search.slice(1) },
  }) as { url: string }
  return { callback: new URL(answer.url), caller }
}

/**
 * Connects a client through the running server as a browser and the client would, and returns its tokens: an
 * authorization request with PKCE by the signed-in owner (`session`, a TOTP session from signInWithTotp), which the
 * server sends to the consent page; the owner's consent (see approve); and the code exchanged at the server's token
 * route. `address` is sent as X-Forwarded-For, for a server that trusts the test's loopback address as a proxy.
 */
export async function connectClient(opts: {
  send: Send
  core: Core
  session: string
  client: TestClient
  requested: string[]
  grant: Grant
  address?: string
}): Promise<{ accessToken: string; refreshToken: string | undefined; scope: string[]; caller: Caller }> {
  const { send, core, session, client } = opts
  const resource = `${core.config.baseUrl}/api/mcp`
  const forwarded: Record<string, string> = opts.address ? { 'x-forwarded-for': opts.address } : {}
  const verifier = randomBytes(32).toString('base64url')
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: client.id,
    redirect_uri: client.redirectUri,
    scope: opts.requested.join(' '),
    state: randomBytes(8).toString('hex'),
    resource,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  })
  const authorized = await send(`/api/auth/oauth2/authorize?${query}`, { method: 'GET', headers: { cookie: session, accept: 'text/html', ...forwarded }, redirect: 'manual' })
  // The library answers a redirect, or JSON naming where to go.
  const consentUrl = authorized.headers.get('location')
    ?? ((authorized.headers.get('content-type') ?? '').includes('json') ? ((await authorized.json()) as { url?: string }).url ?? null : null)
  if (consentUrl === null || !consentUrl.startsWith('/oauth/consent?')) throw new Error(`the authorization request answered ${authorized.status}, not the consent page`)

  const { callback, caller } = await approve(core, session, consentUrl, client, opts.grant)
  const code = callback.searchParams.get('code')
  if (code === null || callback.searchParams.get('state') !== query.get('state')) throw new Error('the consent did not return a code for this request')

  const exchanged = await send('/api/auth/oauth2/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...forwarded },
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: client.redirectUri, client_id: client.id, resource }).toString(),
  })
  if (exchanged.status !== 200) throw new Error(`the token route answered ${exchanged.status}`)
  const tokens = await exchanged.json() as { access_token: string; refresh_token?: string; scope: string }
  return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token, scope: tokens.scope.split(' '), caller }
}
