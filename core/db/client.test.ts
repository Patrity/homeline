import { describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { migrate, openDb } from './client'
import { nextLocalMidnight, startOfLocalDay } from '../clock'
import { newId } from '../ids'

describe('database', () => {
  it('migrates an empty database and is idempotent', () => {
    const db = openDb(':memory:')
    migrate(db); migrate(db)
    const names = db.all<{ name: string }>(sql`select name from sqlite_master where type = 'table'`).map(r => r.name)
    for (const t of ['callers', 'caller_recipients', 'messages', 'idempotency_keys', 'audit']) expect(names).toContain(t)
  })
  it('enforces foreign keys', () => {
    const db = openDb(':memory:'); migrate(db)
    expect(() => db.run(sql`insert into caller_recipients (caller_id, kind, value) values ('nope', 'address', '+15555550100')`)).toThrow()
  })
  it('refuses to change an audit entry', () => {
    const db = openDb(':memory:'); migrate(db)
    db.run(sql`insert into audit (id, at, actor_kind, actor_name, action, result) values ('aud_1', 1, 'system', 'system', 'test', 'ok')`)
    // drizzle wraps the driver error; the trigger's message is on `cause`
    expect(() => db.run(sql`update audit set action = 'changed' where id = 'aud_1'`)).toThrow(expect.objectContaining({ cause: expect.objectContaining({ message: expect.stringMatching(/cannot be changed/) }) }))
  })
})

describe('ids and clock', () => {
  it('makes prefixed ids that do not collide', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newId('msg')))
    expect(ids.size).toBe(1000)
    expect([...ids][0]).toMatch(/^msg_[a-z2-7]{20}$/)
  })
  it('finds local midnight on either side of a moment', () => {
    const now = new Date(2026, 5, 15, 13, 30)
    expect(startOfLocalDay(now)).toEqual(new Date(2026, 5, 15, 0, 0))
    expect(nextLocalMidnight(now)).toEqual(new Date(2026, 5, 16, 0, 0))
  })
})
