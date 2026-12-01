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
}
