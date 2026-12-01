import { describe, expect, it } from 'vitest'
import { createTestCore, person } from '../testing'
import type { FakeBackend } from './fake'
import { versionAtLeast } from './health'

describe('health', () => {
  it('compares versions numerically', () => {
    expect(versionAtLeast('1.9.12', '1.9.12')).toBe(true)
    expect(versionAtLeast('1.10.0', '1.9.12')).toBe(true)
    expect(versionAtLeast('1.9.9', '1.9.12')).toBe(false)
    expect(versionAtLeast('garbage', '1.9.12')).toBe(false)
  })

  it('reports each state and never throws', async () => {
    const core = createTestCore()
    const fake = core.backend as FakeBackend
    expect(core.health.last()).toBeNull()
    expect((await core.health.check(true)).state).toBe('ok')
    fake.setInfo({ version: '1.9.9' })
    expect((await core.health.check(true)).state).toBe('unsupported')
    fake.setInfo({ version: '1.9.12', helperConnected: false })
    expect((await core.health.check(true)).state).toBe('helper_disconnected')
    fake.setInfo({ helperConnected: true, privateApi: false })
    expect((await core.health.check(true)).state).toBe('helper_disconnected')
    fake.setInfo('down')
    expect((await core.health.check(true)).state).toBe('down')
    expect(core.health.last()?.state).toBe('down')
  })

  it('caches for 30 seconds', async () => {
    const core = createTestCore()
    const fake = core.backend as FakeBackend
    await core.health.check(true)
    fake.setInfo('down')
    expect((await core.health.check()).state).toBe('ok')
    core.advance(30_001)
    expect((await core.health.check()).state).toBe('down')
  })

  it('treats a cached check from the future as expired', async () => {
    // A clock that moves backwards must not keep serving an old result.
    const core = createTestCore()
    const fake = core.backend as FakeBackend
    await core.health.check(true)
    fake.setInfo('down')
    core.advance(-3_600_000)
    expect((await core.health.check()).state).toBe('down')
  })

  it('the fake models a send whose reply was lost', async () => {
    const core = createTestCore()
    const fake = core.backend as FakeBackend
    fake.script('accepted-then-ambiguous')
    expect((await fake.sendText({ to: person, text: 'hi', tempId: 't1' })).kind).toBe('ambiguous')
    expect(await fake.findOwnMessage({ to: person, text: 'hi', since: new Date(0) })).toBe(fake.sent[0].guid)
  })
})
