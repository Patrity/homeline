import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { listAudit } from '../core/audit/audit'
import { createCaller, authenticateKey } from '../core/callers/callers'
import { loadConfig } from '../core/config'
import { audit, session, twoFactor, user } from '../core/db/schema'
import { createCore, type Core } from '../core/index'
import { createAuth } from '../server/utils/auth'
import { person } from '../core/testing'
import { runOwner } from './owner'

const EMAIL = 'owner@example.com'
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'homeline-owner-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const webEnv = () => ({
  HOMELINE_DATA_DIR: dir,
  HOMELINE_BASE_URL: 'http://127.0.0.1:4799',
  HOMELINE_AUTH_SECRET: 'a-test-secret-of-at-least-32-characters',
})

async function run(argv: string[], opts: { env?: Record<string, string | undefined>; isTTY?: boolean; typed?: string } = {}) {
  const out: string[] = []
  const err: string[] = []
  const prompts: string[] = []
  const code = await runOwner(argv, {
    out: l => out.push(l),
    err: l => err.push(l),
    isTTY: opts.isTTY ?? true,
    confirm: async (p) => { prompts.push(p); return opts.typed ?? '' },
  }, opts.env ?? webEnv())
  return { code, out, err, prompts, text: [...out, ...err].join('\n') }
}

/** A second view of the same database, as the server would have it. */
function open(): Core {
  return createCore({ config: loadConfig({ ...webEnv(), HOMELINE_BACKEND: 'fake' }) })
}
function inCore<T>(fn: (core: Core) => T): T {
  const core = open()
  try {
    return fn(core)
  } finally {
    core.db.$client.close()
  }
}
const userCount = () => inCore(core => core.db.select().from(user).all().length)
const passwordOf = (out: string[]) => out.join('\n').match(/^Password: (\S+)$/m)?.[1]

describe('owner create', () => {
  it('refuses without a terminal and prints no password', async () => {
    const r = await run(['create', EMAIL], { isTTY: false })
    expect(r.code).toBe(1)
    expect(userCount()).toBe(0)
    expect(r.text).not.toMatch(/Password:/)
  })

  it('refuses when the web app is off and names the missing setting', async () => {
    const noSecret = await run(['create', EMAIL], { env: { HOMELINE_DATA_DIR: dir, HOMELINE_BASE_URL: 'http://127.0.0.1:4799' } })
    expect(noSecret.code).toBe(1)
    expect(noSecret.err.join('\n')).toMatch(/HOMELINE_AUTH_SECRET/)
    const neither = await run(['create', EMAIL], { env: { HOMELINE_DATA_DIR: dir } })
    expect(neither.err.join('\n')).toMatch(/HOMELINE_BASE_URL and HOMELINE_AUTH_SECRET/)
    expect(userCount()).toBe(0)
  })

  it('refuses something that is not an email address', async () => {
    const r = await run(['create', 'not-an-email'])
    expect(r.code).toBe(1)
    expect(userCount()).toBe(0)
  })

  it('creates the owner; the printed password signs in; the audit entry holds no password', async () => {
    const r = await run(['create', EMAIL])
    expect(r.code).toBe(0)
    const password = passwordOf(r.out)
    expect(password).toBeDefined()
    expect(password!.length).toBeGreaterThanOrEqual(32)
    expect(r.out.join('\n')).toContain(EMAIL)
    expect(r.out.join('\n')).toMatch(/TOTP/)
    expect(userCount()).toBe(1)
    // Signed in through the normal instance, the one with sign-up closed.
    const response = await signIn(EMAIL, password!)
    expect(response.status).toBe(200)
    const entries = inCore(core => listAudit(core, { action: 'owner.create' }))
    expect(entries).toHaveLength(1)
    expect(entries[0]!.actor).toEqual({ kind: 'system' })
    expect(entries[0]!.result).toBe('ok')
    expect(JSON.stringify(entries[0])).not.toContain(password!)
    const rows = inCore(core => core.db.select().from(audit).all())
    expect(JSON.stringify(rows)).not.toContain(password!)
  })

  it('refuses a second create and leaves one user', async () => {
    expect((await run(['create', EMAIL])).code).toBe(0)
    const again = await run(['create', 'other@example.com'])
    expect(again.code).toBe(1)
    expect(again.text).not.toMatch(/Password:/)
    expect(userCount()).toBe(1)
  })

  it('prints one plain line and leaves no user when creation fails', async () => {
    await failsCleanly('drop table account')
  })

  it('removes the user again when the audit entry cannot be written, and prints nothing else', async () => {
    await failsCleanly('drop table audit')
  })

  async function failsCleanly(breakIt: string) {
    inCore(core => core.db.$client.exec(breakIt))
    const r = await run(['create', EMAIL])
    expect(r.code).toBe(1)
    expect(r.text).not.toMatch(/Password:/)
    expect(r.err.filter(l => !l.startsWith('Data directory:'))).toHaveLength(1)
    expect(r.out).toEqual([])
    expect(userCount()).toBe(0)
  }
})

// The sign-in limit is kept in memory for the whole process and counts by client address, so each call here
// comes from its own address; otherwise the tests in this file would limit one another.
let signIns = 0
async function signIn(email: string, password: string): Promise<Response> {
  const core = open()
  try {
    return await createAuth(core).handler(new Request('http://127.0.0.1:4799/api/auth/sign-in/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:4799', 'x-forwarded-for': `203.0.113.${++signIns}` },
      body: JSON.stringify({ email, password }),
    }))
  } finally {
    core.db.$client.close()
  }
}

describe('owner reset', () => {
  async function ownerWithSession(): Promise<string> {
    const password = passwordOf((await run(['create', EMAIL])).out)!
    expect((await signIn(EMAIL, password)).status).toBe(200)
    inCore(core => core.db.insert(twoFactor).values({ id: 'tf1', secret: 's', backupCodes: 'b', userId: core.db.select().from(user).get()!.id }).run())
    return password
  }

  it('does nothing when the wrong email is typed', async () => {
    await ownerWithSession()
    const r = await run(['reset'], { typed: 'someone@example.com' })
    expect(r.code).toBe(1)
    expect(userCount()).toBe(1)
    expect(inCore(core => core.db.select().from(session).all().length)).toBe(1)
    expect(inCore(core => core.db.select().from(twoFactor).all().length)).toBe(1)
    expect(inCore(core => listAudit(core, { action: 'owner.reset' }))).toHaveLength(0)
  })

  // The deletion and its audit entry stand or fall together: an owner must never vanish without a record.
  it('deletes nothing when the audit entry cannot be written', async () => {
    await ownerWithSession()
    inCore(core => core.db.$client.exec('drop table audit'))
    await expect(run(['reset'], { typed: EMAIL })).rejects.toThrow()
    expect(userCount()).toBe(1)
    expect(inCore(core => core.db.select().from(session).all().length)).toBe(1)
    expect(inCore(core => core.db.select().from(twoFactor).all().length)).toBe(1)
  })

  it('treats an empty answer, as end of input gives, as no confirmation', async () => {
    await ownerWithSession()
    const r = await run(['reset'], { typed: '' })
    expect(r.code).toBe(1)
    expect(userCount()).toBe(1)
  })

  it('deletes the owner, sessions and two-factor row, keeps keys, and create works again', async () => {
    await ownerWithSession()
    const key = inCore(core => createCaller(core, { name: 'alerts', kind: 'key', permissions: ['send'], recipients: [person] }).key)
    const r = await run(['reset'], { typed: `  ${EMAIL.toUpperCase()} ` })
    expect(r.code).toBe(0)
    expect(r.prompts).toHaveLength(1)
    expect(r.out.join('\n')).toMatch(/create/)
    expect(userCount()).toBe(0)
    expect(inCore(core => core.db.select().from(session).all().length)).toBe(0)
    expect(inCore(core => core.db.select().from(twoFactor).all().length)).toBe(0)
    expect(inCore(core => authenticateKey(core, key)?.name)).toBe('alerts')
    expect(inCore(core => listAudit(core, { action: 'owner.reset' }))).toHaveLength(1)
    expect((await run(['create', EMAIL])).code).toBe(0)
    expect(userCount()).toBe(1)
  })

  it('refuses without a terminal and without asking', async () => {
    await ownerWithSession()
    const r = await run(['reset'], { isTTY: false, typed: EMAIL })
    expect(r.code).toBe(1)
    expect(r.prompts).toHaveLength(0)
    expect(userCount()).toBe(1)
  })

  it('says so when there is nothing to reset', async () => {
    expect((await run(['reset'])).code).toBe(1)
  })
})

describe('owner show', () => {
  it('reports no owner, then the owner without any secret', async () => {
    const before = await run(['show'], { isTTY: false })
    expect(before.code).toBe(0)
    expect(before.out.join('\n')).toMatch(/none/)
    const password = passwordOf((await run(['create', EMAIL])).out)!
    const after = await run(['show'], { isTTY: false })
    expect(after.out.join('\n')).toContain(EMAIL)
    expect(after.out.join('\n')).toMatch(/not enrolled/)
    expect(after.text).not.toContain(password)
    inCore(core => core.db.update(user).set({ twoFactorEnabled: true }).run())
    expect((await run(['show'])).out.join('\n')).toMatch(/TOTP:\s+enrolled/)
  })

  it('works with the web app off', async () => {
    expect((await run(['show'], { env: { HOMELINE_DATA_DIR: dir } })).code).toBe(0)
  })
})

describe('owner usage', () => {
  it('refuses unknown or malformed commands', async () => {
    expect((await run([])).code).toBe(64)
    expect((await run(['frobnicate'])).code).toBe(64)
    expect((await run(['create'])).code).toBe(64)
    expect((await run(['show', 'extra'])).code).toBe(64)
  })
})
