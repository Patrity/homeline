import { and, count, desc, eq, gt, isNull, min, or } from 'drizzle-orm'
import { audit, callers, events, messages } from '../db/schema'
import { endOfLog } from '../events/log'
import type { Core } from '../index'

export interface ServiceStatus {
  backend: {
    /** `unknown` until the first health check has run. */
    state: 'unknown' | 'ok' | 'down' | 'unsupported' | 'helper_disconnected'
    version: string | null
    privateApi: boolean | null
    helperConnected: boolean | null
    checkedAt: Date | null
  }
  feed: { connected: boolean; lastEventAt: Date | null }
  queue: { queued: number; sending: number; oldestQueuedAt: Date | null }
  events: { last: number; lastAt: Date | null }
  callers: { active: number }
  retention: { lastPrunedAt: Date | null }
}

/** What the owner's status page shows: the backend's last health check, the live feed, the send queue, the event log, the callers and the last prune. Reads only. */
export function serviceStatus(core: Core): ServiceStatus {
  const health = core.health.last()
  const info = health !== null && 'info' in health ? health.info : null
  const queue = core.db.select({ status: messages.status, n: count(), oldest: min(messages.acceptedAt) })
    .from(messages)
    .where(or(eq(messages.status, 'queued'), eq(messages.status, 'sending')))
    .groupBy(messages.status)
    .all()
  const queued = queue.find(r => r.status === 'queued')
  const sending = queue.find(r => r.status === 'sending')
  const newestEvent = core.db.select({ at: events.at }).from(events).orderBy(desc(events.seq)).limit(1).get()
  const now = core.clock().getTime()
  const active = core.db.select({ n: count() }).from(callers)
    .where(and(isNull(callers.revokedAt), or(isNull(callers.expiresAt), gt(callers.expiresAt, now))))
    .get()
  const pruned = core.db.select({ at: audit.at }).from(audit).where(eq(audit.action, 'retention.prune')).orderBy(desc(audit.at)).limit(1).get()
  return {
    backend: {
      state: health?.state ?? 'unknown',
      version: info?.version ?? null,
      privateApi: info?.privateApi ?? null,
      helperConnected: info?.helperConnected ?? null,
      checkedAt: core.health.checkedAt(),
    },
    feed: { connected: core.state.feedConnected, lastEventAt: core.state.lastFeedEventAt },
    queue: {
      queued: queued?.n ?? 0,
      sending: sending?.n ?? 0,
      oldestQueuedAt: queued?.oldest == null ? null : new Date(queued.oldest),
    },
    events: { last: endOfLog(core), lastAt: newestEvent ? new Date(newestEvent.at) : null },
    callers: { active: active?.n ?? 0 },
    retention: { lastPrunedAt: pruned ? new Date(pruned.at) : null },
  }
}
