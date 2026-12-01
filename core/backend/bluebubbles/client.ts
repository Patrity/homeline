import type { BackendMessage, Recipient } from '../../types'
import { connectFeed } from './feed'
import { parseBackendMessage } from './message'
import { BackendUnavailable, type Backend, type BackendInfo, type SendOutcome } from '../types'

export interface BlueBubblesOptions {
  url: string
  password: string
  fetchImpl?: typeof fetch
  /** Per-request timeout. Must stay well inside the 30 s the Backend interface allows. */
  timeoutMs?: number
}

/** The BlueBubbles chat identifier for a recipient: 'iMessage;-;<address>' for an address, 'iMessage;+;<chatId>' for a group. */
export function chatGuidFor(r: Recipient): string {
  return r.kind === 'address' ? `iMessage;-;${r.address}` : `iMessage;+;${r.chatId}`
}

/** Error codes that mean the request never reached the server. Anything else is treated as possibly delivered. */
const NEVER_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'ERR_INVALID_URL'])

const MAX_ERROR = 300

type Envelope = { status?: unknown; message?: unknown; data?: unknown; error?: { message?: unknown } }

function clip(s: string): string {
  return s.length > MAX_ERROR ? s.slice(0, MAX_ERROR) : s
}

/** The server's own words for a failure, never anything we sent. */
function serverMessage(env: Envelope | null): string | null {
  const m = typeof env?.error?.message === 'string' ? env.error.message : typeof env?.message === 'string' ? env.message : null
  return m || null
}

/** Replaces the password (raw and URL-encoded) and any `password=` query value with a marker. An empty password scrubs nothing. */
function scrubber(password: string): (s: string) => string {
  const encoded = encodeURIComponent(password)
  return (s) => {
    let out = s
    if (password) out = out.split(password).join('[redacted]')
    if (encoded && encoded !== password) out = out.split(encoded).join('[redacted]')
    return out.replace(/password=[^&\s"']*/gi, 'password=[redacted]')
  }
}

function errorCode(e: unknown): string | null {
  const cause = (e as { cause?: { code?: unknown } } | null)?.cause
  if (typeof cause?.code === 'string') return cause.code
  const own = (e as { code?: unknown } | null)?.code
  return typeof own === 'string' ? own : null
}

function isTimeout(e: unknown): boolean {
  const name = (e as { name?: unknown } | null)?.name
  return name === 'TimeoutError' || name === 'AbortError'
}

/** Describes a network failure by its code only: the raw message can quote the URL, which carries the password. */
function describeNetworkError(e: unknown): string {
  if (isTimeout(e)) return 'network: timeout'
  return `network: ${errorCode(e) ?? 'unknown'}`
}

async function readEnvelope(res: Response): Promise<Envelope | null> {
  try {
    const body: unknown = JSON.parse(await res.text())
    return body && typeof body === 'object' && !Array.isArray(body) ? (body as Envelope) : null
  } catch {
    return null
  }
}

/** The most text a pass-through answer returns when it is not JSON, and the most JSON it parses. */
const MAX_RAW_BODY = 262_144

/** `value` with `scrub` applied to every string in it, including object keys. */
function scrubValue(value: unknown, scrub: (s: string) => string): unknown {
  if (typeof value === 'string') return scrub(value)
  if (Array.isArray(value)) return value.map(v => scrubValue(v, scrub))
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [scrub(k), scrubValue(v, scrub)]))
  }
  return value
}

/** The most bytes of a pass-through answer that are read: enough for MAX_RAW_BODY characters of any text, plus room for the scrub. */
const MAX_RAW_BYTES = MAX_RAW_BODY * 4 + 1024

/** Reads at most MAX_RAW_BYTES of a response and stops the transfer there, so a large answer is never held in memory. */
async function readCapped(res: Response): Promise<{ text: string; complete: boolean }> {
  if (!res.body) return { text: '', complete: true }
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  let complete = true
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    const room = MAX_RAW_BYTES - size
    if (value.byteLength > room) {
      chunks.push(value.subarray(0, room))
      size += room
      complete = false
      await reader.cancel().catch(() => {})
      break
    }
    chunks.push(value)
    size += value.byteLength
  }
  return { text: new TextDecoder().decode(Buffer.concat(chunks, size)), complete }
}

/** A pass-through answer: parsed JSON when it is whole, is JSON and is not too long; otherwise text cut at MAX_RAW_BODY. Scrubbed either way. */
function rawBody(read: { text: string; complete: boolean }, scrub: (s: string) => string, password: string): unknown {
  if (read.complete && read.text.length <= MAX_RAW_BODY) {
    try {
      return scrubValue(JSON.parse(read.text), scrub)
    } catch {
      // Not JSON: returned as text below.
    }
  }
  // The text may be JSON that was too long to parse, in which JSON has escaped the password's quotes and backslashes.
  const escaped = JSON.stringify(password).slice(1, -1)
  const text = escaped === password ? read.text : read.text.split(escaped).join('[redacted]')
  // Scrubbed before it is cut, so a cut cannot leave the start of the password at the end of the text.
  return scrub(text).slice(0, MAX_RAW_BODY)
}

export function createBlueBubblesBackend(opts: BlueBubblesOptions): Backend {
  const fetchImpl = opts.fetchImpl ?? fetch
  const timeoutMs = opts.timeoutMs ?? 15_000
  // Every error string leaves through `safe`: the queue stores them, and the password must never reach the database.
  const scrub = scrubber(opts.password)
  const safe = (s: string) => clip(scrub(s))
  const base = opts.url.replace(/\/+$/, '')

  function request(method: 'GET' | 'POST' | 'DELETE', path: string, query: Record<string, string> = {}, body?: unknown): Promise<Response> {
    const params = new URLSearchParams({ ...query, password: opts.password })
    return fetchImpl(`${base}/api/v1${path}?${params}`, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  }

  /** For calls that throw BackendUnavailable on any failure. */
  async function call(method: 'GET' | 'POST' | 'DELETE', path: string, query?: Record<string, string>, body?: unknown): Promise<{ res: Response; env: Envelope | null }> {
    let res: Response
    try {
      res = await request(method, path, query, body)
    } catch (e) {
      throw new BackendUnavailable(safe(`BlueBubbles unreachable (${describeNetworkError(e)})`))
    }
    return { res, env: await readEnvelope(res) }
  }

  const unavailable = (res: Response, env: Envelope | null) =>
    new BackendUnavailable(safe(`BlueBubbles answered HTTP ${res.status}${serverMessage(env) ? `: ${serverMessage(env)}` : ''}`))

  /** A chat action that returns nothing: any non-2xx is BackendUnavailable. */
  async function chatAction(method: 'POST' | 'DELETE', chat: Recipient, suffix: 'typing' | 'read'): Promise<void> {
    const { res, env } = await call(method, `/chat/${encodeURIComponent(chatGuidFor(chat))}/${suffix}`)
    if (!res.ok) throw unavailable(res, env)
  }

  return {
    async info(): Promise<BackendInfo> {
      const { res, env } = await call('GET', '/server/info')
      if (!res.ok) throw new BackendUnavailable(safe(`BlueBubbles answered HTTP ${res.status}${serverMessage(env) ? `: ${serverMessage(env)}` : ''}`))
      const d = env?.data as Record<string, unknown> | undefined
      if (!d || typeof d.server_version !== 'string' || typeof d.private_api !== 'boolean' || typeof d.helper_connected !== 'boolean') {
        throw new BackendUnavailable(safe('BlueBubbles answered something that is not server info'))
      }
      return {
        version: d.server_version,
        privateApi: d.private_api,
        helperConnected: d.helper_connected,
        identity: typeof d.detected_imessage === 'string' ? d.detected_imessage : null,
      }
    },

    async sendText({ to, text, tempId }): Promise<SendOutcome> {
      let res: Response
      try {
        res = await request('POST', '/message/text', {}, { chatGuid: chatGuidFor(to), tempGuid: tempId, message: text, method: 'private-api' })
      } catch (e) {
        const error = safe(describeNetworkError(e))
        if (isTimeout(e)) return { kind: 'ambiguous', error }
        const code = errorCode(e)
        return code && NEVER_SENT.has(code) ? { kind: 'retryable', error } : { kind: 'ambiguous', error }
      }
      const env = await readEnvelope(res)
      const status = res.status
      if (status >= 200 && status < 300) {
        const data = env?.data as { guid?: unknown; error?: unknown } | undefined
        // BlueBubbles took the request and Messages failed it: not sent. The code only; the message text stays out.
        if (typeof data?.error === 'number' && data.error !== 0) return { kind: 'retryable', error: `backend error ${data.error}` }
        const guid = data?.guid
        if (typeof guid === 'string' && guid) return { kind: 'accepted', guid }
        return { kind: 'ambiguous', error: safe(`HTTP ${status} without a message guid`) }
      }
      const reason = serverMessage(env)
      const error = safe(`HTTP ${status}${reason ? `: ${reason}` : ''}`)
      if (status === 401 || status === 403) return { kind: 'retryable', error: 'backend_auth' }
      // BlueBubbles can answer 5xx while the send is still under way, so the queue must look before it retries.
      if (status >= 500) return { kind: 'ambiguous', error }
      if (status === 408 || status === 429) return { kind: 'retryable', error }
      return { kind: 'final', error }
    },

    async getMessage(guid): Promise<BackendMessage | null> {
      const { res, env } = await call('GET', `/message/${encodeURIComponent(guid)}`, { with: 'chats' })
      if (res.status === 404) return null
      if (!res.ok) throw new BackendUnavailable(safe(`BlueBubbles answered HTTP ${res.status}${serverMessage(env) ? `: ${serverMessage(env)}` : ''}`))
      if (!env || env.data === null || typeof env.data !== 'object' || Array.isArray(env.data)) throw new BackendUnavailable(safe('BlueBubbles answered something that is not a message'))
      return parseBackendMessage(env.data)
    },

    async messagesSince(since, limit): Promise<BackendMessage[]> {
      const { res, env } = await call('POST', '/message/query', {}, { with: ['chat', 'handle'], after: since.getTime(), sort: 'ASC', limit })
      if (!res.ok) throw new BackendUnavailable(safe(`BlueBubbles answered HTTP ${res.status}${serverMessage(env) ? `: ${serverMessage(env)}` : ''}`))
      if (!env || !Array.isArray(env.data)) throw new BackendUnavailable(safe('BlueBubbles answered something that is not a message list'))
      return env.data.map(parseBackendMessage).filter((m): m is BackendMessage => m !== null)
    },

    async chatMessages(chat, { limit, before }): Promise<BackendMessage[]> {
      const query: Record<string, string> = { limit: String(limit + 1), sort: 'DESC' }
      if (before) query.before = String(before.getTime())
      const { res, env } = await call('GET', `/chat/${encodeURIComponent(chatGuidFor(chat))}/message`, query)
      if (res.status === 404) return []
      if (!res.ok) throw unavailable(res, env)
      if (!env || !Array.isArray(env.data)) throw new BackendUnavailable(safe('BlueBubbles answered something that is not a message list'))
      // `before` is inclusive on the server; the contract is strictly before.
      return env.data
        .map(parseBackendMessage)
        .filter((m): m is BackendMessage => m !== null && (!before || m.createdAt.getTime() < before.getTime()))
        .slice(0, limit)
    },

    async sendTapback({ chat, targetGuid, tapback, remove }) {
      const { res, env } = await call('POST', '/message/react', {}, {
        chatGuid: chatGuidFor(chat),
        selectedMessageGuid: targetGuid,
        reaction: remove ? `-${tapback}` : tapback,
        partIndex: 0,
      })
      if (res.status >= 200 && res.status < 300) {
        const data = env?.data as { error?: unknown } | null | undefined
        // BlueBubbles took the request and Messages failed it. The code only.
        if (typeof data?.error === 'number' && data.error !== 0) return { ok: false, error: `backend error ${data.error}` }
        return { ok: true }
      }
      if (res.status === 401 || res.status === 403 || res.status >= 500) throw unavailable(res, env)
      const reason = serverMessage(env)
      return { ok: false, error: safe(`HTTP ${res.status}${reason ? `: ${reason}` : ''}`) }
    },

    setTyping(chat, on) {
      return chatAction(on ? 'POST' : 'DELETE', chat, 'typing')
    },

    markRead(chat) {
      return chatAction('POST', chat, 'read')
    },

    async raw({ method, path, query, body }) {
      // The owner's route has validated the path; this is the second check, at the one place a request leaves.
      const target = new URL(`${base}${path}`)
      // The configured address may carry a path prefix; the request must stay under that prefix's /api/v1/.
      const configured = new URL(`${base}/`)
      if (!path.startsWith('/api/v1/') || target.origin !== configured.origin || !target.pathname.startsWith(`${configured.pathname}api/v1/`) || target.search !== '' || target.hash !== '') {
        throw new TypeError('raw: path is not a path under /api/v1/')
      }
      const params = new URLSearchParams()
      for (const [name, value] of Object.entries(query ?? {})) params.append(name, value)
      params.set('password', opts.password)
      let res: Response
      let read: { text: string; complete: boolean }
      try {
        res = await fetchImpl(`${target.origin}${target.pathname}?${params}`, {
          method,
          headers: body === undefined ? undefined : { 'content-type': 'application/json' },
          body: body === undefined || method === 'GET' ? undefined : JSON.stringify(body),
          // A redirect could carry the password to another host.
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        })
        read = await readCapped(res)
      } catch (e) {
        throw new BackendUnavailable(safe(`BlueBubbles unreachable (${describeNetworkError(e)})`))
      }
      return { status: res.status, body: rawBody(read, scrub, opts.password) }
    },

    subscribe(onEvent): () => void {
      return connectFeed({ url: base, password: opts.password, onEvent })
    },

    async findOwnMessage({ to, text, since, exclude }): Promise<string | null> {
      const chat = encodeURIComponent(chatGuidFor(to))
      const { res, env } = await call('GET', `/chat/${chat}/message`, { after: String(since.getTime()), sort: 'DESC', limit: '50' })
      if (res.status === 404) return null
      if (!res.ok) throw new BackendUnavailable(safe(`BlueBubbles answered HTTP ${res.status}${serverMessage(env) ? `: ${serverMessage(env)}` : ''}`))
      if (!env || !Array.isArray(env.data)) throw new BackendUnavailable(safe('BlueBubbles answered something that is not a message list'))
      const skip = new Set(exclude ?? [])
      for (const m of env.data as Array<Record<string, unknown>>) {
        if (
          m?.isFromMe === true &&
          m.text === text &&
          typeof m.guid === 'string' &&
          typeof m.dateCreated === 'number' &&
          m.dateCreated >= since.getTime() &&
          !skip.has(m.guid) &&
          // A non-zero error marks a message that failed inside Messages: it exists, but it was not sent.
          !(typeof m.error === 'number' && m.error !== 0)
        ) {
          return m.guid
        }
      }
      return null
    },
  }
}
