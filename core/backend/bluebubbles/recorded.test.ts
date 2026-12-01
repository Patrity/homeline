import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { MIN_BACKEND_VERSION, versionAtLeast } from '../health'
import { createBlueBubblesBackend } from './client'

// Recorded responses are written by `pnpm fixtures:record`. Until that has been run, there is nothing to check.
const dir = new URL('./fixtures/recorded/', import.meta.url)
const present = existsSync(dir)

const read = (name: string): { status: number; body: unknown } => {
  const body = JSON.parse(readFileSync(new URL(name, dir), 'utf8')) as { status: number }
  return { status: body.status, body }
}

function backendAnswering(name: string) {
  const { status, body } = read(name)
  return createBlueBubblesBackend({
    url: 'http://127.0.0.1:1234',
    password: 'unused',
    fetchImpl: (async () => new Response(JSON.stringify(body), { status })) as typeof fetch,
  })
}

const to = { kind: 'address' as const, address: '+15555550100' }

describe.skipIf(!present)('recorded BlueBubbles fixtures', () => {
  it('server info reads as a supported server', async () => {
    const info = await backendAnswering('server-info.json').info()
    expect(versionAtLeast(info.version, MIN_BACKEND_VERSION)).toBe(true)
    expect(typeof info.privateApi).toBe('boolean')
    expect(typeof info.helperConnected).toBe('boolean')
  })

  it('the success file makes sendText accepted with a guid', async () => {
    const out = await backendAnswering('send-text-ok.json').sendText({ to, text: 'x', tempId: 't' })
    expect(out.kind).toBe('accepted')
    expect((out as { guid: string }).guid).not.toBe('')
  })

  it('the 400 file makes sendText final', async () => {
    const out = await backendAnswering('send-text-400.json').sendText({ to, text: 'x', tempId: 't' })
    expect(out.kind).toBe('final')
  })

  it('the chat-messages file lets findOwnMessage find the fixture text', async () => {
    const guid = await backendAnswering('chat-messages.json').findOwnMessage({ to, text: '[homeline test] fixture', since: new Date(0) })
    expect(typeof guid).toBe('string')
    expect(guid).not.toBe('')
  })

  // Allowed, and nothing else may remain: the placeholder number, placeholder GUIDs (they end in a 12-digit
  // counter) and the values of `date*` fields (13-digit timestamps the client compares).
  const allowed = [/\+15555550100/g, /00000000-0000-4000-8000-\d{12}/g, /"date\w*": \d+/g]

  it('contains no address, number or long digit run other than the placeholders', () => {
    const files = readdirSync(dir).filter(f => f.endsWith('.json'))
    expect(files.length).toBeGreaterThan(0)
    for (const name of files) {
      let text = readFileSync(new URL(name, dir), 'utf8')
      for (const re of allowed) text = text.replace(re, '')
      expect(text.replace(/agent@example\.com/g, ''), `${name}: stray @`).not.toContain('@')
      expect(text, `${name}: stray number`).not.toMatch(/\+\d/)
      expect(text, `${name}: long digit run`).not.toMatch(/\d{7,}/)
    }
  })
})
