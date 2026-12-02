import { and, eq, isNull, or, sql } from 'drizzle-orm'
import type { Core } from '../index'
import { recordAudit, type Actor } from '../audit/audit'
import { callerRecipients, callers, jwks, oauthAccessToken, oauthClientAssertion, oauthConsent, oauthRefreshToken, verification } from '../db/schema'
import { endOfLog } from '../events/log'
import { newId } from '../ids'
import { normaliseAddress, recipientKey } from '../addresses'
import { READING_PERMISSIONS, SENDING_PERMISSIONS, type Caller, type Permission, type Recipient } from '../types'
import { generateKey, hashKey, KEY_PREFIX } from './keys'

export interface CallerInput {
  name: string
  permissions?: Permission[]
  anyone?: boolean
  recipients?: Recipient[]
  ratePerMinute?: number
  dailyCap?: number
  maxLength?: number
  prefix?: string | null
  expiresAt?: Date | null
}

type ErrorCode = 'name_taken' | 'client_taken' | 'invalid' | 'anyone_read_and_send' | 'anyone_oauth' | 'not_found' | 'revoked'

/** Who made a change, for its audit entry: the owner from the web app. Without it the entry names the system (the key command). */
export interface ChangedBy {
  actor?: Actor
  clientAddress?: string | null
}

function changedBy(by: ChangedBy | undefined): { actor: Actor; clientAddress?: string | null } {
  return { actor: by?.actor ?? { kind: 'system' }, ...(by?.clientAddress != null ? { clientAddress: by.clientAddress } : {}) }
}

export class CallerError extends Error {
  constructor(public code: ErrorCode, message: string) {
    super(`${code}: ${message}`)
    this.name = 'CallerError'
  }
}

const NAME = /^[A-Za-z0-9 ._-]{1,64}$/
const PERMISSIONS: readonly Permission[] = [...SENDING_PERMISSIONS, ...READING_PERMISSIONS]
const MAX_KEY_LENGTH = 128
/** The longest OAuth client id stored, as the configured client list allows (core/config.ts). */
const MAX_OAUTH_CLIENT_ID_LENGTH = 500

type CallerRow = typeof callers.$inferSelect

function toCaller(row: CallerRow, recipientRows: { kind: 'address' | 'group'; value: string }[]): Caller {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    permissions: new Set(JSON.parse(row.permissions) as Permission[]),
    anyone: row.anyone === 1,
    recipients: recipientRows.map((r): Recipient => r.kind === 'address' ? { kind: 'address', address: r.value } : { kind: 'group', chatId: r.value }),
    ratePerMinute: row.ratePerMinute,
    dailyCap: row.dailyCap,
    maxLength: row.maxLength,
    prefix: row.prefix,
    expiresAt: row.expiresAt === null ? null : new Date(row.expiresAt),
    revokedAt: row.revokedAt === null ? null : new Date(row.revokedAt),
    createdAt: new Date(row.createdAt),
    lastUsedAt: row.lastUsedAt === null ? null : new Date(row.lastUsedAt),
    eventsCursor: row.eventsCursor,
    oauthClientId: row.oauthClientId,
  }
}

function load(core: Core, where: ReturnType<typeof eq> | ReturnType<typeof or>): Caller | null {
  const row = core.db.select().from(callers).where(where).get()
  if (!row) return null
  const recipients = core.db.select().from(callerRecipients).where(eq(callerRecipients.callerId, row.id)).all()
  return toCaller(row, recipients)
}

function integerIn(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) throw new CallerError('invalid', `${name} must be a whole number from ${min} to ${max}`)
}

/** Validates the resulting state and returns it with recipients normalised. */
function validate(state: CallerState): Recipient[] {
  if (!NAME.test(state.name)) throw new CallerError('invalid', 'name must be 1 to 64 characters of letters, digits, space, dot, underscore or hyphen')
  // Caller ids start with 'clr_'; a name that looks like one could be mistaken for another caller's id.
  if (state.name.startsWith('clr_')) throw new CallerError('invalid', 'name must not start with clr_')
  integerIn('ratePerMinute', state.ratePerMinute, 1, 600)
  integerIn('dailyCap', state.dailyCap, 1, 100000)
  integerIn('maxLength', state.maxLength, 1, 20000)
  if (state.prefix !== null && state.prefix.length > 64) throw new CallerError('invalid', 'prefix must be at most 64 characters')
  // An invalid Date has no time to store: it would be written as "never expires".
  if (state.expiresAt !== null && !(state.expiresAt instanceof Date && Number.isFinite(state.expiresAt.getTime()))) {
    throw new CallerError('invalid', 'expiresAt must be a valid date')
  }
  for (const p of state.permissions) {
    if (!PERMISSIONS.includes(p)) throw new CallerError('invalid', `unknown permission ${String(p)}`)
  }
  if (state.anyone) {
    if (state.kind === 'oauth') throw new CallerError('anyone_oauth', 'an OAuth connection can never be set to anyone')
    const sends = SENDING_PERMISSIONS.some(p => state.permissions.has(p))
    const reads = READING_PERMISSIONS.some(p => state.permissions.has(p))
    if (sends && reads) throw new CallerError('anyone_read_and_send', 'a caller set to anyone may hold sending permissions or reading permissions, not both')
    return []
  }
  const seen = new Map<string, Recipient>()
  for (const r of state.recipients) {
    let normalised: Recipient = r
    if (r.kind === 'address') {
      const n = normaliseAddress(r.address)
      if (!n.ok) throw new CallerError('invalid', 'recipient is not a valid address')
      normalised = { kind: 'address', address: n.address }
    } else if (!r.chatId) {
      throw new CallerError('invalid', 'group recipient needs a chat id')
    }
    seen.set(recipientKey(normalised), normalised)
  }
  return [...seen.values()]
}

type CallerState = Omit<Caller, 'id' | 'revokedAt' | 'createdAt' | 'lastUsedAt' | 'eventsCursor' | 'oauthClientId'>

/**
 * What a caller can do, for the audit entry of the change that made it so. It never holds the key, its hash,
 * the prefix text or a recipient's address: counts and flags are enough to review a grant.
 */
function grantDetail(state: CallerState, recipients: readonly Recipient[]): Record<string, unknown> {
  return {
    permissions: [...state.permissions],
    anyone: state.anyone,
    recipientCount: recipients.length,
    ratePerMinute: state.ratePerMinute,
    dailyCap: state.dailyCap,
    maxLength: state.maxLength,
    hasPrefix: state.prefix !== null,
    expiresAt: state.expiresAt === null ? null : state.expiresAt.toISOString(),
  }
}

function writeRecipients(core: Core, id: string, recipients: Recipient[]): void {
  core.db.delete(callerRecipients).where(eq(callerRecipients.callerId, id)).run()
  for (const r of recipients) {
    core.db.insert(callerRecipients).values({ callerId: id, kind: r.kind, value: r.kind === 'address' ? r.address : r.chatId }).run()
  }
}

/** The message of a failed write, from drizzle's wrapper or the driver's own error. */
function errorMessage(error: unknown): string {
  const e = error as { message?: string; cause?: { message?: string } }
  return e.cause?.message ?? e.message ?? ''
}

function isUnique(error: unknown): boolean {
  return /UNIQUE/i.test(errorMessage(error))
}

export function createCaller(core: Core, input: CallerInput & { kind: 'key' }, by?: ChangedBy): { caller: Caller; key: string }
export function createCaller(core: Core, input: CallerInput & { kind: 'oauth'; oauthClientId?: string }, by?: ChangedBy): { caller: Caller; key: null }
export function createCaller(core: Core, input: CallerInput & { kind: 'key' | 'oauth'; oauthClientId?: string }, by?: ChangedBy): { caller: Caller; key: string | null } {
  const oauthClientId = input.oauthClientId ?? null
  if (oauthClientId !== null) {
    if (input.kind !== 'oauth') throw new CallerError('invalid', 'only an oauth caller has an OAuth client id')
    if (typeof oauthClientId !== 'string' || oauthClientId === '' || oauthClientId.length > MAX_OAUTH_CLIENT_ID_LENGTH) {
      throw new CallerError('invalid', `the OAuth client id must be 1 to ${MAX_OAUTH_CLIENT_ID_LENGTH} characters`)
    }
  }
  const state = {
    name: input.name,
    kind: input.kind,
    permissions: new Set(input.permissions ?? []) as ReadonlySet<Permission>,
    anyone: input.anyone ?? false,
    recipients: input.recipients ?? [],
    ratePerMinute: input.ratePerMinute ?? 5,
    dailyCap: input.dailyCap ?? 30,
    maxLength: input.maxLength ?? 1500,
    prefix: input.prefix ?? null,
    expiresAt: input.expiresAt ?? null,
  }
  const recipients = validate(state)
  const id = newId('clr')
  const key = input.kind === 'key' ? generateKey() : null
  try {
    core.db.transaction(() => {
      core.db.insert(callers).values({
        id,
        name: state.name,
        kind: state.kind,
        keyHash: key === null ? null : hashKey(key),
        permissions: JSON.stringify([...state.permissions]),
        anyone: state.anyone ? 1 : 0,
        ratePerMinute: state.ratePerMinute,
        dailyCap: state.dailyCap,
        maxLength: state.maxLength,
        prefix: state.prefix,
        expiresAt: state.expiresAt?.getTime() ?? null,
        createdAt: core.clock().getTime(),
        eventsCursor: state.permissions.has('events') ? endOfLog(core) : 0,
        oauthClientId,
      }).run()
      writeRecipients(core, id, recipients)
      recordAudit(core, { ...changedBy(by), action: 'caller.create', result: 'ok', detail: { callerId: id, name: state.name, kind: state.kind, ...grantDetail(state, recipients) } })
    })
  } catch (error) {
    if (isUnique(error) && errorMessage(error).includes('oauth_client_id')) throw new CallerError('client_taken', 'a caller for this OAuth client already exists')
    if (isUnique(error)) throw new CallerError('name_taken', 'a caller with this name already exists')
    throw error
  }
  return { caller: load(core, eq(callers.id, id))!, key }
}

export function updateCaller(core: Core, id: string, patch: Partial<Omit<CallerInput, 'name'>>, by?: ChangedBy): Caller {
  const current = load(core, eq(callers.id, id))
  if (!current) throw new CallerError('not_found', 'no such caller')
  // A revoked caller is ended; a change would only suggest it can be used again.
  if (current.revokedAt !== null) throw new CallerError('revoked', 'this caller is revoked and cannot be changed')
  const state = {
    name: current.name,
    kind: current.kind,
    permissions: patch.permissions ? new Set(patch.permissions) as ReadonlySet<Permission> : current.permissions,
    anyone: patch.anyone ?? current.anyone,
    recipients: patch.recipients ?? current.recipients,
    ratePerMinute: patch.ratePerMinute ?? current.ratePerMinute,
    dailyCap: patch.dailyCap ?? current.dailyCap,
    maxLength: patch.maxLength ?? current.maxLength,
    prefix: patch.prefix === undefined ? current.prefix : patch.prefix,
    expiresAt: patch.expiresAt === undefined ? current.expiresAt : patch.expiresAt,
  }
  const recipients = validate(state)
  const changed = Object.keys(patch).filter(k => patch[k as keyof typeof patch] !== undefined)
  core.db.transaction(() => {
    core.db.update(callers).set({
      permissions: JSON.stringify([...state.permissions]),
      anyone: state.anyone ? 1 : 0,
      ratePerMinute: state.ratePerMinute,
      dailyCap: state.dailyCap,
      maxLength: state.maxLength,
      prefix: state.prefix,
      expiresAt: state.expiresAt?.getTime() ?? null,
      // Granting `events` starts the caller at the end of the log; a caller that already held it keeps its cursor.
      ...(state.permissions.has('events') && !current.permissions.has('events') ? { eventsCursor: endOfLog(core) } : {}),
    }).where(eq(callers.id, id)).run()
    writeRecipients(core, id, recipients)
    recordAudit(core, { ...changedBy(by), action: 'caller.update', result: 'ok', detail: { callerId: id, name: current.name, ...grantDetail(state, recipients), changed } })
  })
  return load(core, eq(callers.id, id))!
}

/** The longest client id written to an audit entry. */
const MAX_AUDITED_CLIENT_ID = 200

/**
 * Deletes what the authorization server holds that is, or can still mint, a token for a client: its access-token rows
 * (deleted first: they reference refresh tokens), its refresh tokens, its stored consent, and any code not yet
 * exchanged (a code is a `verification` row whose JSON names the client). The library keys all of these by the
 * client id (`oauthAccessToken.clientId`, `oauthRefreshToken.clientId`, `oauthConsent.clientId`; a code's
 * `query.client_id`). Call it inside a transaction. Returns how many of each were deleted.
 */
function deleteClientGrants(core: Core, clientId: string): { accessTokens: number; refreshTokens: number; consents: number; codes: number } {
  const accessTokens = core.db.delete(oauthAccessToken).where(eq(oauthAccessToken.clientId, clientId)).run().changes
  const refreshTokens = core.db.delete(oauthRefreshToken).where(eq(oauthRefreshToken.clientId, clientId)).run().changes
  const consents = core.db.delete(oauthConsent).where(eq(oauthConsent.clientId, clientId)).run().changes
  // Other verification rows (a sign-in's second-factor challenge) are not JSON, or not codes: json_extract is only
  // reached for a valid JSON value.
  const codes = core.db.delete(verification).where(sql`case when json_valid(${verification.value}) then json_extract(${verification.value}, '$.type') = 'authorization_code' and json_extract(${verification.value}, '$.query.client_id') = ${clientId} else 0 end`).run().changes
  return { accessTokens, refreshTokens, consents, codes }
}

/**
 * Deletes, in one transaction, everything the authorization server holds for a client that is or can mint a token
 * (see deleteClientGrants). For an approval that finds, once the library has issued its code, that the connection
 * was ended meanwhile: the code it issued must not be exchanged. The caller's record is not touched.
 */
export function withdrawClientGrants(core: Core, clientId: string): void {
  core.db.transaction(() => {
    deleteClientGrants(core, clientId)
  })
}

/**
 * Revokes a caller. For an OAuth connection it also ends everything the authorization server holds for its client,
 * in the same transaction: its refresh tokens, any access-token rows, its stored consent and any code not yet
 * exchanged (deleteClientGrants). Access tokens themselves are signed, not stored, so the time is recorded instead
 * and a token issued at or before it never works again, even after a reconnect. The client's own row stays: the
 * library looks it up again when the client reconnects. Revoking an OAuth connection that is already revoked still
 * deletes those rows. One audit entry: `caller.revoke` for a key, `oauth.revoke` for a connection.
 */
export function revokeCaller(core: Core, id: string, by?: ChangedBy): Caller {
  const current = load(core, eq(callers.id, id))
  if (!current) throw new CallerError('not_found', 'no such caller')
  if (current.kind === 'oauth' && current.oauthClientId !== null) {
    const clientId = current.oauthClientId
    core.db.transaction(() => {
      const now = core.clock().getTime()
      core.db.update(callers).set({ revokedAt: current.revokedAt?.getTime() ?? now, oauthTokensRevokedAt: now }).where(eq(callers.id, id)).run()
      const { accessTokens, refreshTokens, consents, codes } = deleteClientGrants(core, clientId)
      recordAudit(core, {
        ...changedBy(by), action: 'oauth.revoke', result: 'ok',
        detail: { callerId: id, name: current.name, clientId: clientId.slice(0, MAX_AUDITED_CLIENT_ID), refreshTokens, accessTokens, consents, codes },
      })
    })
  }
  else if (current.revokedAt === null) {
    core.db.transaction(() => {
        core.db.update(callers).set({ revokedAt: core.clock().getTime() }).where(eq(callers.id, id)).run()
        recordAudit(core, { ...changedBy(by), action: 'caller.revoke', result: 'ok', detail: { callerId: id, name: current.name } })
    })
  }
  return load(core, eq(callers.id, id))!
}

/** What endEveryConnection ended and deleted, by kind, for the audit entry. */
export interface EndedConnections {
  connections: number
  accessTokens: number
  refreshTokens: number
  consents: number
  codes: number
  dpopProofs: number
  clientAssertions: number
  signingKeys: number
}

/**
 * Ends every OAuth connection and deletes everything the authorization server holds that is, or can mint, a grant or
 * a credential, in one transaction, for the owner command's reset:
 * - every caller of kind `oauth` is revoked (a revocation time already set is kept) and its token cut-off set to now,
 *   so no access token issued before works again, even after a reconnect;
 * - every access-token row (deleted first: they reference refresh tokens), refresh token, stored consent, unexchanged
 *   authorization code (a `verification` row whose JSON is of type `authorization_code`), DPoP proof record (a
 *   `verification` row named `dpop-proof:`) and client assertion record, of every client;
 * - the signing key set (`jwks`). Its private keys are encrypted with HOMELINE_AUTH_SECRET; with them gone the library
 *   makes a new key with the secret in use when it next signs, and a token signed with an old key no longer verifies.
 * Client rows (`oauth_client`, which the library rebuilds from the metadata documents), the resource and its links,
 * keys of kind `key`, messages, events and audit entries are not touched. Other `verification` rows (a sign-in's
 * second-factor challenge) are not either.
 */
export function endEveryConnection(core: Core): EndedConnections {
  return core.db.transaction(() => {
    const now = core.clock().getTime()
    const connections = core.db.update(callers).set({ oauthTokensRevokedAt: now }).where(eq(callers.kind, 'oauth')).run().changes
    core.db.update(callers).set({ revokedAt: now }).where(and(eq(callers.kind, 'oauth'), isNull(callers.revokedAt))).run()
    const accessTokens = core.db.delete(oauthAccessToken).run().changes
    const refreshTokens = core.db.delete(oauthRefreshToken).run().changes
    const consents = core.db.delete(oauthConsent).run().changes
    const codes = core.db.delete(verification).where(sql`case when json_valid(${verification.value}) then json_extract(${verification.value}, '$.type') = 'authorization_code' else 0 end`).run().changes
    const dpopProofs = core.db.delete(verification).where(sql`${verification.identifier} like 'dpop-proof:%'`).run().changes
    const clientAssertions = core.db.delete(oauthClientAssertion).run().changes
    const signingKeys = core.db.delete(jwks).run().changes
    return { connections, accessTokens, refreshTokens, consents, codes, dpopProofs, clientAssertions, signingKeys }
  })
}

/** When an OAuth connection was last ended (see revokeCaller), in milliseconds, or null when it never was or the caller is a key. */
export function oauthTokensRevokedAt(core: Core, id: string): number | null {
  return core.db.select({ at: callers.oauthTokensRevokedAt }).from(callers).where(eq(callers.id, id)).get()?.at ?? null
}

/** What the owner grants a connection on the consent page. Limits not given keep the record's, or a key's defaults on a first connection. */
export interface ConnectionGrant {
  name: string
  permissions: Permission[]
  recipients: Recipient[]
  ratePerMinute?: number
  dailyCap?: number
  maxLength?: number
}

/** Homeline's half of an approval, while the library's half is pending. */
export interface ConnectionApproval {
  caller: Caller
  reconnect: boolean
  /** Whether the record's expiry had passed and was cleared by this approval. */
  expiryCleared: boolean
  /**
   * Puts back what the approval changed (see approveConnection), for when the library's part fails. Does nothing when
   * the record was changed by anyone since the approval wrote it: the later change wins.
   */
  undo: () => void
  /** Whether the connection was ended (revoked or disconnected, or deleted) since the approval wrote it. */
  endedSince: () => boolean
}

/** The columns of a caller row that a change by the owner or the key command can touch; use (last used, events cursor) is left out. */
function changeableState(row: CallerRow, recipients: readonly { kind: string; value: string }[]): string {
  const { lastUsedAt: _used, eventsCursor: _cursor, ...rest } = row
  return JSON.stringify([rest, recipients.map(r => `${r.kind}:${r.value}`).sort()])
}

function rowState(core: Core, id: string): { row: CallerRow; state: string } | null {
  const row = core.db.select().from(callers).where(eq(callers.id, id)).get()
  if (!row) return null
  const recipients = core.db.select({ kind: callerRecipients.kind, value: callerRecipients.value }).from(callerRecipients).where(eq(callerRecipients.callerId, id)).all()
  return { row, state: changeableState(row, recipients) }
}

/**
 * The owner's approval of a connection, on Homeline's side: the `oauth` caller for `clientId` is created, or, when
 * the client has connected before, the same caller is updated in place (same id), renamed if the name differs, and
 * un-revoked: this explicit approval is the only way a connection comes back. On a reconnect:
 * - an expiry that has passed is cleared, so the approved connection can be used; a future expiry is kept;
 * - the client's earlier refresh tokens, access-token rows, stored consent and unexchanged codes are deleted in the
 *   same transaction, so nothing issued under an earlier grant outlives this one (the new authorization's own code
 *   and tokens do not exist yet: the library issues them after this returns). The token cut-off is not moved: an
 *   access token issued in the same second as the approval would be refused;
 * - a connection that comes back from a revocation with `events` starts at the end of the log, so it is not handed
 *   what arrived while it was ended.
 * Never "anyone". One transaction and one audit entry, as for a key. Throws CallerError as createCaller and
 * updateCaller do, having changed nothing.
 *
 * `undo` puts back what the approval changed (no caller; or the earlier name, permissions, recipients, limits,
 * expiry and revocation), but only while the record is exactly as the approval wrote it. If anyone changed it since,
 * a disconnect above all, it is left alone. It never lowers the token cut-off and never moves the events cursor, and
 * the deleted grants stay deleted.
 */
export function approveConnection(core: Core, clientId: string, grant: ConnectionGrant, by?: ChangedBy): ConnectionApproval {
  const existing = getCallerByOAuthClient(core, clientId)
  if (existing === null) {
    const { caller } = createCaller(core, { kind: 'oauth', oauthClientId: clientId, ...grant }, by)
    const written = rowState(core, caller.id)!.state
    const undo = () => core.db.transaction(() => {
      if (rowState(core, caller.id)?.state !== written) return
      core.db.delete(callerRecipients).where(eq(callerRecipients.callerId, caller.id)).run()
      core.db.delete(callers).where(eq(callers.id, caller.id)).run()
    })
    return { caller, reconnect: false, expiryCleared: false, undo, endedSince: endedSinceFor(core, caller.id, null) }
  }

  const before = core.db.select().from(callers).where(eq(callers.id, existing.id)).get()!
  const expiryCleared = existing.expiresAt !== null && existing.expiresAt.getTime() <= core.clock().getTime()
  const state = {
    name: grant.name,
    kind: existing.kind,
    permissions: new Set(grant.permissions) as ReadonlySet<Permission>,
    anyone: false,
    recipients: grant.recipients,
    ratePerMinute: grant.ratePerMinute ?? existing.ratePerMinute,
    dailyCap: grant.dailyCap ?? existing.dailyCap,
    maxLength: grant.maxLength ?? existing.maxLength,
    prefix: existing.prefix,
    expiresAt: expiryCleared ? null : existing.expiresAt,
  }
  const recipients = validate(state)
  const wasRevoked = existing.revokedAt !== null
  const startsEvents = state.permissions.has('events') && (wasRevoked || !existing.permissions.has('events'))
  const changed = [
    ...(state.name !== existing.name ? ['name'] : []),
    'permissions', 'recipients',
    ...(['ratePerMinute', 'dailyCap', 'maxLength'] as const).filter(k => grant[k] !== undefined),
    ...(expiryCleared ? ['expiresAt'] : []),
    ...(wasRevoked ? ['revokedAt'] : []),
  ]
  let written: string
  try {
    written = core.db.transaction(() => {
      core.db.update(callers).set({
        name: state.name,
        permissions: JSON.stringify([...state.permissions]),
        anyone: 0,
        ratePerMinute: state.ratePerMinute,
        dailyCap: state.dailyCap,
        maxLength: state.maxLength,
        expiresAt: state.expiresAt?.getTime() ?? null,
        revokedAt: null,
        ...(startsEvents ? { eventsCursor: endOfLog(core) } : {}),
      }).where(eq(callers.id, existing.id)).run()
      writeRecipients(core, existing.id, recipients)
      deleteClientGrants(core, clientId)
      recordAudit(core, { ...changedBy(by), action: 'caller.update', result: 'ok', detail: { callerId: existing.id, name: state.name, ...grantDetail(state, recipients), changed } })
      return rowState(core, existing.id)!.state
    })
  }
  catch (error) {
    if (isUnique(error)) throw new CallerError('name_taken', 'a caller with this name already exists')
    throw error
  }
  const undo = () => core.db.transaction(() => {
    if (rowState(core, existing.id)?.state !== written) return
    core.db.update(callers).set({
      name: before.name,
      permissions: before.permissions,
      anyone: before.anyone,
      ratePerMinute: before.ratePerMinute,
      dailyCap: before.dailyCap,
      maxLength: before.maxLength,
      expiresAt: before.expiresAt,
      revokedAt: before.revokedAt,
    }).where(eq(callers.id, existing.id)).run()
    writeRecipients(core, existing.id, [...existing.recipients])
  })
  return {
    caller: load(core, eq(callers.id, existing.id))!,
    reconnect: true,
    expiryCleared,
    undo,
    endedSince: endedSinceFor(core, existing.id, before.oauthTokensRevokedAt),
  }
}

/** Whether the connection `id` was ended after an approval that left its token cut-off at `cutOff`. */
function endedSinceFor(core: Core, id: string, cutOff: number | null): () => boolean {
  return () => {
    const row = core.db.select({ revokedAt: callers.revokedAt, cutOff: callers.oauthTokensRevokedAt }).from(callers).where(eq(callers.id, id)).get()
    return row === undefined || row.revokedAt !== null || row.cutOff !== cutOff
  }
}

export function getCaller(core: Core, idOrName: string): Caller | null {
  return load(core, or(eq(callers.id, idOrName), eq(callers.name, idOrName))!)
}

/** Looks a caller up by name only; unlike getCaller, an id never matches. */
export function getCallerByName(core: Core, name: string): Caller | null {
  return load(core, eq(callers.name, name))
}

/**
 * The OAuth connection for a client id, or null when there is none. Only a caller of kind `oauth` is a connection.
 * Revoked and expired records are returned as stored: the caller decides what they mean.
 */
export function getCallerByOAuthClient(core: Core, clientId: string): Caller | null {
  const caller = load(core, eq(callers.oauthClientId, clientId))
  return caller !== null && caller.kind === 'oauth' ? caller : null
}

/** Records that a caller was just used, as a key's authentication does; returns the time recorded. */
export function markCallerUsed(core: Core, id: string): Date {
  const now = core.clock()
  core.db.update(callers).set({ lastUsedAt: now.getTime() }).where(eq(callers.id, id)).run()
  return now
}

export function listCallers(core: Core): Caller[] {
  return core.db.select({ id: callers.id }).from(callers).orderBy(callers.createdAt, callers.id).all()
    .map(r => load(core, eq(callers.id, r.id))!)
}

/** The caller for a presented key, or null (unknown, revoked or expired). Updates lastUsedAt. */
export function authenticateKey(core: Core, key: string): Caller | null {
  if (!key.startsWith(KEY_PREFIX) || key.length > MAX_KEY_LENGTH) return null
  const caller = load(core, eq(callers.keyHash, hashKey(key)))
  if (!caller || caller.revokedAt) return null
  const now = core.clock()
  if (caller.expiresAt && caller.expiresAt.getTime() <= now.getTime()) return null
  core.db.update(callers).set({ lastUsedAt: now.getTime() }).where(eq(callers.id, caller.id)).run()
  return { ...caller, lastUsedAt: now }
}
