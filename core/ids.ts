import { randomBytes } from 'node:crypto'

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567'

/** prefix + '_' + 20 lower-case base32 characters (100 random bits). */
export function newId(prefix: 'clr' | 'msg' | 'aud'): string {
  const bytes = randomBytes(20)
  let out = ''
  for (const b of bytes) out += ALPHABET[b & 31]
  return `${prefix}_${out}`
}
