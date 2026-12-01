/**
 * The recorder keeps only the fields the client reads, and only when they have the type the client expects.
 * Everything else is dropped before scrubbing, and only its name is written, under `_otherFields`, so the real
 * shape stays documented without any value of it.
 */

export type FixtureKind = 'server-info' | 'send-ok' | 'send-400' | 'chat-messages'
export type FieldType = 'string' | 'number' | 'boolean'

export interface Allowlist {
  /** The shape `data` must have: one object, or an array of objects. Absent when the kind keeps no `data`. */
  data?: { shape: 'object' | 'objects'; fields: Readonly<Record<string, FieldType>> }
  /** Fields kept inside `error`, which must be an object. Absent when the kind keeps no `error`. */
  error?: { fields: Readonly<Record<string, FieldType>> }
}

/** The envelope's `status` (a number) and `message` (a string) are always kept, whatever the kind. */
export const FIELD_ALLOWLIST: Readonly<Record<FixtureKind, Allowlist>> = {
  'server-info': {
    data: {
      shape: 'object',
      fields: { server_version: 'string', os_version: 'string', private_api: 'boolean', helper_connected: 'boolean', detected_imessage: 'string' },
    },
  },
  'send-ok': { data: { shape: 'object', fields: { guid: 'string', tempGuid: 'string', text: 'string', isFromMe: 'boolean', dateCreated: 'number' } } },
  'send-400': { error: { fields: { type: 'string', message: 'string' } } },
  'chat-messages': { data: { shape: 'objects', fields: { guid: 'string', text: 'string', isFromMe: 'boolean', dateCreated: 'number' } } },
}

const BAD = '(unexpected type)'
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export interface PickResult {
  value: unknown
  /** Dotted names of fields dropped because their type was wrong, for example `data.guid`. Names only. */
  unexpected: string[]
}

export function pickFixtureFieldsChecked(kind: FixtureKind, raw: unknown): PickResult {
  const list = FIELD_ALLOWLIST[kind]
  const unexpected: string[] = []

  /** Keeps the fields named in `fields` whose type matches (null always matches). A wrong type becomes null. */
  function pickTyped(obj: Record<string, unknown>, fields: Readonly<Record<string, FieldType>>, path: string): Record<string, unknown> {
    const out: Record<string, unknown> = {}
    const notes: string[] = []
    for (const [name, value] of Object.entries(obj)) {
      const type = fields[name]
      if (!type) notes.push(name)
      else if (value === null || typeof value === type) out[name] = value
      else {
        out[name] = null
        notes.push(`${name}${BAD}`)
        unexpected.push(`${path}${name}`)
      }
    }
    out._otherFields = notes.sort()
    return out
  }

  if (!isObject(raw)) return { value: { _otherFields: [`body${BAD}`] }, unexpected: ['body'] }

  const out: Record<string, unknown> = {}
  const notes: string[] = []
  const drop = (name: string, as: string = name) => {
    out[name] = null
    notes.push(`${as}${BAD}`)
    unexpected.push(as)
  }
  for (const [name, value] of Object.entries(raw)) {
    if (name === 'status') {
      if (value === null || typeof value === 'number') out.status = value
      else drop('status')
    }
    else if (name === 'message') {
      if (value === null || typeof value === 'string') out.message = value
      else drop('message')
    }
    else if (name === 'data' && list.data) {
      const { shape, fields } = list.data
      if (shape === 'object' && isObject(value)) out.data = pickTyped(value, fields, 'data.')
      else if (shape === 'objects' && Array.isArray(value)) {
        let badItem = false
        out.data = value.map(item => {
          if (isObject(item)) return pickTyped(item, fields, 'data[].')
          badItem = true
          return null
        })
        if (badItem) {
          notes.push(`data[]${BAD}`)
          unexpected.push('data[]')
        }
      } else drop('data')
    } else if (name === 'error' && list.error) {
      if (isObject(value)) out.error = pickTyped(value, list.error.fields, 'error.')
      else drop('error')
    } else notes.push(name)
  }
  out._otherFields = notes.sort()
  return { value: out, unexpected: unexpected.sort() }
}

/** Pure. Returns a new value holding only allowlisted fields of the right type, with `_otherFields` beside each kept object. Never mutates `raw`. */
export function pickFixtureFields(kind: FixtureKind, raw: unknown): unknown {
  return pickFixtureFieldsChecked(kind, raw).value
}
