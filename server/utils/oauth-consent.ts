import { verifyOAuthQueryParams } from '@better-auth/oauth-provider'
import { isAPIError } from 'better-auth/api'
import { eq } from 'drizzle-orm'
import { recordAudit, type Actor } from '../../core/audit/audit'
import { approveConnection, CallerError, getCallerByOAuthClient, withdrawClientGrants } from '../../core/callers/callers'
import { oauthClient } from '../../core/db/schema'
import type { Core } from '../../core/index'
import { READING_PERMISSIONS, SENDING_PERMISSIONS, type Caller, type Permission, type Recipient } from '../../core/types'
import type { Auth } from './auth'
import { recipientText } from './respond'

const PERMISSIONS: readonly Permission[] = [...SENDING_PERMISSIONS, ...READING_PERMISSIONS]
/** The longest signed query read. The library's own are well under this; anything longer is refused unread. */
const MAX_QUERY_LENGTH = 8192
/** The longest client id written to an audit entry. */
const MAX_AUDITED_CLIENT_ID = 200
/** A caller's name: letters, digits, space, dot, underscore and hyphen, 1 to 64 (core/callers/callers.ts). */
const NAME_LIMIT = 64

/** A refusal of the consent page's request: its status, its code, and a message that never quotes the request. */
export class ConsentError extends Error {
  constructor(readonly status: 400 | 404 | 409, readonly code: string, message: string) {
    super(message)
    this.name = 'ConsentError'
  }
}

/** An authorization waiting at the consent page, read from the signed query once the library has verified it. */
interface PendingAuthorization {
  /** The query as the library signed it, without a leading question mark. */
  signed: string
  clientId: string
  /** The Homeline permissions the client asked for, in a fixed order. */
  requested: Permission[]
  /** Whether the client asked for a refresh token. */
  offlineAccess: boolean
  /** Where this authorization sends the browser back to, as the signed query names it. */
  redirectUri: string | null
}

/** What the owner grants on the consent page; limits that are not given keep the record's, or a key's defaults. */
export interface ConsentGrant {
  name?: string
  permissions: string[]
  recipients: Recipient[]
  ratePerMinute?: number
  dailyCap?: number
  maxLength?: number
}

/** Who decided, for the audit log, and the headers that carry the owner's session to the library. */
export interface DecidedBy {
  headers: Headers
  actor: Actor
  clientAddress: string | null
}

const INVALID_QUERY = 'The authorization request is not valid or has expired. Start again from the client.'

/**
 * The pending authorization a consent page was sent to, from the signed query the library put in its URL. The
 * signature and expiry are checked first, by the library's own verifier (the one its routes use, with the same
 * secret), before anything in the query is read; until then all of it is a stranger's text. The client must still
 * be on the configured list.
 */
async function readPending(core: Core, auth: Auth, query: unknown): Promise<PendingAuthorization> {
  if (typeof query !== 'string' || query.length > MAX_QUERY_LENGTH) throw new ConsentError(400, 'invalid_request', INVALID_QUERY)
  const signed = query.startsWith('?') ? query.slice(1) : query
  if (signed === '') throw new ConsentError(400, 'invalid_request', INVALID_QUERY)
  const { secret } = await auth.$context
  if (!await verifyOAuthQueryParams(signed, secret)) throw new ConsentError(400, 'invalid_request', INVALID_QUERY)
  const params = new URLSearchParams(signed)
  const clientIds = params.getAll('client_id')
  if (clientIds.length !== 1 || !core.config.oauthClients.includes(clientIds[0]!)) throw new ConsentError(400, 'invalid_request', INVALID_QUERY)
  const scopes = new Set((params.get('scope') ?? '').split(' ').filter(Boolean))
  const redirectUris = params.getAll('redirect_uri')
  return {
    signed,
    clientId: clientIds[0]!,
    requested: PERMISSIONS.filter(p => scopes.has(p)),
    offlineAccess: scopes.has('offline_access'),
    redirectUri: redirectUris.length === 1 ? redirectUris[0]! : null,
  }
}

/** The host of a URL, or null when it is not one. */
function hostOf(url: string): string | null {
  try {
    return new URL(url).host
  }
  catch {
    return null
  }
}

/**
 * A connection as the consent page shows it, so the owner sees the current grant, and whether it had run out (an
 * approval clears an expiry that has passed).
 */
function existingRecord(caller: Caller, now: number) {
  return {
    caller_id: caller.id,
    name: caller.name,
    permissions: [...caller.permissions],
    recipients: caller.recipients.map(recipientText),
    limits: { rate_per_minute: caller.ratePerMinute, daily_cap: caller.dailyCap, max_length: caller.maxLength },
    revoked: caller.revokedAt !== null,
    expires_at: caller.expiresAt === null ? null : caller.expiresAt.toISOString(),
    expired: caller.expiresAt !== null && caller.expiresAt.getTime() <= now,
  }
}

/**
 * What the consent page shows: the client (its `name` is from its metadata document and is the client's own claim;
 * `host` is the host of its client id, which is what the owner should trust), `redirect_host`, the host and port this
 * authorization sends the browser back to with the code (the library has already checked that it is one the client
 * registered; null when the query names none, which the library would refuse), the permissions it asked for, whether
 * the connection will renew itself (`renews`: the client asked for `offline_access`, so it gets a refresh token;
 * without it the connection lasts as long as one access token), and the connection's current record when it has
 * connected before.
 */
export async function describeAuthorization(core: Core, auth: Auth, query: unknown) {
  const pending = await readPending(core, auth, query)
  const row = core.db.select({ name: oauthClient.name }).from(oauthClient).where(eq(oauthClient.clientId, pending.clientId)).get()
  // The library writes the row when the authorization starts; without it the request cannot go on.
  if (!row) throw new ConsentError(400, 'invalid_request', INVALID_QUERY)
  const existing = getCallerByOAuthClient(core, pending.clientId)
  return {
    client: {
      id: pending.clientId,
      name: row.name ?? null,
      host: new URL(pending.clientId).host,
      redirect_host: pending.redirectUri === null ? null : hostOf(pending.redirectUri),
    },
    requested: pending.requested,
    renews: pending.offlineAccess,
    existing: existing === null ? null : existingRecord(existing, core.clock().getTime()),
  }
}

/** The name a first connection gets when the owner gives none: the client id's host, in the characters a name may hold. */
function defaultName(clientId: string): string {
  return new URL(clientId).host.replace(/[^\w.-]/g, '-').slice(0, NAME_LIMIT)
}

/** Whether a URL the library answered with carries an authorization code. */
function carriesCode(url: string, base: string | null): boolean {
  try {
    return new URL(url, base ?? undefined).searchParams.has('code')
  }
  catch {
    return false
  }
}

function audited(clientId: string): string {
  return clientId.slice(0, MAX_AUDITED_CLIENT_ID)
}

/**
 * The owner's decision on a pending authorization. The signed query is verified before anything else.
 *
 * - `deny`: the library's own denial for the authorization (a redirect to the client with `access_denied`). Nothing
 *   else changes. Audited as `oauth.deny`.
 * - `allow`: the permissions must be among those the client asked for (and at least one); the recipients and limits
 *   follow the rules for any key; "anyone" cannot be expressed. Then, in order:
 *   1. Homeline's record, in one transaction: the `oauth` caller for the client id is created, or the existing one is
 *      updated in place and un-revoked (approveConnection).
 *   2. The library's consent, for exactly those permissions, plus `offline_access` when the client asked for it. It
 *      issues the code; Homeline's after hook on the library's consent route then removes the stored consent, so the
 *      next authorization shows the consent page again.
 *   If step 2 throws, or answers without a code, step 1 is undone: no caller is left behind, or the earlier record
 *   comes back as it was, unless the record was changed meanwhile (a disconnect in another tab), which then stands.
 *   If the connection was ended while step 2 was pending and step 2 issued a code, the code is withdrawn and the
 *   answer is 409 `disconnected`. Audited as `oauth.consent`, with the client id, what was granted, whether it was a
 *   reconnect and whether a past expiry was cleared; a refusal and a failure are audited too. A denial the library
 *   fails is audited as `oauth.deny` with result `error`.
 *
 * Returns the URL to send the browser to, and the connection when a code was issued.
 */
export async function decideAuthorization(
  core: Core,
  auth: Auth,
  request: { query: unknown; decision: 'allow' | 'deny'; grant?: ConsentGrant },
  by: DecidedBy,
): Promise<{ redirect: string; connection: { caller: Caller; reconnect: boolean } | null }> {
  const audit = (action: 'oauth.consent' | 'oauth.deny', result: 'ok' | 'refused' | 'error', fields: { reason?: string; detail?: Record<string, unknown> }) =>
    recordAudit(core, { actor: by.actor, action, result, clientAddress: by.clientAddress, ...fields })

  let pending: PendingAuthorization
  try {
    pending = await readPending(core, auth, request.query)
  }
  catch (error) {
    if (error instanceof ConsentError) audit(request.decision === 'deny' ? 'oauth.deny' : 'oauth.consent', 'refused', { reason: error.code })
    throw error
  }
  const clientId = audited(pending.clientId)

  /**
   * A failure of the library's step, after it is recorded: a refusal of the request itself (its own check of the
   * query or the scopes) is the owner's bad request, answered without the library's text; anything else is rethrown,
   * for the route's bare 500.
   */
  const libraryFailed = (error: unknown): never => {
    if (isAPIError(error) && error.statusCode < 500) throw new ConsentError(400, 'invalid_request', INVALID_QUERY)
    throw error
  }

  if (request.decision === 'deny') {
    let url: string
    try {
      const answer = await auth.api.oauth2Consent({ headers: by.headers, body: { accept: false, oauth_query: pending.signed } }) as { url?: unknown }
      if (typeof answer.url !== 'string') throw new Error('the library answered the denial without a URL')
      url = answer.url
    }
    catch (error) {
      audit('oauth.deny', 'error', { reason: 'library_failed', detail: { clientId } })
      return libraryFailed(error)
    }
    audit('oauth.deny', 'ok', { detail: { clientId } })
    return { redirect: url, connection: null }
  }

  const grant = request.grant
  const refuse = (status: 400 | 409, code: string, message: string): never => {
    audit('oauth.consent', 'refused', { reason: code, detail: { clientId } })
    throw new ConsentError(status, code, message)
  }
  if (!grant) return refuse(400, 'invalid', 'an approval needs the permissions to grant')
  if (grant.permissions.length === 0) refuse(400, 'invalid', 'grant at least one permission')
  for (const permission of grant.permissions) {
    if (!(pending.requested as string[]).includes(permission)) refuse(400, 'invalid', 'a permission the client did not ask for cannot be granted')
  }
  const permissions = PERMISSIONS.filter(p => grant.permissions.includes(p))
  const existing = getCallerByOAuthClient(core, pending.clientId)

  let approved: ReturnType<typeof approveConnection>
  try {
    approved = approveConnection(core, pending.clientId, {
      name: grant.name ?? existing?.name ?? defaultName(pending.clientId),
      permissions,
      recipients: grant.recipients,
      ...(grant.ratePerMinute !== undefined ? { ratePerMinute: grant.ratePerMinute } : {}),
      ...(grant.dailyCap !== undefined ? { dailyCap: grant.dailyCap } : {}),
      ...(grant.maxLength !== undefined ? { maxLength: grant.maxLength } : {}),
    }, { actor: by.actor, clientAddress: by.clientAddress })
  }
  catch (error) {
    if (!(error instanceof CallerError)) throw error
    // CallerError's message is "<code>: <text>"; the code travels on its own.
    return refuse(error.code === 'name_taken' ? 409 : 400, error.code, error.message.slice(error.code.length + 2))
  }

  const scope = [...permissions, ...(pending.offlineAccess ? ['offline_access'] : [])].join(' ')
  let url: string
  try {
    const answer = await auth.api.oauth2Consent({ headers: by.headers, body: { accept: true, scope, oauth_query: pending.signed } }) as { url?: unknown }
    if (typeof answer.url !== 'string') throw new Error('the library answered the consent without a URL')
    url = answer.url
  }
  catch (error) {
    approved.undo()
    audit('oauth.consent', 'error', { reason: 'library_failed', detail: { clientId } })
    return libraryFailed(error)
  }

  if (approved.endedSince()) {
    // The owner ended the connection while the library's step was pending, after Homeline's record was written; the
    // ending wins. Whatever the library issued since (a code, which would mint tokens dated after the ending's
    // cut-off) is withdrawn, and the browser is not sent on with it. The record stays as the ending left it.
    withdrawClientGrants(core, pending.clientId)
    audit('oauth.consent', 'error', { reason: 'disconnected', detail: { clientId } })
    throw new ConsentError(409, 'disconnected', 'The connection was ended while it was being approved. Start again from the client.')
  }

  if (!carriesCode(url, core.config.baseUrl)) {
    // An error sent back to the client, or another page: the authorization ends without a connection.
    approved.undo()
    audit('oauth.consent', 'error', { reason: 'no_code', detail: { clientId } })
    return { redirect: url, connection: null }
  }

  const { caller, reconnect, expiryCleared } = approved
  audit('oauth.consent', 'ok', {
    detail: {
      clientId,
      callerId: caller.id,
      reconnect,
      expiryCleared,
      permissions,
      offlineAccess: pending.offlineAccess,
      recipientCount: caller.recipients.length,
      ratePerMinute: caller.ratePerMinute,
      dailyCap: caller.dailyCap,
      maxLength: caller.maxLength,
    },
  })
  return { redirect: url, connection: { caller, reconnect } }
}
