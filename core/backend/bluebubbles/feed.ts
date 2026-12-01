import { io } from 'socket.io-client'
import type { FeedEvent } from '../../types'

export interface FeedOptions {
  url: string
  password: string
  onEvent: (e: FeedEvent) => void
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null
}

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

/**
 * Connects to the BlueBubbles Socket.IO feed and reports each event as identifiers only.
 * Message text and every other payload field stay inside this function and are never logged.
 * Returns a function that closes the socket and stops reconnection.
 */
export function connectFeed(opts: FeedOptions): () => void {
  let stopped = false

  const emit = (e: FeedEvent) => {
    if (stopped) return
    try {
      opts.onEvent(e)
    } catch {
      // A failing subscriber must not break the feed.
    }
  }

  const socket = io(opts.url, {
    query: { password: opts.password },
    transports: ['websocket'],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1_000,
    reconnectionDelayMax: 30_000,
  })

  socket.on('connect', () => emit({ type: 'connected' }))
  socket.on('disconnect', () => emit({ type: 'disconnected' }))
  // Handshake and transport errors can quote the URL, which carries the password. Count them, say nothing.
  socket.on('connect_error', () => {})

  socket.on('new-message', (payload: unknown) => {
    const p = obj(payload)
    const guid = str(p?.guid)
    if (guid) emit({ type: 'message', guid, tempId: str(p?.tempGuid) })
  })

  socket.on('updated-message', (payload: unknown) => {
    const guid = str(obj(payload)?.guid)
    if (guid) emit({ type: 'updated', guid })
  })

  socket.on('message-send-error', (payload: unknown) => {
    const p = obj(payload)
    const guid = str(p?.guid)
    const tempId = str(p?.tempGuid)
    if (guid || tempId) emit({ type: 'send-error', guid, tempId })
  })

  return () => {
    stopped = true
    socket.close()
  }
}
