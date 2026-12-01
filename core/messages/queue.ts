import { randomUUID } from 'node:crypto'
import { and, eq, getTableColumns, gte, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from 'drizzle-orm'
import type { Core } from '../index'
import { messages } from '../db/schema'
import { newId } from '../ids'
import { recipientKey } from '../addresses'
import { recheckBeforeAttempt } from '../callers/limits'
import { recordAudit } from '../audit/audit'
import type { SendOutcome } from '../backend/types'
import type { Message, Recipient } from '../types'

export const IMMEDIATE_WAIT_MS = 5_000
export const BACKOFF_MS = [5_000, 15_000, 60_000] as const // then every 300_000 until expiry
export const STEADY_RETRY_MS = 300_000
export const SENDING_STALE_MS = 60_000
/** After an outcome that may have been a send and a lookup that found nothing, the least time before the next send: a send still in flight inside the backend must have settled. */
export const AMBIGUOUS_RETRY_MS = 75_000
/** How far before the first attempt a lookup searches, to allow for clock differences with the backend. */
const LOOKUP_SLACK_MS = 5_000
/** GUIDs of other messages to the recipient sent this long before the lookup window are excluded from it. */
const EXCLUDE_WINDOW_MS = 60_000

/** Delay before the next try after `attempts` sends have been made. 0 and 1 → 5_000, 2 → 15_000, 3 → 60_000, more → 300_000. */
export function backoffAfter(attempts: number): number {
  if (attempts <= 1) return BACKOFF_MS[0]
  if (attempts === 2) return BACKOFF_MS[1]
  if (attempts === 3) return BACKOFF_MS[2]
  return STEADY_RETRY_MS
}

type MessageRow = typeof messages.$inferSelect
type Row = MessageRow & { seq: number }
type Changes = Partial<Omit<MessageRow, 'id' | 'callerId' | 'toKind' | 'toValue' | 'text' | 'tempId' | 'acceptedAt' | 'expiresAt'>>

const selection = { ...getTableColumns(messages), seq: sql<number>`rowid` }

function now(core: Core): number {
  return core.clock().getTime()
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function recipientOf(row: MessageRow): Recipient {
  return row.toKind === 'group' ? { kind: 'group', chatId: row.toValue } : { kind: 'address', address: row.toValue }
}

function toMessage(row: MessageRow): Message {
  return {
    id: row.id,
    callerId: row.callerId,
    to: recipientOf(row),
    text: row.text,
    status: row.status === 'sending' ? 'queued' : row.status,
    failureReason: row.failureReason,
    backendGuid: row.backendGuid,
    attempts: row.attempts,
    acceptedAt: new Date(row.acceptedAt),
    expiresAt: new Date(row.expiresAt),
    sentAt: row.sentAt === null ? null : new Date(row.sentAt),
    deliveredAt: row.deliveredAt === null ? null : new Date(row.deliveredAt),
    readAt: row.readAt === null ? null : new Date(row.readAt),
  }
}

function getRow(core: Core, id: string): Row | undefined {
  return core.db.select(selection).from(messages).where(eq(messages.id, id)).get()
}

function mustLoad(core: Core, id: string): Message {
  const message = loadMessage(core, id)
  if (!message) throw new Error(`message ${id} not found`)
  return message
}

/** Applies `set` only while the row is still 'queued'. Returns whether it changed. */
function updateQueued(core: Core, id: string, set: Changes): boolean {
  return core.db.update(messages).set(set).where(and(eq(messages.id, id), eq(messages.status, 'queued'))).run().changes > 0
}

/** Applies `set` only while the row is 'sending' under the claim this caller holds. Returns whether it changed. */
function updateClaimed(core: Core, id: string, claimedAt: number, set: Changes): boolean {
  return core.db.update(messages).set(set)
    .where(and(eq(messages.id, id), eq(messages.status, 'sending'), eq(messages.claimedAt, claimedAt)))
    .run().changes > 0
}

/**
 * Moves a message to 'failed' and records that in the audit log, as one unit: the accepted send is in the log as
 * "ok", so every failure needs its own entry. The entry carries no text; the send's entry already holds it.
 * `held` is the state this caller expects the row to be in ('queued', or 'sending' under the claim it made);
 * when the row is no longer in it, nothing changes and nothing is recorded. Returns whether the message failed.
 */
function fail(core: Core, row: MessageRow, held: 'queued' | { claimedAt: number }, reason: string, extra: Changes = {}): boolean {
  return core.db.transaction(() => {
    const set: Changes = { ...extra, status: 'failed', failureReason: reason }
    const changed = held === 'queued' ? updateQueued(core, row.id, set) : updateClaimed(core, row.id, held.claimedAt, set)
    if (changed) recordFailed(core, row, reason)
    return changed
  })
}

/** The audit entry every failure writes. The entry carries no text; the send's entry already holds it. */
function recordFailed(core: Core, row: MessageRow, reason: string): void {
  recordAudit(core, {
    actor: { kind: 'system' },
    action: 'message.failed',
    result: 'error',
    reason,
    messageId: row.id,
    to: recipientOf(row),
    detail: { callerId: row.callerId },
  })
}

/**
 * Moves a message Homeline recorded as 'sent' or 'delivered' to 'failed', when the backend later reports that it
 * did not go out, with the same audit entry as every other failure. Changes nothing unless the row is still 'sent'
 * or 'delivered'. Returns whether the message failed.
 */
export function failAfterSend(core: Core, id: string, reason: string, lastError: string): boolean {
  return core.db.transaction(() => {
    const row = core.db.select().from(messages).where(eq(messages.id, id)).get()
    if (!row) return false
    const changed = core.db.update(messages).set({ status: 'failed', failureReason: reason, lastError })
      .where(and(eq(messages.id, id), inArray(messages.status, ['sent', 'delivered'])))
      .run().changes > 0
    if (changed) recordFailed(core, row, reason)
    return changed
  })
}

/**
 * Puts a message Homeline recorded as 'sent' back in the queue, when the backend later reports that the send with
 * `guid` failed inside Messages and the message has not expired. Changes nothing unless the row is still 'sent'
 * and still holds `guid`, so a report about an earlier attempt cannot undo a later one. `attempts` is kept, so
 * repeated failures back off further until the expiry ends them. Writes one audit entry, without text. Returns
 * whether the message went back in the queue.
 */
export function requeueAfterSendError(core: Core, id: string, guid: string, lastError: string): boolean {
  return core.db.transaction(() => {
    const row = core.db.select().from(messages).where(and(eq(messages.id, id), eq(messages.status, 'sent'), eq(messages.backendGuid, guid))).get()
    if (!row) return false
    const at = now(core)
    if (at >= row.expiresAt) return false
    const changed = core.db.update(messages).set({
      status: 'queued',
      backendGuid: null,
      sentAt: null,
      claimedAt: null,
      lastError,
      nextAttemptAt: at + backoffAfter(row.attempts),
    }).where(and(eq(messages.id, id), eq(messages.status, 'sent'), eq(messages.backendGuid, guid))).run().changes > 0
    if (changed) {
      recordAudit(core, {
        actor: { kind: 'system' },
        action: 'message.requeued',
        result: 'error',
        reason: 'send_error',
        messageId: row.id,
        to: recipientOf(row),
        detail: { callerId: row.callerId },
      })
    }
    return changed
  })
}

/** True when an earlier-accepted message to the same recipient is still 'queued' or 'sending'. */
function hasEarlierUnfinished(core: Core, row: Row): boolean {
  const earlier = core.db.select({ id: messages.id }).from(messages).where(and(
    eq(messages.toKind, row.toKind),
    eq(messages.toValue, row.toValue),
    inArray(messages.status, ['queued', 'sending']),
    or(
      lt(messages.acceptedAt, row.acceptedAt),
      and(eq(messages.acceptedAt, row.acceptedAt), sql`rowid < ${row.seq}`),
    ),
  )).limit(1).get()
  return earlier !== undefined
}

/** True when `err` (possibly wrapped by drizzle) is a SQLite unique-constraint violation. */
function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err; e instanceof Error; e = (e as Error & { cause?: unknown }).cause) {
    if ((e as Error & { code?: unknown }).code === 'SQLITE_CONSTRAINT_UNIQUE') return true
  }
  return false
}

function lookupSince(row: MessageRow): number {
  return (row.firstAttemptAt ?? row.acceptedAt) - LOOKUP_SLACK_MS
}

/**
 * Asks the backend for this message. Excludes the GUIDs of the other messages to the same recipient sent
 * recently, so an earlier message with the same text is never taken for this one. Throws when the lookup fails.
 */
async function lookUp(core: Core, row: MessageRow): Promise<string | null> {
  const since = lookupSince(row)
  const exclude = core.db.select({ guid: messages.backendGuid }).from(messages).where(and(
    eq(messages.toKind, row.toKind),
    eq(messages.toValue, row.toValue),
    ne(messages.id, row.id),
    isNotNull(messages.backendGuid),
    gte(messages.sentAt, since - EXCLUDE_WINDOW_MS),
  )).all().map(r => r.guid as string)
  return core.backend.findOwnMessage({ to: recipientOf(row), text: row.text, since: new Date(since), exclude })
}

/** Marks a claimed row 'sent' with `guid`. Returns false, changing nothing, when another row already holds that GUID. */
function recordSent(core: Core, row: MessageRow, claimedAt: number, guid: string, attempts: number): boolean {
  try {
    updateClaimed(core, row.id, claimedAt, { status: 'sent', backendGuid: guid, sentAt: now(core), attempts, lastError: null })
    return true
  } catch (err) {
    if (isUniqueViolation(err)) return false
    throw err
  }
}

/** Leaves a claimed row 'sending' under a fresh claim, to be looked up again when it goes stale. Never sends. */
function keepSending(core: Core, id: string, claimedAt: number, lastError: string): void {
  updateClaimed(core, id, claimedAt, { claimedAt: now(core), lastError })
}

/**
 * Settles a 'sending' row whose send may or may not have reached the backend, by looking it up.
 * The caller holds the claim `claimedAt`. Never sends.
 */
async function resolveAmbiguous(core: Core, row: MessageRow, claimedAt: number, error: string | null): Promise<void> {
  let guid: string | null
  try {
    guid = await lookUp(core, row)
  } catch (err) {
    // Unknown outcome stays unknown: keep the row 'sending' and look again when it goes stale.
    keepSending(core, row.id, claimedAt, `lookup_failed: ${describeError(err)}`)
    return
  }
  if (guid !== null) {
    if (!recordSent(core, row, claimedAt, guid, row.attempts + 1)) keepSending(core, row.id, claimedAt, 'guid_conflict')
    return
  }
  const at = now(core)
  if (at >= row.expiresAt) {
    fail(core, row, { claimedAt }, 'expired', { attempts: row.attempts + 1, lastError: error })
    return
  }
  // Not found does not prove it will not arrive: the send may still be in flight inside the backend, so wait before sending again.
  updateClaimed(core, row.id, claimedAt, {
    status: 'queued',
    attempts: row.attempts + 1,
    nextAttemptAt: at + Math.max(AMBIGUOUS_RETRY_MS, backoffAfter(row.attempts + 1)),
    lastError: error,
  })
}

/** Takes over a 'sending' row left by an earlier attempt or process, then resolves it by lookup. */
async function resolveLeftSending(core: Core, row: MessageRow): Promise<void> {
  const claimedAt = now(core)
  const previous = row.claimedAt === null ? isNull(messages.claimedAt) : eq(messages.claimedAt, row.claimedAt)
  const taken = core.db.update(messages).set({ claimedAt })
    .where(and(eq(messages.id, row.id), eq(messages.status, 'sending'), previous))
    .run().changes > 0
  if (!taken) return
  await resolveAmbiguous(core, row, claimedAt, row.lastError)
}

/** Fails a queued row when it has expired or its caller may no longer send to its recipient. Returns whether it stopped the attempt. */
function stopIfExpiredOrRefused(core: Core, row: MessageRow): boolean {
  if (now(core) >= row.expiresAt) {
    fail(core, row, 'queued', 'expired')
    return true
  }
  const refusal = recheckBeforeAttempt(core, row.callerId, recipientOf(row))
  if (refusal) {
    fail(core, row, 'queued', refusal)
    return true
  }
  return false
}

/** One attempt; `sendCalled` says whether `backend.sendText` was called. */
async function attemptOnce(core: Core, messageId: string): Promise<{ message: Message; sendCalled: boolean }> {
  const before = getRow(core, messageId)
  if (!before) throw new Error(`message ${messageId} not found`)
  const done = (sendCalled = false) => ({ message: mustLoad(core, messageId), sendCalled })
  if (before.status !== 'queued') return done()

  // 1. Expiry.
  if (now(core) >= before.expiresAt) {
    fail(core, before, 'queued', 'expired')
    return done()
  }
  if (before.nextAttemptAt > now(core)) return done()

  // 2. Order within a chat.
  if (hasEarlierUnfinished(core, before)) return done()

  // 3. The caller's limits as they stand now (so a revoked caller fails even while the backend is down).
  if (stopIfExpiredOrRefused(core, before)) return done()

  // 4. Backend health; not ok means try later without spending an attempt.
  const health = await core.health.check()
  if (health.state !== 'ok') {
    const lastError = health.state === 'unsupported' ? 'backend_unsupported' : health.state === 'down' ? 'backend_down' : 'helper_disconnected'
    updateQueued(core, before.id, { nextAttemptAt: now(core) + backoffAfter(before.attempts), lastError })
    return done()
  }

  // 5. Synchronously, with no await until the claim is made: reload, re-check expiry and the caller, claim.
  const row = getRow(core, messageId)
  if (!row || row.status !== 'queued') return done()
  if (stopIfExpiredOrRefused(core, row)) return done()
  const claimedAt = now(core)
  const issuedBefore = row.firstAttemptAt !== null
  const claimed: MessageRow = { ...row, firstAttemptAt: row.firstAttemptAt ?? claimedAt, claimedAt }
  if (!updateQueued(core, row.id, { status: 'sending', claimedAt, firstAttemptAt: claimed.firstAttemptAt })) return done()

  // 6. A message issued to the backend before may have gone out: look for it before sending again.
  if (issuedBefore) {
    let found: string | null
    try {
      found = await lookUp(core, claimed)
    } catch {
      updateClaimed(core, row.id, claimedAt, { status: 'queued', nextAttemptAt: now(core) + backoffAfter(row.attempts), lastError: 'lookup_failed' })
      return done()
    }
    if (found !== null) {
      if (!recordSent(core, claimed, claimedAt, found, row.attempts)) {
        updateClaimed(core, row.id, claimedAt, { status: 'queued', nextAttemptAt: now(core) + backoffAfter(row.attempts), lastError: 'guid_conflict' })
      }
      return done()
    }
    // Not found. The lookup was an await: send only if this attempt still holds the claim, the message has not
    // expired and its caller may still send to its recipient. No await from here until the send is issued.
    const current = getRow(core, messageId)
    if (!current || current.status !== 'sending' || current.claimedAt !== claimedAt) return done()
    if (now(core) >= current.expiresAt) {
      fail(core, row, { claimedAt }, 'expired')
      return done()
    }
    const refusal = recheckBeforeAttempt(core, row.callerId, recipientOf(row))
    if (refusal) {
      fail(core, row, { claimedAt }, refusal)
      return done()
    }
  }

  // 7. Send.
  let outcome: SendOutcome
  try {
    outcome = await core.backend.sendText({ to: recipientOf(row), text: row.text, tempId: row.tempId })
  } catch (err) {
    outcome = { kind: 'ambiguous', error: describeError(err) }
  }

  // 8. Outcome.
  const at = now(core)
  switch (outcome.kind) {
    case 'accepted':
      if (!recordSent(core, claimed, claimedAt, outcome.guid, row.attempts + 1)) keepSending(core, row.id, claimedAt, 'guid_conflict')
      break
    case 'final':
      // A rejection is trusted only on a message's first send. On a re-send it can mean that the earlier send is
      // still in flight (the backend refuses a temporary identifier it is still working on), so the message is looked up.
      if (issuedBefore) await resolveAmbiguous(core, claimed, claimedAt, outcome.error)
      else fail(core, row, { claimedAt }, 'rejected', { lastError: outcome.error, attempts: row.attempts + 1 })
      break
    case 'retryable':
      updateClaimed(core, row.id, claimedAt, {
        status: 'queued',
        attempts: row.attempts + 1,
        nextAttemptAt: at + backoffAfter(row.attempts + 1),
        lastError: outcome.error,
      })
      break
    case 'ambiguous':
      await resolveAmbiguous(core, claimed, claimedAt, outcome.error)
      break
  }
  return done(true)
}

/** Inserts a 'queued' row due now. `text` already has the prefix applied. */
export function enqueue(core: Core, input: { callerId: string; to: Recipient; text: string; expiresAt: Date }): Message {
  const id = newId('msg')
  const at = now(core)
  core.db.insert(messages).values({
    id,
    callerId: input.callerId,
    toKind: input.to.kind,
    toValue: input.to.kind === 'address' ? input.to.address : input.to.chatId,
    text: input.text,
    status: 'queued',
    tempId: randomUUID(),
    acceptedAt: at,
    expiresAt: input.expiresAt.getTime(),
    nextAttemptAt: at,
  }).run()
  return mustLoad(core, id)
}

/** Tries one message once, if it is due and it is the oldest unfinished message for its recipient. Returns the message as it now stands. */
export async function attempt(core: Core, messageId: string): Promise<Message> {
  return (await attemptOnce(core, messageId)).message
}

/** Attempts every due message, oldest first; different recipients concurrently, one recipient in order. Also expires overdue messages and resolves stale 'sending' rows. Safe to call while a previous tick is still running (it returns at once). */
export async function tick(core: Core): Promise<{ attempted: number }> {
  if (core.state.ticking) return { attempted: 0 }
  core.state.ticking = true
  try {
    const start = now(core)

    const overdue = core.db.select().from(messages)
      .where(and(eq(messages.status, 'queued'), lte(messages.expiresAt, start))).all()
    for (const row of overdue) fail(core, row, 'queued', 'expired')

    const stale = core.db.select().from(messages).where(and(
      eq(messages.status, 'sending'),
      or(isNull(messages.claimedAt), lt(messages.claimedAt, start - SENDING_STALE_MS)),
    )).all()
    for (const row of stale) await resolveLeftSending(core, row)

    const due = core.db.select({ id: messages.id, toKind: messages.toKind, toValue: messages.toValue }).from(messages)
      .where(and(eq(messages.status, 'queued'), lte(messages.nextAttemptAt, now(core))))
      .orderBy(messages.acceptedAt, sql`rowid`).all()
    const byRecipient = new Map<string, string[]>()
    for (const row of due) {
      const key = recipientKey(row.toKind === 'group' ? { kind: 'group', chatId: row.toValue } : { kind: 'address', address: row.toValue })
      const ids = byRecipient.get(key) ?? []
      ids.push(row.id)
      byRecipient.set(key, ids)
    }

    const results = await Promise.allSettled([...byRecipient.values()].map(async (ids) => {
      let sends = 0
      for (const id of ids) {
        if ((await attemptOnce(core, id)).sendCalled) sends++
      }
      return sends
    }))
    let attempted = 0
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason
      attempted += result.value
    }
    return { attempted }
  } finally {
    core.state.ticking = false
  }
}

/** At startup: every 'sending' row becomes an ambiguous outcome to resolve, whatever its age. */
export async function recoverInterrupted(core: Core): Promise<void> {
  const rows = core.db.select().from(messages).where(eq(messages.status, 'sending')).all()
  for (const row of rows) await resolveLeftSending(core, row)
}

export function loadMessage(core: Core, id: string): Message | null {
  const row = core.db.select().from(messages).where(eq(messages.id, id)).get()
  return row ? toMessage(row) : null
}
