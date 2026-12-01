import { and, eq, inArray } from 'drizzle-orm'
import type { Core } from '../index'
import { events, messages } from '../db/schema'
import { recordAudit } from '../audit/audit'
import { failAfterSend, requeueAfterSendError } from '../messages/queue'
import type { BackendMessage } from '../types'

export type IngestOutcome =
  | 'own:sent' | 'own:delivered' | 'own:read' | 'own:failed' | 'own:requeued' | 'own:corrected' | 'own:unchanged' | 'own:unknown'
  | 'event:message' | 'event:tapback'
  | 'duplicate' | 'ignored:association' | 'ignored:no-chat'

type MessageRow = typeof messages.$inferSelect
type EventInsert = typeof events.$inferInsert
interface Result { outcome: IngestOutcome; recorded: boolean }

/** Thrown inside the transaction to roll it back when another message already holds the backend GUID. */
class GuidTaken extends Error {}

/** True when `err` (possibly wrapped by drizzle) is a SQLite unique-constraint violation. */
function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err; e instanceof Error; e = (e as Error & { cause?: unknown }).cause) {
    if ((e as Error & { code?: unknown }).code === 'SQLITE_CONSTRAINT_UNIQUE') return true
  }
  return false
}

/** Inserts an event; false when one already exists for its kind and identifier. */
function insertEvent(core: Core, values: Omit<EventInsert, 'seq' | 'at'>): boolean {
  return core.db.insert(events).values({ ...values, at: core.clock().getTime() }).onConflictDoNothing().run().changes > 0
}

/** Runs a conditional update that stores a backend GUID; turns a clash with another row's GUID into GuidTaken. */
function storeGuid(run: () => number): number {
  try {
    return run()
  } catch (err) {
    if (isUniqueViolation(err)) throw new GuidTaken()
    throw err
  }
}

function findOwn(core: Core, guid: string, tempId: string | null | undefined): MessageRow | undefined {
  const byGuid = core.db.select().from(messages).where(eq(messages.backendGuid, guid)).get()
  if (byGuid || !tempId) return byGuid
  return core.db.select().from(messages).where(eq(messages.tempId, tempId)).get()
}

function ingestOwn(core: Core, m: BackendMessage, tempId: string | null | undefined): Result {
  const row = findOwn(core, m.guid, tempId)
  if (!row) return { outcome: 'own:unknown', recorded: false }
  const unchanged: Result = { outcome: 'own:unchanged', recorded: false }
  // Found by its temporary id but already holding another GUID: this report is not about that message.
  if (row.backendGuid !== null && row.backendGuid !== m.guid) return unchanged

  // 1. An error from the backend. A queued or sending row belongs to the queue, which settles it by lookup.
  // A 'sent' row that has not expired goes back to the queue to be sent again; an expired or delivered one fails.
  if (m.error !== 0) {
    if (row.status !== 'sent' && row.status !== 'delivered') return unchanged
    const lastError = `backend error ${m.error}`
    if (row.status === 'sent' && core.clock().getTime() < row.expiresAt) {
      return requeueAfterSendError(core, row.id, m.guid, lastError) ? { outcome: 'own:requeued', recorded: false } : unchanged
    }
    return failAfterSend(core, row.id, 'send_error', lastError) ? { outcome: 'own:failed', recorded: false } : unchanged
  }

  let outcome: IngestOutcome = 'own:unchanged'
  let status = row.status

  // 2. The queue has not yet recorded it as sent. Conditional, so a queue attempt that finishes later changes nothing.
  if (status === 'queued' || status === 'sending') {
    const changes = storeGuid(() => core.db.update(messages)
      .set({ status: 'sent', backendGuid: m.guid, sentAt: core.clock().getTime(), lastError: null })
      .where(and(eq(messages.id, row.id), inArray(messages.status, ['queued', 'sending'])))
      .run().changes)
    if (changes === 0) return unchanged
    outcome = 'own:sent'
    status = 'sent'
  } else if (status === 'failed') {
    // 3. Failed as expired, but it did go out.
    if (row.failureReason !== 'expired') return unchanged
    const changes = storeGuid(() => core.db.update(messages)
      .set({ status: 'sent', failureReason: null, backendGuid: m.guid, sentAt: m.createdAt.getTime() })
      .where(and(eq(messages.id, row.id), eq(messages.status, 'failed'), eq(messages.failureReason, 'expired')))
      .run().changes)
    if (changes === 0) return unchanged
    recordAudit(core, {
      actor: { kind: 'system' },
      action: 'message.corrected',
      result: 'ok',
      messageId: row.id,
      detail: { from: 'failed', was: 'expired', callerId: row.callerId },
    })
    outcome = 'own:corrected'
    status = 'sent'
  }

  let recorded = false
  let deliveredAt = row.deliveredAt
  const ownEvent = { messageId: row.id, callerId: row.callerId, chatKind: row.toKind, chatValue: row.toValue }

  const markDelivered = (at: Date): void => {
    const next = status === 'sent' ? 'delivered' : status
    core.db.update(messages).set({ deliveredAt: at.getTime(), status: next }).where(eq(messages.id, row.id)).run()
    status = next
    deliveredAt = at.getTime()
    if (insertEvent(core, { ...ownEvent, kind: 'delivered', occurredAt: at.getTime() })) recorded = true
  }

  // 4. Delivered.
  if (m.deliveredAt && deliveredAt === null) {
    markDelivered(m.deliveredAt)
    outcome = 'own:delivered'
  }

  // 5. Read; a read message was delivered, even when no delivery was reported.
  if (m.readAt && row.readAt === null) {
    if (deliveredAt === null) markDelivered(m.readAt)
    core.db.update(messages).set({ readAt: m.readAt.getTime() }).where(eq(messages.id, row.id)).run()
    if (insertEvent(core, { ...ownEvent, kind: 'read', occurredAt: m.readAt.getTime() })) recorded = true
    outcome = 'own:read'
  }

  return { outcome, recorded }
}

function ingestOther(core: Core, m: BackendMessage): Result {
  // 6, 7.
  if (!m.chat) return { outcome: 'ignored:no-chat', recorded: false }
  if (m.association?.kind === 'other') return { outcome: 'ignored:association', recorded: false }
  const base = {
    backendGuid: m.guid,
    sender: m.sender,
    chatKind: m.chat.kind,
    chatValue: m.chat.kind === 'address' ? m.chat.address : m.chat.chatId,
    occurredAt: m.createdAt.getTime(),
  }

  // 8. A tapback; it names the Homeline message it points at, when there is one.
  if (m.association?.kind === 'tapback') {
    const { targetGuid, tapback, removed } = m.association
    const target = core.db.select({ id: messages.id, callerId: messages.callerId }).from(messages)
      .where(eq(messages.backendGuid, targetGuid)).get()
    const inserted = insertEvent(core, {
      ...base,
      kind: 'tapback',
      targetGuid,
      tapback,
      removed: removed ? 1 : 0,
      messageId: target?.id ?? null,
      callerId: target?.callerId ?? null,
    })
    return inserted ? { outcome: 'event:tapback', recorded: true } : { outcome: 'duplicate', recorded: false }
  }

  // 9. A message.
  return insertEvent(core, { ...base, kind: 'message' })
    ? { outcome: 'event:message', recorded: true }
    : { outcome: 'duplicate', recorded: false }
}

/** The one place a message read from the backend changes Homeline's state. Synchronous; one database transaction. Never stores or logs message text. */
export function ingest(core: Core, m: BackendMessage, hint?: { tempId?: string | null }): IngestOutcome {
  let result: Result
  try {
    result = core.db.transaction(() => (m.isFromMe ? ingestOwn(core, m, hint?.tempId) : ingestOther(core, m)))
  } catch (err) {
    // Another message already holds this GUID; the transaction was rolled back, so nothing changed.
    if (err instanceof GuidTaken) return 'own:unchanged'
    throw err
  }
  if (result.recorded) {
    const waiters = [...core.state.eventWaiters]
    core.state.eventWaiters.clear()
    for (const wake of waiters) wake()
  }
  return result.outcome
}

/** Resolves when an event is next recorded, after `ms` of real time, or when `signal` aborts; whichever is first. */
export function waitForEvent(core: Core, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      core.state.eventWaiters.delete(done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    timer.unref()
    signal?.addEventListener('abort', done, { once: true })
    core.state.eventWaiters.add(done)
  })
}
