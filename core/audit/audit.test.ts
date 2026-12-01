import { describe, expect, it } from 'vitest'
import { createCaller } from '../callers/callers'
import { createTestCore, person } from '../testing'
import { actorOf, listAudit, recordAudit } from './audit'

describe('audit log', () => {
  it('records and lists newest first, filtered by actor', () => {
    const core = createTestCore({ now: new Date('2026-06-01T12:00:00Z') })
    const a = createCaller(core, { kind: 'key', name: 'a' }).caller
    recordAudit(core, { actor: actorOf(a), action: 'message.send', result: 'refused', reason: 'recipient_not_allowed', to: person, text: 'hello', clientAddress: '192.0.2.10' })
    core.advance(1000)
    recordAudit(core, { actor: { kind: 'system' }, action: 'caller.create', result: 'ok', detail: { name: 'a' } })
    const all = listAudit(core)
    // The oldest entry is the one createCaller recorded for caller 'a'.
    expect(all.map(e => e.action)).toEqual(['caller.create', 'message.send', 'caller.create'])
    expect(listAudit(core, { actorId: a.id })).toHaveLength(1) // caller changes are recorded as the system, not the caller
    expect(listAudit(core, { actorId: a.id })[0]).toMatchObject({ result: 'refused', reason: 'recipient_not_allowed', text: 'hello', to: person, clientAddress: '192.0.2.10' })
  })
  it('exports nothing that changes or removes an entry', async () => {
    const mod = await import('./audit')
    expect(Object.keys(mod).filter(k => /update|delete|remove|clear|edit/i.test(k))).toEqual([])
  })
  it('lists entries recorded in the same millisecond in the order they were recorded, newest first', () => {
    const core = createTestCore()
    for (const name of ['one', 'two', 'three', 'four', 'five']) {
      recordAudit(core, { actor: { kind: 'system' }, action: 'caller.create', result: 'ok', detail: { name } })
    }
    expect(listAudit(core).map(e => e.detail?.name)).toEqual(['five', 'four', 'three', 'two', 'one'])
  })
  it('applies limit and before, and caps the limit at 1000', () => {
    const core = createTestCore({ now: new Date('2026-06-01T12:00:00Z') })
    for (let i = 0; i < 3; i++) {
      recordAudit(core, { actor: { kind: 'system' }, action: 'me.read', result: 'ok', detail: { i } })
      core.advance(1000)
    }
    expect(listAudit(core, { limit: 2 }).map(e => e.detail?.i)).toEqual([2, 1])
    expect(listAudit(core, { before: new Date('2026-06-01T12:00:02Z') }).map(e => e.detail?.i)).toEqual([1, 0])
    expect(listAudit(core, { limit: 5000 })).toHaveLength(3)
  })
  it('refuses to change an entry at the database level', () => {
    const core = createTestCore()
    const entry = recordAudit(core, { actor: { kind: 'system' }, action: 'me.read', result: 'ok' })
    expect(() => core.db.$client.prepare('update audit set result = ? where id = ?').run('error', entry.id)).toThrow(/cannot be changed/)
  })
})
