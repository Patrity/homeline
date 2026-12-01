import { randomUUID } from 'node:crypto'
import { and, eq, getTableColumns, inArray, isNull, lt, lte, ne, or, sql } from 'drizzle-orm'
import type { Core } from '../index'
import { messages } from '../db/schema'
import { newId } from '../ids'
import { recipientKey } from '../addresses'
import { recheckBeforeAttempt } from '../callers/limits'
import type { SendOutcome } from '../backend/types'
import type { Message, Recipient } from '../types'

export const IMMEDIATE_WAIT_MS = 5_000
export const BACKOFF_MS = [5_000, 15_000, 60_000] as const // then every 300_000 until expiry
export const STEADY_RETRY_MS = 300_000
export const SENDING_STALE_MS = 60_000
/** How far before the first attempt a lookup searches, to allow for clock differences with the backend. */
const LOOKUP_SLACK_MS = 5_000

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

/**
 * Settles a 'sending' row whose send may or may not have reached the backend, by looking it up.
 * The caller holds the claim `claimedAt`. Never sends.
 */
async function resolveAmbiguous(core: Core, row: MessageRow, claimedAt: number, error: string | null): Promise<void> {
  const since = new Date((row.firstAttemptAt ?? row.acceptedAt) - LOOKUP_SLACK_MS)
  let guid: string | null
  try {
    guid = await core.backend.findOwnMessage({ to: recipientOf(row), text: row.text, since })
  } catch (err) {
    // Unknown outcome stays unknown: keep the row 'sending' and look again when it goes stale.
    updateClaimed(core, row.id, claimedAt, { claimedAt: now(core), lastError: `lookup_failed: ${describeError(err)}` })
    return
  }
  const at = now(core)
  if (guid !== null) {
    const owner = core.db.select({ id: messages.id }).from(messages)
      .where(and(eq(messages.backendGuid, guid), ne(messages.id, row.id))).get()
    if (owner) {
      // The lookup found a message already recorded for another row, so it does not say whether this one went out.
      updateClaimed(core, row.id, claimedAt, { claimedAt: at, lastError: 'lookup_inconclusive' })
      return
    }
    updateClaimed(core, row.id, claimedAt, { status: 'sent', backendGuid: guid, sentAt: at, attempts: row.attempts + 1, lastError: null })
    return
  }
  if (at >= row.expiresAt) {
    updateClaimed(core, row.id, claimedAt, { status: 'failed', failureReason: 'expired', attempts: row.attempts + 1, lastError: error })
    return
  }
  updateClaimed(core, row.id, claimedAt, {
    status: 'queued',
    attempts: row.attempts + 1,
    nextAttemptAt: at + backoffAfter(row.attempts + 1),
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

/** One attempt; `sendCalled` says whether `backend.sendText` was called. */
async function attemptOnce(core: Core, messageId: string): Promise<{ message: Message; sendCalled: boolean }> {
  const row = getRow(core, messageId)
  if (!row) throw new Error(`message ${messageId} not found`)
  const done = (sendCalled = false) => ({ message: mustLoad(core, messageId), sendCalled })
  if (row.status !== 'queued') return done()

  // 1. Expiry.
  if (now(core) >= row.expiresAt) {
    updateQueued(core, row.id, { status: 'failed', failureReason: 'expired' })
    return done()
  }
  if (row.nextAttemptAt > now(core)) return done()

  // 2. Order within a chat.
  if (hasEarlierUnfinished(core, row)) return done()

  // 3. The caller's limits as they stand now.
  const to = recipientOf(row)
  const refusal = recheckBeforeAttempt(core, row.callerId, to)
  if (refusal) {
    updateQueued(core, row.id, { status: 'failed', failureReason: refusal })
    return done()
  }

  // 4. Backend health; not ok means try later without spending an attempt.
  const health = await core.health.check()
  if (health.state !== 'ok') {
    const lastError = health.state === 'unsupported' ? 'backend_unsupported' : health.state === 'down' ? 'backend_down' : 'helper_disconnected'
    updateQueued(core, row.id, { nextAttemptAt: now(core) + backoffAfter(row.attempts), lastError })
    return done()
  }

  // 5. Claim.
  const claimedAt = now(core)
  const firstAttemptAt = row.firstAttemptAt ?? claimedAt
  if (!updateQueued(core, row.id, { status: 'sending', claimedAt, firstAttemptAt })) return done()

  // 6. Send.
  let outcome: SendOutcome
  try {
    outcome = await core.backend.sendText({ to, text: row.text, tempId: row.tempId })
  } catch (err) {
    outcome = { kind: 'ambiguous', error: describeError(err) }
  }
  const at = now(core)
  switch (outcome.kind) {
    case 'accepted':
      updateClaimed(core, row.id, claimedAt, { status: 'sent', backendGuid: outcome.guid, sentAt: at, attempts: row.attempts + 1, lastError: null })
      break
    case 'final':
      updateClaimed(core, row.id, claimedAt, { status: 'failed', failureReason: 'rejected', lastError: outcome.error, attempts: row.attempts + 1 })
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
      await resolveAmbiguous(core, { ...row, firstAttemptAt }, claimedAt, outcome.error)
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

    core.db.update(messages).set({ status: 'failed', failureReason: 'expired' })
      .where(and(eq(messages.status, 'queued'), lte(messages.expiresAt, start))).run()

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
