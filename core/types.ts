export type Permission = 'send' | 'react' | 'presence' | 'read' | 'events'
export const SENDING_PERMISSIONS = ['send', 'react', 'presence'] as const
export const READING_PERMISSIONS = ['read', 'events'] as const
/** Normalised: an E.164 phone number ('+' then 8-15 digits) or a lower-case email address. */
export type Address = string
export type Recipient = { kind: 'address'; address: Address } | { kind: 'group'; chatId: string }

export interface Caller {
  id: string
  name: string
  kind: 'key' | 'oauth'
  permissions: ReadonlySet<Permission>
  anyone: boolean
  recipients: readonly Recipient[]
  ratePerMinute: number
  dailyCap: number
  maxLength: number
  prefix: string | null
  expiresAt: Date | null
  revokedAt: Date | null
  createdAt: Date
  lastUsedAt: Date | null
  /** The highest event `seq` this caller has acknowledged. */
  eventsCursor: number
  /** For kind `oauth`: the OAuth client id (its metadata document URL) this caller is the connection of; null for a key. */
  oauthClientId: string | null
}

export type MessageStatus = 'queued' | 'sent' | 'delivered' | 'failed'
export interface Message {
  id: string
  callerId: string
  to: Recipient
  text: string // as sent: prefix already applied
  status: MessageStatus // the internal 'sending' state is reported as 'queued'
  failureReason: string | null
  backendGuid: string | null
  attempts: number
  acceptedAt: Date
  expiresAt: Date
  sentAt: Date | null
  deliveredAt: Date | null
  readAt: Date | null
}

export type Tapback = 'love' | 'like' | 'dislike' | 'laugh' | 'emphasize' | 'question'

export interface BackendMessage {
  guid: string
  text: string // '' when the message has none
  isFromMe: boolean
  sender: Address | null // the other party's normalised address; null when unknown
  chat: Recipient | null // null when the chat identifier is missing or unreadable
  createdAt: Date
  deliveredAt: Date | null
  readAt: Date | null
  error: number // 0 = none
  association:
    | null
    | { kind: 'tapback'; targetGuid: string; tapback: Tapback; removed: boolean }
    | { kind: 'other'; targetGuid: string }
}

export type FeedEvent =
  | { type: 'message'; guid: string; tempId: string | null }
  | { type: 'updated'; guid: string }
  | { type: 'send-error'; guid: string | null; tempId: string | null }
  | { type: 'connected' }
  | { type: 'disconnected' }
