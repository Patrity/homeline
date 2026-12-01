import { io } from 'socket.io-client'
import type { FeedEvent } from '../../types'

export interface FeedOptions {
  url: string
  password: string
  onEvent: (e: FeedEvent) => void
  /** Backoff between connection attempts. Tests only; the default is the production value. */
  retry?: { firstMs: number; maxMs: number }
}

export const DEFAULT_RETRY = { firstMs: 1000, maxMs: 30000 }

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
  const retry = opts.retry ?? DEFAULT_RETRY
  let stopped = false
  // 'unknown' until the first outcome; 'down' suppresses repeated disconnected events during retries.
  let state: 'unknown' | 'up' | 'down' = 'unknown'
  let delay = retry.firstMs
  let timer: ReturnType<typeof setTimeout> | null = null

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
    reconnectionDelay: retry.firstMs,
    reconnectionDelayMax: retry.maxMs,
  })

  /**
   * socket.io-client retries by itself only after a transport-level close or error (socket.active is true).
   * A rejected handshake (connect_error packet) and a server-sent disconnect ('io server disconnect') destroy
   * the socket and end its retrying (socket.active is false), so those are retried here.
   */
  const retryLater = () => {
    if (stopped || timer) return
    const wait = delay
    delay = Math.min(delay * 2, retry.maxMs)
    timer = setTimeout(() => {
      timer = null
      if (!stopped && !socket.connected && !socket.active) socket.connect()
    }, wait)
    timer.unref()
  }

  const goDown = () => {
    if (state === 'down') return
    state = 'down'
    emit({ type: 'disconnected' })
  }

  socket.on('connect', () => {
    delay = retry.firstMs
    state = 'up'
    emit({ type: 'connected' })
  })
  socket.on('disconnect', () => {
    goDown()
    if (!socket.active) retryLater()
  })
  // Handshake and transport errors can quote the URL, which carries the password. Say nothing about them.
  socket.on('connect_error', () => {
    goDown()
    if (!socket.active) retryLater()
  })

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
    if (timer) clearTimeout(timer)
    timer = null
    socket.close()
  }
}
