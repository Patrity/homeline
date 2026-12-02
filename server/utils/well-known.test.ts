import { describe, expect, it } from 'vitest'
import { metadataAnswer, metadataPath, METADATA_PATHS } from './well-known'

const BASE = 'https://homeline.example.com'

/** A stand-in for the auth instance's handler that records each request it is given. */
function recorder() {
  const seen: Request[] = []
  return {
    seen,
    server: {
      baseUrl: BASE,
      async handler(request: Request) {
        seen.push(request)
        return Response.json({ ok: true })
      },
    },
  }
}

describe('metadataPath', () => {
  it('recognises exactly the three documents, with or without a query', () => {
    expect([...METADATA_PATHS]).toEqual([
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/api/mcp',
      '/.well-known/oauth-authorization-server/api/auth',
    ])
    for (const p of METADATA_PATHS) {
      expect(metadataPath(p)).toBe(p)
      expect(metadataPath(`${p}?x=1`)).toBe(p)
    }
    for (const p of ['/', '/.well-known', '/.well-known/oauth-protected-resource/', '/.well-known/oauth-authorization-server',
      '/.well-known/openid-configuration', '/.well-known/oauth-protected-resource/api/v1', '/.well-known/%6Fauth-protected-resource',
      '/api/auth/.well-known/oauth-authorization-server', '/.WELL-KNOWN/oauth-protected-resource']) {
      expect(metadataPath(p), p).toBeNull()
    }
  })
})

describe('metadataAnswer', () => {
  const path = '/.well-known/oauth-protected-resource/api/mcp'

  it('answers 404 when OAuth is off, whatever the method', async () => {
    for (const method of ['GET', 'HEAD', 'POST']) {
      expect(await metadataAnswer({ method, path, headers: new Headers(), client: '192.0.2.60' }, null))
        .toEqual({ status: 404, headers: {}, body: { error: { code: 'not_found', message: 'No such route.' } } })
    }
  })
  it('answers any method but GET 405, without asking the library', async () => {
    const { seen, server } = recorder()
    for (const method of ['HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS']) {
      expect(await metadataAnswer({ method, path, headers: new Headers(), client: '192.0.2.60' }, server))
        .toMatchObject({ status: 405, headers: { allow: 'GET' }, body: { error: { code: 'method_not_allowed' } } })
    }
    expect(seen).toEqual([])
  })
  // The documents are public: a credential the browser or client happens to send must not reach the library.
  it('hands the library a GET for the path at the base URL, with no cookie, no Authorization and the derived client address only', async () => {
    const { seen, server } = recorder()
    const headers = new Headers({
      'cookie': '__Host-homeline.session_token=signed.value',
      'authorization': 'Bearer hl_x',
      'x-forwarded-for': '203.0.113.9',
      'accept': 'application/json',
    })
    const answer = await metadataAnswer({ method: 'GET', path, headers, client: '192.0.2.60' }, server)
    expect(answer).toBeInstanceOf(Response)
    expect(seen).toHaveLength(1)
    const request = seen[0]!
    expect(request.method).toBe('GET')
    expect(request.url).toBe(`${BASE}${path}`)
    expect([...request.headers.keys()].sort()).toEqual(['accept', 'x-forwarded-for'])
    expect(request.headers.get('x-forwarded-for')).toBe('192.0.2.60')
    const none = await metadataAnswer({ method: 'GET', path, headers, client: null }, server)
    expect(none).toBeInstanceOf(Response)
    expect(seen[1]!.headers.has('x-forwarded-for')).toBe(false)
    expect(seen[1]!.headers.has('cookie')).toBe(false)
  })
})
