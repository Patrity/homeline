import type { Core } from '../index'
import type { FeedEvent } from '../types'
import { catchUp } from './catchup'
import { ingest } from './ingest'

/** Logs an error's name and code only; never its message, which could carry text. */
function logError(what: string, err: unknown): void {
  const e = err as { name?: unknown; code?: unknown }
  console.error(`homeline: ${what} failed (${String(e?.name ?? 'Error')}${e?.code !== undefined ? ` ${String(e.code)}` : ''})`)
}

/**
 * Re-reads a message and ingests it. With `ownOnly`, a message from someone else is dropped: an update to an old
 * inbound message (marked read, say) must never deliver it as if it had just arrived. Only a new message makes an event.
 */
async function reread(core: Core, guid: string, tempId: string | null, ownOnly: boolean): Promise<void> {
  const m = await core.backend.getMessage(guid)
  if (!m) return // the backend holds nothing by this identifier: there is nothing to trust
  if (ownOnly && !m.isFromMe) return
  ingest(core, m, { tempId })
}

/** One feed event: re-read the message from the backend and ingest it. Never throws. */
export async function handleFeedEvent(core: Core, e: FeedEvent): Promise<void> {
  try {
    switch (e.type) {
      case 'connected':
        core.state.feedConnected = true
        await catchUp(core)
        return
      case 'disconnected':
        core.state.feedConnected = false
        return
      case 'message':
        core.state.lastFeedEventAt = core.clock()
        await reread(core, e.guid, e.tempId, false)
        return
      case 'updated':
        core.state.lastFeedEventAt = core.clock()
        await reread(core, e.guid, null, true)
        return
      case 'send-error':
        // With no backend identifier the row belongs to the queue.
        if (e.guid === null) return
        core.state.lastFeedEventAt = core.clock()
        await reread(core, e.guid, null, true)
        return
    }
  } catch (err) {
    // The catch-up scan covers what was dropped.
    logError(`feed ${e.type} event`, err)
  }
}
