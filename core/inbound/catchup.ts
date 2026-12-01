import { and, desc, eq, gte, isNotNull, sql } from 'drizzle-orm'
import type { Core } from '../index'
import { messages, meta } from '../db/schema'
import { ingest } from './ingest'

export const CATCH_UP_INTERVAL_MS = 120_000
export const CATCH_UP_OVERLAP_MS = 3_600_000
export const CATCH_UP_MAX_LOOKBACK_MS = 86_400_000
export const CATCH_UP_PAGE = 100
export const CATCH_UP_MAX_PAGES = 10
export const STATUS_REFRESH_LIMIT = 50

const CURSOR_KEY = 'inbound_cursor'
const REFRESH_WINDOW_MS = 86_400_000

function logError(what: string, err: unknown): void {
  const e = err as { name?: unknown; code?: unknown }
  console.error(`homeline: ${what} failed (${String(e?.name ?? 'Error')}${e?.code !== undefined ? ` ${String(e.code)}` : ''})`)
}

function readCursor(core: Core): number | null {
  const row = core.db.select({ v: meta.value }).from(meta).where(eq(meta.key, CURSOR_KEY)).get()
  if (!row) return null
  const n = Number(row.v)
  return Number.isFinite(n) ? n : null
}

function writeCursor(core: Core, ms: number): void {
  core.db.insert(meta).values({ key: CURSOR_KEY, value: String(ms) })
    .onConflictDoUpdate({ target: meta.key, set: { value: String(ms) } }).run()
}

/** Scan for messages the feed missed, then refresh the status of recent sends. Never throws. Single flight. */
export async function catchUp(core: Core): Promise<{ scanned: number; recorded: number; refreshed: number }> {
  const result = { scanned: 0, recorded: 0, refreshed: 0 }
  if (core.state.catchingUp) return result
  core.state.catchingUp = true
  try {
    const now = core.clock().getTime()
    const cursor = readCursor(core)
    // A fresh install starts from now. Its later runs reach back by the overlap, so messages from the hour before
    // it started are recorded too; a key granted `events` after that starts at the end of the log and does not see them.
    if (cursor === null) {
      writeCursor(core, now)
      return result
    }

    if (!(await scan(core, cursor, now, result))) return result
    await refresh(core, now, result)
  } catch (err) {
    logError('catch-up', err)
  } finally {
    core.state.catchingUp = false
  }
  return result
}

/** Returns false when the backend could not be read. */
async function scan(core: Core, cursor: number, now: number, result: { scanned: number; recorded: number }): Promise<boolean> {
  let from = Math.max(cursor - CATCH_UP_OVERLAP_MS, now - CATCH_UP_MAX_LOOKBACK_MS)
  // Newest createdAt of a message from someone else ingested without error. Own sends are dated when Homeline sent
  // them, so they never move it: an inbound message dated earlier that turns up later must stay inside the overlap.
  let newest = cursor
  let blockedAt = Infinity // earliest createdAt whose ingest threw
  let cutShort = false // the page limit ended the run before the backend ran out of messages
  let ok = true

  try {
    for (let page = 0; page < CATCH_UP_MAX_PAGES; page++) {
      const batch = await core.backend.messagesSince(new Date(from), CATCH_UP_PAGE)
      let pageNewest = from
      for (const m of batch) {
        const at = m.createdAt.getTime()
        pageNewest = Math.max(pageNewest, at)
        result.scanned++
        try {
          const outcome = ingest(core, m)
          if (outcome.startsWith('event:')) result.recorded++
          if (!m.isFromMe && at > newest) newest = at
        } catch (err) {
          logError('catch-up ingest', err)
          blockedAt = Math.min(blockedAt, at)
        }
      }
      if (batch.length < CATCH_UP_PAGE || pageNewest <= from) break
      from = pageNewest
      cutShort = page === CATCH_UP_MAX_PAGES - 1
    }
  } catch (err) {
    ok = false
    logError('catch-up read', err)
  }

  // A failed read keeps the cursor. Otherwise: never past a failed message, never past now, never backwards.
  if (!ok) return false
  // Cut short: go on from where this run stopped, own sends included. Otherwise a window holding more own sends
  // than one run reads would be read from the same place every run, and what lies behind them would wait.
  if (cutShort) newest = Math.max(newest, from)
  const next = Math.max(cursor, Math.min(newest, now, blockedAt === Infinity ? Infinity : blockedAt - 1))
  if (next > cursor) writeCursor(core, next)
  return true
}

/** Newest first: sends that never change must not crowd a newer send out of the limit. */
async function refresh(core: Core, now: number, result: { refreshed: number }): Promise<void> {
  const rows = core.db.select({ guid: messages.backendGuid }).from(messages)
    .where(and(eq(messages.status, 'sent'), isNotNull(messages.backendGuid), gte(messages.sentAt, now - REFRESH_WINDOW_MS)))
    .orderBy(desc(messages.sentAt), sql`${messages}.rowid desc`).limit(STATUS_REFRESH_LIMIT).all()
  for (const row of rows) {
    try {
      const m = await core.backend.getMessage(row.guid!)
      if (!m) continue
      if (ingest(core, m) !== 'own:unchanged') result.refreshed++
    } catch (err) {
      logError('status refresh', err)
    }
  }
}
