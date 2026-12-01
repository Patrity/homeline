import { describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTestCore, person } from '../testing'
import type { FakeBackend } from '../backend/fake'
import { createCaller } from '../callers/callers'
import { events, meta } from '../db/schema'
import { attempt, enqueue, loadMessage } from '../messages/queue'
import { CATCH_UP_MAX_LOOKBACK_MS, CATCH_UP_OVERLAP_MS, CATCH_UP_PAGE, catchUp } from './catchup'
import { handleFeedEvent } from './feed'

function setup() {
  const core = createTestCore()
  const fake = core.backend as FakeBackend
  const cursor = () => {
    const r = core.db.select().from(meta).where(eq(meta.key, 'inbound_cursor')).get()
    return r ? Number(r.value) : null
  }
  const allEvents = () => core.db.select().from(events).all()
  const sendOne = async () => {
    const { caller } = createCaller(core, { kind: 'key', name: `k${Math.random()}`, permissions: ['send'], recipients: [person] })
    // Expires after the scan's overlap plus the time moveCursorPast advances, so a test that moves the clock past the overlap still has a live message.
    const m = enqueue(core, { callerId: caller.id, to: person, text: 'outbound', expiresAt: new Date(core.clock().getTime() + 3 * 3_600_000) })
    return attempt(core, m.id)
  }
  /** Moves the cursor well past anything sent so far, so the scan's overlap no longer reaches it and only the refresh can see it. */
  const moveCursorPast = async () => {
    core.advance(CATCH_UP_OVERLAP_MS + 60_000)
    fake.receive({ from: person.address })
    await catchUp(core)
  }
  return { core, fake, cursor, allEvents, sendOne, moveCursorPast }
}

describe('catchUp', () => {
  it('stores a cursor on the first run and records nothing, though older messages exist', async () => {
    const { core, fake, cursor, allEvents } = setup()
    fake.receive({ from: person.address })
    const r = await catchUp(core)
    expect(r).toEqual({ scanned: 0, recorded: 0, refreshed: 0 })
    expect(cursor()).toBe(core.clock().getTime())
    expect(allEvents()).toHaveLength(0)
  })

  it('records a message received after the first run and moves the cursor to its time', async () => {
    const { core, fake, cursor, allEvents } = setup()
    await catchUp(core)
    core.advance(10_000)
    const m = fake.receive({ from: person.address })
    const r = await catchUp(core)
    expect(r.recorded).toBe(1)
    expect(allEvents()).toHaveLength(1)
    expect(cursor()).toBe(m.createdAt.getTime())
  })

  // The feed and the scan can both see a message; callers must see it once.
  it('gives one event when the feed and the scan see the same message', async () => {
    const { core, fake, allEvents } = setup()
    await catchUp(core)
    core.advance(1000)
    const m = fake.receive({ from: person.address })
    await handleFeedEvent(core, { type: 'message', guid: m.guid, tempId: null })
    await catchUp(core)
    expect(allEvents()).toHaveLength(1)
  })

  it('records 250 messages across pages in one run', async () => {
    const { core, fake, allEvents } = setup()
    await catchUp(core)
    for (let i = 0; i < 250; i++) {
      core.advance(10)
      fake.receive({ from: person.address })
    }
    const r = await catchUp(core)
    expect(allEvents()).toHaveLength(250)
    expect(r.recorded).toBe(250)
  })

  it('stops when a page full of messages shares one timestamp, rather than looping', async () => {
    const { core, fake, allEvents } = setup()
    await catchUp(core)
    core.advance(1000)
    for (let i = 0; i < 120; i++) fake.receive({ from: person.address })
    await catchUp(core)
    // Only the first page is reachable from one timestamp; the point is that the run ends.
    expect(allEvents().length).toBeGreaterThanOrEqual(100)
  })

  it('returns zeros, keeps the cursor and does not throw with reads down', async () => {
    const { core, fake, cursor } = setup()
    await catchUp(core)
    const before = cursor()
    core.advance(1000)
    fake.receive({ from: person.address })
    fake.setReadsDown(true)
    expect(await catchUp(core)).toEqual({ scanned: 0, recorded: 0, refreshed: 0 })
    expect(cursor()).toBe(before)
  })

  it('does not scan a message older than the lookback', async () => {
    const { core, fake, allEvents } = setup()
    const old = fake.receive({ from: person.address })
    await catchUp(core) // cursor = now
    core.advance(CATCH_UP_MAX_LOOKBACK_MS + 60_000)
    const r = await catchUp(core)
    expect(r.scanned).toBe(0)
    expect(allEvents().some(e => e.backendGuid === old.guid)).toBe(false)
  })

  it('scans once when two calls overlap', async () => {
    const { core, fake } = setup()
    await catchUp(core)
    core.advance(1000)
    fake.receive({ from: person.address })
    const [a, b] = await Promise.all([catchUp(core), catchUp(core)])
    expect([a.scanned, b.scanned].sort()).toEqual([0, 1])
    expect(core.state.catchingUp).toBe(false)
  })

  it('marks a sent message delivered through the refresh when the feed was down', async () => {
    const { core, fake, sendOne, moveCursorPast } = setup()
    await catchUp(core)
    const msg = await sendOne()
    await moveCursorPast()
    fake.patch(msg.backendGuid!, { deliveredAt: core.clock() })
    const r = await catchUp(core)
    expect(r.refreshed).toBe(1)
    expect(loadMessage(core, msg.id)!.status).toBe('delivered')
  })

  it('puts a sent message whose held copy carries an error back in the queue, through the refresh', async () => {
    const { core, fake, sendOne, moveCursorPast } = setup()
    await catchUp(core)
    const msg = await sendOne()
    await moveCursorPast()
    fake.patch(msg.backendGuid!, { error: 22 })
    const r = await catchUp(core)
    expect(r.refreshed).toBe(1)
    const row = loadMessage(core, msg.id)!
    expect(row.status).toBe('queued')
    expect(row.backendGuid).toBeNull()
  })

  it('goes on to the next refresh when one message is gone', async () => {
    const { core, fake, sendOne, moveCursorPast } = setup()
    await catchUp(core)
    const first = await sendOne()
    core.advance(1000)
    const second = await sendOne()
    await moveCursorPast()
    fake.inbox.splice(fake.inbox.findIndex(m => m.guid === first.backendGuid), 1)
    fake.patch(second.backendGuid!, { deliveredAt: core.clock() })
    const r = await catchUp(core)
    expect(r.refreshed).toBe(1)
    expect(loadMessage(core, second.id)!.status).toBe('delivered')
    expect(loadMessage(core, first.id)!.status).toBe('sent')
  })

  it('never moves the cursor past now when a message is dated in the future', async () => {
    const { core, fake, cursor } = setup()
    await catchUp(core)
    const start = cursor()!
    core.advance(1000)
    const future = fake.receive({ from: person.address })
    future.createdAt = new Date(core.clock().getTime() + 3_600_000)
    fake.inbox[fake.inbox.length - 1]!.createdAt = future.createdAt
    await catchUp(core)
    expect(cursor()).toBeLessThanOrEqual(core.clock().getTime())
    expect(cursor()).toBeGreaterThanOrEqual(start)
  })

  it('never moves the cursor backwards', async () => {
    const { core, fake, cursor } = setup()
    await catchUp(core)
    core.advance(5000)
    fake.receive({ from: person.address })
    await catchUp(core)
    const after = cursor()!
    core.advance(1000)
    await catchUp(core) // rescans the overlap; same message only
    expect(cursor()).toBeGreaterThanOrEqual(after)
  })
  // Sends that never change must not crowd a newer send out of the refresh.
  it('refreshes the newest sent messages first, so old unchanged sends do not hide a recent one', async () => {
    const { core, sendOne, fake, moveCursorPast } = setup()
    await catchUp(core)
    for (let i = 0; i < 60; i++) {
      await sendOne()
      core.advance(1000)
    }
    const recent = await sendOne()
    await moveCursorPast()
    fake.patch(recent.backendGuid!, { deliveredAt: core.clock() })
    await catchUp(core)
    expect(loadMessage(core, recent.id)!.status).toBe('delivered')
  })

  it('holds the cursor before a message whose ingest throws, records later ones, and records it on the next run', async () => {
    const { core, fake, cursor, allEvents } = setup()
    await catchUp(core)
    core.advance(1000)
    const a = fake.receive({ from: person.address })
    core.advance(1000)
    const bad = fake.receive({ from: person.address })
    core.advance(1000)
    const c = fake.receive({ from: person.address })
    // Make the database refuse the event insert for one message only.
    const realInsert = core.db.insert.bind(core.db)
    let failing = true
    ;(core.db as { insert: unknown }).insert = (table: unknown) => {
      const builder = (realInsert as (t: unknown) => { values: (v: { backendGuid?: string }) => unknown })(table)
      const realValues = builder.values.bind(builder)
      builder.values = (v) => {
        if (failing && v.backendGuid === bad.guid) throw new Error('disk trouble')
        return realValues(v)
      }
      return builder
    }
    const first = await catchUp(core)
    expect(first.recorded).toBe(2)
    expect(allEvents().map(e => e.backendGuid).sort()).toEqual([a.guid, c.guid].sort())
    expect(cursor()!).toBeLessThan(bad.createdAt.getTime())
    failing = false
    const second = await catchUp(core)
    expect(second.recorded).toBe(1)
    expect(allEvents()).toHaveLength(3)
  })

  // Own sends are dated "now"; if they moved the cursor, an inbound message dated earlier but arriving later would fall outside the overlap.
  it('records an inbound message dated before an own send that an earlier run already scanned', async () => {
    const { core, fake, cursor, allEvents, sendOne } = setup()
    await catchUp(core)
    const t = cursor()!
    core.advance(20 * 60_000)
    await sendOne()
    await catchUp(core)
    const late = fake.receive({ from: person.address })
    fake.inbox[fake.inbox.length - 1]!.createdAt = new Date(t + 2 * 60_000)
    const r = await catchUp(core)
    expect(r.recorded).toBe(1)
    expect(allEvents().map(e => e.backendGuid)).toEqual([late.guid])
  })

  // The overlap is an hour: a message that lands in the database late, dated before the position, is still found.
  it('records an inbound message dated 50 minutes before the position that appears after a run moved the position', async () => {
    const { core, fake, cursor, allEvents } = setup()
    await catchUp(core)
    core.advance(2 * 3_600_000)
    fake.receive({ from: person.address })
    await catchUp(core)
    const position = cursor()!
    const late = fake.receive({ from: person.address })
    fake.inbox[fake.inbox.length - 1]!.createdAt = new Date(position - 50 * 60_000)
    const r = await catchUp(core)
    expect(r.recorded).toBe(1)
    expect(allEvents().map(e => e.backendGuid)).toContain(late.guid)
  })

  it('does not record an inbound message dated 70 minutes before the position', async () => {
    const { core, fake, cursor, allEvents } = setup()
    await catchUp(core)
    core.advance(2 * 3_600_000)
    fake.receive({ from: person.address })
    await catchUp(core)
    const position = cursor()!
    const tooLate = fake.receive({ from: person.address })
    fake.inbox[fake.inbox.length - 1]!.createdAt = new Date(position - 70 * 60_000)
    const r = await catchUp(core)
    expect(r.recorded).toBe(0)
    expect(allEvents().map(e => e.backendGuid)).not.toContain(tooLate.guid)
  })

  it('leaves the cursor where it was after a run that sees only own messages', async () => {
    const { core, cursor, sendOne } = setup()
    await catchUp(core)
    const t = cursor()!
    core.advance(20 * 60_000)
    await sendOne()
    const r = await catchUp(core)
    expect(r.scanned).toBe(1)
    expect(cursor()).toBe(t)
  })

  it('moves the cursor to the newest inbound message, not to a later own message', async () => {
    const { core, fake, cursor, sendOne } = setup()
    await catchUp(core)
    const t = cursor()!
    core.advance(20 * 60_000)
    await sendOne()
    fake.receive({ from: person.address })
    fake.inbox[fake.inbox.length - 1]!.createdAt = new Date(t + 3 * 60_000)
    await catchUp(core)
    expect(cursor()).toBe(t + 3 * 60_000)
  })

  it('skips nothing when a run is cut short by the page limit', async () => {
    const { core, fake, allEvents } = setup()
    await catchUp(core)
    // Spaced 5 seconds apart (720 an hour), so the next run's one-hour overlap reaches back over fewer messages than a run can read.
    for (let i = 0; i < 1100; i++) {
      core.advance(5000)
      fake.receive({ from: person.address })
    }
    const first = await catchUp(core)
    expect(first.recorded).toBeGreaterThanOrEqual(CATCH_UP_PAGE * 9)
    expect(first.recorded).toBeLessThan(1100)
    const second = await catchUp(core)
    expect(first.recorded + second.recorded).toBe(1100)
    expect(allEvents()).toHaveLength(1100)
  })

  // Own sends do not move the cursor. Without this, a window holding more own sends than one run reads would be
  // read from the same place on every run, and an inbound message behind them would wait for the lookback to pass.
  it('moves on past own sends when the page limit cuts a run short, and reaches an inbound message behind them', async () => {
    const { core, fake, cursor, allEvents } = setup()
    await catchUp(core)
    const t = cursor()!
    // 720 an hour, so the one-hour overlap of the next run reaches back over fewer messages than a run can read.
    for (let i = 0; i < 1100; i++) {
      core.advance(5000)
      fake.inbox.push({
        guid: `own-${i}`, text: 'outbound', isFromMe: true, sender: person.address, chat: person,
        createdAt: core.clock(), deliveredAt: null, readAt: null, error: 0, association: null,
      })
    }
    core.advance(1000)
    const behind = fake.receive({ from: person.address })
    const first = await catchUp(core)
    expect(first.recorded).toBe(0)
    expect(cursor()).toBeGreaterThan(t)
    const second = await catchUp(core)
    expect(second.recorded).toBe(1)
    expect(allEvents().map(e => e.backendGuid)).toEqual([behind.guid])
    expect(cursor()).toBe(behind.createdAt.getTime())
  })
})
