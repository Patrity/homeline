import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'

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
