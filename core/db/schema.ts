import { sql } from 'drizzle-orm'
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'

/** better-auth's tables for the owner's sign-in. Exported here so the migration generator and the auth adapter see them. */
export * from './auth-schema'

export const callers = sqliteTable('callers', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(),
  kind: text('kind', { enum: ['key', 'oauth'] }).notNull(),
  keyHash: text('key_hash').unique(),
  permissions: text('permissions').notNull(),
  anyone: integer('anyone').notNull().default(0),
  ratePerMinute: integer('rate_per_minute').notNull(),
  dailyCap: integer('daily_cap').notNull(),
  maxLength: integer('max_length').notNull(),
  prefix: text('prefix'),
  expiresAt: integer('expires_at'),
  revokedAt: integer('revoked_at'),
  createdAt: integer('created_at').notNull(),
  lastUsedAt: integer('last_used_at'),
  eventsCursor: integer('events_cursor').notNull().default(0),
  /** For kind `oauth`: the OAuth client id (its metadata document URL) this caller is the connection of. Null for a key. */
  oauthClientId: text('oauth_client_id').unique(),
  /**
   * For kind `oauth`: when the connection was last ended. An access token issued at or before this time never works
   * again, even after the connection is approved anew (access tokens are signed, not stored, so they cannot be deleted).
   */
  oauthTokensRevokedAt: integer('oauth_tokens_revoked_at'),
})

export const callerRecipients = sqliteTable('caller_recipients', {
  callerId: text('caller_id').notNull().references(() => callers.id, { onDelete: 'cascade' }),
  kind: text('kind', { enum: ['address', 'group'] }).notNull(),
  value: text('value').notNull(),
}, t => [primaryKey({ columns: [t.callerId, t.kind, t.value] })])

export const messages = sqliteTable('messages', {
  id: text('id').primaryKey(),
  callerId: text('caller_id').notNull().references(() => callers.id),
  toKind: text('to_kind').notNull(),
  toValue: text('to_value').notNull(),
  text: text('text').notNull(),
  status: text('status', { enum: ['queued', 'sending', 'sent', 'delivered', 'failed'] }).notNull(),
  failureReason: text('failure_reason'),
  tempId: text('temp_id').notNull().unique(),
  backendGuid: text('backend_guid').unique(),
  attempts: integer('attempts').notNull().default(0),
  acceptedAt: integer('accepted_at').notNull(),
  expiresAt: integer('expires_at').notNull(),
  nextAttemptAt: integer('next_attempt_at').notNull(),
  firstAttemptAt: integer('first_attempt_at'),
  claimedAt: integer('claimed_at'),
  sentAt: integer('sent_at'),
  deliveredAt: integer('delivered_at'),
  readAt: integer('read_at'),
  lastError: text('last_error'),
}, t => [
  index('messages_status_next_attempt_idx').on(t.status, t.nextAttemptAt),
  index('messages_caller_accepted_idx').on(t.callerId, t.acceptedAt),
  index('messages_to_accepted_idx').on(t.toKind, t.toValue, t.acceptedAt),
])

export const idempotencyKeys = sqliteTable('idempotency_keys', {
  callerId: text('caller_id').notNull().references(() => callers.id),
  key: text('key').notNull(),
  bodyHash: text('body_hash').notNull(),
  messageId: text('message_id').notNull().references(() => messages.id),
  createdAt: integer('created_at').notNull(),
}, t => [primaryKey({ columns: [t.callerId, t.key] })])

export const audit = sqliteTable('audit', {
  id: text('id').primaryKey(),
  at: integer('at').notNull(),
  actorKind: text('actor_kind', { enum: ['key', 'oauth', 'owner', 'system'] }).notNull(),
  actorId: text('actor_id'),
  actorName: text('actor_name').notNull(),
  action: text('action').notNull(),
  result: text('result', { enum: ['ok', 'refused', 'error'] }).notNull(),
  reason: text('reason'),
  toKind: text('to_kind'),
  toValue: text('to_value'),
  messageId: text('message_id'),
  text: text('text'),
  clientAddress: text('client_address'),
  detail: text('detail'),
}, t => [
  index('audit_at_idx').on(t.at),
  index('audit_actor_at_idx').on(t.actorId, t.at),
])

/** Tapbacks, typing and mark-as-read calls, kept so they count against a caller's rate and daily cap. Holds no message text. */
export const actions = sqliteTable('actions', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  callerId: text('caller_id').notNull().references(() => callers.id),
  kind: text('kind', { enum: ['tapback', 'typing', 'read', 'unconfirmed'] }).notNull(),
  at: integer('at').notNull(),
}, t => [
  index('actions_caller_at_idx').on(t.callerId, t.at),
])

/** The inbound event log. Holds identifiers only, never message text. */
export const events = sqliteTable('events', {
  seq: integer('seq').primaryKey({ autoIncrement: true }),
  kind: text('kind', { enum: ['message', 'tapback', 'delivered', 'read'] }).notNull(),
  at: integer('at').notNull(),
  occurredAt: integer('occurred_at').notNull(),
  chatKind: text('chat_kind'),
  chatValue: text('chat_value'),
  sender: text('sender'),
  backendGuid: text('backend_guid'),
  targetGuid: text('target_guid'),
  tapback: text('tapback'),
  removed: integer('removed').notNull().default(0),
  messageId: text('message_id'),
  callerId: text('caller_id'),
}, t => [
  uniqueIndex('events_kind_backend_guid_unique').on(t.kind, t.backendGuid),
  uniqueIndex('events_kind_message_id_unique').on(t.kind, t.messageId).where(sql`${t.kind} IN ('delivered','read')`),
  index('events_chat_seq_idx').on(t.chatKind, t.chatValue, t.seq),
])

export const meta = sqliteTable('meta', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
})
