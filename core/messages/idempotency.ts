import { createHash } from 'node:crypto'
import { and, eq, lt } from 'drizzle-orm'
import type { Core } from '../index'
import { idempotencyKeys } from '../db/schema'
import type { SendInput } from './send'

const KEY_TTL_MS = 24 * 3_600_000

/** SHA-256 of the request as the caller sent it, with keys in a fixed order. */
export function bodyHash(input: SendInput): string {
  const canonical = JSON.stringify({ to: input.to, text: input.text, expiresInSeconds: input.expiresInSeconds ?? null })
  return createHash('sha256').update(canonical).digest('hex')
}

/** Ignores rows older than 24 h. */
export function lookupIdempotent(core: Core, callerId: string, key: string): { messageId: string; bodyHash: string } | null {
  const row = core.db.select().from(idempotencyKeys)
    .where(and(eq(idempotencyKeys.callerId, callerId), eq(idempotencyKeys.key, key))).get()
  if (!row || row.createdAt <= core.clock().getTime() - KEY_TTL_MS) return null
  return { messageId: row.messageId, bodyHash: row.bodyHash }
}

/** First deletes this caller's keys older than 24 h. Then inserts; returns false when (caller, key) already exists, leaving the existing row. */
export function rememberIdempotent(core: Core, callerId: string, key: string, hash: string, messageId: string): boolean {
  const now = core.clock().getTime()
  core.db.delete(idempotencyKeys)
    .where(and(eq(idempotencyKeys.callerId, callerId), lt(idempotencyKeys.createdAt, now - KEY_TTL_MS))).run()
  const result = core.db.insert(idempotencyKeys)
    .values({ callerId, key, bodyHash: hash, messageId, createdAt: now })
    .onConflictDoNothing().run()
  return result.changes > 0
}
