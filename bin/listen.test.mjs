import { describe, expect, it } from 'vitest'
import { resolveDataDir, resolveListen, resolveMigrationsDir, resolveServerListen } from './listen.mjs'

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

// The server applies these itself when it is started without the launcher, where Nitro reads NITRO_HOST || HOST and NITRO_PORT || PORT.
describe('resolveServerListen', () => {
  it('defaults to loopback and 4747 when nothing is set', () => {
    expect(resolveServerListen({})).toEqual({ host: '127.0.0.1', port: '4747' })
  })
  it('treats blank and whitespace-only values as unset', () => {
    expect(resolveServerListen({ NITRO_HOST: '', HOST: ' ', HOMELINE_HOST: '  ', NITRO_PORT: '', PORT: ' ', HOMELINE_PORT: '' }))
      .toEqual({ host: '127.0.0.1', port: '4747' })
  })
  it('uses the HOMELINE values when neither Nitro variable is set', () => {
    expect(resolveServerListen({ HOMELINE_HOST: '192.0.2.10', HOMELINE_PORT: '5000' })).toEqual({ host: '192.0.2.10', port: '5000' })
  })
  it('leaves a non-blank HOST and PORT in charge, over the HOMELINE values', () => {
    expect(resolveServerListen({ HOST: '192.0.2.11', PORT: '6000', HOMELINE_HOST: '192.0.2.10', HOMELINE_PORT: '5000' }))
      .toEqual({ host: '192.0.2.11', port: '6000' })
    expect(resolveServerListen({ PORT: '0' }).port).toBe('0')
  })
  it('lets NITRO_HOST and NITRO_PORT win over everything, as Nitro does', () => {
    expect(resolveServerListen({ NITRO_HOST: '::1', HOST: '192.0.2.11', HOMELINE_HOST: '192.0.2.10', NITRO_PORT: '7000', PORT: '6000', HOMELINE_PORT: '5000' }))
      .toEqual({ host: '::1', port: '7000' })
  })
  it('falls back to HOST when NITRO_HOST is blank', () => {
    expect(resolveServerListen({ NITRO_HOST: ' ', HOST: '192.0.2.11' }).host).toBe('192.0.2.11')
  })
})

describe('resolveDataDir', () => {
  const launcher = 'file:///opt/homeline/bin/homeline.mjs'
  it('points at the data folder beside the launcher\'s parent when unset or blank, whatever the current directory', () => {
    for (const value of [undefined, '', '   '])
      expect(resolveDataDir({ HOMELINE_DATA_DIR: value }, launcher)).toBe('/opt/homeline/data')
  })
  it('gives the same folder for both launchers', () => {
    expect(resolveDataDir({}, 'file:///opt/homeline/bin/homeline-key.mjs')).toBe(resolveDataDir({}, launcher))
  })
  it('keeps an explicit value', () => {
    expect(resolveDataDir({ HOMELINE_DATA_DIR: '/srv/homeline-data' }, launcher)).toBe('/srv/homeline-data')
  })
})
