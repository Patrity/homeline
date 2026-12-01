import { recordAudit } from '../../../core/audit/audit'
import { serviceStatus } from '../../../core/owner/status'
import { defineOwnerHandler, ownerActor } from '../../utils/owner'

const iso = (d: Date | null) => d ? d.toISOString() : null

export default defineOwnerHandler(async (event, owner, core) => {
  // A check no older than 30 seconds is reused; the health check never throws.
  await core.health.check()
  const s = serviceStatus(core)
  recordAudit(core, { actor: ownerActor(owner), action: 'owner.status_read', result: 'ok', clientAddress: event.context.clientAddress ?? null })
  return {
    backend: {
      state: s.backend.state,
      version: s.backend.version,
      private_api: s.backend.privateApi,
      helper_connected: s.backend.helperConnected,
      checked_at: iso(s.backend.checkedAt),
    },
    feed: { connected: s.feed.connected, last_event_at: iso(s.feed.lastEventAt) },
    queue: { queued: s.queue.queued, sending: s.queue.sending, oldest_queued_at: iso(s.queue.oldestQueuedAt) },
    events: { last: s.events.last, last_at: iso(s.events.lastAt) },
    callers: { active: s.callers.active },
    retention: { last_pruned_at: iso(s.retention.lastPrunedAt) },
  }
})
