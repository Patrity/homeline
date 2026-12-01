import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { listAudit } from '../core/audit/audit'
import { authenticateKey, getCallerByName } from '../core/callers/callers'
import { loadConfig } from '../core/config'
import { createCore } from '../core/index'
import { runKeyCommand } from './key'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'homeline-key-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function run(argv: string[], env: Record<string, string | undefined> = { HOMELINE_DATA_DIR: dir }) {
  const out: string[] = []
  const err: string[] = []
  const code = runKeyCommand(argv, { out: l => out.push(l), err: l => err.push(l), env })
  return { code, out, err }
}

describe('key command', () => {
  it('creates a key and shows it once', () => {
    const { code, out } = run(['create', 'alerts', '--may', 'send', '--to', '+1 (555) 555-0100', '--per-day', '50'])
    expect(code).toBe(0)
    expect(out.filter(l => /hl_[A-Za-z0-9_-]{43}/.test(l))).toHaveLength(1)
    const shown = run(['show', 'alerts'])
    expect(shown.out.join('\n')).toMatch(/\+15555550100/)
    expect(shown.out.join('\n')).not.toMatch(/hl_/)
  })
  it('shows where a key with events reads from, and nothing for a key without', () => {
    run(['create', 'inbox', '--may', 'events', '--to', '+15555550100'])
    run(['create', 'alerts', '--may', 'send', '--to', '+15555550100'])
    expect(run(['show', 'inbox']).out.join('\n')).toMatch(/^Events from:\s+0$/m)
    expect(run(['show', 'alerts']).out.join('\n')).not.toMatch(/Events from/)
  })
  it('the created key authenticates', () => {
    const { out } = run(['create', 'alerts', '--may', 'send', '--to', '+15555550100'])
    const key = out.join('\n').match(/hl_[A-Za-z0-9_-]{43}/)![0]
    const core = createCore({ config: loadConfig({ HOMELINE_DATA_DIR: dir, HOMELINE_BACKEND: 'fake' }) })
    try {
      expect(authenticateKey(core, key)?.name).toBe('alerts')
    } finally {
      core.db.$client.close()
    }
  })
  // The terminal command is not the owner's web session: its changes are recorded as the system's, one entry each.
  it('records its changes with the system as the actor', () => {
    run(['create', 'alerts', '--may', 'send', '--to', '+15555550100'])
    run(['set', 'alerts', '--per-day', '10'])
    run(['revoke', 'alerts'])
    const core = createCore({ config: loadConfig({ HOMELINE_DATA_DIR: dir, HOMELINE_BACKEND: 'fake' }) })
    try {
      expect(listAudit(core).map(e => [e.action, e.actor])).toEqual([
        ['caller.revoke', { kind: 'system' }], ['caller.update', { kind: 'system' }], ['caller.create', { kind: 'system' }],
      ])
    } finally {
      core.db.$client.close()
    }
  })
  it('refuses a local-format number, the anyone rule, and unknown options', () => {
    const bad = run(['create', 'a', '--to', '555-555-0100'])
    expect(bad.code).toBe(1)
    expect(bad.err.join('\n')).toMatch(/E\.164/)
    expect(run(['create', 'b', '--anyone', '--may', 'send,read']).code).toBe(1)
    expect(run(['create', 'c', '--frobnicate']).code).toBe(64)
    expect(run([]).code).toBe(64)
  })
  it('sets, lists and revokes', () => {
    run(['create', 'alerts', '--may', 'send', '--to', '+15555550100'])
    expect(run(['set', 'alerts', '--per-minute', '10', '--to', '+15555550101']).code).toBe(0)
    const shown = run(['show', 'alerts']).out.join('\n')
    expect(shown).toMatch(/\+15555550101/)
    expect(shown).not.toMatch(/\+15555550100/)
    expect(run(['revoke', 'alerts']).code).toBe(0)
    expect(run(['list']).out.join('\n')).toMatch(/alerts.*revoked/)
    expect(run(['revoke', 'nobody']).code).toBe(1)
  })
  it('works without a BlueBubbles password and finds callers by name only', () => {
    // An id passed as the name must not resolve to the caller that owns it.
    expect(run(['create', 'alerts']).code).toBe(0)
    const id = run(['show', 'alerts']).out.join('\n').match(/clr_\S+/)?.[0]
    expect(id).toBeDefined()
    expect(run(['show', id!]).code).toBe(1)
  })
  it('rejects an unparseable expiry and accepts a date', () => {
    expect(run(['create', 'a', '--expires', 'tomorrow-ish']).code).toBe(64)
    expect(run(['create', 'b', '--expires', '2099-01-01']).code).toBe(0)
    expect(run(['show', 'b']).out.join('\n')).toMatch(/2099-01-01/)
  })
  it('refuses an unknown permission and a repeated --to list', () => {
    expect(run(['create', 'a', '--may', 'shout']).code).toBe(64)
    run(['create', 'b', '--may', 'send', '--to', '+15555550100', '--to', 'chat:abc'])
    const shown = run(['show', 'b']).out.join('\n')
    expect(shown).toMatch(/\+15555550100/)
    expect(shown).toMatch(/chat:abc/)
  })
  it('refuses --anyone together with --to on create and set, and changes nothing', () => {
    const create = run(['create', 'a', '--may', 'send', '--to', '+15555550100', '--anyone'])
    expect(create.code).toBe(64)
    expect(create.err.join('\n')).toMatch(/--anyone cannot be combined with --to/)
    expect(run(['list']).out).toEqual([])
    run(['create', 'b', '--may', 'send', '--to', '+15555550100'])
    const before = run(['show', 'b']).out
    const set = run(['set', 'b', '--to', '+15555550101', '--anyone'])
    expect(set.code).toBe(64)
    expect(set.err.join('\n')).toMatch(/--anyone cannot be combined with --to/)
    expect(run(['show', 'b']).out).toEqual(before)
  })
  it('set --anyone on a key with recipients leaves an empty list', () => {
    // A stale recipient list under anyone would be stored but never enforced.
    run(['create', 'b', '--may', 'send', '--to', '+15555550100'])
    expect(run(['set', 'b', '--anyone']).code).toBe(0)
    const core = createCore({ config: loadConfig({ HOMELINE_DATA_DIR: dir, HOMELINE_BACKEND: 'fake' }) })
    try {
      const caller = getCallerByName(core, 'b')!
      expect(caller.anyone).toBe(true)
      expect(caller.recipients).toEqual([])
      expect(core.db.$client.prepare('select count(*) as n from caller_recipients').get()).toEqual({ n: 0 })
    } finally {
      core.db.$client.close()
    }
  })
  it('warns on err only when the key may message anyone, and shows it plainly', () => {
    const anyone = run(['create', 'a', '--may', 'send', '--anyone'])
    expect(anyone.err).toContain('Warning: this key may message anyone.')
    expect(run(['show', 'a']).out.join('\n')).toMatch(/Talk to:\s+anyone/)
    expect(run(['set', 'a', '--per-day', '5']).err).toContain('Warning: this key may message anyone.')
    const named = run(['create', 'n', '--may', 'send', '--to', '+15555550100'])
    expect(named.err).not.toContain('Warning: this key may message anyone.')
    expect(run(['set', 'n', '--per-day', '5']).err).not.toContain('Warning: this key may message anyone.')
  })
  // A key created in one data directory is unknown to a server reading another, so every run says which one it used.
  it('states the absolute data directory on err, once, before its result', () => {
    const lines: string[] = []
    const code = runKeyCommand(['create', 'n', '--may', 'send', '--to', '+15555550100'], {
      out: l => lines.push(`out ${l}`),
      err: l => lines.push(`err ${l}`),
      env: { HOMELINE_DATA_DIR: dir },
    })
    expect(code).toBe(0)
    expect(lines[0]).toBe(`err Data directory: ${dir}`)
    expect(lines.filter(l => l.startsWith('err '))).toHaveLength(1)
    for (const argv of [['list'], ['show', 'n'], ['set', 'n', '--per-day', '5'], ['revoke', 'n'], ['show', 'nobody']])
      expect(run(argv).err[0]).toBe(`Data directory: ${dir}`)
  })
  it('states a relative data directory in full', () => {
    const fromHere = relative(process.cwd(), dir)
    expect(isAbsolute(fromHere)).toBe(false)
    expect(run(['list'], { HOMELINE_DATA_DIR: fromHere }).err).toEqual([`Data directory: ${dir}`])
  })
  it('set with no options changes nothing', () => {
    run(['create', 'b', '--may', 'send', '--to', '+15555550100'])
    const before = run(['show', 'b']).out
    expect(run(['set', 'b']).code).toBe(0)
    expect(run(['show', 'b']).out).toEqual(before)
  })
})
