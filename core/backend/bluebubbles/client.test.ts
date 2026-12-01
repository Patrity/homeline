import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { BackendUnavailable } from '../types'
import { person } from '../../testing'
import { chatGuidFor, createBlueBubblesBackend } from './client'

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'))
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

type Scripted = Response | (() => Response)
interface Recorded { url: string; method: string; headers: Headers; body: string }

function stub(script: Scripted[], password = 'secret') {
  const requests: Recorded[] = []
  let i = 0
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : '',
    })
    const next = script[i++]
    if (!next) throw new Error('unexpected request')
    return typeof next === 'function' ? next() : next
  }) as typeof fetch
  const backend = createBlueBubblesBackend({ url: 'http://127.0.0.1:1234', password, fetchImpl })
  return { backend, requests }
}

const netError = (code?: string) => () => {
  throw Object.assign(new TypeError('fetch failed'), code ? { cause: { code } } : {})
}

describe('BlueBubbles backend', () => {
  it('puts the password in the query and nowhere else', async () => {
    const { backend, requests } = stub([json(200, fixture('server-info'))])
    await backend.info()
    expect(new URL(requests[0].url).searchParams.get('password')).toBe('secret')
    expect(JSON.stringify([...requests[0].headers])).not.toContain('secret')
  })
  it('reads server info', async () => {
    const { backend } = stub([json(200, fixture('server-info'))])
    expect(await backend.info()).toEqual({ version: '1.9.12', privateApi: true, helperConnected: true, identity: 'agent@example.com' })
  })
  it('sends through the private API to the direct chat', async () => {
    const { backend, requests } = stub([json(200, fixture('send-text-ok'))])
    const out = await backend.sendText({ to: person, text: 'hello', tempId: 't-1' })
    expect(out).toEqual({ kind: 'accepted', guid: '00000000-0000-4000-8000-000000000001' })
    expect(requests[0].method).toBe('POST')
    expect(JSON.parse(requests[0].body)).toEqual({ chatGuid: 'iMessage;-;+15555550100', tempGuid: 't-1', message: 'hello', method: 'private-api' })
  })
  it('builds chat identifiers for an address and for a group exactly as given', () => {
    expect(chatGuidFor(person)).toBe('iMessage;-;+15555550100')
    expect(chatGuidFor({ kind: 'group', chatId: 'chat123456' })).toBe('iMessage;+;chat123456')
  })
  it('encodes the chat identifier in a path', async () => {
    const { backend, requests } = stub([json(200, fixture('chat-messages'))])
    await backend.findOwnMessage({ to: person, text: 'hello', since: new Date(0) })
    expect(requests[0].url).toContain('/api/v1/chat/iMessage%3B-%3B%2B15555550100/message')
  })

  describe('getMessage', () => {
    it('encodes the guid in the path and asks for the chats', async () => {
      const { backend, requests } = stub([json(200, fixture('message-inbound'))])
      const m = await backend.getMessage('a/b c')
      expect(m?.guid).toBe('00000000-0000-4000-8000-000000000021')
      const url = new URL(requests[0].url)
      expect(url.pathname).toBe('/api/v1/message/a%2Fb%20c')
      expect(url.searchParams.get('with')).toBe('chats')
      expect(url.searchParams.get('password')).toBe('secret')
    })
    it('gives null for a message that does not exist', async () => {
      const { backend } = stub([json(404, { status: 404, message: 'Message does not exist' })])
      expect(await backend.getMessage('x')).toBeNull()
    })
    it('throws BackendUnavailable for an answer that is not the envelope', async () => {
      const html = stub([new Response('<html>Bad gateway</html>', { status: 200 })])
      await expect(html.backend.getMessage('x')).rejects.toBeInstanceOf(BackendUnavailable)
      const err = stub([json(500, { status: 500, message: 'boom' })])
      await expect(err.backend.getMessage('x')).rejects.toBeInstanceOf(BackendUnavailable)
    })
  })

  describe('messagesSince', () => {
    it('queries oldest first after the given time and drops unparseable items', async () => {
      const { backend, requests } = stub([json(200, fixture('message-query'))])
      const out = await backend.messagesSince(new Date(1780316000000), 25)
      expect(out.map((m) => m.guid)).toEqual(['00000000-0000-4000-8000-000000000031', '00000000-0000-4000-8000-000000000032'])
      expect(requests[0].method).toBe('POST')
      expect(new URL(requests[0].url).pathname).toBe('/api/v1/message/query')
      expect(JSON.parse(requests[0].body)).toEqual({ with: ['chat', 'handle'], after: 1780316000000, sort: 'ASC', limit: 25 })
    })
    it('throws BackendUnavailable for an answer that is not a list', async () => {
      const { backend } = stub([json(200, { status: 200, data: {} })])
      await expect(backend.messagesSince(new Date(0), 10)).rejects.toBeInstanceOf(BackendUnavailable)
    })
  })

  describe('findOwnMessage', () => {
    const since = new Date(1780315250000)
    it('finds only its own message with the same text since the given time', async () => {
      // The fixture holds the same text from someone else and from me but older; only my new ones qualify.
      const { backend } = stub([json(200, fixture('chat-messages'))])
      expect(await backend.findOwnMessage({ to: person, text: 'hello', since })).toBe('00000000-0000-4000-8000-000000000014')
    })
    it('skips excluded GUIDs and keeps looking', async () => {
      const newer = '00000000-0000-4000-8000-000000000014'
      const older = '00000000-0000-4000-8000-000000000013'
      const one = stub([json(200, fixture('chat-messages'))])
      expect(await one.backend.findOwnMessage({ to: person, text: 'hello', since, exclude: [newer] })).toBe(older)
      const both = stub([json(200, fixture('chat-messages'))])
      expect(await both.backend.findOwnMessage({ to: person, text: 'hello', since, exclude: [newer, older] })).toBeNull()
    })
    it('treats a missing chat as "not found"', async () => {
      const { backend } = stub([json(404, { status: 404, message: 'Chat does not exist' })])
      expect(await backend.findOwnMessage({ to: person, text: 'hi', since: new Date(0) })).toBeNull()
    })
    it('throws BackendUnavailable on a server error', async () => {
      const { backend } = stub([json(500, { status: 500, message: 'boom' })])
      await expect(backend.findOwnMessage({ to: person, text: 'hi', since: new Date(0) })).rejects.toBeInstanceOf(BackendUnavailable)
    })
    // BlueBubbles keeps a message that failed inside Messages, with a non-zero `error`. It was never delivered.
    const own = (guid: string, error?: number | null) => ({ guid, text: 'hello', isFromMe: true, dateCreated: since.getTime() + 1000, ...(error === undefined ? {} : { error }) })
    const list = (...data: unknown[]) => json(200, { status: 200, message: 'Success', data })
    it('does not take a message that failed inside Messages for a sent one', async () => {
      const { backend } = stub([list(own('errored', 22))])
      expect(await backend.findOwnMessage({ to: person, text: 'hello', since })).toBeNull()
    })
    it('skips a failed message and returns the clean one after it', async () => {
      const { backend } = stub([list(own('errored', 22), own('clean', 0))])
      expect(await backend.findOwnMessage({ to: person, text: 'hello', since })).toBe('clean')
    })
    it('counts a missing or null error as no error', async () => {
      const missing = stub([list(own('missing'))])
      expect(await missing.backend.findOwnMessage({ to: person, text: 'hello', since })).toBe('missing')
      const nil = stub([list(own('nil', null))])
      expect(await nil.backend.findOwnMessage({ to: person, text: 'hello', since })).toBe('nil')
    })
  })

  it.each([
    ['500', () => json(500, { status: 500, message: 'boom' }), 'ambiguous'],
    ['503', () => json(503, {}), 'ambiguous'],
    ['200 with a Messages error code', () => json(200, { status: 200, data: { guid: 'g', error: 22 } }), 'retryable'],
    ['408', () => json(408, {}), 'retryable'],
    ['429', () => json(429, {}), 'retryable'],
    ['401', () => json(401, { status: 401, message: 'Unauthorized' }), 'retryable'],
    ['403', () => json(403, { status: 403, message: 'Forbidden' }), 'retryable'],
    ['400', () => json(400, fixture('send-text-400')), 'final'],
    ['404', () => json(404, { status: 404, message: 'nope' }), 'final'],
    // A proxy error page with a 200 may or may not have reached BlueBubbles, so the queue must look first.
    ['an HTML page', () => new Response('<html>Bad gateway</html>', { status: 200, headers: { 'content-type': 'text/html' } }), 'ambiguous'],
    ['an empty 200', () => new Response('', { status: 200 }), 'ambiguous'],
    ['200 without a guid', () => json(200, { status: 200, data: {} }), 'ambiguous'],
    ['a timeout', () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) }, 'ambiguous'],
    ['an abort', () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }) }, 'ambiguous'],
    ['connection refused', netError('ECONNREFUSED'), 'retryable'],
    ['a DNS failure', netError('ENOTFOUND'), 'retryable'],
    ['no route to host', netError('EHOSTUNREACH'), 'retryable'],
    // The write may have completed before the connection dropped, so these must be looked up before any retry.
    ['a reset mid-flight', netError('ECONNRESET'), 'ambiguous'],
    ['an aborted connection', netError('ECONNABORTED'), 'ambiguous'],
    ['a broken pipe', netError('EPIPE'), 'ambiguous'],
    ['a closed socket', netError('UND_ERR_SOCKET'), 'ambiguous'],
    ['an unknown code', netError('EWHATEVER'), 'ambiguous'],
    ['no code at all', netError(), 'ambiguous'],
  ] as const)('classifies %s', async (_name, respond, kind) => {
    const { backend } = stub([respond])
    expect((await backend.sendText({ to: person, text: 'hi', tempId: 't' })).kind).toBe(kind)
  })

  it('reports a Messages failure by its code only', async () => {
    const { backend } = stub([json(200, { status: 200, data: { guid: 'g', text: 'private words', error: 22 } })])
    const out = await backend.sendText({ to: person, text: 'private words', tempId: 't' })
    expect(out).toEqual({ kind: 'retryable', error: 'backend error 22' })
  })
  it('accepts a 200 whose error is 0', async () => {
    const { backend } = stub([json(200, { status: 200, data: { guid: 'g', error: 0 } })])
    expect(await backend.sendText({ to: person, text: 'hi', tempId: 't' })).toEqual({ kind: 'accepted', guid: 'g' })
  })

  it('reports a wrong password as backend_auth and a bad request with the server message', async () => {
    const auth = stub([json(401, { status: 401, message: 'Unauthorized' })])
    expect(await auth.backend.sendText({ to: person, text: 'hi', tempId: 't' })).toEqual({ kind: 'retryable', error: 'backend_auth' })
    const bad = stub([json(400, fixture('send-text-400'))])
    expect(await bad.backend.sendText({ to: person, text: 'hi', tempId: 't' })).toEqual({ kind: 'final', error: 'HTTP 400: message is required' })
  })

  describe('scrubbing the password from errors', () => {
    // The queue persists these strings, and the password must never reach the database.
    const pw = 'p@ss word/1'
    const leaky = (status: number) =>
      json(status, {
        status,
        message: `bad ${pw} / ${encodeURIComponent(pw)} / http://127.0.0.1:1234/api/v1/x?password=${pw}&a=1`,
      })
    const clean = (s: string) => {
      expect(s).not.toContain(pw)
      expect(s).not.toContain(encodeURIComponent(pw))
      expect(s).not.toMatch(/password=(?!\[redacted\])/)
      expect(s).toContain('[redacted]')
    }
    it.each([400, 500])('scrubs a %i from a send', async (status) => {
      const { backend } = stub([leaky(status)], pw)
      const out = await backend.sendText({ to: person, text: 'hi', tempId: 't' })
      if (out.kind === 'accepted') throw new Error('unexpected')
      clean(out.error)
    })
    it('scrubs info and findOwnMessage failures', async () => {
      const a = stub([leaky(500)], pw)
      await expect(a.backend.info()).rejects.toSatisfy((e: Error) => (clean(e.message), true))
      const b = stub([leaky(500)], pw)
      await expect(b.backend.findOwnMessage({ to: person, text: 'hi', since: new Date(0) })).rejects.toSatisfy((e: Error) => (clean(e.message), true))
    })
    it('keeps message text and URLs out of a network failure error', async () => {
      const net = stub([() => { throw new TypeError(`fetch failed: http://127.0.0.1:1234/x?password=${pw} private words`) }], pw)
      const out = await net.backend.sendText({ to: person, text: 'private words', tempId: 't' })
      if (out.kind === 'accepted') throw new Error('unexpected')
      expect(out.error).not.toContain('private words')
      expect(out.error).not.toContain('http')
      expect(out.error).not.toContain(pw)
    })
  })

  it('info throws BackendUnavailable on nonsense, and never leaks the password', async () => {
    const { backend } = stub([() => new Response('<html>', { status: 200 })])
    await expect(backend.info()).rejects.toBeInstanceOf(BackendUnavailable)
    const { backend: b2 } = stub([() => { throw new TypeError('fetch failed: http://127.0.0.1:1234/api/v1/server/info?password=secret') }])
    await expect(b2.info()).rejects.toSatisfy((e: Error) => e instanceof BackendUnavailable && !String(e).includes('secret') && !String((e as { cause?: unknown }).cause ?? '').includes('secret'))
  })

  describe('chatMessages', () => {
    const group = { kind: 'group', chatId: 'chat123456' } as const

    it('asks for limit + 1, newest first, with before in milliseconds, and encodes the chat', async () => {
      const { backend, requests } = stub([json(200, fixture('chat-thread'))])
      await backend.chatMessages(person, { limit: 2, before: new Date(1780317300000) })
      const url = new URL(requests[0].url)
      expect(requests[0].method).toBe('GET')
      expect(url.pathname).toBe('/api/v1/chat/iMessage%3B-%3B%2B15555550100/message')
      expect(url.searchParams.get('limit')).toBe('3')
      expect(url.searchParams.get('sort')).toBe('DESC')
      expect(url.searchParams.get('before')).toBe('1780317300000')
    })
    it('omits before when none is given and parses the rows', async () => {
      const { backend, requests } = stub([json(200, fixture('chat-thread'))])
      const out = await backend.chatMessages(person, { limit: 10 })
      expect(new URL(requests[0].url).searchParams.has('before')).toBe(false)
      expect(out.map((m) => [m.text, m.isFromMe, m.sender, m.chat])).toEqual([
        ['see you then', false, '+15555550100', person],
        ['sounds good', true, null, person],
        ['are you free tomorrow', false, '+15555550100', person],
      ])
    })
    it('drops the row whose date equals before (the server treats before as inclusive)', async () => {
      const { backend } = stub([json(200, fixture('chat-thread'))])
      const out = await backend.chatMessages(person, { limit: 10, before: new Date(1780317300000) })
      expect(out.map((m) => m.text)).toEqual(['sounds good', 'are you free tomorrow'])
    })
    it('returns at most limit rows', async () => {
      const { backend } = stub([json(200, fixture('chat-thread'))])
      expect((await backend.chatMessages(person, { limit: 2 })).map((m) => m.text)).toEqual(['see you then', 'sounds good'])
    })
    it('drops rows it cannot parse', async () => {
      const { backend } = stub([json(200, { status: 200, data: [{ text: 'no guid' }, ...fixture('chat-thread').data.slice(0, 1)] })])
      expect((await backend.chatMessages(person, { limit: 10 })).map((m) => m.text)).toEqual(['see you then'])
    })
    it('gives [] for a chat the server does not know', async () => {
      const { backend } = stub([json(404, { status: 404, message: 'Chat does not exist' })])
      expect(await backend.chatMessages(person, { limit: 5 })).toEqual([])
    })
    it('percent-encodes a group chat identifier', async () => {
      const { backend, requests } = stub([json(200, { status: 200, data: [] })])
      await backend.chatMessages(group, { limit: 5 })
      expect(new URL(requests[0].url).pathname).toBe('/api/v1/chat/iMessage%3B%2B%3Bchat123456/message')
    })
    it('throws BackendUnavailable on 500, on a body that is not a list, and on a network failure, never leaking the password', async () => {
      const pw = 'p@ss word/1'
      const leak = `oops ${pw} ${encodeURIComponent(pw)}`
      const cases: Scripted[] = [
        json(500, { status: 500, message: leak }),
        json(200, { status: 200, data: { not: 'a list' } }),
        new Response('<html>Bad gateway</html>', { status: 200 }),
        () => { throw Object.assign(new TypeError(`fetch failed for password=${pw}`), { cause: { code: 'ECONNREFUSED' } }) },
      ]
      for (const c of cases) {
        const { backend } = stub([c], pw)
        const err = await backend.chatMessages(person, { limit: 5 }).then(() => null, (e: unknown) => e)
        expect(err).toBeInstanceOf(BackendUnavailable)
        expect((err as Error).message).not.toContain(pw)
        expect((err as Error).message).not.toContain(encodeURIComponent(pw))
      }
    })
  })

  describe('sendTapback', () => {
    const input = { chat: person, targetGuid: '00000000-0000-4000-8000-000000000031', tapback: 'like', remove: false } as const

    it('posts the exact body for an add and for a remove', async () => {
      const { backend, requests } = stub([json(200, fixture('react-ok')), json(200, fixture('react-ok'))])
      expect(await backend.sendTapback(input)).toEqual({ ok: true })
      expect(await backend.sendTapback({ ...input, remove: true })).toEqual({ ok: true })
      expect(requests[0].method).toBe('POST')
      expect(new URL(requests[0].url).pathname).toBe('/api/v1/message/react')
      expect(JSON.parse(requests[0].body)).toEqual({ chatGuid: 'iMessage;-;+15555550100', selectedMessageGuid: input.targetGuid, reaction: 'like', partIndex: 0 })
      expect(JSON.parse(requests[1].body)).toEqual({ chatGuid: 'iMessage;-;+15555550100', selectedMessageGuid: input.targetGuid, reaction: '-like', partIndex: 0 })
    })
    it('maps a 2xx that carries an error code to a refusal, by code only', async () => {
      const { backend } = stub([json(200, { status: 200, data: { error: 4, text: 'private words' } })])
      expect(await backend.sendTapback(input)).toEqual({ ok: false, error: 'backend error 4' })
    })
    it('accepts a 2xx whose error is 0', async () => {
      const { backend } = stub([json(200, { status: 200, data: { error: 0 } })])
      expect(await backend.sendTapback(input)).toEqual({ ok: true })
    })
    it('maps a 400 to a refusal carrying the server message', async () => {
      const { backend } = stub([json(400, fixture('react-400'))])
      expect(await backend.sendTapback(input)).toEqual({ ok: false, error: 'HTTP 400: selectedMessageGuid is invalid' })
    })
    it.each([
      ['a 500', () => json(500, { status: 500, message: 'boom' })],
      ['a 401', () => json(401, { status: 401, message: 'Unauthorized' })],
      ['a 403', () => json(403, { status: 403, message: 'Forbidden' })],
      ['a timeout', () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) }],
      ['a refused connection', netError('ECONNREFUSED')],
    ] as const)('throws BackendUnavailable on %s', async (_name, respond) => {
      const { backend } = stub([respond])
      await expect(backend.sendTapback(input)).rejects.toBeInstanceOf(BackendUnavailable)
    })
    it('scrubs the password from a refusal', async () => {
      const pw = 'p@ss word/1'
      const { backend } = stub([json(400, { status: 400, message: `bad ${pw}` })], pw)
      const out = await backend.sendTapback(input)
      expect(JSON.stringify(out)).not.toContain(pw)
    })
  })

  describe('setTyping and markRead', () => {
    const group = { kind: 'group', chatId: 'chat123456' } as const

    it('setTyping(true) is a POST and setTyping(false) a DELETE to the same encoded path', async () => {
      const { backend, requests } = stub([json(200, { status: 200 }), json(200, { status: 200 })])
      await backend.setTyping(group, true)
      await backend.setTyping(group, false)
      expect(requests.map((r) => r.method)).toEqual(['POST', 'DELETE'])
      for (const r of requests) expect(new URL(r.url).pathname).toBe('/api/v1/chat/iMessage%3B%2B%3Bchat123456/typing')
    })
    it('markRead is a POST to the read path', async () => {
      const { backend, requests } = stub([json(200, { status: 200 })])
      await backend.markRead(person)
      expect(requests[0].method).toBe('POST')
      expect(new URL(requests[0].url).pathname).toBe('/api/v1/chat/iMessage%3B-%3B%2B15555550100/read')
      expect(new URL(requests[0].url).searchParams.get('password')).toBe('secret')
    })
    it.each([
      ['setTyping(true)', (b: ReturnType<typeof stub>['backend']) => b.setTyping(person, true)],
      ['setTyping(false)', (b: ReturnType<typeof stub>['backend']) => b.setTyping(person, false)],
      ['markRead', (b: ReturnType<typeof stub>['backend']) => b.markRead(person)],
    ] as const)('%s throws BackendUnavailable on 400, on 500 and on a network failure', async (_name, run) => {
      for (const c of [json(400, { status: 400, message: 'bad' }), json(500, { status: 500, message: 'boom' }), netError('ECONNREFUSED')] as Scripted[]) {
        const { backend } = stub([c])
        await expect(run(backend)).rejects.toBeInstanceOf(BackendUnavailable)
      }
    })
  })
  describe('raw', () => {
    it('sends the request to the configured address with the password added, and returns the status and parsed body', async () => {
      const { backend, requests } = stub([json(200, { status: 200, data: { ok: true } })], 'pw-secret')
      const out = await backend.raw({ method: 'POST', path: '/api/v1/chat/query', query: { limit: '5' }, body: { with: ['a'] } })
      expect(out).toEqual({ status: 200, body: { status: 200, data: { ok: true } } })
      const url = new URL(requests[0].url)
      expect(url.origin).toBe('http://127.0.0.1:1234')
      expect(url.pathname).toBe('/api/v1/chat/query')
      expect(url.searchParams.get('limit')).toBe('5')
      expect(url.searchParams.get('password')).toBe('pw-secret')
      expect(requests[0].method).toBe('POST')
      expect(JSON.parse(requests[0].body)).toEqual({ with: ['a'] })
    })
    it('never follows a redirect', async () => {
      const seen: (RequestRedirect | undefined)[] = []
      const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(init?.redirect)
        return new Response('', { status: 302, headers: { location: 'http://192.0.2.10/steal' } })
      }) as typeof fetch
      const backend = createBlueBubblesBackend({ url: 'http://127.0.0.1:1234', password: 'pw-secret', fetchImpl })
      expect(await backend.raw({ method: 'GET', path: '/api/v1/x' })).toEqual({ status: 302, body: '' })
      expect(seen).toEqual(['manual'])
    })
    it('removes the password from a returned body, in values, keys and nested values', async () => {
      const { backend } = stub([json(200, { data: { url: 'http://h/?password=pw-secret&a=1', list: ['x pw-secret y', 3, null], 'pw-secret': true } })], 'pw-secret')
      const out = await backend.raw({ method: 'GET', path: '/api/v1/server/info' })
      expect(JSON.stringify(out)).not.toContain('pw-secret')
      expect(out.body).toEqual({ data: { url: 'http://h/?password=[redacted]&a=1', list: ['x [redacted] y', 3, null], '[redacted]': true } })
    })
    it('returns a non-JSON answer as text, scrubbed and cut at 262144 characters', async () => {
      const { backend } = stub([new Response('plain pw-secret text', { status: 200 })], 'pw-secret')
      expect(await backend.raw({ method: 'GET', path: '/api/v1/x' })).toEqual({ status: 200, body: 'plain [redacted] text' })
      const long = stub([new Response('a'.repeat(300_000), { status: 200 })])
      const out = await long.backend.raw({ method: 'GET', path: '/api/v1/x' })
      expect((out.body as string).length).toBe(262_144)
    })
    // A large answer (a file download, say) must not be read into memory whole: reading stops just past the limit.
    it('stops reading an answer far larger than the limit, and returns its start as text', async () => {
      let pulled = 0
      let cancelled = false
      const chunk = new TextEncoder().encode('a'.repeat(65_536))
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled++
          if (pulled > 10_000) controller.close()
          else controller.enqueue(chunk)
        },
        cancel() { cancelled = true },
      })
      const { backend } = stub([new Response(body, { status: 200 })])
      const out = await backend.raw({ method: 'GET', path: '/api/v1/x' })
      expect(out.status).toBe(200)
      expect((out.body as string).length).toBe(262_144)
      expect(cancelled).toBe(true)
      // 10 000 chunks were on offer (about 650 MB); only a few past the limit were taken.
      expect(pulled).toBeLessThan(40)
    })
    it('scrubs the password from an oversized JSON answer where JSON has escaped it', async () => {
      const password = 'pw"with\\slash'
      const text = JSON.stringify({ settings: { password }, filler: 'a'.repeat(300_000) })
      const { backend } = stub([new Response(text, { status: 200 })], password)
      const out = await backend.raw({ method: 'GET', path: '/api/v1/x' })
      expect(typeof out.body).toBe('string')
      expect(out.body as string).not.toContain(JSON.stringify(password).slice(1, -1))
      expect(out.body as string).not.toContain(password)
    })
    it('works when the configured address carries a path prefix', async () => {
      const requests: string[] = []
      const fetchImpl = (async (input: RequestInfo | URL) => {
        requests.push(String(input))
        return json(200, { ok: true })
      }) as typeof fetch
      const prefixed = createBlueBubblesBackend({ url: 'http://127.0.0.1:1234/bb/', password: 'secret', fetchImpl })
      expect(await prefixed.raw({ method: 'GET', path: '/api/v1/server/info' })).toEqual({ status: 200, body: { ok: true } })
      expect(new URL(requests[0]!).pathname).toBe('/bb/api/v1/server/info')
    })
    it('returns an error status with its body instead of throwing', async () => {
      const { backend } = stub([json(500, { message: 'broken' })])
      expect(await backend.raw({ method: 'GET', path: '/api/v1/x' })).toEqual({ status: 500, body: { message: 'broken' } })
    })
    it('throws BackendUnavailable without the password when the server cannot be reached', async () => {
      const { backend } = stub([netError('ECONNREFUSED')], 'pw-secret')
      const error = await backend.raw({ method: 'GET', path: '/api/v1/x' }).catch(e => e)
      expect(error).toBeInstanceOf(BackendUnavailable)
      expect(String(error.message)).not.toContain('pw-secret')
    })
    it('throws without the password when the transport error quotes the URL', async () => {
      const fetchImpl = (async () => { throw new Error('connect failed for http://127.0.0.1:1234/api/v1/x?password=pw-secret') }) as typeof fetch
      const backend = createBlueBubblesBackend({ url: 'http://127.0.0.1:1234', password: 'pw-secret', fetchImpl })
      const error = await backend.raw({ method: 'GET', path: '/api/v1/x' }).catch(e => e)
      expect(error).toBeInstanceOf(BackendUnavailable)
      expect(JSON.stringify([error.message, error.cause])).not.toContain('pw-secret')
    })
    it('refuses a path that would leave /api/v1/ or the configured host, without sending anything', async () => {
      const { backend, requests } = stub([])
      for (const path of ['/api/v1/../x', '/api/v1/%2e%2e/x', '//example.com/api/v1/x', 'http://example.com/api/v1/x', '/api/v2/x', '/api/v1/x?y=1']) {
        await expect(backend.raw({ method: 'GET', path })).rejects.toThrow()
      }
      expect(requests).toEqual([])
    })
  })
})
