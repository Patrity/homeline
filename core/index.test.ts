import { mkdtempSync, rmSync, statSync } from 'node:fs'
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
})
