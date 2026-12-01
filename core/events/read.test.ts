import { describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTestCore, person, stranger } from '../testing'
import type { FakeBackend } from '../backend/fake'
import { listAudit } from '../audit/audit'
import { createCaller, getCaller, revokeCaller, updateCaller } from '../callers/callers'
import { callers } from '../db/schema'
import { ingest } from '../inbound/ingest'
import { sendMessage } from '../messages/send'
import type { Caller, Permission, Recipient } from '../types'
import { inboundMessageId } from './ids'
import { endOfLog } from './log'
import { prune } from '../retention'
import { EVENTS_PAGE_MAX, MAX_WAIT_SECONDS, readEvents } from './read'

function setup() {
  const core = createTestCore()
  const fake = core.backend as FakeBackend
  const make = (name: string, permissions: Permission[], recipients: Recipient[] = [person], anyone = false): Caller =>
    createCaller(core, { kind: 'key', name, permissions, recipients, anyone }).caller
  /** A message from someone else, recorded through the real ingest path. */
  const inbound = (from: string, text = 'inbound words', chat?: Recipient) => {
    const m = fake.receive({ from, text, ...(chat ? { chat } : {}) })
    ingest(core, m)
    return m
  }
  const storedCursor = (id: string) => core.db.select({ c: callers.eventsCursor }).from(callers).where(eq(callers.id, id)).get()!.c
  const reads = (caller: Caller) => listAudit(core, { actorId: caller.id, action: 'events.read' })
  return { core, fake, make, inbound, storedCursor, reads }
}

function okEvents(r: Awaited<ReturnType<typeof readEvents>>) {
  if (!r.ok) throw new Error(`expected ok, got ${r.status} ${r.code}`)
  return r
}

describe('readEvents: visibility', () => {
  it('returns a message from a person on the list, with its text marked untrusted', async () => {
    const { core, make, inbound } = setup()
    const caller = make('listener', ['events'])
    const m = inbound(person.address, 'hello there')
    const r = okEvents(await readEvents(core, caller, {}))
    expect(r.events).toHaveLength(1)
    expect(r.events[0]).toEqual({
      seq: r.events[0]!.seq,
      type: 'message',
      at: m.createdAt,
      chat: person.address,
      from: person.address,
      messageId: inboundMessageId(m.guid),
      text: 'hello there',
      untrusted: true,
    })
    expect(r.events[0]!.messageId).toMatch(/^in_/)
    expect(r.nextAfter).toBe(r.events[0]!.seq)
  })

  it('does not return a message from someone off the list, and moves past it', async () => {
    const { core, make, inbound } = setup()
    const caller = make('listener', ['events'])
    inbound(stranger.address, 'not for you')
    const r = okEvents(await readEvents(core, caller, {}))
    expect(r.events).toEqual([])
    expect(r.nextAfter).toBe(1)
  })

  it('shows both to a caller set to anyone with only reading permissions', async () => {
    const { core, make, inbound } = setup()
    const caller = make('everything', ['read', 'events'], [], true)
    inbound(person.address)
    inbound(stranger.address)
    const r = okEvents(await readEvents(core, caller, {}))
    expect(r.events.map(e => e.from)).toEqual([person.address, stranger.address])
  })

  it('shows a group message as chat:<id> only to a caller listing that group', async () => {
    const { core, make, inbound } = setup()
    const group: Recipient = { kind: 'group', chatId: 'chat123' }
    const member = make('member', ['events'], [group])
    const other = make('other', ['events'], [person])
    inbound(person.address, 'to the group', group)
    const r = okEvents(await readEvents(core, member, {}))
    expect(r.events.map(e => [e.chat, e.from])).toEqual([['chat:chat123', person.address]])
    expect(okEvents(await readEvents(core, other, {})).events).toEqual([])
  })

  it('gives delivered and read events only to the caller that sent the message', async () => {
    const { core, fake, make } = setup()
    const sender = make('sender', ['send', 'events'])
    const listener = make('listener', ['events'])
    const sent = await sendMessage(core, sender, { to: person.address, text: 'hi' }, {})
    if (!sent.ok) throw new Error('send failed')
    const deliveredAt = new Date(core.clock().getTime() + 1_000)
    const readAt = new Date(core.clock().getTime() + 2_000)
    ingest(core, fake.patch(sent.message.backendGuid!, { deliveredAt }))
    ingest(core, fake.patch(sent.message.backendGuid!, { readAt }))
    const mine = okEvents(await readEvents(core, sender, {}))
    expect(mine.events.map(e => ({ type: e.type, at: e.at, chat: e.chat, from: e.from, messageId: e.messageId, text: e.text, untrusted: e.untrusted }))).toEqual([
      { type: 'delivered', at: deliveredAt, chat: person.address, from: null, messageId: sent.message.id, text: undefined, untrusted: undefined },
      { type: 'read', at: readAt, chat: person.address, from: null, messageId: sent.message.id, text: undefined, untrusted: undefined },
    ])
    const theirs = okEvents(await readEvents(core, listener, {}))
    expect(theirs.events).toEqual([])
    expect(theirs.nextAfter).toBe(mine.nextAfter)
  })

  it('names the caller that sent the target of a tapback, and gives a null name when Homeline did not send it', async () => {
    const { core, fake, make, inbound } = setup()
    const sender = make('sender', ['send'])
    const listener = make('listener', ['events'])
    const sent = await sendMessage(core, sender, { to: person.address, text: 'hi' }, {})
    if (!sent.ok) throw new Error('send failed')
    const theirs = inbound(person.address)
    const onOurs = fake.receive({ from: person.address, association: { kind: 'tapback', targetGuid: sent.message.backendGuid!, tapback: 'like', removed: false } })
    ingest(core, onOurs)
    const onTheirs = fake.receive({ from: person.address, association: { kind: 'tapback', targetGuid: theirs.guid, tapback: 'love', removed: true } })
    ingest(core, onTheirs)
    const r = okEvents(await readEvents(core, listener, {}))
    const tapbacks = r.events.filter(e => e.type === 'tapback')
    expect(tapbacks).toEqual([
      expect.objectContaining({ type: 'tapback', from: person.address, chat: person.address, messageId: inboundMessageId(onOurs.guid), tapback: 'like', removed: false, targetMessageId: sent.message.id, targetSentBy: 'sender' }),
      expect.objectContaining({ type: 'tapback', from: person.address, chat: person.address, messageId: inboundMessageId(onTheirs.guid), tapback: 'love', removed: true, targetMessageId: inboundMessageId(theirs.guid), targetSentBy: null }),
    ])
    expect(tapbacks[0]!.targetMessageId).toMatch(/^msg_/)
    expect(tapbacks[1]!.targetMessageId).toMatch(/^in_/)
    expect(tapbacks.every(e => e.text === undefined && e.untrusted === undefined)).toBe(true)
  })
})

describe('readEvents: cursor', () => {
  it('delivers at least once: events return until acknowledged, and the cursor is never lowered', async () => {
    const { core, make, inbound, storedCursor } = setup()
    const caller = make('listener', ['events'])
    inbound(person.address, 'one')
    inbound(person.address, 'two')
    const first = okEvents(await readEvents(core, caller, {}))
    expect(first.events.map(e => e.text)).toEqual(['one', 'two'])
    const again = okEvents(await readEvents(core, caller, {}))
    expect(again.events.map(e => e.text)).toEqual(['one', 'two'])
    expect(okEvents(await readEvents(core, caller, { after: first.nextAfter })).events).toEqual([])
    expect(storedCursor(caller.id)).toBe(first.nextAfter)
    expect(okEvents(await readEvents(core, caller, {})).events).toEqual([])
    const older = okEvents(await readEvents(core, caller, { after: 0 }))
    expect(older.events.map(e => e.text)).toEqual(['one', 'two'])
    expect(storedCursor(caller.id)).toBe(first.nextAfter)
  })

  it('pages with limit, and a following read continues without skipping', async () => {
    const { core, make, inbound } = setup()
    const caller = make('listener', ['events'])
    for (const t of ['a', 'b', 'c', 'd', 'e']) inbound(person.address, t)
    const page1 = okEvents(await readEvents(core, caller, { limit: 2 }))
    expect(page1.events.map(e => e.text)).toEqual(['a', 'b'])
    expect(page1.nextAfter).toBe(page1.events[1]!.seq)
    const page2 = okEvents(await readEvents(core, caller, { after: page1.nextAfter, limit: 2 }))
    expect(page2.events.map(e => e.text)).toEqual(['c', 'd'])
    const page3 = okEvents(await readEvents(core, caller, { after: page2.nextAfter, limit: 2 }))
    expect(page3.events.map(e => e.text)).toEqual(['e'])
  })

  it('with nothing after the position, nextAfter equals the position', async () => {
    const { core, make, inbound } = setup()
    const caller = make('listener', ['events'])
    inbound(person.address)
    expect(okEvents(await readEvents(core, caller, { after: 1 })).nextAfter).toBe(1)
  })

  // An `after` beyond the end of the log would otherwise hide every event recorded until the log caught up with it.
  it('stores an after beyond the end of the log as the end of the log', async () => {
    const { core, make, inbound, storedCursor } = setup()
    const caller = make('listener', ['events'])
    inbound(person.address, 'one')
    inbound(person.address, 'two')
    inbound(person.address, 'three')
    const r = okEvents(await readEvents(core, caller, { after: 1_000_000 }))
    expect(r.events).toEqual([])
    expect(r.nextAfter).toBe(3)
    expect(storedCursor(caller.id)).toBe(3)
    inbound(person.address, 'four')
    expect(okEvents(await readEvents(core, caller, {})).events.map(e => e.text)).toEqual(['four'])
  })

  it('reads past a long run of events the caller may not see, a bounded number of rows at a time', async () => {
    const { core, make, inbound } = setup()
    const caller = make('listener', ['events'])
    for (let i = 0; i < 5_002; i++) inbound(stranger.address, 'x')
    inbound(person.address, 'visible')
    const first = okEvents(await readEvents(core, caller, {}))
    expect(first.events).toEqual([])
    expect(first.nextAfter).toBe(5_000)
    const second = okEvents(await readEvents(core, caller, { after: first.nextAfter }))
    expect(second.events.map(e => e.text)).toEqual(['visible'])
    expect(second.nextAfter).toBe(5_003)
  })
})

describe('readEvents: text from the backend', () => {
  // The text is fetched when the event is read. When the backend cannot be asked the read must fail
  // as a whole and leave the events in place, so the caller gets them on a later read.
  it('answers 503 while the backend cannot be read, and returns the same events afterwards', async () => {
    const { core, fake, make, inbound, storedCursor, reads } = setup()
    const caller = make('listener', ['events'])
    inbound(person.address, 'one')
    fake.setReadsDown(true)
    const down = await readEvents(core, caller, {})
    expect(down).toMatchObject({ ok: false, status: 503, code: 'backend_unavailable', retryAfterSeconds: 5 })
    expect(down).not.toHaveProperty('events')
    expect(storedCursor(caller.id)).toBe(0)
    expect(reads(caller)).toEqual([])
    fake.setReadsDown(false)
    expect(okEvents(await readEvents(core, caller, {})).events.map(e => e.text)).toEqual(['one'])
  })

  it('keeps the acknowledgement when the read then answers 503', async () => {
    const { core, fake, make, inbound, storedCursor } = setup()
    const caller = make('listener', ['events'])
    inbound(person.address, 'one')
    inbound(person.address, 'two')
    fake.setReadsDown(true)
    expect(await readEvents(core, caller, { after: 1 })).toMatchObject({ ok: false, status: 503 })
    expect(storedCursor(caller.id)).toBe(1)
  })

  it('gives text null for a message the backend no longer has', async () => {
    const { core, fake, make, inbound } = setup()
    const caller = make('listener', ['events'])
    const m = inbound(person.address, 'gone soon')
    fake.inbox.splice(fake.inbox.findIndex(x => x.guid === m.guid), 1)
    const r = okEvents(await readEvents(core, caller, {}))
    expect(r.events[0]).toMatchObject({ type: 'message', text: null, untrusted: true, messageId: inboundMessageId(m.guid) })
  })

  it('never asks the backend for the text of an event the caller may not see', async () => {
    const { core, fake, make, inbound } = setup()
    const caller = make('listener', ['events'])
    inbound(stranger.address, 'private')
    inbound(person.address, 'visible')
    const asked: string[] = []
    const original = fake.getMessage.bind(fake)
    fake.getMessage = async (guid: string) => {
      asked.push(guid)
      return original(guid)
    }
    const r = okEvents(await readEvents(core, caller, {}))
    expect(r.events.map(e => e.text)).toEqual(['visible'])
    expect(asked).toEqual([fake.inbox[1]!.guid])
  })
})

describe('readEvents: refusals and validation', () => {
  it('refuses a caller without the events permission, with one refused audit entry', async () => {
    const { core, make, inbound, reads } = setup()
    const caller = make('reader', ['read'])
    inbound(person.address)
    expect(await readEvents(core, caller, {}, { clientAddress: '192.0.2.10' })).toMatchObject({ ok: false, status: 403, code: 'permission_denied' })
    const entries = reads(caller)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ action: 'events.read', result: 'refused', reason: 'permission_denied', clientAddress: '192.0.2.10' })
  })

  it('refuses bad input with 400', async () => {
    const { core, make } = setup()
    const caller = make('listener', ['events'])
    for (const input of [{ after: -1 }, { after: 1.5 }, { after: Number.NaN }, { waitSeconds: MAX_WAIT_SECONDS + 1 }, { waitSeconds: -1 }, { limit: 0 }, { limit: EVENTS_PAGE_MAX + 1 }]) {
      expect(await readEvents(core, caller, input)).toMatchObject({ ok: false, status: 400, code: 'invalid' })
    }
    expect(MAX_WAIT_SECONDS).toBe(25)
    expect(EVENTS_PAGE_MAX).toBe(50)
  })
})

describe('readEvents: audit', () => {
  it('writes nothing for an empty read and one entry for a read with events', async () => {
    const { core, make, inbound, reads } = setup()
    const caller = make('listener', ['events'])
    okEvents(await readEvents(core, caller, {}))
    expect(reads(caller)).toEqual([])
    inbound(person.address, 'one')
    inbound(person.address, 'two')
    inbound(person.address, 'three')
    const r = okEvents(await readEvents(core, caller, {}, { clientAddress: '192.0.2.10' }))
    const entries = reads(caller)
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ result: 'ok', clientAddress: '192.0.2.10', detail: { count: 3, from: r.events[0]!.seq, to: r.events[2]!.seq } })
    expect(JSON.stringify(entries)).not.toMatch(/one|two|three/)
  })
})

describe('readEvents: waiting', () => {
  it('resolves as soon as a visible event is recorded', async () => {
    const { core, make, inbound } = setup()
    const caller = make('listener', ['events'])
    const started = performance.now()
    const pending = readEvents(core, caller, { waitSeconds: 2 })
    setTimeout(() => inbound(person.address, 'arrived'), 50)
    const r = okEvents(await pending)
    expect(r.events.map(e => e.text)).toEqual(['arrived'])
    expect(performance.now() - started).toBeLessThan(1_000)
    expect(core.state.eventWaiters.size).toBe(0)
  })

  it('resolves empty after about the wait when nothing arrives', async () => {
    const { core, make } = setup()
    const caller = make('listener', ['events'])
    const started = performance.now()
    const r = okEvents(await readEvents(core, caller, { waitSeconds: 1 }))
    const elapsed = performance.now() - started
    expect(r.events).toEqual([])
    expect(elapsed).toBeGreaterThanOrEqual(950)
    expect(elapsed).toBeLessThan(1_500)
    expect(core.state.eventWaiters.size).toBe(0)
  })

  it('keeps waiting when an event it may not see is recorded', async () => {
    const { core, make, inbound } = setup()
    const caller = make('listener', ['events'])
    const started = performance.now()
    const pending = readEvents(core, caller, { waitSeconds: 1 })
    setTimeout(() => inbound(stranger.address, 'not yours'), 50)
    const r = okEvents(await pending)
    expect(performance.now() - started).toBeGreaterThanOrEqual(950)
    expect(r.events).toEqual([])
    expect(r.nextAfter).toBe(1)
  })

  // A long-poll must not keep delivering to a caller revoked, or stripped of `events`, while it waited.
  it('answers 403 when the caller is revoked or loses events while it waits', async () => {
    const { core, make, inbound } = setup()
    const revoked = make('revoked', ['events'])
    const pendingRevoked = readEvents(core, revoked, { waitSeconds: 2 })
    setTimeout(() => {
      revokeCaller(core, revoked.id)
      inbound(person.address, 'after revoke')
    }, 50)
    expect(await pendingRevoked).toMatchObject({ ok: false, status: 403, code: 'permission_denied' })

    const stripped = make('stripped', ['events'])
    const pendingStripped = readEvents(core, stripped, { waitSeconds: 2 })
    setTimeout(() => {
      updateCaller(core, stripped.id, { permissions: ['read'] })
      inbound(person.address, 'after strip')
    }, 50)
    expect(await pendingStripped).toMatchObject({ ok: false, status: 403, code: 'permission_denied' })
    expect(getCaller(core, stripped.id)!.permissions.has('events')).toBe(false)
  })
})

/** Replaces the fake's getMessage with one that records each guid it is asked for. */
function spyOnTextReads(fake: FakeBackend): string[] {
  const asked: string[] = []
  const original = fake.getMessage.bind(fake)
  fake.getMessage = async (guid: string) => {
    asked.push(guid)
    return original(guid)
  }
  return asked
}

// A caller's list can change while its read waits or fetches text. What it may see is decided on the caller as it
// is when the events are returned, not as it was when the read began.
describe('readEvents: changes to the caller during the call', () => {
  it('does not return a message from someone removed from the list during the wait', async () => {
    const { core, fake, make, inbound } = setup()
    const caller = make('listener', ['events'], [person, stranger])
    const asked = spyOnTextReads(fake)
    const pending = readEvents(core, caller, { waitSeconds: 1 })
    let m: ReturnType<typeof inbound> | undefined
    setTimeout(() => {
      updateCaller(core, caller.id, { recipients: [stranger] })
      m = inbound(person.address, 'no longer yours')
    }, 50)
    const r = okEvents(await pending)
    expect(r.events).toEqual([])
    expect(JSON.stringify(r)).not.toContain('no longer yours')
    expect(asked).not.toContain(m!.guid)
  })

  it('answers 403 and fetches nothing when the caller is revoked during the wait', async () => {
    const { core, fake, make, inbound } = setup()
    const caller = make('listener', ['events'])
    const asked = spyOnTextReads(fake)
    const pending = readEvents(core, caller, { waitSeconds: 2 })
    setTimeout(() => {
      revokeCaller(core, caller.id)
      inbound(person.address, 'after revoke')
    }, 50)
    expect(await pending).toMatchObject({ ok: false, status: 403 })
    expect(asked).toEqual([])
  })

  it('does not return a message from a stranger once anyone is turned off during the wait', async () => {
    const { core, fake, make, inbound } = setup()
    const caller = make('everything', ['read', 'events'], [], true)
    const asked = spyOnTextReads(fake)
    const pending = readEvents(core, caller, { waitSeconds: 1 })
    let m: ReturnType<typeof inbound> | undefined
    setTimeout(() => {
      updateCaller(core, caller.id, { anyone: false, recipients: [person] })
      m = inbound(stranger.address, 'not on the list')
    }, 50)
    const r = okEvents(await pending)
    expect(r.events).toEqual([])
    expect(asked).not.toContain(m!.guid)
  })

  it('returns a message from someone added to the list during the wait', async () => {
    const { core, make, inbound } = setup()
    const caller = make('listener', ['events'], [person])
    const pending = readEvents(core, caller, { waitSeconds: 2 })
    setTimeout(() => {
      updateCaller(core, caller.id, { recipients: [person, stranger] })
      inbound(stranger.address, 'newly allowed')
    }, 50)
    const r = okEvents(await pending)
    expect(r.events.map(e => [e.from, e.text])).toEqual([[stranger.address, 'newly allowed']])
  })

  it('judges a read without a wait on the caller as stored, not as passed in', async () => {
    const { core, fake, make, inbound } = setup()
    const stale = make('listener', ['events'], [person, stranger])
    updateCaller(core, stale.id, { recipients: [person] })
    const asked = spyOnTextReads(fake)
    const m = inbound(stranger.address, 'removed already')
    inbound(person.address, 'still yours')
    const r = okEvents(await readEvents(core, stale, {}))
    expect(r.events.map(e => e.text)).toEqual(['still yours'])
    expect(r.nextAfter).toBe(2)
    expect(asked).not.toContain(m.guid)
  })

  it('answers 403 with no events when the caller is revoked while the texts are fetched', async () => {
    const { core, fake, make, inbound, reads } = setup()
    const caller = make('listener', ['events'])
    inbound(person.address, 'held')
    const original = fake.getMessage.bind(fake)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let started!: () => void
    const fetching = new Promise<void>((resolve) => { started = resolve })
    fake.getMessage = async (guid: string) => {
      started()
      await gate
      return original(guid)
    }
    const pending = readEvents(core, caller, {})
    await fetching
    revokeCaller(core, caller.id)
    release()
    const r = await pending
    expect(r).toMatchObject({ ok: false, status: 403, code: 'permission_denied' })
    expect(r).not.toHaveProperty('events')
    expect(reads(caller).map(e => e.result)).toEqual(['refused'])
  })

  it('drops a row the caller can no longer see when the list changes while the texts are fetched', async () => {
    const { core, fake, make, inbound } = setup()
    const caller = make('listener', ['events'], [person, stranger])
    inbound(person.address, 'kept')
    inbound(stranger.address, 'dropped')
    const original = fake.getMessage.bind(fake)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let started!: () => void
    const fetching = new Promise<void>((resolve) => { started = resolve })
    fake.getMessage = async (guid: string) => {
      started()
      await gate
      return original(guid)
    }
    const pending = readEvents(core, caller, {})
    await fetching
    updateCaller(core, caller.id, { recipients: [person] })
    release()
    const r = okEvents(await pending)
    expect(r.events.map(e => e.text)).toEqual(['kept'])
    expect(r.nextAfter).toBe(2)
  })
})

// An event row that does not have what its kind needs is shown to nobody, rather than guessed at.
describe('readEvents: malformed rows are visible to nobody', () => {
  function insertRow(core: ReturnType<typeof createTestCore>, row: Record<string, unknown>) {
    const values = { kind: 'message', at: 0, occurred_at: 0, chat_kind: 'address', chat_value: person.address, sender: person.address, backend_guid: null, target_guid: null, tapback: null, message_id: null, caller_id: null, ...row }
    core.db.$client.prepare(`insert into events (kind, at, occurred_at, chat_kind, chat_value, sender, backend_guid, target_guid, tapback, message_id, caller_id)
      values (@kind, @at, @occurred_at, @chat_kind, @chat_value, @sender, @backend_guid, @target_guid, @tapback, @message_id, @caller_id)`).run(values)
  }

  it('an unknown kind', async () => {
    const { core, make } = setup()
    const caller = make('everything', ['events'], [], true)
    insertRow(core, { kind: 'typing', backend_guid: 'g1', caller_id: caller.id, message_id: 'msg_x' })
    expect(okEvents(await readEvents(core, caller, {}))).toMatchObject({ events: [], nextAfter: 1 })
  })

  it('a tapback with neither a target message id nor a target guid', async () => {
    const { core, make } = setup()
    const caller = make('everything', ['events'], [], true)
    insertRow(core, { kind: 'tapback', backend_guid: 'g1', tapback: 'like' })
    expect(okEvents(await readEvents(core, caller, {}))).toMatchObject({ events: [], nextAfter: 1 })
  })

  it('a delivered or read event with no message id', async () => {
    const { core, make } = setup()
    const caller = make('sender', ['send', 'events'])
    insertRow(core, { kind: 'delivered', caller_id: caller.id })
    insertRow(core, { kind: 'read', caller_id: caller.id })
    expect(okEvents(await readEvents(core, caller, {}))).toMatchObject({ events: [], nextAfter: 2 })
  })
})

describe('readEvents: an aborted wait', () => {
  // A client that goes away must not leave a waiter, a timer or a backend call behind.
  it('returns empty at once when the signal aborts, with no waiter left and no backend call', async () => {
    const { core, fake, make, inbound } = setup()
    const caller = make('listener', ['events'])
    inbound(stranger.address, 'invisible to this caller')
    const getMessage = vi.spyOn(fake, 'getMessage')
    const controller = new AbortController()
    const started = Date.now()
    const waiting = readEvents(core, caller, { after: 0, waitSeconds: 20, signal: controller.signal })
    await new Promise(r => setTimeout(r, 20))
    expect(core.state.eventWaiters.size).toBe(1)
    controller.abort()
    const r = okEvents(await waiting)
    expect(Date.now() - started).toBeLessThan(500)
    expect(r.events).toEqual([])
    expect(core.state.eventWaiters.size).toBe(0)
    expect(getMessage).not.toHaveBeenCalled()
  })

  it('returns at once when the signal has already aborted, without waiting', async () => {
    const { core, make } = setup()
    const caller = make('listener', ['events'])
    const started = Date.now()
    const r = okEvents(await readEvents(core, caller, { waitSeconds: 20, signal: AbortSignal.abort() }))
    expect(Date.now() - started).toBeLessThan(500)
    expect(r.events).toEqual([])
    expect(core.state.eventWaiters.size).toBe(0)
  })
})

// Pruning deletes rows, but the log's numbering must keep going from where it was: a position stays valid and no
// event is ever numbered twice, so a reader cannot receive an event twice or miss one.
describe('readEvents: after the log is pruned', () => {
  function pruned() {
    const t = setup()
    const old = t.make('old', ['events'])
    for (let i = 0; i < 3; i++) t.inbound(person.address, `m${i}`)
    return { ...t, old }
  }
  const pruneAll = (core: ReturnType<typeof setup>['core']) => {
    core.advance(31 * 86_400_000)
    expect(prune(core).events).toBe(3)
  }

  it('keeps the end of the log where it was, and starts a newly granted key there', async () => {
    const { core, make, old, storedCursor } = pruned()
    okEvents(await readEvents(core, old, { after: 3 }))
    pruneAll(core)
    expect(endOfLog(core)).toBe(3)
    const fresh = make('fresh', ['events'])
    expect(storedCursor(fresh.id)).toBe(3)
    expect(okEvents(await readEvents(core, old, {})).events).toEqual([])
    expect(storedCursor(old.id)).toBe(3)
  })

  it('numbers the next event 4 and gives it to both callers exactly once', async () => {
    const { core, make, old, inbound } = pruned()
    okEvents(await readEvents(core, old, { after: 3 }))
    pruneAll(core)
    const fresh = make('fresh', ['events'])
    inbound(person.address, 'after prune')
    for (const caller of [old, fresh]) {
      const first = okEvents(await readEvents(core, caller, {}))
      expect(first.events.map(e => e.seq)).toEqual([4])
      expect(first.nextAfter).toBe(4)
      expect(okEvents(await readEvents(core, caller, { after: 4 })).events).toEqual([])
    }
  })

  it('treats an after beyond the end as the end, also when the log has been emptied', async () => {
    const { core, old, inbound, storedCursor } = pruned()
    pruneAll(core)
    okEvents(await readEvents(core, old, { after: 50 }))
    expect(storedCursor(old.id)).toBe(3)
    inbound(person.address, 'next')
    expect(okEvents(await readEvents(core, old, {})).events.map(e => e.seq)).toEqual([4])
  })

  it('lets a long-poll that is waiting while prune runs return normally', async () => {
    const { core, old, inbound } = pruned()
    okEvents(await readEvents(core, old, { after: 3 }))
    const pending = readEvents(core, old, { waitSeconds: 2 })
    setTimeout(() => {
      core.advance(31 * 86_400_000)
      prune(core)
      inbound(person.address, 'late')
    }, 50)
    const r = okEvents(await pending)
    expect(r.events.map(e => e.seq)).toEqual([4])
  })

  it('reports an end of 0 when no event has ever been recorded', () => {
    expect(endOfLog(createTestCore())).toBe(0)
  })
})
