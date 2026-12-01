import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findMigrationsFolder, migrate, MigrationsNotFound, openDb } from './client'

let root: string

function makeMigrations(dir: string) {
  mkdirSync(join(dir, 'meta'), { recursive: true })
  writeFileSync(join(dir, 'meta', '_journal.json'), '{}')
  return dir
}

function nested(levels: number) {
  const dir = join(root, ...Array.from({ length: levels }, (_, i) => `d${i}`))
  mkdirSync(dir, { recursive: true })
  return dir
}

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'homeline-mig-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

describe('findMigrationsFolder', () => {
  it('prefers migrations beside the running file', () => {
    const start = nested(3)
    const beside = makeMigrations(join(start, 'migrations'))
    makeMigrations(join(root, 'homeline-migrations'))
    expect(findMigrationsFolder(start, join(root, 'cwd'))).toBe(beside)
  })
  it('finds homeline-migrations three levels up', () => {
    const start = nested(3)
    const built = makeMigrations(join(root, 'd0', 'homeline-migrations'))
    expect(findMigrationsFolder(start, join(root, 'cwd'))).toBe(built)
  })
  it('does not look more than four parents up', () => {
    const start = nested(5)
    makeMigrations(join(root, 'homeline-migrations'))
    expect(() => findMigrationsFolder(start, join(root, 'cwd'))).toThrow()
  })
  it('ignores a plain migrations folder in a parent directory', () => {
    const start = nested(2)
    makeMigrations(join(root, 'd0', 'migrations'))
    expect(() => findMigrationsFolder(start, join(root, 'cwd'))).toThrow()
  })
  it('falls back to core/db/migrations under the working directory', () => {
    const start = nested(2)
    const cwd = join(root, 'project')
    const dev = makeMigrations(join(cwd, 'core', 'db', 'migrations'))
    expect(findMigrationsFolder(start, cwd)).toBe(dev)
  })
  // `node .output/server/index.mjs` from any directory: the bundle cannot see its own path while plugins run, but the entry script's directory is known.
  it('finds homeline-migrations beside the entry script', () => {
    const start = nested(5)
    const entry = join(root, 'output', 'server')
    const built = makeMigrations(join(entry, 'homeline-migrations'))
    expect(findMigrationsFolder(start, join(root, 'cwd'), entry)).toBe(built)
  })
  it('tries the entry directory after the folder beside the running file and before the walk up', () => {
    const start = nested(3)
    const entry = join(root, 'output', 'server')
    const entryFolder = makeMigrations(join(entry, 'homeline-migrations'))
    makeMigrations(join(root, 'd0', 'homeline-migrations'))
    expect(findMigrationsFolder(start, join(root, 'cwd'), entry)).toBe(entryFolder)
    const beside = makeMigrations(join(start, 'migrations'))
    expect(findMigrationsFolder(start, join(root, 'cwd'), entry)).toBe(beside)
  })
  it('names the paths it tried when nothing is found', () => {
    const start = nested(1)
    const cwd = join(root, 'project')
    expect(() => findMigrationsFolder(start, cwd)).toThrow(new RegExp(join(start, 'migrations').replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')))
    expect(() => findMigrationsFolder(start, cwd)).toThrow(/homeline-migrations/)
    expect(() => findMigrationsFolder(start, cwd)).toThrow(/core/)
  })
})

describe('migrate with an explicit folder', () => {
  it('uses the folder as given', () => {
    const db = openDb(':memory:')
    migrate(db, fileURLToPath(new URL('./migrations', import.meta.url)))
    expect(db.$client.prepare(`select count(*) as n from sqlite_master where name = 'callers'`).get()).toEqual({ n: 1 })
  })
  it('fails, naming the path, when the folder has no journal', () => {
    const empty = join(root, 'not-migrations')
    mkdirSync(empty)
    expect(() => migrate(openDb(':memory:'), empty)).toThrow(MigrationsNotFound)
    expect(() => migrate(openDb(':memory:'), empty)).toThrow(empty)
  })
})
