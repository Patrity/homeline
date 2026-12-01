import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { loadConfig } from './config'
import { createCore } from './index'

let parent: string | undefined

afterEach(() => {
  if (parent) rmSync(parent, { recursive: true, force: true })
  parent = undefined
})

describe('createCore', () => {
  // The server and the key command both open the database through createCore, so both must create a missing data directory the same way.
  it('creates a missing data directory, readable by the owner only, and migrates the database in it', () => {
    parent = mkdtempSync(join(tmpdir(), 'homeline-core-'))
    const dataDir = join(parent, 'nested', 'data')
    const core = createCore({ config: loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_DATA_DIR: dataDir }) })
    try {
      expect(statSync(dataDir).mode & 0o777).toBe(0o700)
      expect(statSync(join(dataDir, 'homeline.db')).isFile()).toBe(true)
      expect(core.db.$client.prepare(`select count(*) as n from sqlite_master where name = 'callers'`).get()).toEqual({ n: 1 })
    }
    finally {
      core.db.$client.close()
    }
  })

  const mode = (path: string) => statSync(path).mode & 0o777

  // The database holds key hashes and the text of every message sent: no other user of the machine may read it.
  it('makes the database file, and its write-ahead files, readable by the owner only', () => {
    parent = mkdtempSync(join(tmpdir(), 'homeline-core-'))
    const dataDir = join(parent, 'data')
    const core = createCore({ config: loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_DATA_DIR: dataDir }) })
    try {
      const file = join(dataDir, 'homeline.db')
      expect(mode(file)).toBe(0o600)
      core.db.$client.prepare(`insert into callers (id, name, kind, permissions, rate_per_minute, daily_cap, max_length, created_at) values ('clr_x', 'x', 'key', '[]', 1, 1, 1, 0)`).run()
      expect(existsSync(`${file}-wal`)).toBe(true)
      expect(existsSync(`${file}-shm`)).toBe(true)
      expect(mode(`${file}-wal`)).toBe(0o600)
      expect(mode(`${file}-shm`)).toBe(0o600)
    }
    finally {
      core.db.$client.close()
    }
  })
  it('tightens a database file that an earlier version left readable by others', () => {
    parent = mkdtempSync(join(tmpdir(), 'homeline-core-'))
    const dataDir = join(parent, 'data')
    const config = loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_DATA_DIR: dataDir })
    createCore({ config }).db.$client.close()
    chmodSync(join(dataDir, 'homeline.db'), 0o644)
    const core = createCore({ config })
    try {
      expect(mode(join(dataDir, 'homeline.db'))).toBe(0o600)
    }
    finally {
      core.db.$client.close()
    }
  })
  it('leaves the mode of a data directory it did not create alone', () => {
    parent = mkdtempSync(join(tmpdir(), 'homeline-core-'))
    const dataDir = join(parent, 'data')
    mkdirSync(dataDir, { mode: 0o755 })
    chmodSync(dataDir, 0o755)
    const core = createCore({ config: loadConfig({ HOMELINE_BACKEND: 'fake', HOMELINE_DATA_DIR: dataDir }) })
    try {
      expect(mode(dataDir)).toBe(0o755)
      expect(mode(join(dataDir, 'homeline.db'))).toBe(0o600)
    }
    finally {
      core.db.$client.close()
    }
  })
})
