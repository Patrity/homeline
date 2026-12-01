import { createHash } from 'node:crypto'
import { and, eq, gt, lte } from 'drizzle-orm'
import type { Core } from '../index'
import { idempotencyKeys } from '../db/schema'
import type { SendInput } from './send'

const KEY_TTL_MS = 24 * 3_600_000

/**
 * The one instant both the lookup and the clean-up use: a key is live while `created_at > cutOff`, and the
 * clean-up removes `created_at <= cutOff`. If the two disagreed, a key could be neither found nor replaced.
 */
function cutOff(core: Core): number {
  return core.clock().getTime() - KEY_TTL_MS
}

/** SHA-256 of the request as the caller sent it, with keys in a fixed order. */
export function bodyHash(input: SendInput): string {
  const canonical = JSON.stringify({ to: input.to, text: input.text, expiresInSeconds: input.expiresInSeconds ?? null })
  return createHash('sha256').update(canonical).digest('hex')
}

/** Ignores keys created 24 h ago or longer. */
export function lookupIdempotent(core: Core, callerId: string, key: string): { messageId: string; bodyHash: string } | null {
  const row = core.db.select().from(idempotencyKeys)
    .where(and(eq(idempotencyKeys.callerId, callerId), eq(idempotencyKeys.key, key), gt(idempotencyKeys.createdAt, cutOff(core)))).get()
  return row ? { messageId: row.messageId, bodyHash: row.bodyHash } : null
}

/** First deletes this caller's keys created 24 h ago or longer. Then inserts; returns false when (caller, key) already exists, leaving the existing row. */
export function rememberIdempotent(core: Core, callerId: string, key: string, hash: string, messageId: string): boolean {
  core.db.delete(idempotencyKeys)
    .where(and(eq(idempotencyKeys.callerId, callerId), lte(idempotencyKeys.createdAt, cutOff(core)))).run()
  const result = core.db.insert(idempotencyKeys)
    .values({ callerId, key, bodyHash: hash, messageId, createdAt: core.clock().getTime() })
    .onConflictDoNothing().run()
  return result.changes > 0
}
