import { describe, expect, it, vi } from 'vitest'
import { CATCH_UP_INTERVAL_MS } from '../../core/inbound/catchup'
import type { FakeBackend } from '../../core/backend/fake'
import { createCaller } from '../../core/callers/callers'
import { loadConfig } from '../../core/config'
import { sendMessage } from '../../core/messages/send'
import { createTestCore, person } from '../../core/testing'
import { meta } from '../../core/db/schema'
import { PRUNE_INTERVAL_MS } from '../../core/retention'
import { createPruneTimer, createQueueTimer, healthLine, startInbound, startupLine } from './startup'

const info = { version: '1.9.12', privateApi: true, helperConnected: true, identity: null }

describe('the startup lines', () => {
  it('states the absolute data directory and the backend', () => {
    const config = loadConfig({ HOMELINE_DATA_DIR: '/srv/homeline-data', BLUEBUBBLES_PASSWORD: 'hunter2', BLUEBUBBLES_URL: 'http://127.0.0.1:1234/' })
    expect(startupLine(config)).toBe('[homeline] data directory /srv/homeline-data; using BlueBubbles at http://127.0.0.1:1234')
    expect(startupLine(loadConfig({ HOMELINE_DATA_DIR: '/srv/homeline-data', HOMELINE_BACKEND: 'fake' }))).toBe('[homeline] data directory /srv/homeline-data; using the fake backend')
  })
  it('never puts the password or the query string of the BlueBubbles URL in the line', () => {
    const config = loadConfig({ BLUEBUBBLES_PASSWORD: 'hunter2', BLUEBUBBLES_URL: 'http://user:hunter2@127.0.0.1:1234/base?password=hunter2' })
    expect(startupLine(config)).not.toContain('hunter2')
    expect(startupLine(config)).not.toContain('?')
  })
  it('reports the version for a backend that answered', () => {
    expect(healthLine({ state: 'ok', info })).toBe('[homeline] backend ok (version 1.9.12)')
    expect(healthLine({ state: 'unsupported', info: { ...info, version: '1.9.9' } })).toBe('[homeline] backend unsupported (version 1.9.9)')
    expect(healthLine({ state: 'helper_disconnected', info })).toBe('[homeline] backend helper_disconnected (version 1.9.12)')
  })
  // "down" alone does not tell a wrong password from an unreachable server.
  it('gives the reason a backend is down', () => {
    expect(healthLine({ state: 'down', error: 'BlueBubbles answered HTTP 401: Unauthorized' })).toBe('[homeline] backend down: BlueBubbles answered HTTP 401: Unauthorized')
    expect(healthLine({ state: 'down', error: 'BlueBubbles unreachable (network: ECONNREFUSED)' })).toBe('[homeline] backend down: BlueBubbles unreachable (network: ECONNREFUSED)')
  })
  // The backend scrubs its own errors; the line must be safe even if one arrives unscrubbed.
  it('never prints a password fragment or a URL with a query string, and stays on one short line', () => {
    const line = healthLine({
      state: 'down',
      error: `fetch failed: http://192.0.2.10:1234/api/v1/server/info?password=hunter2&x=1\n again password=hunter2 PASSWORD=hunter2 ${'x'.repeat(1000)}`,
    })
    expect(line).not.toContain('hunter2')
    expect(line).not.toContain('?')
    expect(line).not.toContain('\n')
    expect(line).toContain('http://192.0.2.10:1234/api/v1/server/info')
    expect(line.length).toBeLessThanOrEqual(340)
  })
})

describe('the queue timer', () => {
  const flush = () => new Promise(resolve => setTimeout(resolve, 0))

  // Sends are refused while the last health state is "unsupported"; with nothing queued, only the timer can refresh it.
  it('refreshes the health state, so sends resume after the backend is upgraded without a restart', async () => {
    const core = createTestCore()
    const fake = core.backend as FakeBackend
    const { caller } = createCaller(core, { kind: 'key', name: 'timer-test', permissions: ['send'], recipients: [person] })
    fake.setInfo({ version: '1.9.9' })
    await core.health.check(true)
    expect(await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, {})).toMatchObject({ ok: false, code: 'backend_unsupported' })

    const run = createQueueTimer(core, () => {})
    fake.setInfo({ version: '1.9.12' })
    run(); await flush()
    expect(core.health.last()?.state).toBe('unsupported') // still cached
    core.advance(30_001)
    run(); await flush()
    expect(core.health.last()?.state).toBe('ok')
    expect(await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, {})).toMatchObject({ ok: true, message: { status: 'sent' } })
  })
  it('does not start another health check while one is still pending', async () => {
    const core = createTestCore()
    const fake = core.backend as FakeBackend
    let calls = 0
    let release!: () => void
    const answer = fake.info
    fake.info = async () => {
      calls++
      await new Promise<void>((resolve) => { release = resolve })
      return answer()
    }
    const run = createQueueTimer(core, () => {})
    run(); run(); run(); await flush()
    expect(calls).toBe(1)
    release(); await flush()
    expect(core.health.last()?.state).toBe('ok')
  })
  it('reports a failed tick and keeps running', async () => {
    const core = createTestCore()
    const errors: unknown[] = []
    const run = createQueueTimer(core, err => errors.push(err))
    await core.health.check(true)
    core.db.$client.close()
    run(); await flush()
    expect(errors).toHaveLength(1)
  })
})

describe('the prune timer', () => {
  const eventRows = (core: ReturnType<typeof createTestCore>) => (core.db.$client.prepare('select count(*) as n from events').get() as { n: number }).n
  const addOldEvent = (core: ReturnType<typeof createTestCore>, guid: string) =>
    core.db.$client.prepare('insert into events (kind, at, occurred_at, backend_guid) values (?, ?, ?, ?)')
      .run('message', core.clock().getTime() - 40 * 86_400_000, 0, guid)

  it('prunes after 60 seconds and again an hour later', () => {
    vi.useFakeTimers()
    try {
      const core = createTestCore()
      addOldEvent(core, 'a')
      const stop = createPruneTimer(core, () => {})
      vi.advanceTimersByTime(59_000)
      expect(eventRows(core)).toBe(1)
      vi.advanceTimersByTime(1_000)
      expect(eventRows(core)).toBe(0)
      addOldEvent(core, 'b')
      vi.advanceTimersByTime(PRUNE_INTERVAL_MS - 1)
      expect(eventRows(core)).toBe(1)
      vi.advanceTimersByTime(1)
      expect(eventRows(core)).toBe(0)
      stop()
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('reports a pass that throws and keeps running', () => {
    vi.useFakeTimers()
    try {
      const core = createTestCore()
      const errors: unknown[] = []
      const stop = createPruneTimer(core, err => errors.push(err))
      core.db.$client.close()
      vi.advanceTimersByTime(60_000)
      expect(errors).toHaveLength(1)
      vi.advanceTimersByTime(PRUNE_INTERVAL_MS)
      expect(errors).toHaveLength(2)
      stop()
    }
    finally {
      vi.useRealTimers()
    }
  })

  it('logs one line with the counts only when something was deleted', () => {
    vi.useFakeTimers()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const core = createTestCore()
      const stop = createPruneTimer(core, () => {})
      vi.advanceTimersByTime(60_000)
      expect(info).not.toHaveBeenCalled()
      addOldEvent(core, 'c')
      vi.advanceTimersByTime(PRUNE_INTERVAL_MS)
      expect(info).toHaveBeenCalledExactlyOnceWith('[homeline] pruned 1 events, 0 audit entries, 0 messages')
      stop()
    }
    finally {
      info.mockRestore()
      vi.useRealTimers()
    }
  })

  it('stops when its stop function is called', () => {
    vi.useFakeTimers()
    try {
      const core = createTestCore()
      addOldEvent(core, 'd')
      const stop = createPruneTimer(core, () => {})
      stop()
      vi.advanceTimersByTime(PRUNE_INTERVAL_MS * 2)
      expect(eventRows(core)).toBe(1)
    }
    finally {
      vi.useRealTimers()
    }
  })
})

describe('inbound', () => {
  const flush = () => new Promise(resolve => setTimeout(resolve, 20))
  const cursorRow = (core: ReturnType<typeof createTestCore>) => core.db.select().from(meta).all().find(r => r.key === 'inbound_cursor')
  const eventCount = (core: ReturnType<typeof createTestCore>) => core.db.$client.prepare('select count(*) as n from events').get() as { n: number }

  async function arrive(core: ReturnType<typeof createTestCore>, text = 'hello') {
    const fake = core.backend as FakeBackend
    const m = fake.receive({ from: person.kind === 'address' ? person.address : '+15555550100', text })
    return { fake, guid: m.guid }
  }

  it('runs one catch-up at once, handles a feed event, and records nothing after it is stopped', async () => {
    const core = createTestCore()
    const errors: unknown[] = []
    expect(cursorRow(core)).toBeUndefined()
    const stop = startInbound(core, err => errors.push(err))
    await flush()
    expect(cursorRow(core)).toBeDefined()

    const first = await arrive(core)
    first.fake.emit({ type: 'message', guid: first.guid, tempId: null })
    await flush()
    const recorded = eventCount(core).n

    stop()
    const second = await arrive(core, 'again')
    second.fake.emit({ type: 'message', guid: second.guid, tempId: null })
    await flush()
    expect(eventCount(core).n).toBe(recorded)
    expect(errors).toEqual([])
  })
  it('logs one line when the feed connects and one when it disconnects, and nothing else', async () => {
    const core = createTestCore()
    const lines: string[] = []
    const spy = vi.spyOn(console, 'info').mockImplementation((line: string) => { lines.push(line) })
    try {
      const stop = startInbound(core, () => {})
      const fake = core.backend as FakeBackend
      fake.emit({ type: 'connected' }); await flush()
      fake.emit({ type: 'connected' }); await flush()
      fake.emit({ type: 'disconnected' }); await flush()
      stop()
    }
    finally {
      spy.mockRestore()
    }
    expect(lines).toEqual(['[homeline] feed connected', '[homeline] feed disconnected'])
  })
  it('runs the scan again every interval, and no more after it is stopped', async () => {
    const core = createTestCore()
    const fake = core.backend as FakeBackend
    let scans = 0
    const real = fake.messagesSince.bind(fake)
    fake.messagesSince = (since, limit) => { scans++; return real(since, limit) }
    vi.useFakeTimers()
    try {
      const stop = startInbound(core, () => {})
      await vi.advanceTimersByTimeAsync(0)
      // A fresh database only stores its starting point, so the first run reads nothing from the backend.
      expect(cursorRow(core)).toBeDefined()
      expect(scans).toBe(0)
      await vi.advanceTimersByTimeAsync(CATCH_UP_INTERVAL_MS)
      expect(scans).toBeGreaterThan(0)
      stop()
      const stopped = scans
      await vi.advanceTimersByTimeAsync(CATCH_UP_INTERVAL_MS * 3)
      expect(scans).toBe(stopped)
    }
    finally {
      vi.useRealTimers()
    }
  })
})
