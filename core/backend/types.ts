import type { BackendMessage, FeedEvent, Recipient, Tapback } from '../types'

export interface BackendInfo {
  version: string
  privateApi: boolean
  helperConnected: boolean
  identity: string | null
}

export class BackendUnavailable extends Error {}

export type SendOutcome =
  | { kind: 'accepted'; guid: string }
  | { kind: 'retryable'; error: string } // not sent; try again later
  | { kind: 'final'; error: string } // not sent; never retry
  | { kind: 'ambiguous'; error: string } // may have been sent

export interface Backend {
  /** Throws BackendUnavailable when the server cannot be reached or answers nonsense. */
  info(): Promise<BackendInfo>
  /**
   * Implementations must resolve within 30 seconds, well inside the queue's SENDING_STALE_MS (60 s): a send
   * still pending when its row goes stale could be looked up, not found, and sent a second time.
   * A timeout resolves as `ambiguous`.
   */
  sendText(input: { to: Recipient; text: string; tempId: string }): Promise<SendOutcome>
  /**
   * GUID of a message this account sent to `to` with exactly `text` at or after `since`, whose GUID is not in `exclude`, or null. Throws BackendUnavailable.
   * A message the backend holds but marks as failed was not sent and is never returned.
   * Implementations must resolve or throw within 30 seconds, as `sendText` does: the queue resolves stale rows one at a time,
   * so a lookup that hangs holds up the whole queue.
   */
  findOwnMessage(input: { to: Recipient; text: string; since: Date; exclude?: readonly string[] }): Promise<string | null>
  /** The message with this identifier, or null when the backend has none. Throws BackendUnavailable. Resolves or throws within 30 seconds. */
  getMessage(guid: string): Promise<BackendMessage | null>
  /** Messages created at or after `since`, oldest first, at most `limit`. Throws BackendUnavailable. Resolves or throws within 30 seconds. */
  messagesSince(since: Date, limit: number): Promise<BackendMessage[]>
  /**
   * Messages of one chat created strictly before `before` (the newest when absent), newest first, at most `limit`.
   * `[]` when the backend has no such chat. Throws BackendUnavailable. Resolves or throws within 30 seconds.
   */
  chatMessages(chat: Recipient, opts: { limit: number; before?: Date }): Promise<BackendMessage[]>
  /**
   * Adds or removes a tapback. `{ ok: false }` when the backend refused it (nothing was applied).
   * Throws BackendUnavailable when the backend cannot be reached, times out or answers 5xx. Resolves or throws within 30 seconds.
   */
  sendTapback(input: { chat: Recipient; targetGuid: string; tapback: Tapback; remove: boolean }): Promise<{ ok: true } | { ok: false; error: string }>
  /** Shows or hides the typing indicator. Throws BackendUnavailable on any failure. Resolves or throws within 30 seconds. */
  setTyping(chat: Recipient, on: boolean): Promise<void>
  /** Marks a chat read. Throws BackendUnavailable on any failure. Resolves or throws within 30 seconds. */
  markRead(chat: Recipient): Promise<void>
  /**
   * The owner's pass-through: one request to the backend's own API, `path` starting with `/api/v1/`. Returns the
   * status and the parsed JSON body, or the text when the body is not JSON (cut at 262 144 characters). Any status the
   * backend answers is returned, not thrown. The password is added here and never appears in the result or in an error.
   * Redirects are not followed. Throws BackendUnavailable when the backend cannot be reached. Resolves or throws within 30 seconds.
   */
  raw(input: { method: 'GET' | 'POST' | 'PUT' | 'DELETE'; path: string; query?: Record<string, string>; body?: unknown }): Promise<{ status: number; body: unknown }>
  /** Starts the live feed and returns a function that stops it. Never throws; connection loss is reported as events. */
  subscribe(onEvent: (e: FeedEvent) => void): () => void
}
