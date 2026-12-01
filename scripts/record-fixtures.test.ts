/* eslint-disable @typescript-eslint/no-explicit-any -- tests mutate arbitrary synthetic response bodies */
import { describe, expect, it } from 'vitest'
import { recordFixtures } from './record-fixtures'

const PASSWORD = 'SECRETVALUE'
const RECIPIENT = '+15555550123'
const MARKERS = ['15551234567', '15555550123', 'realdomain', 'SECRETVALUE', 'Real Person', 'real.person']

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

function infoBody(version = '1.9.12', helper = true) {
  return {
    status: 200,
    message: 'Success',
    data: {
      server_version: version,
      private_api: true,
      helper_connected: helper,
      detected_imessage: 'real.person@realdomain.test',
      local_ipv4s: ['198.51.100.5'],
      server_address: 'https://host.realdomain.test',
    },
  }
}

const message = {
  guid: 'AAAAAAAA-1111-2222-3333-444444444444',
  text: 'Real Person Name wrote REALNUMBER15551234567',
  isFromMe: true,
  dateCreated: 1780315500000,
  handle: { address: '+15555550123', country: 'us' },
  chats: [{ guid: 'iMessage;-;+15555550123', displayName: 'Real Person Name' }],
}

/** Answers each BlueBubbles request with synthetic data full of marker strings. */
function server(opts: { version?: string; helper?: boolean; failAt?: string; mutate?: (path: string, body: any) => any } = {}) {
  const requests: string[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input))
    requests.push(`${init?.method ?? 'GET'} ${url.pathname}`)
    if (opts.failAt === url.pathname) throw Object.assign(new TypeError(`fetch failed for ${url}`), { cause: { code: 'ECONNREFUSED' } })
    const reply = (status: number, body: unknown) => json(status, opts.mutate ? opts.mutate(url.pathname, body) : body)
    if (url.pathname.endsWith('/server/info')) return reply(200, infoBody(opts.version, opts.helper))
    if (url.pathname.endsWith('/message/text')) {
      const body = JSON.parse(String(init?.body))
      if (body.chatGuid === '') {
        return reply(400, { status: 400, message: 'Bad request', error: { type: 'Validation Error', message: 'chatGuid is required' } })
      }
      return reply(200, { status: 200, message: 'Message sent!', data: message })
    }
    if (url.pathname.endsWith('/message')) {
      return reply(200, { status: 200, message: 'Success', data: [
        message,
        { ...message, guid: 'BBBBBBBB-1111-2222-3333-444444444444', dateCreated: message.dateCreated - 11_817_000, error: 22 },
        { ...message, guid: 'CCCCCCCC-1111-2222-3333-444444444444', dateCreated: message.dateCreated - 86_400_123, error: 0 },
      ] })
    }
    return json(404, {})
  }) as typeof fetch
  return { fetchImpl, requests }
}

function run(env: Record<string, string | undefined>, s = server(), failWriteNumber = 0) {
  const files = new Map<string, string>()
  const lines: string[] = []
  let writes = 0
  const done = recordFixtures({
    env,
    fetchImpl: s.fetchImpl,
    writeFile: (name, contents) => {
      if (++writes === failWriteNumber) throw new Error('disk full')
      files.set(name, contents)
    },
    removeFile: name => void files.delete(name),
    out: line => lines.push(line),
  })
  return { done, files, lines, requests: s.requests }
}

const goodEnv = { BLUEBUBBLES_PASSWORD: PASSWORD, HOMELINE_TEST_RECIPIENT: RECIPIENT }

describe('recordFixtures', () => {
  it('refuses before any request when the password is missing', async () => {
    const r = run({ HOMELINE_TEST_RECIPIENT: RECIPIENT })
    expect(await r.done).toBe(1)
    expect(r.requests).toEqual([])
    expect(r.files.size).toBe(0)
  })

  it('refuses before any request when the recipient is missing or unusable', async () => {
    for (const recipient of [undefined, 'not a number']) {
      const r = run({ BLUEBUBBLES_PASSWORD: PASSWORD, HOMELINE_TEST_RECIPIENT: recipient })
      expect(await r.done).toBe(1)
      expect(r.requests).toEqual([])
    }
  })

  it('refuses a server older than 1.9.12 without sending anything or writing anything', async () => {
    const r = run(goodEnv, server({ version: '1.9.9' }))
    expect(await r.done).toBe(1)
    expect(r.requests).toEqual(['GET /api/v1/server/info'])
    expect(r.files.size).toBe(0)
  })

  it('refuses when the helper is not connected, without sending', async () => {
    const r = run(goodEnv, server({ helper: false }))
    expect(await r.done).toBe(1)
    expect(r.requests).toEqual(['GET /api/v1/server/info'])
  })

  it('writes nothing when a later request fails, and does not echo the error text or address', async () => {
    const r = run({ ...goodEnv, BLUEBUBBLES_URL: 'http://bb.realdomain.test:1234' }, server({ failAt: '/api/v1/chat/iMessage%3B-%3B%2B15555550123/message' }))
    expect(await r.done).toBe(1)
    expect(r.files.size).toBe(0)
    const output = r.lines.join('\n')
    expect(output).toContain('ECONNREFUSED')
    for (const bad of [...MARKERS, 'bb.', '1234']) expect(output).not.toContain(bad)
  })

  it('sends exactly the fixture text and makes the four requests', async () => {
    const sentBodies: string[] = []
    const s = server()
    const inner = s.fetchImpl
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.body) sentBodies.push(String(init.body))
      return inner(input, init)
    }) as typeof fetch
    const r = run(goodEnv, { ...s, fetchImpl })
    expect(await r.done).toBe(0)
    expect(s.requests).toHaveLength(4)
    expect(JSON.parse(sentBodies[0]!)).toMatchObject({ chatGuid: 'iMessage;-;+15555550123', message: '[homeline test] fixture', method: 'private-api' })
    expect(JSON.parse(sentBodies[1]!)).toMatchObject({ chatGuid: '' })
  })

  it('writes the four fixture files with no marker in them or in the output', async () => {
    const r = run(goodEnv)
    expect(await r.done).toBe(0)
    expect([...r.files.keys()].sort()).toEqual(['chat-messages.json', 'send-text-400.json', 'send-text-ok.json', 'server-info.json'])
    for (const [name, contents] of r.files) {
      for (const bad of MARKERS) expect(contents, `${name} holds ${bad}`).not.toContain(bad)
      JSON.parse(contents)
    }
    const output = r.lines.join('\n')
    for (const bad of MARKERS) expect(output).not.toContain(bad)
  })

  it('keeps the envelope status and message and the fields the client reads', async () => {
    const r = run(goodEnv)
    await r.done
    const info = JSON.parse(r.files.get('server-info.json')!)
    expect(info).toMatchObject({ status: 200, message: 'Success', data: { server_version: '1.9.12', private_api: true, helper_connected: true, detected_imessage: 'agent@example.com' } })
    const bad = JSON.parse(r.files.get('send-text-400.json')!)
    expect(bad.error.message).toBe('chatGuid is required')
    const sent = JSON.parse(r.files.get('send-text-ok.json')!)
    expect(sent.message).toBe('Message sent!')
    expect(sent.data.guid).toBe('00000000-0000-4000-8000-000000000001')
  })

  it('writes only the allowlisted fields and names the dropped ones', async () => {
    const r = run(goodEnv)
    await r.done
    const info = JSON.parse(r.files.get('server-info.json')!)
    expect(Object.keys(info.data).sort()).toEqual(['_otherFields', 'detected_imessage', 'helper_connected', 'private_api', 'server_version'])
    expect(info.data._otherFields).toEqual(['local_ipv4s', 'server_address'])
    const sent = JSON.parse(r.files.get('send-text-ok.json')!)
    expect(Object.keys(sent.data).sort()).toEqual(['_otherFields', 'dateCreated', 'guid', 'isFromMe', 'text'])
    expect(sent.data._otherFields).toEqual(['chats', 'handle'])
    const list = JSON.parse(r.files.get('chat-messages.json')!)
    expect(list.data).toHaveLength(3)
    expect(list.data[0]._otherFields).toEqual(['chats', 'handle'])
    // The client reads `error` to tell a message that failed inside Messages from a sent one.
    expect(list.data.map((m: any) => m.error)).toEqual([undefined, 22, 0])
  })

  // The real gaps between messages say when someone was writing.
  it('writes dates one minute apart, newest first at the fixed instant, whatever the real gaps were', async () => {
    const r = run(goodEnv)
    await r.done
    const list = JSON.parse(r.files.get('chat-messages.json')!)
    expect(list.data.map((m: any) => m.dateCreated)).toEqual([1767225600000, 1767225600000 - 60_000, 1767225600000 - 120_000])
    expect(JSON.parse(r.files.get('send-text-ok.json')!).data.dateCreated).toBe(1767225600000)
  })

  // The client never reads it, and it describes the machine the recording was made on.
  it('never writes the operating system version, only its name', async () => {
    for (const os_version of ['15.8.0', '15.8 Real Person Name']) {
      const mutate = (p: string, b: any) => (p.endsWith('/server/info') ? { ...b, data: { ...b.data, os_version } } : b)
      const r = run(goodEnv, server({ mutate }))
      expect(await r.done).toBe(0)
      const info = JSON.parse(r.files.get('server-info.json')!)
      expect(info.data.os_version).toBeUndefined()
      expect(info.data._otherFields).toEqual(['local_ipv4s', 'os_version', 'server_address'])
      expect(r.files.get('server-info.json')).not.toContain('15.8')
    }
  })

  it('replaces the detected account and server text that holds an address or a name, and still writes', async () => {
    const mutate = (p: string, b: any) =>
      p.endsWith('/server/info')
        ? { ...b, message: 'connect ECONNREFUSED 198.51.100.7:1234 Real Person Name', data: { ...b.data, detected_imessage: '(555) 555-0123' } }
        : b
    const r = run(goodEnv, server({ mutate }))
    expect(await r.done).toBe(0)
    const info = JSON.parse(r.files.get('server-info.json')!)
    expect(info.data.detected_imessage).toBe('+15555550100')
    expect(info.message).toBe('[text removed]')
  })

  it('reports field names and counts per file', async () => {
    const r = run(goodEnv)
    await r.done
    const line = r.lines.find(l => l.startsWith('server-info.json'))!
    expect(line).toMatch(/\d+ strings scrubbed/)
    expect(line).toContain('data.server_version')
  })

  describe('unexpected shapes and failed writes', () => {
    const cases: Array<[string, string, (path: string, body: any) => any, string]> = [
      ['string data in the success response', 'send-text-ok.json', (p, b) => (p.endsWith('/message/text') && b.status === 200 ? { ...b, data: 'Real Person Name' } : b), 'data'],
      ['string error in the 400 response', 'send-text-400.json', (p, b) => (b.status === 400 ? { ...b, error: 'at /Users/someone/app.js:1:2' } : b), 'error'],
      ['object-valued guid in the success response', 'send-text-ok.json', (p, b) => (p.endsWith('/message/text') && b.status === 200 ? { ...b, data: { ...b.data, guid: { a: 'Real Person Name' } } } : b), 'data.guid'],
      ['free text in the guid of the success response', 'send-text-ok.json', (p, b) => (p.endsWith('/message/text') && b.status === 200 ? { ...b, data: { ...b.data, guid: 'Real Person Name 5555550123' } } : b), 'data.guid'],
      ['an out-of-range status', 'send-text-400.json', (p, b) => (b.status === 400 ? { ...b, status: 15555550123 } : b), 'status'],
      ['string item in the chat messages', 'chat-messages.json', (p, b) => (p.endsWith('/message') ? { ...b, data: [...b.data, 'Real Person Name'] } : b), 'data[]'],
    ]
    for (const [label, file, mutate, field] of cases) {
      it(`writes nothing at all for ${label}, and names the file and field`, async () => {
        const r = run(goodEnv, server({ mutate }))
        expect(await r.done).toBe(1)
        expect(r.files.size).toBe(0)
        const output = r.lines.join('\n')
        expect(output).toContain(file)
        expect(output).toContain(field)
        for (const bad of [...MARKERS, 'someone']) expect(output).not.toContain(bad)
      })
    }

    it('leaves no file behind when the third write throws', async () => {
      const r = run(goodEnv, server(), 3)
      expect(await r.done).toBe(1)
      expect(r.files.size).toBe(0)
      expect(r.lines.join('\n')).not.toContain('disk full')
    })

    it('tells the operator a text may have been sent when the real send fails', async () => {
      const r = run(goodEnv, server({ failAt: '/api/v1/message/text' }))
      expect(await r.done).toBe(1)
      expect(r.lines.join('\n')).toContain('A text may have been sent; check before running again.')
    })

    it('does not say that when the failure was before the send', async () => {
      const r = run(goodEnv, server({ version: '1.9.9' }))
      await r.done
      expect(r.lines.join('\n')).not.toContain('may have been sent')
    })
  })
})
