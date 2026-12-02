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

const OAUTH_TABLES = ['jwks', 'oauth_access_token', 'oauth_client', 'oauth_client_assertion', 'oauth_client_resource', 'oauth_consent', 'oauth_refresh_token', 'oauth_resource']

function tables(db: ReturnType<typeof openDb>): string[] {
  return db.all<{ name: string }>(sql`select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '__drizzle%'`).map(r => r.name).sort()
}

// A deployment that already has an owner, keys and messages upgrades in place: the OAuth migration only adds.
describe('the OAuth migration', () => {
  it('adds the OAuth tables and the caller column to a database in use, and keeps its user, key and message', () => {
    // Copy the migrations folder with every migration before the OAuth one in its journal, migrate with that, then
    // with the full folder.
    const dir = mkdtempSync(join(tmpdir(), 'homeline-mig-oauth-'))
    cleanup.push(dir)
    mkdirSync(join(dir, 'meta'))
    const journal = JSON.parse(readFileSync(join(migrationsDir, 'meta', '_journal.json'), 'utf8')) as { entries: Array<{ tag: string }> }
    const oauthIndex = journal.entries.findIndex(e => readFileSync(join(migrationsDir, `${e.tag}.sql`), 'utf8').includes('CREATE TABLE `oauth_client`'))
    expect(oauthIndex).toBeGreaterThan(0)
    const before = journal.entries.slice(0, oauthIndex)
    writeFileSync(join(dir, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries: before }))
    for (const entry of before) cpSync(join(migrationsDir, `${entry.tag}.sql`), join(dir, `${entry.tag}.sql`))

    const db = openDb(':memory:')
    migrate(db, dir)
    const tablesBefore = tables(db)
    db.run(sql`insert into user (id, name, email, two_factor_enabled) values ('usr_1', 'Owner', 'owner@example.com', 1)`)
    db.run(sql`insert into callers (id, name, kind, key_hash, permissions, rate_per_minute, daily_cap, max_length, created_at) values ('cal_1', 'alerts', 'key', 'h', '["send"]', 5, 30, 1500, 1)`)
    db.run(sql`insert into messages (id, caller_id, to_kind, to_value, text, status, temp_id, accepted_at, expires_at, next_attempt_at) values ('msg_1', 'cal_1', 'address', '+15555550100', 'hi', 'sent', 't1', 1, 2, 1)`)

    migrate(db)

    expect(tables(db)).toEqual([...tablesBefore, ...OAUTH_TABLES].sort())
    expect(db.get(sql`select email, two_factor_enabled as totp from user where id = 'usr_1'`)).toEqual({ email: 'owner@example.com', totp: 1 })
    expect(db.get(sql`select name, key_hash as hash, oauth_client_id as client from callers where id = 'cal_1'`)).toEqual({ name: 'alerts', hash: 'h', client: null })
    expect(db.get(sql`select text, status from messages where id = 'msg_1'`)).toEqual({ text: 'hi', status: 'sent' })
    expect(db.all(sql`pragma foreign_key_check`)).toEqual([])

    // One caller per OAuth client; any number of keys without one.
    db.run(sql`insert into callers (id, name, kind, permissions, rate_per_minute, daily_cap, max_length, created_at, oauth_client_id) values ('cal_2', 'connector', 'oauth', '[]', 5, 30, 1500, 1, 'https://client.example.com/metadata.json')`)
    expect(() => db.run(sql`insert into callers (id, name, kind, permissions, rate_per_minute, daily_cap, max_length, created_at, oauth_client_id) values ('cal_3', 'again', 'oauth', '[]', 5, 30, 1500, 1, 'https://client.example.com/metadata.json')`)).toThrow()
    db.run(sql`insert into callers (id, name, kind, key_hash, permissions, rate_per_minute, daily_cap, max_length, created_at) values ('cal_4', 'other', 'key', 'h2', '[]', 5, 30, 1500, 1)`)
  })

  it('only creates tables, indexes and the one column: nothing existing is rebuilt or dropped', () => {
    const journal = JSON.parse(readFileSync(join(migrationsDir, 'meta', '_journal.json'), 'utf8')) as { entries: Array<{ tag: string }> }
    const migration = journal.entries.map(e => readFileSync(join(migrationsDir, `${e.tag}.sql`), 'utf8')).find(text => text.includes('CREATE TABLE `oauth_client`'))!
    const statements = migration.split('--> statement-breakpoint').map(s => s.trim()).filter(Boolean)
    for (const statement of statements) {
      const allowed = /^CREATE TABLE `(jwks|oauth_[a-z_]+)`/.test(statement)
        || /^CREATE (UNIQUE )?INDEX `\w+` ON `(oauth_[a-z_]+)`/.test(statement)
        || statement === 'ALTER TABLE `callers` ADD `oauth_client_id` text;'
        || statement === 'CREATE UNIQUE INDEX `callers_oauth_client_id_unique` ON `callers` (`oauth_client_id`);'
      expect(allowed, statement.split('\n')[0]).toBe(true)
    }
    expect(statements.filter(s => s.startsWith('CREATE TABLE'))).toHaveLength(OAUTH_TABLES.length)
  })
})
