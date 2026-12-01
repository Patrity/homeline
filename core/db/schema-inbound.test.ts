import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { migrate, openDb } from './client'

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), 'migrations')
const cleanup: string[] = []
afterEach(() => { for (const d of cleanup.splice(0)) rmSync(d, { recursive: true, force: true }) })

function freshDb() {
  const db = openDb(':memory:')
  migrate(db)
  return db
}

function insertEvent(db: ReturnType<typeof freshDb>, kind: string, fields: { backendGuid?: string; messageId?: string } = {}) {
  db.run(sql`insert into events (kind, at, occurred_at, backend_guid, message_id) values (${kind}, 1, 1, ${fields.backendGuid ?? null}, ${fields.messageId ?? null})`)
}

describe('inbound schema', () => {
  it('creates events and meta, and events holds no message text', () => {
    const db = freshDb()
    const names = db.all<{ name: string }>(sql`select name from sqlite_master where type = 'table'`).map(r => r.name)
    expect(names).toContain('events')
    expect(names).toContain('meta')
    const columns = db.all<{ name: string }>(sql`select name from pragma_table_info('events')`).map(r => r.name)
    expect(columns).not.toContain('text')
    expect(columns).not.toContain('body')
  })

  it('refuses two events of one kind for one backend guid', () => {
    const db = freshDb()
    insertEvent(db, 'message', { backendGuid: 'g1' })
    expect(() => insertEvent(db, 'message', { backendGuid: 'g1' })).toThrow()
    insertEvent(db, 'tapback', { backendGuid: 'g1' }) // another kind may share the guid
  })

  it('allows only one delivered and one read event per Homeline message', () => {
    const db = freshDb()
    insertEvent(db, 'delivered', { messageId: 'msg_1' })
    expect(() => insertEvent(db, 'delivered', { messageId: 'msg_1' })).toThrow()
    insertEvent(db, 'read', { messageId: 'msg_1' })
    expect(() => insertEvent(db, 'read', { messageId: 'msg_1' })).toThrow()
  })

  it('allows several tapbacks that point at one Homeline message', () => {
    const db = freshDb()
    insertEvent(db, 'tapback', { backendGuid: 'g1', messageId: 'msg_1' })
    insertEvent(db, 'tapback', { backendGuid: 'g2', messageId: 'msg_1' })
    const n = db.get<{ n: number }>(sql`select count(*) as n from events where message_id = 'msg_1'`)
    expect(n.n).toBe(2)
  })

  it('numbers events in insertion order', () => {
    const db = freshDb()
    insertEvent(db, 'message', { backendGuid: 'a' })
    insertEvent(db, 'message', { backendGuid: 'b' })
    insertEvent(db, 'message', { backendGuid: 'c' })
    const seqs = db.all<{ seq: number }>(sql`select seq from events order by rowid`).map(r => r.seq)
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y))
    expect(new Set(seqs).size).toBe(3)
  })

  it('stores meta values by key', () => {
    const db = freshDb()
    db.run(sql`insert into meta (key, value) values ('cursor', '5')`)
    expect(() => db.run(sql`insert into meta (key, value) values ('cursor', '6')`)).toThrow()
  })

  it('keeps the rows of a database built by the first migration alone, and adds the new columns', () => {
    // Copy the migrations folder with only 0000 in its journal, migrate with that, then with the full folder.
    const dir = mkdtempSync(join(tmpdir(), 'homeline-mig0-'))
    cleanup.push(dir)
    mkdirSync(join(dir, 'meta'))
    const journal = JSON.parse(readFileSync(join(migrationsDir, 'meta', '_journal.json'), 'utf8'))
    const first = journal.entries[0]
    writeFileSync(join(dir, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries: [first] }))
    cpSync(join(migrationsDir, `${first.tag}.sql`), join(dir, `${first.tag}.sql`))

    const db = openDb(':memory:')
    migrate(db, dir)
    db.run(sql`insert into callers (id, name, kind, key_hash, permissions, rate_per_minute, daily_cap, max_length, created_at) values ('cal_1', 'old', 'key', 'h', '[]', 5, 30, 1500, 1)`)
    db.run(sql`insert into messages (id, caller_id, to_kind, to_value, text, status, temp_id, accepted_at, expires_at, next_attempt_at) values ('msg_1', 'cal_1', 'address', '+15555550100', 'hi', 'sent', 't1', 1, 2, 1)`)

    migrate(db)

    const caller = db.get<{ name: string; events_cursor: number }>(sql`select name, events_cursor from callers where id = 'cal_1'`)
    expect(caller).toEqual({ name: 'old', events_cursor: 0 })
    const message = db.get<{ text: string; delivered_at: number | null; read_at: number | null }>(sql`select text, delivered_at, read_at from messages where id = 'msg_1'`)
    expect(message).toEqual({ text: 'hi', delivered_at: null, read_at: null })
  })
})
