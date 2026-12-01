import { sql } from 'drizzle-orm'
import type { Core } from '../index'

/**
 * The highest sequence number the event log has ever used, 0 before the first event. It is SQLite's own record for
 * the AUTOINCREMENT column, so it does not fall when old events are pruned: a position at or below it stays valid,
 * and a new event always gets a number above it.
 */
export function endOfLog(core: Core): number {
  const row = core.db.get<{ seq: number | null } | undefined>(sql`select seq from sqlite_sequence where name = 'events'`)
  return row?.seq ?? 0
}
