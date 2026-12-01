import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { loadConfig } from '../core/config'
import { session, user } from '../core/db/schema'
import { createCore } from '../core/index'
import { localOnly, runSeed, totpCode } from './seed-dev'

describe('localOnly', () => {
  const local = { HOMELINE_BACKEND: 'fake', HOMELINE_BASE_URL: 'http://127.0.0.1:4788' }

  it('accepts the fake backend on 127.0.0.1 or localhost', () => {
    expect(localOnly(local)).toEqual({ ok: true })
    expect(localOnly({ ...local, HOMELINE_BASE_URL: 'http://localhost:4788' })).toEqual({ ok: true })
  })

  // The script creates an owner with a password written in this repository: it must never reach a real deployment.
  it('refuses any backend but the fake', () => {
    expect(localOnly({ ...local, HOMELINE_BACKEND: 'bluebubbles' }).ok).toBe(false)
    expect(localOnly({ ...local, HOMELINE_BACKEND: undefined }).ok).toBe(false)
  })

  it('refuses a base URL that is missing, unreadable or not on this machine', () => {
    expect(localOnly({ ...local, HOMELINE_BASE_URL: undefined }).ok).toBe(false)
    expect(localOnly({ ...local, HOMELINE_BASE_URL: 'not a url' }).ok).toBe(false)
    expect(localOnly({ ...local, HOMELINE_BASE_URL: 'https://homeline.example.com' }).ok).toBe(false)
    expect(localOnly({ ...local, HOMELINE_BASE_URL: 'http://192.0.2.10:4788' }).ok).toBe(false)
    expect(localOnly({ ...local, HOMELINE_BASE_URL: 'http://localhost.example.com:4788' }).ok).toBe(false)
  })
})

describe('totpCode', () => {
  // RFC 6238, appendix B: the SHA-1 secret is the ASCII text "12345678901234567890". The RFC's codes have eight
  // digits; a six-digit code is the last six.
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'

  it('matches the RFC 6238 test vectors for a bare base32 secret', () => {
    expect(totpCode(secret, 59_000)).toBe('287082')
    expect(totpCode(secret, 1_111_111_109_000)).toBe('081804')
    expect(totpCode(secret, 1_234_567_890_000)).toBe('005924')
  })

  it('reads the secret from an otpauth URI', () => {
    expect(totpCode(`otpauth://totp/Homeline:owner%40example.com?secret=${secret}&issuer=Homeline`, 59_000)).toBe('287082')
  })

  it('accepts a secret written in lower case or in groups', () => {
    expect(totpCode('gezd gnbv gy3t qojq gezd gnbv gy3t qojq', 59_000)).toBe('287082')
  })

  it('refuses text that is not base32', () => {
    expect(() => totpCode('not-a-secret!', 59_000)).toThrow()
  })
})

describe('runSeed', () => {
  let dir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'homeline-seed-'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
  })
  const env = () => ({
    HOMELINE_BACKEND: 'fake',
    HOMELINE_DATA_DIR: dir,
    HOMELINE_BASE_URL: 'http://127.0.0.1:4799',
    HOMELINE_AUTH_SECRET: 'a-test-secret-of-at-least-32-characters',
  })
  async function run(argv: string[], e: Record<string, string | undefined> = env()) {
    const out: string[] = []
    const err: string[] = []
    const code = await runSeed(argv, { out: l => out.push(l), err: l => err.push(l) }, e)
    return { code, out, err }
  }
  function users() {
    const core = createCore({ config: loadConfig({ ...env(), HOMELINE_BACKEND: 'fake' }) })
    try {
      return {
        users: core.db.select().from(user).all(),
        sessions: core.db.select().from(session).all(),
      }
    }
    finally {
      core.db.$client.close()
    }
  }

  it('refuses every command, and touches nothing, when the backend is not the fake', async () => {
    const result = await run(['owner'], { ...env(), HOMELINE_BACKEND: 'bluebubbles', BLUEBUBBLES_PASSWORD: 'x' })
    expect(result.code).not.toBe(0)
    expect(result.err.join('\n')).toMatch(/HOMELINE_BACKEND/)
    expect((await run(['totp', 'GEZDGNBVGY3TQOJQ'], { ...env(), HOMELINE_BASE_URL: 'http://192.0.2.10:4799' })).code).not.toBe(0)
  })

  it('creates the local owner without TOTP, and replaces one that exists', async () => {
    const first = await run(['owner'])
    expect(first.code).toBe(0)
    expect(first.out.join('\n')).toMatch(/owner@example\.com/)
    const once = users()
    expect(once.users).toHaveLength(1)
    expect(once.users[0]!.email).toBe('owner@example.com')
    expect(once.users[0]!.twoFactorEnabled).toBeFalsy()
    // Sign-up opens a session nobody holds.
    expect(once.sessions).toHaveLength(0)

    expect((await run(['owner'])).code).toBe(0)
    const twice = users()
    expect(twice.users).toHaveLength(1)
    expect(twice.users[0]!.id).not.toBe(once.users[0]!.id)
  })

  it('prints the current code for a secret', async () => {
    const result = await run(['totp', 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'])
    expect(result.code).toBe(0)
    expect(result.out).toHaveLength(1)
    expect(result.out[0]).toMatch(/^\d{6}$/)
  })

  it('says inbound is not available and prints usage for anything else', async () => {
    const inbound = await run(['inbound'])
    expect(inbound.code).not.toBe(0)
    expect(inbound.err.join('\n')).toMatch(/inside the server process/)
    expect((await run([])).code).toBe(64)
    expect((await run(['totp'])).code).toBe(64)
  })
})
