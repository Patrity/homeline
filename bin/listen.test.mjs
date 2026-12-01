import { describe, expect, it } from 'vitest'
import { resolveListen, resolveMigrationsDir } from './listen.mjs'

describe('resolveListen', () => {
  it('defaults to loopback and 4747 when nothing is set', () => {
    expect(resolveListen({})).toEqual({ host: '127.0.0.1', port: '4747' })
  })
  it('treats a blank or whitespace-only HOMELINE_HOST as unset', () => {
    expect(resolveListen({ HOMELINE_HOST: '' }).host).toBe('127.0.0.1')
    expect(resolveListen({ HOMELINE_HOST: '   ' }).host).toBe('127.0.0.1')
  })
  it('treats a blank HOMELINE_PORT as unset', () => {
    expect(resolveListen({ HOMELINE_PORT: '' }).port).toBe('4747')
    expect(resolveListen({ HOMELINE_PORT: '  ' }).port).toBe('4747')
  })
  it('treats a blank NITRO_HOST and NITRO_PORT as unset', () => {
    expect(resolveListen({ NITRO_HOST: '', NITRO_PORT: '' })).toEqual({ host: '127.0.0.1', port: '4747' })
    expect(resolveListen({ NITRO_HOST: ' ', NITRO_PORT: ' ' })).toEqual({ host: '127.0.0.1', port: '4747' })
  })
  it('uses explicit HOMELINE values', () => {
    expect(resolveListen({ HOMELINE_HOST: '192.0.2.10', HOMELINE_PORT: '5000' })).toEqual({ host: '192.0.2.10', port: '5000' })
  })
  it('lets an explicit NITRO value win over the HOMELINE value', () => {
    expect(resolveListen({ NITRO_HOST: '::1', HOMELINE_HOST: '192.0.2.10', NITRO_PORT: '6000', HOMELINE_PORT: '5000' }))
      .toEqual({ host: '::1', port: '6000' })
  })
})

describe('resolveMigrationsDir', () => {
  const launcher = 'file:///opt/homeline/bin/homeline.mjs'
  it('points at the built server\'s migrations beside the launcher when unset or blank', () => {
    for (const value of [undefined, '', '   '])
      expect(resolveMigrationsDir({ HOMELINE_MIGRATIONS_DIR: value }, launcher)).toBe('/opt/homeline/.output/server/homeline-migrations')
  })
  it('keeps an explicit value', () => {
    expect(resolveMigrationsDir({ HOMELINE_MIGRATIONS_DIR: '/srv/migrations' }, launcher)).toBe('/srv/migrations')
  })
})
