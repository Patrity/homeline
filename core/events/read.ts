import { and, asc, eq, gt, lt, sql } from 'drizzle-orm'
import type { Core } from '../index'
import { recipientAllowed } from '../addresses'
import { actorOf, recordAudit } from '../audit/audit'
import { BackendUnavailable } from '../backend/types'
import { getCaller } from '../callers/callers'
import { callers, events } from '../db/schema'
import { waitForEvent } from '../inbound/ingest'
import type { Caller, Recipient, Tapback } from '../types'
import { inboundMessageId } from './ids'

export const MAX_WAIT_SECONDS = 25
export const EVENTS_PAGE_MAX = 50

export interface OutEvent {
  seq: number
  type: 'message' | 'tapback' | 'delivered' | 'read'
  at: Date // the message's own time (occurred_at)
  chat: string | null // an address or 'chat:<id>'
  from: string | null // the sender's address, for message and tapback
  messageId: string // 'in_…' for someone else's message or tapback; 'msg_…' for delivered and read
  text?: string | null // message events only; null when the backend no longer has it
  untrusted?: true // present on every event that carries text
  tapback?: Tapback
  removed?: boolean
  targetMessageId?: string // tapback: 'msg_…' when Homeline sent the target, else 'in_…'
  targetSentBy?: string | null // tapback: the name of the caller that sent the target, or null
}

export type EventsResult =
  | { ok: true; events: OutEvent[]; nextAfter: number }
  | { ok: false; status: 400; code: 'invalid'; message: string }
  | { ok: false; status: 403; code: 'permission_denied'; message: string }
  | { ok: false; status: 503; code: 'backend_unavailable'; message: string; retryAfterSeconds: number }

type EventRow = typeof events.$inferSelect

/** Rows read from the log per query. */
const BATCH_ROWS = 200
/** The most rows one call examines, so a caller that can see nothing in a long log still gets an answer and makes progress. */
const MAX_ROWS_EXAMINED = 5_000
/** Backend reads for message text in flight at once. */
const TEXT_CONCURRENCY = 5
const RETRY_AFTER_SECONDS = 5

function chatOf(row: EventRow): Recipient | null {
  if (row.chatKind === null || row.chatValue === null) return null
  if (row.chatKind === 'address') return { kind: 'address', address: row.chatValue }
  if (row.chatKind === 'group') return { kind: 'group', chatId: row.chatValue }
  return null
}

function chatLabel(chat: Recipient | null): string | null {
  if (!chat) return null
  return chat.kind === 'address' ? chat.address : `chat:${chat.chatId}`
}

/**
 * Whether `caller` may see this event. Someone else's message or tapback: when its chat is on the caller's list
 * (or the caller is set to anyone). Delivered and read: only the caller that sent the message. A row that lacks
 * what its kind needs, or of any other kind, is visible to nobody.
 */
function visible(caller: Caller, row: EventRow): boolean {
  switch (row.kind as string) {
    case 'delivered':
    case 'read':
      return row.messageId !== null && row.callerId === caller.id
    case 'message':
    case 'tapback': {
      if (row.backendGuid === null) return false
      if (row.kind === 'tapback' && row.messageId === null && row.targetGuid === null) return false
      const chat = chatOf(row)
      return chat !== null && recipientAllowed(chat, caller.recipients, caller.anyone)
    }
    default:
      return false
  }
}

/** The highest `seq` in the log, 0 when it is empty. */
function endOfLog(core: Core): number {
  return core.db.select({ seq: sql<number | null>`max(${events.seq})` }).from(events).get()?.seq ?? 0
}

function storedCursor(core: Core, callerId: string): number {
  return core.db.select({ c: callers.eventsCursor }).from(callers).where(eq(callers.id, callerId)).get()?.c ?? 0
}

/** The caller as it is stored now, or null when it no longer exists, is revoked or expired, or no longer holds `events`. */
function reload(core: Core, callerId: string): Caller | null {
  const fresh = getCaller(core, callerId)
  if (!fresh || fresh.id !== callerId || fresh.revokedAt !== null) return null
  if (fresh.expiresAt !== null && fresh.expiresAt.getTime() <= core.clock().getTime()) return null
  return fresh.permissions.has('events') ? fresh : null
}

interface Scan {
  rows: EventRow[]
  /**
   * The highest `seq` examined, or the start position when nothing was examined. When the page filled up, the scan
   * stopped on the last row returned, so this is that row; otherwise the log was exhausted or the row budget ran out.
   */
  lastExamined: number
  examined: number
}

/** Reads the log after `position` in batches, collecting at most `want` visible rows and examining at most `budget` rows. Synchronous. */
function scan(core: Core, caller: Caller, position: number, want: number, budget: number): Scan {
  const rows: EventRow[] = []
  let lastExamined = position
  let examined = 0
  while (rows.length < want && examined < budget) {
    const size = Math.min(BATCH_ROWS, budget - examined)
    const batch = core.db.select().from(events).where(gt(events.seq, lastExamined)).orderBy(asc(events.seq)).limit(size).all()
    for (const row of batch) {
      examined++
      lastExamined = row.seq
      if (visible(caller, row)) {
        rows.push(row)
        if (rows.length === want) break
      }
    }
    if (batch.length < size) break
  }
  return { rows, lastExamined, examined }
}

function callerNames(core: Core, ids: string[]): Map<string, string> {
  const names = new Map<string, string>()
  for (const id of new Set(ids)) {
    const row = core.db.select({ name: callers.name }).from(callers).where(eq(callers.id, id)).get()
    if (row) names.set(id, row.name)
  }
  return names
}

function toOut(row: EventRow, names: Map<string, string>): OutEvent {
  const base = { seq: row.seq, at: new Date(row.occurredAt), chat: chatLabel(chatOf(row)) }
  switch (row.kind) {
    case 'message':
      return { ...base, type: 'message', from: row.sender, messageId: inboundMessageId(row.backendGuid!), text: null, untrusted: true }
    case 'tapback':
      return {
        ...base,
        type: 'tapback',
        from: row.sender,
        messageId: inboundMessageId(row.backendGuid!),
        tapback: row.tapback as Tapback,
        removed: row.removed === 1,
        targetMessageId: row.messageId ?? inboundMessageId(row.targetGuid ?? ''),
        targetSentBy: row.callerId === null ? null : (names.get(row.callerId) ?? null),
      }
    case 'delivered':
    case 'read':
      return { ...base, type: row.kind, from: null, messageId: row.messageId ?? '' }
  }
}

/** Fills in the text of each message event from the backend, a few at a time. Throws BackendUnavailable. */
async function fillText(core: Core, out: OutEvent[], rows: EventRow[]): Promise<void> {
  const pending = out.map((e, i) => ({ e, guid: rows[i]!.backendGuid })).filter(p => p.e.type === 'message')
  for (let i = 0; i < pending.length; i += TEXT_CONCURRENCY) {
    const chunk = pending.slice(i, i + TEXT_CONCURRENCY)
    const found = await Promise.all(chunk.map(p => core.backend.getMessage(p.guid!)))
    chunk.forEach((p, j) => {
      p.e.text = found[j]?.text ?? null
    })
  }
}

function isWhole(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max
}

/**
 * Inbound events for `caller`, from its own cursor (or `after`), waiting up to `waitSeconds` for one to arrive.
 * Decides which events this caller may see, and fetches the text of a message only for a caller allowed to see it,
 * at this moment. The text is returned marked untrusted and is never stored or logged.
 */
export async function readEvents(
  core: Core,
  caller: Caller,
  input: { after?: number; waitSeconds?: number; limit?: number; signal?: AbortSignal },
  ctx: { clientAddress?: string | null } = {},
): Promise<EventsResult> {
  const actor = actorOf(caller)
  const denied = (): EventsResult => {
    recordAudit(core, { actor, action: 'events.read', result: 'refused', reason: 'permission_denied', clientAddress: ctx.clientAddress })
    return { ok: false, status: 403, code: 'permission_denied', message: 'this caller does not have the events permission' }
  }
  if (!caller.permissions.has('events')) return denied()

  const { after, waitSeconds = 0, limit = EVENTS_PAGE_MAX, signal } = input
  if (after !== undefined && !isWhole(after, 0, Number.MAX_SAFE_INTEGER)) {
    return { ok: false, status: 400, code: 'invalid', message: 'after must be a whole number of 0 or more' }
  }
  if (!isWhole(waitSeconds, 0, MAX_WAIT_SECONDS)) {
    return { ok: false, status: 400, code: 'invalid', message: `wait must be a whole number of seconds from 0 to ${MAX_WAIT_SECONDS}` }
  }
  if (!isWhole(limit, 1, EVENTS_PAGE_MAX)) {
    return { ok: false, status: 400, code: 'invalid', message: `limit must be a whole number from 1 to ${EVENTS_PAGE_MAX}` }
  }

  // Acknowledge: a higher `after` is stored and kept whatever happens next. The cursor is never lowered. An `after`
  // beyond the end of the log is taken as the end, so it cannot hide events recorded later.
  const acknowledged = after === undefined ? undefined : Math.min(after, endOfLog(core))
  if (acknowledged !== undefined) {
    core.db.update(callers).set({ eventsCursor: acknowledged }).where(and(eq(callers.id, caller.id), lt(callers.eventsCursor, acknowledged))).run()
  }
  const position = acknowledged ?? storedCursor(core, caller.id)

  // Elapsed real time for the long-poll; "now" for records still comes from core.clock().
  const deadline = performance.now() + waitSeconds * 1000
  let from = position
  let budget = MAX_ROWS_EXAMINED
  let found: Scan
  // After each wake the caller is reloaded, and what it may see is judged on the reloaded caller.
  let current: Caller = caller
  for (;;) {
    const s = scan(core, current, from, limit, budget)
    budget -= s.examined
    from = s.lastExamined
    found = s
    if (s.rows.length > 0 || budget <= 0) break
    const remaining = deadline - performance.now()
    if (remaining <= 0) break
    // No await between the scan and registering the waiter, so an event recorded in between still wakes it.
    await waitForEvent(core, Math.ceil(remaining), signal)
    // The client went away: nothing is fetched, nothing is waited for again, and the cursor stays where it was stored.
    if (signal?.aborted) return { ok: true, events: [], nextAfter: position }
    const fresh = reload(core, caller.id)
    if (!fresh) return denied()
    current = fresh
  }

  const nextAfter = Math.max(position, found.lastExamined)
  if (found.rows.length === 0) return { ok: true, events: [], nextAfter }

  // The caller passed in may be a moment old: judge again on the caller as stored before any text is fetched.
  // A row dropped here is not returned; nextAfter stays where the scan left it.
  const beforeFetch = reload(core, caller.id)
  if (!beforeFetch) return denied()
  const rows = found.rows.filter(r => visible(beforeFetch, r))
  if (rows.length === 0) return { ok: true, events: [], nextAfter }

  const names = callerNames(core, rows.filter(r => r.kind === 'tapback' && r.callerId !== null).map(r => r.callerId!))
  let out = rows.map(r => toOut(r, names))
  try {
    await fillText(core, out, rows)
  } catch (err) {
    if (err instanceof BackendUnavailable) {
      return { ok: false, status: 503, code: 'backend_unavailable', message: 'the messaging server cannot be reached; try again shortly', retryAfterSeconds: RETRY_AFTER_SECONDS }
    }
    throw err
  }

  // Once more after the backend calls, so a change made while the texts were fetched also counts.
  const afterFetch = reload(core, caller.id)
  if (!afterFetch) return denied()
  const keep = rows.map(r => visible(afterFetch, r))
  out = out.filter((_, i) => keep[i])
  if (out.length === 0) return { ok: true, events: [], nextAfter }

  recordAudit(core, {
    actor,
    action: 'events.read',
    result: 'ok',
    clientAddress: ctx.clientAddress,
    detail: { count: out.length, from: out[0]!.seq, to: out[out.length - 1]!.seq },
  })
  return { ok: true, events: out, nextAfter }
}
