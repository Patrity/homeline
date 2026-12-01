import type { Recipient } from '../types'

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
  sendText(input: { to: Recipient; text: string; tempId: string }): Promise<SendOutcome>
  /** GUID of a message this account sent to `to` with exactly `text` at or after `since`, or null. Throws BackendUnavailable. */
  findOwnMessage(input: { to: Recipient; text: string; since: Date }): Promise<string | null>
}
