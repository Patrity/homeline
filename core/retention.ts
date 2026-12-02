import { and, gte, inArray, isNotNull, lt, notInArray } from 'drizzle-orm'
import type { Core } from './index'
import { recordAudit } from './audit/audit'
import { actions, audit, callers, events, idempotencyKeys, messages, oauthAccessToken, oauthClient, oauthClientAssertion, oauthRefreshToken, verification } from './db/schema'

export const PRUNE_INTERVAL_MS = 3_600_000

const DAY_MS = 86_400_000
const IDEMPOTENCY_KEY_MS = 24 * 3_600_000
const ACTION_MS = 48 * 3_600_000
/** How long a client row the library wrote stays without a caller: long enough for an authorization in progress. */
const UNCLAIMED_CLIENT_MS = DAY_MS

export interface PruneCounts {
  events: number
  audit: number
  messages: number
  actions: number
  idempotencyKeys: number
  /** The auth library's single-use values past their expiry: authorization codes, second-factor challenges. */
  verifications: number
  /** OAuth access-token rows, refresh tokens and client assertions past their own expiry. */
  oauthTokens: number
  /** OAuth client rows more than a day old that no caller refers to and that hold no live refresh token. */
  oauthClients: number
}

/**
 * Deletes what has outlived its use, in one transaction. A message that is still queued or sending is never
 * deleted, whatever its age: someone asked for it to be sent. Of the OAuth server's rows only those past their own
 * expiry go, and the rows of clients that never became a connection; a live refresh token and the client row of a
 * connection stay, whatever their age.
 */
export function prune(core: Core): PruneCounts {
  const now = core.clock().getTime()
  const eventsBefore = now - core.config.eventsRetentionDays * DAY_MS
  const auditBefore = now - core.config.auditRetentionDays * DAY_MS

  const counts = core.db.transaction((tx) => {
    const eventsDeleted = tx.delete(events).where(lt(events.at, eventsBefore)).run().changes
    const auditDeleted = tx.delete(audit).where(lt(audit.at, auditBefore)).run().changes
    const finished = and(inArray(messages.status, ['sent', 'delivered', 'failed']), lt(messages.acceptedAt, auditBefore))
    // A key points at its message, so the keys of the messages going away are deleted first.
    const keysWithMessages = tx.delete(idempotencyKeys)
      .where(inArray(idempotencyKeys.messageId, tx.select({ id: messages.id }).from(messages).where(finished)))
      .run().changes
    const messagesDeleted = tx.delete(messages).where(finished).run().changes
    const keysDeleted = tx.delete(idempotencyKeys).where(lt(idempotencyKeys.createdAt, now - IDEMPOTENCY_KEY_MS)).run().changes
    const actionsDeleted = tx.delete(actions).where(lt(actions.at, now - ACTION_MS)).run().changes
    const verificationsDeleted = tx.delete(verification).where(lt(verification.expiresAt, new Date(now))).run().changes
    // An access-token row may point at a refresh token, so access tokens go first.
    const oauthTokensDeleted = tx.delete(oauthAccessToken).where(lt(oauthAccessToken.expiresAt, new Date(now))).run().changes
      + tx.delete(oauthRefreshToken).where(lt(oauthRefreshToken.expiresAt, new Date(now))).run().changes
      + tx.delete(oauthClientAssertion).where(lt(oauthClientAssertion.expiresAt, new Date(now))).run().changes
    const claimed = tx.select({ clientId: callers.oauthClientId }).from(callers).where(isNotNull(callers.oauthClientId))
    const live = tx.select({ clientId: oauthRefreshToken.clientId }).from(oauthRefreshToken).where(gte(oauthRefreshToken.expiresAt, new Date(now)))
    const oauthClientsDeleted = tx.delete(oauthClient).where(and(
      lt(oauthClient.createdAt, new Date(now - UNCLAIMED_CLIENT_MS)),
      notInArray(oauthClient.clientId, claimed),
      notInArray(oauthClient.clientId, live),
    )).run().changes
    const result = {
      events: eventsDeleted,
      audit: auditDeleted,
      messages: messagesDeleted,
      actions: actionsDeleted,
      idempotencyKeys: keysWithMessages + keysDeleted,
      verifications: verificationsDeleted,
      oauthTokens: oauthTokensDeleted,
      oauthClients: oauthClientsDeleted,
    }
    // Written inside the transaction, so a pass is recorded if and only if it happened.
    if (Object.values(result).some(n => n > 0)) {
      recordAudit(core, { actor: { kind: 'system' }, action: 'retention.prune', result: 'ok', detail: result })
    }
    return result
  })
  return counts
}
