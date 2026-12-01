const PREFIX = 'in_'
const BASE64URL = /^[A-Za-z0-9_-]+$/
/** An id reaches the audit log, so nothing longer is accepted. */
export const MAX_MESSAGE_ID_LENGTH = 200

/** Opaque id for a message Homeline did not send: 'in_' + base64url(guid). */
export function inboundMessageId(guid: string): string {
  return PREFIX + Buffer.from(guid, 'utf8').toString('base64url')
}

/** The backend GUID inside an id made by `inboundMessageId`; null for anything that is not one. */
export function guidFromInboundId(id: string): string | null {
  if (id.length > MAX_MESSAGE_ID_LENGTH || !id.startsWith(PREFIX)) return null
  const encoded = id.slice(PREFIX.length)
  if (!BASE64URL.test(encoded)) return null
  const guid = Buffer.from(encoded, 'base64url').toString('utf8')
  // Only the canonical encoding of a guid is accepted, so one guid has exactly one id.
  if (guid === '' || inboundMessageId(guid) !== id) return null
  // '.' and '..' would walk up a path when the guid is put into a backend URL.
  if (guid === '.' || guid === '..') return null
  return guid
}
