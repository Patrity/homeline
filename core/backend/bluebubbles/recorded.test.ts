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

  // Every string in a recorded file must be one of these, so a field holding something unexpected cannot slip through.
  const PLACEHOLDER_GUID = /^(?:p:\d+\/|bp:)?00000000-0000-4000-8000-\d{12}$/
  const VERSION = /^\d+(\.\d+){0,3}$/
  const FREE_TEXT = /^[A-Za-z][A-Za-z0-9 .,!?'":;()_/-]*$/
  const isFreeText = (s: string) => s.length <= 200 && FREE_TEXT.test(s) && !/\d{4,}/.test(s) && !/\d{1,3}(\.\d{1,3}){3}/.test(s)
  const FIXED = new Set(['agent@example.com', '+15555550100', '[homeline test] fixture', '[text removed]'])
  const KEYS = new Set([
    'status', 'message', 'data', 'error', '_otherFields', 'type',
    'server_version', 'private_api', 'helper_connected', 'detected_imessage',
    'guid', 'tempGuid', 'text', 'isFromMe', 'dateCreated',
  ])
  const OTHER_NAME = /^[A-Za-z_][A-Za-z0-9_]*(\((unexpected type|unexpected format)\))?$/

  /** Problems found in one parsed value: a stray key, a stray string or a bad dropped-field name. */
  function problems(value: unknown, path: string): string[] {
    if (typeof value === 'string') {
      const ok = FIXED.has(value) || PLACEHOLDER_GUID.test(value) || VERSION.test(value) || isFreeText(value)
      return ok ? [] : [`${path} holds a string of no allowed kind`]
    }
    if (Array.isArray(value)) return value.flatMap((v, i) => problems(v, `${path}[${i}]`))
    if (typeof value === 'object' && value !== null) {
      return Object.entries(value).flatMap(([k, v]) => {
        if (!KEYS.has(k)) return [`${path}.${k} is not an allowed key`]
        if (k === '_otherFields') {
          return Array.isArray(v) && v.every(n => typeof n === 'string' && OTHER_NAME.test(n)) ? [] : [`${path}._otherFields holds a bad name`]
        }
        // A message with no text (an attachment, for example) is recorded with an empty one.
        if (k === 'text' && v === '') return []
        return problems(v, `${path}.${k}`)
      })
    }
    return []
  }

  it('holds only allowed keys and allowed kinds of string, and clean _otherFields names', () => {
    for (const name of readdirSync(dir).filter(f => f.endsWith('.json'))) {
      const found = problems(JSON.parse(readFileSync(new URL(name, dir), 'utf8')), name)
      expect(found).toEqual([])
    }
  })

  /** Every positive number held under a key that starts with `date`, anywhere in a parsed value. */
  function dates(value: unknown): number[] {
    if (Array.isArray(value)) return value.flatMap(dates)
    if (typeof value !== 'object' || value === null) return []
    return Object.entries(value).flatMap(([k, v]) => (k.toLowerCase().startsWith('date') && typeof v === 'number' && v > 0 ? [v] : dates(v)))
  }

  // The real gaps between messages say when someone was writing: a recorded file may keep only their order.
  it('holds dates at the fixed spacing only: the newest at 2026-01-01, each older one a minute earlier', () => {
    for (const name of readdirSync(dir).filter(f => f.endsWith('.json'))) {
      const distinct = [...new Set(dates(JSON.parse(readFileSync(new URL(name, dir), 'utf8'))))].sort((a, b) => b - a)
      expect(distinct, name).toEqual(distinct.map((_, rank) => 1767225600000 - rank * 60_000))
    }
  })
})
