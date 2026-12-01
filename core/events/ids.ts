const PREFIX = 'in_'
const BASE64URL = /^[A-Za-z0-9_-]+$/

/** Opaque id for a message Homeline did not send: 'in_' + base64url(guid). */
export function inboundMessageId(guid: string): string {
  return PREFIX + Buffer.from(guid, 'utf8').toString('base64url')
}

/** The backend GUID inside an id made by `inboundMessageId`; null for anything that is not one. */
export function guidFromInboundId(id: string): string | null {
  if (!id.startsWith(PREFIX)) return null
  const encoded = id.slice(PREFIX.length)
  if (!BASE64URL.test(encoded)) return null
  const guid = Buffer.from(encoded, 'base64url').toString('utf8')
  // Only the canonical encoding of a guid is accepted, so one guid has exactly one id.
  if (guid === '' || inboundMessageId(guid) !== id) return null
  return guid
}
