/**
 * Removes every personal detail from a recorded BlueBubbles response before it is written as a test fixture.
 * Pure: no I/O, never mutates its input. Fixtures are committed to a public repository, so this errs toward
 * removing too much. See scrub-fixture.test.ts for the rules, one test each.
 */

export const FIXTURE_TEXT = '[homeline test] fixture'
export const FIXTURE_PHONE = '+15555550100'
export const FIXTURE_EMAIL = 'agent@example.com'
/** The newest date in a document is rewritten to this instant (2026-01-01T00:00:00Z). */
export const FIXTURE_LATEST_DATE = 1767225600000
/** Each older date in a document is rewritten to this long before the next newer one, whatever the real gap was. */
export const FIXTURE_DATE_SPACING_MS = 60_000

const REDACTED = 'redacted'

// One pass, so a placeholder written by one rule is never re-read by another (a placeholder GUID ends in 12 digits).
const IDENTIFIER =
  /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\+?\d{10,}|\+\d{8,15}/gi
const GUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** Two or more path segments after a `/` or a backslash: a file-system path in a server's stack trace or error text. */
const FILE_PATH = /[/\\][^\s/\\'"()<>|]+(?:[/\\][^\s/\\'"()<>|]+)+/g
const MAX_SERVER_TEXT = 200
/** Server text is kept only when it is plain words: a letter first, then letters, digits and light punctuation. */
const SERVER_TEXT = /^[A-Za-z][A-Za-z0-9 .,!?'":;()_/-]*$/
const SERVER_TEXT_REMOVED = '[text removed]'
/** A run of four or more digits, or a dotted quad, could be a number, a port or an address. */
const NUMBER_LIKE = /\d{4,}|\d{1,3}(?:\.\d{1,3}){3}/
const CHAT_IDENTIFIER = /^([A-Za-z]+;[-+];)([\s\S]*)$/

/** Names (lower case) whose value is message content. */
const TEXT_NAMES = new Set(['text', 'subject', 'attributedbody', 'messagesummaryinfo', 'payloaddata'])
/** Names whose value is a string of message content, but may also be a plain number that carries none. */
const TEXT_IF_STRING_NAMES = new Set(['originalrowid'])
/** Substrings (lower case) of a field name that mark its value as identifying or secret. */
const REDACT_SUBSTRINGS = [
  'password', 'token', 'secret', 'key', 'address', 'ip', 'url', 'uri', 'path', 'host', 'name',
  'icloud', 'account', 'email', 'phone', 'country', 'uncanonicalizedid',
]
/** The client reads these, and a version string identifies nobody. */
const KEEP_NAMES = new Set(['server_version', 'os_version'])
/** Arrays whose object entries are chats or handles, where `address` is scrubbed rather than redacted. */
const HANDLE_LISTS = new Set(['chats', 'handles'])

export interface ScrubReport {
  value: unknown
  /** Paths of the leaf fields that came through unchanged. Field names only, never values. */
  keptFields: string[]
  /** How many strings were changed. */
  scrubbed: number
}

interface Ctx {
  depth: number
  inError: boolean
  /** True for the fields of a chat/handle entry: there `address` is scrubbed by the identifier rules. */
  handleish: boolean
  /** Everything below is redacted: set under a field whose name marks it as identifying. */
  force: boolean
  path: string
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export function scrubFixtureWithReport(input: unknown): ScrubReport {
  const guids = new Map<string, string>()
  const kept = new Set<string>()
  let scrubbed = 0

  const placeholderFor = (guid: string) => {
    const key = guid.toLowerCase()
    let p = guids.get(key)
    if (!p) {
      p = `00000000-0000-4000-8000-${String(guids.size + 1).padStart(12, '0')}`
      guids.set(key, p)
    }
    return p
  }

  /** Identifier rules on one string: GUIDs, emails, phone numbers, and the tail of a chat identifier. */
  function scrubString(s: string): string {
    const chat = CHAT_IDENTIFIER.exec(s)
    if (chat) return chat[1] + scrubString(chat[2]!)
    return s.replace(IDENTIFIER, match => {
      if (GUID_SHAPE.test(match)) return placeholderFor(match)
      if (match.includes('@')) return FIXTURE_EMAIL
      return FIXTURE_PHONE
    })
  }

  function leaf(out: string | number | boolean | null, original: unknown, path: string) {
    if (typeof original === 'string' && out !== original) scrubbed++
    else if (out === original && path) kept.add(path)
    return out
  }

  function redactForced(v: unknown, path: string): unknown {
    if (typeof v === 'string') return leaf(REDACTED, v, path)
    if (typeof v === 'number') return 0
    if (Array.isArray(v)) return v.map(item => redactForced(item, `${path}[]`))
    if (isObject(v)) {
      const out: Record<string, unknown> = {}
      for (const [k, item] of Object.entries(v)) out[scrubString(k)] = redactForced(item, `${path}.${k}`)
      return out
    }
    return v
  }

  function walk(v: unknown, ctx: Ctx): unknown {
    if (ctx.force) return redactForced(v, ctx.path)
    if (typeof v === 'string') return leaf(scrubString(v), v, ctx.path)
    if (v === null || typeof v !== 'object') return typeof v === 'number' || typeof v === 'boolean' || v === null ? leaf(v as number | boolean | null, v, ctx.path) : null
    if (Array.isArray(v)) return v.map(item => walk(item, { ...ctx, depth: ctx.depth + 1, path: `${ctx.path}[]` }))

    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(v)) {
      const lk = key.toLowerCase()
      const path = ctx.path ? `${ctx.path}.${key}` : key
      const child: Ctx = { depth: ctx.depth + 1, inError: ctx.inError || lk === 'error', handleish: false, force: false, path }
      out[scrubString(key)] = walkField(lk, value, ctx, child)
    }
    return out
  }

  function walkField(lk: string, value: unknown, ctx: Ctx, child: Ctx): unknown {
    if (KEEP_NAMES.has(lk)) return walk(value, child)

    // The server's own words (envelope message, error message and type): free text, kept only when plainly harmless.
    if (typeof value === 'string' && ((lk === 'message' && (ctx.depth === 0 || ctx.inError)) || (lk === 'type' && ctx.inError))) {
      const cleaned = scrubString(value).replace(FILE_PATH, '[path]')
      const plain = cleaned.length <= MAX_SERVER_TEXT && SERVER_TEXT.test(cleaned) && !NUMBER_LIKE.test(cleaned)
      return leaf(plain ? cleaned : SERVER_TEXT_REMOVED, value, child.path)
    }

    if (TEXT_NAMES.has(lk) || lk.includes('text') || (lk === 'message' && ctx.depth > 0 && !ctx.inError)) {
      return text(value, child.path)
    }
    if (TEXT_IF_STRING_NAMES.has(lk) && typeof value === 'string') return text(value, child.path)

    if (lk === 'address' && ctx.handleish) return walk(value, child)
    if (lk === 'handle' && isObject(value)) return walk(value, { ...child, handleish: true })

    if (REDACT_SUBSTRINGS.some(s => lk.includes(s)) || (lk.includes('handle') && typeof value === 'string')) {
      return redactForced(value, child.path)
    }
    if (HANDLE_LISTS.has(lk) && Array.isArray(value)) return walk(value, { ...child, handleish: true })
    return walk(value, child)
  }

  /** Message content: a non-empty string becomes the fixture text; anything structured becomes null. */
  function text(value: unknown, path: string): unknown {
    if (typeof value === 'string') return leaf(value === '' ? '' : FIXTURE_TEXT, value, path)
    if (value === null || typeof value === 'boolean') return value
    return null
  }

  const first = walk(input, { depth: 0, inError: false, handleish: false, force: false, path: '' })
  respaceDates(first)
  return { value: first, keptFields: [...kept], scrubbed }
}

/**
 * Rewrites every positive numeric `date*` field so that only the order of the dates survives: the newest becomes
 * FIXTURE_LATEST_DATE and each older distinct date is FIXTURE_DATE_SPACING_MS before the next newer one. Equal
 * dates stay equal; zero (BlueBubbles' "no date") stays zero. Mutates the fresh copy only.
 */
function respaceDates(root: unknown): void {
  const isDate = (key: string, value: unknown): value is number => key.toLowerCase().startsWith('date') && typeof value === 'number' && value > 0
  const found = new Set<number>()
  const find = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(find)
    else if (isObject(v)) {
      for (const [k, item] of Object.entries(v)) {
        if (isDate(k, item)) found.add(item)
        else find(item)
      }
    }
  }
  find(root)
  const placed = new Map([...found].sort((a, b) => b - a).map((date, rank) => [date, FIXTURE_LATEST_DATE - rank * FIXTURE_DATE_SPACING_MS]))
  const apply = (v: unknown) => {
    if (Array.isArray(v)) v.forEach(apply)
    else if (isObject(v)) {
      for (const [k, item] of Object.entries(v)) {
        if (isDate(k, item)) v[k] = placed.get(item)
        else apply(item)
      }
    }
  }
  apply(root)
}

export function scrubFixture(value: unknown): unknown {
  return scrubFixtureWithReport(value).value
}
