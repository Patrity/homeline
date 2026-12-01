import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, describe, expect, it } from 'vitest'
import { fetch, setup } from '@nuxt/test-utils/e2e'

const parent = mkdtempSync(join(tmpdir(), 'homeline-gate-'))
const BASE_URL = 'https://homeline.example.com'
/** The name better-auth gives the session cookie when the base URL is https. */
const SESSION_COOKIE = '__Secure-better-auth.session_token'

describe('the gate in front of the owner routes, through the server', async () => {
  await setup({
    rootDir: fileURLToPath(new URL('../..', import.meta.url)),
    env: {
      HOMELINE_BACKEND: 'fake',
      HOMELINE_DATA_DIR: join(parent, 'data'),
      HOMELINE_BASE_URL: BASE_URL,
      HOMELINE_AUTH_SECRET: randomBytes(32).toString('hex'),
    },
  })

  afterAll(() => {
    rmSync(parent, { recursive: true, force: true })
  })

  // A browser that still holds a cookie for a session that is gone must be told to drop it, or every page load
  // counts another failure against the owner's own address.
  it('expires a session cookie that resolves to no session, in a form a browser honours', async () => {
    const res = await fetch('/api/owner/me', { headers: { cookie: `${SESSION_COOKIE}=made-up.value` } })
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({ error: { code: 'unauthenticated', message: expect.any(String) } })
    expect(res.headers.getSetCookie()).toEqual([`${SESSION_COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax`])
  })
  it('sends no Set-Cookie when there is no cookie to expire, or the route is not listed', async () => {
    const none = await fetch('/api/owner/me')
    expect(none.status).toBe(401)
    expect(none.headers.getSetCookie()).toEqual([])
    const unlisted = await fetch('/api/owner/x', { headers: { cookie: `${SESSION_COOKIE}=made-up.value` } })
    expect(unlisted.status).toBe(404)
    expect(unlisted.headers.getSetCookie()).toEqual([])
  })
})
