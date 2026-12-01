import { createHmac } from 'node:crypto'

/** RFC 4648 base32, as used in an otpauth:// URI. */
function base32Decode(input: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = 0
  let value = 0
  const out: number[] = []
  for (const char of input.replace(/=+$/, '').toUpperCase()) {
    const index = alphabet.indexOf(char)
    if (index === -1) throw new Error('not base32')
    value = (value << 5) | index
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xFF)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

/** RFC 6238 TOTP: HMAC-SHA1, 30-second step, 6 digits, at real time (better-auth checks codes against Date.now()). */
export function totp(uri: string, at = Date.now()): string {
  const secret = new URL(uri).searchParams.get('secret')
  if (!secret) throw new Error('no secret in the URI')
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 1000 / 30)))
  const mac = createHmac('sha1', base32Decode(secret)).update(counter).digest()
  const offset = mac[mac.length - 1]! & 0x0F
  const code = ((mac[offset]! & 0x7F) << 24 | mac[offset + 1]! << 16 | mac[offset + 2]! << 8 | mac[offset + 3]!) % 1_000_000
  return String(code).padStart(6, '0')
}
