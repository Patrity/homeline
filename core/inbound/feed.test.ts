import { describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTestCore, person } from '../testing'
import type { FakeBackend } from '../backend/fake'
import { createCaller } from '../callers/callers'
import { events, messages, meta } from '../db/schema'
import { enqueue, loadMessage, attempt } from '../messages/queue'
import { catchUp } from './catchup'
import { handleFeedEvent } from './feed'

function setup() {
  const core = createTestCore()
  const fake = core.backend as FakeBackend
  const { caller } = createCaller(core, { kind: 'key', name: 'feed-test', permissions: ['send'], recipients: [person] })
  const allEvents = () => core.db.select().from(events).all()
  const queue = (text: string) =>
    enqueue(core, { callerId: caller.id, to: person, text, expiresAt: new Date(core.clock().getTime() + 3_600_000) })
  const tempIdOf = (id: string) => core.db.select({ t: messages.tempId }).from(messages).where(eq(messages.id, id)).get()!.t
  return { core, fake, allEvents, queue, tempIdOf }
}

describe('handleFeedEvent', () => {
  it('records one event for a message event about a held inbound message', async () => {
    const { core, fake, allEvents } = setup()
    const m = fake.receive({ from: person.address, text: 'hi' })
    await handleFeedEvent(core, { type: 'message', guid: m.guid, tempId: null })
    expect(allEvents()).toHaveLength(1)
    expect(core.state.lastFeedEventAt).toEqual(core.clock())
  })

  // The feed can repeat itself; a caller must see the message once.
  it('records one event when the same event arrives twice', async () => {
    const { core, fake, allEvents } = setup()
    const m = fake.receive({ from: person.address })
    await handleFeedEvent(core, { type: 'message', guid: m.guid, tempId: null })
    await handleFeedEvent(core, { type: 'message', guid: m.guid, tempId: null })
    expect(allEvents()).toHaveLength(1)
  })

  // An event is only a doorbell: a guid the backend does not hold is not trusted.
  it('records nothing and does not throw for a guid the backend does not have', async () => {
    const { core, allEvents } = setup()
    await expect(handleFeedEvent(core, { type: 'message', guid: 'no-such-guid', tempId: null })).resolves.toBeUndefined()
    expect(allEvents()).toHaveLength(0)
  })

  it('does not throw with reads down, and a later catch-up records the message', async () => {
    const { core, fake, allEvents } = setup()
    await catchUp(core) // stores the cursor
    core.advance(1000)
    const m = fake.receive({ from: person.address })
    fake.setReadsDown(true)
    await expect(handleFeedEvent(core, { type: 'message', guid: m.guid, tempId: null })).resolves.toBeUndefined()
    expect(allEvents()).toHaveLength(0)
    fake.setReadsDown(false)
    await catchUp(core)
    expect(allEvents()).toHaveLength(1)
  })

  it('marks a queued message sent when the message event carries its temporary id', async () => {
    const { core, fake, queue, tempIdOf } = setup()
    const msg = queue('outbound')
    const tempId = tempIdOf(msg.id)
    // The backend holds the message but the queue has not recorded it yet.
    fake.inbox.push({
      guid: 'own-guid-1', text: 'outbound', isFromMe: true, sender: null, chat: { ...person },
      createdAt: core.clock(), deliveredAt: null, readAt: null, error: 0, association: null,
    })
    await handleFeedEvent(core, { type: 'message', guid: 'own-guid-1', tempId })
    const row = loadMessage(core, msg.id)!
    expect(row.status).toBe('sent')
    expect(row.backendGuid).toBe('own-guid-1')
  })

  it('marks a sent message delivered after an updated event', async () => {
    const { core, fake, queue } = setup()
    const msg = await attempt(core, queue('outbound').id)
    expect(msg.status).toBe('sent')
    fake.patch(msg.backendGuid!, { deliveredAt: core.clock() })
    await handleFeedEvent(core, { type: 'updated', guid: msg.backendGuid! })
    expect(loadMessage(core, msg.id)!.status).toBe('delivered')
  })

  it('puts a sent message back in the queue on a send-error event with a guid whose held copy carries an error', async () => {
    const { core, fake, queue } = setup()
    const msg = await attempt(core, queue('outbound').id)
    fake.patch(msg.backendGuid!, { error: 22 })
    await handleFeedEvent(core, { type: 'send-error', guid: msg.backendGuid!, tempId: null })
    const row = loadMessage(core, msg.id)!
    expect(row.status).toBe('queued')
    expect(row.backendGuid).toBeNull()
  })

  // A change to an old message from someone else (marked read, say) must not deliver it as if it had just arrived.
  it('records nothing for an updated event about an inbound message with no event recorded', async () => {
    const { core, fake, allEvents } = setup()
    const m = fake.receive({ from: person.address, text: 'old words' })
    await expect(handleFeedEvent(core, { type: 'updated', guid: m.guid })).resolves.toBeUndefined()
    expect(allEvents()).toHaveLength(0)
  })

  it('records nothing for a send-error event carrying the guid of an inbound message', async () => {
    const { core, fake, allEvents } = setup()
    const m = fake.receive({ from: person.address })
    await expect(handleFeedEvent(core, { type: 'send-error', guid: m.guid, tempId: null })).resolves.toBeUndefined()
    expect(allEvents()).toHaveLength(0)
  })

  it('changes nothing on a send-error event with only a temporary id', async () => {
    const { core, queue, tempIdOf } = setup()
    const msg = queue('outbound')
    await handleFeedEvent(core, { type: 'send-error', guid: null, tempId: tempIdOf(msg.id) })
    expect(loadMessage(core, msg.id)!.status).toBe('queued')
  })

  it('sets the flag and runs a catch-up on connected, and clears the flag on disconnected', async () => {
    const { core } = setup()
    await handleFeedEvent(core, { type: 'connected' })
    expect(core.state.feedConnected).toBe(true)
    // The catch-up ran: a fresh install stores its cursor.
    expect(core.db.select().from(meta).all().map(r => r.key)).toContain('inbound_cursor')
    await handleFeedEvent(core, { type: 'disconnected' })
    expect(core.state.feedConnected).toBe(false)
  })
})
