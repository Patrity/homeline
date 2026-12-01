import { createServer, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Server } from 'socket.io'
import { afterEach, describe, expect, it } from 'vitest'
import type { FeedEvent } from '../../types'
import { connectFeed } from './feed'

const PASSWORD = 'feed-test-password'

interface Rig { http: HttpServer; io: Server; port: number }

function startServer(port = 0): Promise<Rig> {
  return new Promise((resolve, reject) => {
    const http = createServer()
    const io = new Server(http, { transports: ['websocket'] })
    // Like BlueBubbles: a wrong password is disconnected at the handshake.
    io.use((socket, next) => {
      if (socket.handshake.query.password === PASSWORD) next()
      else next(new Error('unauthorized'))
    })
    http.once('error', reject)
    http.listen(port, '127.0.0.1', () => resolve({ http, io, port: (http.address() as AddressInfo).port }))
  })
}

function stopServer(rig: Rig): Promise<void> {
  return new Promise((resolve) => {
    void rig.io.close(() => resolve())
  })
}

let rig: Rig | null = null
let stops: Array<() => void> = []

afterEach(async () => {
  for (const stop of stops) stop()
  stops = []
  if (rig) await stopServer(rig).catch(() => {})
  rig = null
})

/** Collects events and lets a test await the next one, never for more than 3 s. */
function collector() {
  const events: FeedEvent[] = []
  const waiting: Array<(e: FeedEvent) => void> = []
  return {
    events,
    onEvent(e: FeedEvent) {
      events.push(e)
      waiting.shift()?.(e)
    },
    next(ms = 3000): Promise<FeedEvent> {
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('timed out waiting for a feed event')), ms)
        waiting.push((e) => {
          clearTimeout(t)
          resolve(e)
        })
      })
    },
  }
}

const settle = (ms = 150) => new Promise((r) => setTimeout(r, ms))

async function connected(password = PASSWORD) {
  rig = await startServer()
  const c = collector()
  const first = c.next()
  stops.push(connectFeed({ url: `http://127.0.0.1:${rig.port}`, password, onEvent: c.onEvent }))
  return { c, first, rig }
}

describe('connectFeed', () => {
  it('reports connected with the right password', async () => {
    const { first } = await connected()
    expect(await first).toEqual({ type: 'connected' })
  })

  it('maps new-message to identifiers only', async () => {
    const { c, first, rig } = await connected()
    await first
    const next = c.next()
    rig.io.emit('new-message', { guid: 'g1', tempGuid: 't1', text: 'SECRET' })
    expect(await next).toEqual({ type: 'message', guid: 'g1', tempId: 't1' })
    expect(JSON.stringify(c.events)).not.toContain('SECRET')
  })

  it('takes a null tempId when tempGuid is absent or empty', async () => {
    const { c, first, rig } = await connected()
    await first
    let next = c.next()
    rig.io.emit('new-message', { guid: 'g2' })
    expect(await next).toEqual({ type: 'message', guid: 'g2', tempId: null })
    next = c.next()
    rig.io.emit('new-message', { guid: 'g3', tempGuid: '' })
    expect(await next).toEqual({ type: 'message', guid: 'g3', tempId: null })
  })

  it('ignores new-message without a usable guid or with a non-object payload', async () => {
    const { c, first, rig } = await connected()
    await first
    rig.io.emit('new-message', { text: 'no guid' })
    rig.io.emit('new-message', { guid: 42 })
    rig.io.emit('new-message', { guid: '' })
    rig.io.emit('new-message', 'a string payload')
    rig.io.emit('new-message', null)
    const marker = c.next()
    rig.io.emit('updated-message', { guid: 'marker' })
    expect(await marker).toEqual({ type: 'updated', guid: 'marker' })
    expect(c.events).toEqual([{ type: 'connected' }, { type: 'updated', guid: 'marker' }])
  })

  it('maps updated-message and ignores it without a string guid', async () => {
    const { c, first, rig } = await connected()
    await first
    rig.io.emit('updated-message', { guid: 7 })
    const next = c.next()
    rig.io.emit('updated-message', { guid: 'u1', text: 'SECRET' })
    expect(await next).toEqual({ type: 'updated', guid: 'u1' })
    expect(c.events).toHaveLength(2)
  })

  it('maps message-send-error and drops it when both identifiers are missing', async () => {
    const { c, first, rig } = await connected()
    await first
    rig.io.emit('message-send-error', { text: 'SECRET' })
    rig.io.emit('message-send-error', 'oops')
    let next = c.next()
    rig.io.emit('message-send-error', { guid: 'g9', tempGuid: 't9', text: 'SECRET' })
    expect(await next).toEqual({ type: 'send-error', guid: 'g9', tempId: 't9' })
    next = c.next()
    rig.io.emit('message-send-error', { tempGuid: 't10' })
    expect(await next).toEqual({ type: 'send-error', guid: null, tempId: 't10' })
    next = c.next()
    rig.io.emit('message-send-error', { guid: 'g11', tempGuid: 5 })
    expect(await next).toEqual({ type: 'send-error', guid: 'g11', tempId: null })
    expect(c.events).toHaveLength(4)
    expect(JSON.stringify(c.events)).not.toContain('SECRET')
  })

  it('ignores event names it does not know', async () => {
    const { c, first, rig } = await connected()
    await first
    rig.io.emit('typing-indicator', { guid: 'x' })
    rig.io.emit('chat-read-status-changed', { guid: 'x' })
    await settle()
    expect(c.events).toEqual([{ type: 'connected' }])
  })

  it('reports disconnected when the server goes away and connected again when it returns on the same port', async () => {
    const { c, first, rig: r1 } = await connected()
    await first
    const port = r1.port
    const down = c.next()
    await stopServer(r1)
    rig = null
    expect(await down).toEqual({ type: 'disconnected' })
    const up = c.next(8000)
    rig = await startServer(port)
    expect(await up).toEqual({ type: 'connected' })
  }, 15_000)

  it('keeps delivering after a handler throws', async () => {
    rig = await startServer()
    const seen: FeedEvent[] = []
    let resolveLater: (() => void) | null = null
    const later = new Promise<void>((r) => (resolveLater = r))
    stops.push(
      connectFeed({
        url: `http://127.0.0.1:${rig.port}`,
        password: PASSWORD,
        onEvent: (e) => {
          seen.push(e)
          if (e.type === 'connected' || (e.type === 'updated' && e.guid === 'a')) throw new Error('handler failure')
          if (e.type === 'updated' && e.guid === 'b') resolveLater?.()
        },
      }),
    )
    await settle(300)
    rig.io.emit('updated-message', { guid: 'a' })
    rig.io.emit('updated-message', { guid: 'b' })
    await Promise.race([later, new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), 3000))])
    expect(seen.map((e) => e.type)).toEqual(['connected', 'updated', 'updated'])
  })

  it('delivers nothing after the stop function is called', async () => {
    const { c, first, rig } = await connected()
    await first
    stops.pop()!()
    rig.io.emit('new-message', { guid: 'late' })
    await settle(300)
    expect(c.events).toEqual([{ type: 'connected' }])
  })

  it('delivers no connected event and throws nothing with the wrong password', async () => {
    rig = await startServer()
    const c = collector()
    let stop: (() => void) | undefined
    expect(() => {
      stop = connectFeed({ url: `http://127.0.0.1:${rig!.port}`, password: 'wrong-password', onEvent: c.onEvent })
    }).not.toThrow()
    if (stop) stops.push(stop)
    await settle(500)
    expect(c.events.filter((e) => e.type === 'connected')).toEqual([])
    expect(JSON.stringify(c.events)).not.toContain('wrong-password')
  })
})
