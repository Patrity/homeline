import { describe, expect, it } from 'vitest'
import { listAudit } from '../audit/audit'
import type { FakeBackend } from '../backend/fake'
import { createTestCore } from '../testing'
import { passthrough } from './passthrough'

const owner = { userId: 'usr_1', email: 'owner@example.com' }
const ctx = { clientAddress: '192.0.2.10' }

function setup() {
  const core = createTestCore()
  return { core, fake: core.backend as FakeBackend }
}

describe('passthrough', () => {
  it('sends a valid call to the backend and returns its status and body', async () => {
    const { core, fake } = setup()
    fake.setRaw({ status: 200, body: { data: { server_version: '1.9.12' } } })
    const result = await passthrough(core, owner, { method: 'POST', path: '/api/v1/chat/query', query: { limit: '5' }, body: { with: ['participants'] } }, ctx)
    expect(result).toEqual({ ok: true, status: 200, body: { data: { server_version: '1.9.12' } } })
    expect(fake.rawCalls).toEqual([{ method: 'POST', path: '/api/v1/chat/query', query: { limit: '5' }, body: { with: ['participants'] } }])
  })

  it('passes a backend error status through as an answer, not a failure', async () => {
    const { core, fake } = setup()
    fake.setRaw({ status: 404, body: { message: 'no such chat' } })
    expect(await passthrough(core, owner, { method: 'GET', path: '/api/v1/chat/x' }, ctx)).toEqual({ ok: true, status: 404, body: { message: 'no such chat' } })
    expect(listAudit(core, { action: 'passthrough' })[0]).toMatchObject({ result: 'ok', detail: { status: 404 } })
  })

  // The pass-through reaches the backend with the backend's own password, so every one of these must be refused
  // before anything is sent.
  it.each([
    ['another API version', { path: '/api/v2/x' }],
    ['a dot-dot segment', { path: '/api/v1/../x' }],
    ['an absolute URL', { path: 'http://example.com/api/v1/x' }],
    ['a query in the path', { path: '/api/v1/x?password=1' }],
    ['a space', { path: '/api/v1/a b' }],
    ['a protocol-relative start', { path: '//example.com/api/v1/x' }],
    ['an at sign', { path: '/api/v1/x@example.com' }],
    ['a fragment', { path: '/api/v1/x#y' }],
    ['a backslash', { path: '/api/v1/x\\y' }],
    ['a control character', { path: '/api/v1/x\u0000y' }],
    ['a newline', { path: '/api/v1/x\ny' }],
    ['a non-breaking space', { path: '/api/v1/x y' }],
    ['a double slash inside', { path: '/api/v1/x//y' }],
    ['an encoded dot-dot', { path: '/api/v1/%2e%2e/x' }],
    ['an encoded dot-dot in capitals', { path: '/api/v1/%2E%2E/x' }],
    ['an encoded slash', { path: '/api/v1/a%2Fb' }],
    ['an encoded backslash', { path: '/api/v1/a%5cb' }],
    ['a stray percent sign', { path: '/api/v1/a%zz' }],
    ['a path that is too long', { path: `/api/v1/${'a'.repeat(1000)}` }],
    ['no path', { path: '' }],
    ['a path that is not text', { path: 5 }],
    ['the bare prefix', { path: '/api/v1/' }],
    ['a password in the query', { query: { password: 'x' } }],
    ['a password in the query in capitals', { query: { Password: 'x' } }],
    ['a query that is not an object', { query: 'a=b' }],
    ['a query with a value that is not text', { query: { limit: 5 } }],
    ['a query that is an array', { query: ['a'] }],
    ['a method that is not allowed', { method: 'PATCH' }],
    ['a method in lower case', { method: 'get' }],
    ['a body on a GET', { method: 'GET', body: { a: 1 } }],
  ])('refuses %s with 400 and does not call the backend', async (_name, change) => {
    const { core, fake } = setup()
    const result = await passthrough(core, owner, { method: 'GET', path: '/api/v1/ok', ...change } as never, ctx)
    expect(result).toMatchObject({ ok: false, status: 400, code: 'invalid' })
    expect(fake.rawCalls).toEqual([])
    const entries = listAudit(core, { action: 'passthrough' })
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ result: 'refused', reason: 'invalid', actor: { kind: 'owner', id: 'usr_1' } })
    // A refused path may hold anything, a secret included: it is not recorded.
    expect(JSON.stringify(entries[0])).not.toContain('password')
    expect(JSON.stringify(entries[0])).not.toContain('example.com/api')
  })

  it('accepts percent-encoded characters that stay inside the path, as a chat identifier needs', async () => {
    const { core, fake } = setup()
    const result = await passthrough(core, owner, { method: 'GET', path: '/api/v1/chat/iMessage%3B-%3B%2B15555550100/message' }, ctx)
    expect(result.ok).toBe(true)
    expect(fake.rawCalls).toHaveLength(1)
  })

  it('writes one audit entry per call, with the method, path and status and without the query values or the body', async () => {
    const { core, fake } = setup()
    fake.setRaw({ status: 201, body: { secret: 'answer text' } })
    await passthrough(core, owner, { method: 'PUT', path: '/api/v1/thing/1', query: { token: 'query-value' }, body: { text: 'body text' } }, ctx)
    const entries = listAudit(core, { action: 'passthrough' })
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      actor: { kind: 'owner', id: 'usr_1', name: 'owner@example.com' },
      result: 'ok',
      clientAddress: '192.0.2.10',
      detail: { method: 'PUT', path: '/api/v1/thing/1', status: 201 },
    })
    const text = JSON.stringify(entries[0])
    for (const leaked of ['query-value', 'body text', 'answer text']) expect(text).not.toContain(leaked)
  })

  it('answers 503 and audits an error when the backend is down', async () => {
    const { core, fake } = setup()
    fake.setRaw('down')
    const result = await passthrough(core, owner, { method: 'GET', path: '/api/v1/server/info' }, ctx)
    expect(result).toMatchObject({ ok: false, status: 503, code: 'backend_unavailable' })
    expect(listAudit(core, { action: 'passthrough' })).toEqual([
      expect.objectContaining({ result: 'error', reason: 'backend_unavailable', detail: { method: 'GET', path: '/api/v1/server/info' } }),
    ])
  })
})
