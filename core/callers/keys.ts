import { createHash, randomBytes } from 'node:crypto'

export const KEY_PREFIX = 'hl_'

/** KEY_PREFIX + 43 base64url characters (32 random bytes). */
export function generateKey(): string {
  return KEY_PREFIX + randomBytes(32).toString('base64url')
}

/** Lower-case hex SHA-256 of the whole key. */
export function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}
