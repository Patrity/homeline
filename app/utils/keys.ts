/** A key or an OAuth connection, as `GET /api/owner/callers` answers it. */
export interface CallerView {
  id: string
  name: string
  kind: 'key' | 'oauth'
  /** For a connection, the client's id (the URL of its metadata document) and that URL's host; null for a key. */
  client_id: string | null
  client_host: string | null
  /** For a connection, whether its client is on the server's client list now (it cannot be used when not); null for a key. */
  client_listed: boolean | null
  permissions: string[]
  anyone: boolean
  recipients: string[]
  limits: { rate_per_minute: number; daily_cap: number; max_length: number }
  prefix: string | null
  expires_at: string | null
  revoked_at: string | null
  created_at: string
  last_used_at: string | null
  usage: { messages_today: number; tapbacks_today: number }
  shares_events_with: string[]
}

export const PERMISSIONS = [
  { name: 'send', kind: 'sending', text: 'Send texts to the people and chats on its list.' },
  { name: 'react', kind: 'sending', text: 'Add and remove tapbacks on messages in those chats.' },
  { name: 'presence', kind: 'sending', text: 'Show typing and mark those chats as read.' },
  { name: 'read', kind: 'reading', text: 'List those chats and read their messages, including what others sent.' },
  { name: 'events', kind: 'reading', text: 'Receive new messages, tapbacks and delivery news from those chats.' },
] as const

const SENDING = new Set(PERMISSIONS.filter(p => p.kind === 'sending').map(p => p.name as string))
const READING = new Set(PERMISSIONS.filter(p => p.kind === 'reading').map(p => p.name as string))

/** What the key form edits. Expiry is a `datetime-local` value, empty for none. */
export interface KeyForm {
  permissions: string[]
  anyone: boolean
  recipients: string
  ratePerMinute: number
  dailyCap: number
  maxLength: number
  prefix: string
  expires: string
}

/** Whether a permission lets a caller read messages (read, events). */
export function isReading(permission: string): boolean {
  return READING.has(permission)
}

export function emptyKeyForm(): KeyForm {
  return { permissions: [], anyone: false, recipients: '', ratePerMinute: 5, dailyCap: 30, maxLength: 1500, prefix: '', expires: '' }
}

export function formOf(caller: CallerView): KeyForm {
  return {
    permissions: [...caller.permissions],
    anyone: caller.anyone,
    recipients: caller.recipients.join('\n'),
    ratePerMinute: caller.limits.rate_per_minute,
    dailyCap: caller.limits.daily_cap,
    maxLength: caller.limits.max_length,
    prefix: caller.prefix ?? '',
    expires: caller.expires_at ? toLocalInput(caller.expires_at) : '',
  }
}

/** The server refuses "anyone" together with a sending and a reading permission. */
export function anyoneWithBoth(form: KeyForm): boolean {
  return form.anyone && form.permissions.some(p => SENDING.has(p)) && form.permissions.some(p => READING.has(p))
}

/** One recipient a line, blank lines dropped. */
export function recipientLines(text: string): string[] {
  return text.split('\n').map(l => l.trim()).filter(l => l !== '')
}

/** An ISO time as a `datetime-local` value in this browser's zone. */
export function toLocalInput(iso: string): string {
  const d = new Date(iso)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** A `datetime-local` value (this browser's zone) as ISO 8601 with a zone, or null when empty. */
export function fromLocalInput(value: string): string | null {
  if (value === '') return null
  return new Date(value).toISOString()
}

/** The request body fields for a key, in the API's names. */
export function bodyOf(form: KeyForm): Record<string, unknown> {
  return {
    permissions: [...form.permissions],
    anyone: form.anyone,
    recipients: form.anyone ? [] : recipientLines(form.recipients),
    rate_per_minute: Number(form.ratePerMinute),
    daily_cap: Number(form.dailyCap),
    max_length: Number(form.maxLength),
    prefix: form.prefix === '' ? null : form.prefix,
    expires_at: fromLocalInput(form.expires),
  }
}

/** A key's state as the pages show it: revoked, expired (its expiry has passed) or active. */
export function keyState(c: Pick<CallerView, 'revoked_at' | 'expires_at'>): 'revoked' | 'expired' | 'active' {
  if (c.revoked_at) return 'revoked'
  if (c.expires_at && new Date(c.expires_at).getTime() <= Date.now()) return 'expired'
  return 'active'
}

/** The state as words: a revoked connection is "disconnected". */
export function stateText(c: Pick<CallerView, 'kind' | 'revoked_at' | 'expires_at'>): string {
  const state = keyState(c)
  return state === 'revoked' && c.kind === 'oauth' ? 'disconnected' : state
}

/** A time for people: the browser's locale and zone, or a dash. */
export function when(iso: string | null): string {
  if (!iso) return '—'
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

/** The server's message for a refused key, with a recipient's position given as the line a person typed it on. */
export function keyErrorText(message: string): string {
  const entry = /^recipients entry (\d+) is not an address or a chat:<id> reference$/.exec(message)
  if (entry) return `Line ${Number(entry[1]) + 1} of the people and chats is not a phone number, an email address or chat:<id>.`
  return message
}
