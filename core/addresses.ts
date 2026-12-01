import type { Address, Recipient } from './types'

export type AddressError = 'not_e164' | 'not_an_address'

const E164 = /^\+[1-9]\d{7,14}$/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const PHONE_LIKE = /^[+\d\s\-.()]+$/
// BlueBubbles chat identifiers such as 'iMessage;-;+15555550100' are never accepted.
const CHAT_GUID_PREFIX = /^[A-Za-z]+;[-+];/
const GROUP_REF = /^chat:([A-Za-z0-9._-]{1,128})$/
/** The longest valid email address. An address reaches the audit log, so nothing longer is accepted. */
const MAX_ADDRESS_LENGTH = 254

export function normaliseAddress(
  input: string,
): { ok: true; address: Address } | { ok: false; error: AddressError } {
  const text = input.trim()
  // Checked before any regular expression runs, so a huge input costs nothing.
  if (text.length > MAX_ADDRESS_LENGTH) return { ok: false, error: 'not_an_address' }
  if (text === '' || text.includes(';') || CHAT_GUID_PREFIX.test(text)) {
    return { ok: false, error: 'not_an_address' }
  }
  if (PHONE_LIKE.test(text) && /\d/.test(text)) {
    const stripped = text.replace(/[\s\-.()]/g, '')
    return E164.test(stripped) ? { ok: true, address: stripped } : { ok: false, error: 'not_e164' }
  }
  if (EMAIL.test(text)) return { ok: true, address: text.toLowerCase() }
  return { ok: false, error: 'not_an_address' }
}

/** `to` from an API caller: an address, or a group reference written 'chat:<id>'. */
export function parseRecipient(
  input: string,
): { ok: true; recipient: Recipient } | { ok: false; error: AddressError | 'bad_chat_id' } {
  if (input.startsWith('chat:')) {
    const match = GROUP_REF.exec(input)
    return match ? { ok: true, recipient: { kind: 'group', chatId: match[1]! } } : { ok: false, error: 'bad_chat_id' }
  }
  const result = normaliseAddress(input)
  return result.ok ? { ok: true, recipient: { kind: 'address', address: result.address } } : result
}

/** Stable string for storage and comparison: 'address:+15555550100' | 'group:<id>'. */
export function recipientKey(r: Recipient): string {
  return r.kind === 'address' ? `address:${r.address}` : `group:${r.chatId}`
}

export function recipientAllowed(r: Recipient, list: readonly Recipient[], anyone: boolean): boolean {
  if (anyone) return true
  const key = recipientKey(r)
  return list.some((entry) => recipientKey(entry) === key)
}
