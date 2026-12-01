import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { fetch, setup, url } from '@nuxt/test-utils/e2e'
import { createCaller } from '../../../core/callers/callers'
import { loadConfig } from '../../../core/config'
import { openDb, type Db } from '../../../core/db/client'
import { createCore } from '../../../core/index'
import { person } from '../../../core/testing'

// The data directory does not exist yet: the server must create it and migrate the empty database itself.
const parent = mkdtempSync(join(tmpdir(), 'homeline-routes-'))
const dataDir = join(parent, 'data')

let db: Db
let key: string
let slowKey: string
let noneKey: string
let eventsKey: string
let waitKey: string

function post(path: string, body: unknown, bearer: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(path, {
    method: 'POST',
    headers: { 'authorization': `Bearer ${bearer}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  })
}

function get(path: string, bearer: string): Promise<Response> {
  return fetch(path, { headers: { authorization: `Bearer ${bearer}` } })
}

describe('the messages and me routes', async () => {
  await setup({
    rootDir: fileURLToPath(new URL('../../..', import.meta.url)),
    env: { HOMELINE_BACKEND: 'fake', HOMELINE_DATA_DIR: dataDir },
  })

  beforeAll(() => {
    // Runs after the server is up. Callers are added to the database the server created, without migrating it here.
    const file = join(dataDir, 'homeline.db')
    expect(existsSync(file)).toBe(true)
    db = openDb(file)
    expect(db.$client.prepare(`select count(*) as n from sqlite_master where name = 'callers'`).get()).toEqual({ n: 1 })
    const core = createCore({ config: loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_DATA_DIR: dataDir }), db })
    key = createCaller(core, { kind: 'key', name: 'alerts', permissions: ['send'], recipients: [person] }).key
    slowKey = createCaller(core, { kind: 'key', name: 'slow', permissions: ['send'], recipients: [person], ratePerMinute: 1 }).key
    eventsKey = createCaller(core, { kind: 'key', name: 'inbox', permissions: ['events'], recipients: [person] }).key
    waitKey = createCaller(core, { kind: 'key', name: 'waiter', permissions: ['events'], recipients: [person] }).key
    noneKey = createCaller(core, { kind: 'key', name: 'none', recipients: [person] }).key
  })

  afterAll(() => {
    db?.$client.close()
    rmSync(parent, { recursive: true, force: true })
  })

  it('sends a message with one request', async () => {
    const res = await post('/api/v1/messages', { to: '+15555550100', text: 'The backup finished.' }, key)
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ status: 'sent', to: '+15555550100', text: 'The backup finished.', failure_reason: null })
    expect(res.headers.get('cache-control')).toBe('no-store')
  })
  it('returns the same message for a repeated Idempotency-Key, with 200', async () => {
    const a = await post('/api/v1/messages', { to: '+15555550100', text: 'once' }, key, { 'idempotency-key': 'abc' })
    const b = await post('/api/v1/messages', { to: '+15555550100', text: 'once' }, key, { 'idempotency-key': 'abc' })
    expect([a.status, b.status]).toEqual([201, 200])
    expect((await a.json()).id).toBe((await b.json()).id)
  })
  // The fake backend in the server process cannot be scripted from here, so the row is marked failed in the
  // database; what is tested is the route's answer for a message that has failed.
  it('answers 502 send_failed, with the message, for a replay of a message that has failed', async () => {
    const first = await post('/api/v1/messages', { to: '+15555550100', text: 'will fail' }, key, { 'idempotency-key': 'failed-one' })
    expect(first.status).toBe(201)
    const { id } = await first.json()
    db.$client.prepare(`update messages set status = 'failed', failure_reason = 'rejected' where id = ?`).run(id)
    const res = await post('/api/v1/messages', { to: '+15555550100', text: 'will fail' }, key, { 'idempotency-key': 'failed-one' })
    expect(res.status).toBe(502)
    expect(await res.json()).toEqual({
      error: { code: 'send_failed', message: 'rejected' },
      message: expect.objectContaining({ id, status: 'failed', failure_reason: 'rejected', to: '+15555550100', text: 'will fail' }),
    })
  })
  it('refuses an Idempotency-Key header that is present but empty', async () => {
    const res = await post('/api/v1/messages', { to: '+15555550100', text: 'hi' }, key, { 'idempotency-key': '' })
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: { code: 'invalid_idempotency_key', message: expect.any(String) } })
  })
  it('reports a refusal in the error envelope', async () => {
    const res = await post('/api/v1/messages', { to: '+15555550199', text: 'hi' }, key)
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: { code: 'recipient_not_allowed', message: expect.any(String) } })
  })
  it('sends Retry-After with a cap refusal', async () => {
    expect((await post('/api/v1/messages', { to: '+15555550100', text: 'first' }, slowKey)).status).toBe(201)
    const res = await post('/api/v1/messages', { to: '+15555550100', text: 'second' }, slowKey)
    expect(res.status).toBe(429)
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0)
    expect(await res.json()).toEqual({ error: { code: 'rate_limited', message: expect.any(String) } })
  })
  it('rejects an unknown field and a wrong type', async () => {
    expect((await post('/api/v1/messages', { to: '+15555550100', text: 'hi', extra: 1 }, key)).status).toBe(400)
    expect((await post('/api/v1/messages', { to: 15555550100, text: 'hi' }, key)).status).toBe(400)
  })
  it('gets a message and whoami', async () => {
    const sent = await (await post('/api/v1/messages', { to: '+15555550100', text: 'hi' }, key)).json()
    expect((await get(`/api/v1/messages/${sent.id}`, key)).status).toBe(200)
    expect((await get('/api/v1/messages/msg_nope', key)).status).toBe(404)
    expect(await (await get('/api/v1/me', key)).json()).toMatchObject({ name: 'alerts', permissions: ['send'], recipients: ['+15555550100'], limits: { daily_cap: 30 } })
  })
  it('refuses to show a message to a key with neither the send nor the read permission', async () => {
    const res = await get('/api/v1/messages/msg_any', noneKey)
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: { code: 'permission_denied', message: expect.any(String) } })
  })
  // Without its own handler, HEAD fell through to the page renderer and answered with HTML.
  it('answers HEAD /api/health with 200 and no body', async () => {
    const res = await fetch('/api/health', { method: 'HEAD' })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type') ?? '').not.toContain('text/html')
    expect(await res.text()).toBe('')
  })
  // The router matches the percent-decoded path; a path the gate would read differently must be refused by the gate itself.
  describe('paths the router would read differently', () => {
    /** Sends the request target exactly as written: no joining or normalising on the way. */
    const raw = (path: string, init: RequestInit = {}) => globalThis.fetch(url('/').replace(/\/$/, '') + path, init)
    const expectRefused = async (res: Response) => {
      expect(res.status).toBe(400)
      expect(res.headers.get('cache-control')).toBe('no-store')
      expect(await res.json()).toEqual({ error: { code: 'invalid', message: 'Malformed request path' } })
    }

    it('refuses an encoded /api prefix even with a valid key', async () => {
      await expectRefused(await raw('/%61pi/v1/me', { headers: { authorization: `Bearer ${key}` } }))
      await expectRefused(await raw('/%61pi/health'))
    })
    it('refuses an encoded prefix before looking at the body size', async () => {
      // fetch will not send a Content-Length that does not match its body, so this request is written by hand.
      const { port, hostname } = new URL(url('/'))
      const reply = await new Promise<string>((resolve, reject) => {
        const socket = connect(Number(port), hostname, () => {
          socket.write(`POST /ap%69/v1/messages HTTP/1.1\r\nHost: ${hostname}\r\nAuthorization: Bearer ${key}\r\nContent-Type: application/json\r\nContent-Length: 2000000\r\n\r\n{}`)
        })
        let data = ''
        socket.setEncoding('utf8')
        socket.on('data', (chunk: string) => {
          data += chunk
          if (data.includes('\r\n\r\n') && data.includes('}}')) socket.destroy()
        })
        socket.on('close', () => resolve(data))
        socket.on('error', reject)
      })
      expect(reply).toMatch(/^HTTP\/1\.1 400 /)
      expect(reply.toLowerCase()).toContain('cache-control: no-store')
      expect(reply).toContain('"Malformed request path"')
    })
    it('refuses a trailing slash, an empty segment and an encoded character after /api/', async () => {
      for (const path of ['/api/v1/me/', '/api//v1/me', '/api/v1/%6De'])
        await expectRefused(await raw(path, { headers: { authorization: `Bearer ${key}` } }))
    })
    it('answers upper-case /API with 404: it is well formed and read the same by both, but is no route', async () => {
      const res = await raw('/API/v1/me', { headers: { authorization: `Bearer ${key}` } })
      expect(res.status).toBe(404)
      expect(res.headers.get('cache-control')).toBe('no-store')
    })
    it('leaves non-API paths alone', async () => {
      const res = await raw('/')
      expect(res.headers.get('cache-control')).not.toBe('no-store')
    })
  })
  it('refuses a key in the query string', async () => {
    expect((await fetch(url(`/api/v1/me?key=${key}`))).status).toBe(400)
  })

  // The fake backend cannot be fed from outside the server process, so events with content are covered by the
  // core tests; these check the route, its permission, its query parsing and its waiting.
  describe('the events route', () => {
    it('refuses a key without the events permission', async () => {
      const res = await get('/api/v1/events', key)
      expect(res.status).toBe(403)
      expect((await res.json()).error.code).toBe('permission_denied')
    })
    it('answers an empty read with the position to continue from', async () => {
      const res = await get('/api/v1/events', eventsKey)
      expect(res.status).toBe(200)
      const body = await res.json()
      expect(body.events).toEqual([])
      expect(Number.isInteger(body.next_after)).toBe(true)
    })
    it('refuses a value that is not plain digits, a repeated parameter, and a wait that is too long', async () => {
      for (const query of ['after=abc', 'after=-1', 'after=1.5', 'wait=99', 'limit=0', 'wait=1&wait=2']) {
        const res = await get(`/api/v1/events?${query}`, eventsKey)
        expect(res.status, query).toBe(400)
        expect((await res.json()).error.code).toBe('invalid')
      }
    })
    it('ignores a parameter it does not know', async () => {
      expect((await get('/api/v1/events?colour=red', eventsKey)).status).toBe(200)
    })
    it('holds a read open for about the wait it was given', async () => {
      const started = Date.now()
      const res = await get('/api/v1/events?wait=1', eventsKey)
      const elapsed = Date.now() - started
      expect(res.status).toBe(200)
      expect((await res.json()).events).toEqual([])
      expect(elapsed).toBeGreaterThanOrEqual(800)
      expect(elapsed).toBeLessThan(3000)
    })
    it('answers a third concurrent long-poll for one key with 429, and accepts a new one when one has ended', async () => {
      const aborts = [new AbortController(), new AbortController()]
      const open = aborts.map(a => fetch('/api/v1/events?wait=20', { headers: { authorization: `Bearer ${waitKey}` }, signal: a.signal }).catch(() => null))
      // Let both reach the route and take their slots.
      await new Promise(r => setTimeout(r, 500))
      const third = await get('/api/v1/events?wait=1', waitKey)
      expect(third.status).toBe(429)
      expect(third.headers.get('retry-after')).toBe('5')
      expect((await third.json()).error.code).toBe('too_many_waits')
      // A read without a wait takes no slot.
      expect((await get('/api/v1/events', waitKey)).status).toBe(200)
      // The client of the first goes away; its slot is freed.
      aborts[0]!.abort()
      await new Promise(r => setTimeout(r, 500))
      const fourth = await get('/api/v1/events?wait=1', waitKey)
      expect(fourth.status).toBe(200)
      aborts[1]!.abort()
      await Promise.all(open)
    })
    it('refuses the other methods', async () => {
      expect((await post('/api/v1/events', {}, eventsKey)).status).toBe(404)
    })
  })
})
