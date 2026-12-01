/**
 * The recorder keeps only the fields the client reads. Everything else is dropped before scrubbing, and only
 * its name is written, under `_otherFields`, so the real shape stays documented without any value of it.
 */

export type FixtureKind = 'server-info' | 'send-ok' | 'send-400' | 'chat-messages'

export interface Allowlist {
  /** Fields of the envelope that are kept. Anything else at the top level is dropped. */
  envelope: readonly string[]
  /** Fields kept inside `data` (or inside each item of a `data` array). Absent when the kind keeps no `data`. */
  data?: readonly string[]
  /** Fields kept inside `error`. Absent when the kind keeps no `error`. */
  error?: readonly string[]
}

export const FIELD_ALLOWLIST: Readonly<Record<FixtureKind, Allowlist>> = {
  'server-info': { envelope: ['status', 'message', 'data'], data: ['server_version', 'os_version', 'private_api', 'helper_connected', 'detected_imessage'] },
  'send-ok': { envelope: ['status', 'message', 'data'], data: ['guid', 'tempGuid', 'text', 'isFromMe', 'dateCreated'] },
  'send-400': { envelope: ['status', 'message', 'error'], error: ['type', 'message'] },
  'chat-messages': { envelope: ['status', 'message', 'data'], data: ['guid', 'text', 'isFromMe', 'dateCreated'] },
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Keeps the allowed fields of one object and lists the names of the rest. */
function pickObject(obj: Record<string, unknown>, allowed: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const dropped: string[] = []
  for (const [name, value] of Object.entries(obj)) {
    if (allowed.includes(name)) out[name] = value
    else dropped.push(name)
  }
  out._otherFields = dropped.sort()
  return out
}

/** Pure. Returns a new value holding only allowlisted fields, with `_otherFields` beside each kept object. Never mutates `raw`. */
export function pickFixtureFields(kind: FixtureKind, raw: unknown): unknown {
  const list = FIELD_ALLOWLIST[kind]
  if (!isObject(raw)) return { _otherFields: [] }
  const out = pickObject(raw, list.envelope)
  if (list.data && 'data' in out) {
    const data = out.data
    if (Array.isArray(data)) out.data = data.map(item => (isObject(item) ? pickObject(item, list.data!) : { _otherFields: [] }))
    else if (isObject(data)) out.data = pickObject(data, list.data)
  }
  if (list.error && isObject(out.error)) out.error = pickObject(out.error, list.error)
  return out
}
