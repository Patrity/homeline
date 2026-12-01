import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { findMigrationsFolder } from './client'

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
  it('names the paths it tried when nothing is found', () => {
    const start = nested(1)
    const cwd = join(root, 'project')
    expect(() => findMigrationsFolder(start, cwd)).toThrow(new RegExp(join(start, 'migrations').replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')))
    expect(() => findMigrationsFolder(start, cwd)).toThrow(/homeline-migrations/)
    expect(() => findMigrationsFolder(start, cwd)).toThrow(/core/)
  })
})
