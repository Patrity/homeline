import { and, inArray, lt } from 'drizzle-orm'
import type { Core } from './index'
import { recordAudit } from './audit/audit'
import { actions, audit, events, idempotencyKeys, messages } from './db/schema'

export const PRUNE_INTERVAL_MS = 3_600_000

const DAY_MS = 86_400_000
const IDEMPOTENCY_KEY_MS = 24 * 3_600_000
const ACTION_MS = 48 * 3_600_000

export interface PruneCounts {
  events: number
  audit: number
  messages: number
  actions: number
  idempotencyKeys: number
}

/**
 * Deletes what has outlived its use, in one transaction. A message that is still queued or sending is never
 * deleted, whatever its age: someone asked for it to be sent.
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
    const result = {
      events: eventsDeleted,
      audit: auditDeleted,
      messages: messagesDeleted,
      actions: actionsDeleted,
      idempotencyKeys: keysWithMessages + keysDeleted,
    }
    // Written inside the transaction, so a pass is recorded if and only if it happened.
    if (Object.values(result).some(n => n > 0)) {
      recordAudit(core, { actor: { kind: 'system' }, action: 'retention.prune', result: 'ok', detail: result })
    }
    return result
  })
  return counts
}
