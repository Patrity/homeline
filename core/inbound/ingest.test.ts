import { describe, expect, it } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import { createTestCore, person, stranger } from '../testing'
import type { FakeBackend } from '../backend/fake'
import { listAudit } from '../audit/audit'
import { createCaller, revokeCaller } from '../callers/callers'
import { events, messages } from '../db/schema'
import { AMBIGUOUS_RETRY_MS, attempt, backoffAfter, enqueue, loadMessage, requeueAfterSendError, tick } from '../messages/queue'
import type { BackendMessage } from '../types'
import { guidFromInboundId, inboundMessageId } from '../events/ids'
import { ingest, waitForEvent } from './ingest'

function setup() {
  const core = createTestCore()
  const fake = core.backend as FakeBackend
  const { caller } = createCaller(core, { kind: 'key', name: 'ingest-test', permissions: ['send'], recipients: [person] })
  const q = (text: string, expiresInMs = 3_600_000) =>
    enqueue(core, { callerId: caller.id, to: person, text, expiresAt: new Date(core.clock().getTime() + expiresInMs) })
  const tempIdOf = (id: string) => core.db.select({ t: messages.tempId }).from(messages).where(eq(messages.id, id)).get()!.t
  const rowOf = (id: string) => core.db.select().from(messages).where(eq(messages.id, id)).get()!
  const allEvents = () => core.db.select().from(events).orderBy(events.seq).all()
  return { core, fake, caller, q, tempIdOf, rowOf, allEvents }
}

/** A message from this account, as the backend would report it. */
function own(guid: string, over: Partial<BackendMessage> = {}): BackendMessage {
  return {
    guid,
    text: 'outbound text',
    isFromMe: true,
    sender: person.address,
    chat: { ...person },
    createdAt: new Date('2026-06-01T12:00:00Z'),
    deliveredAt: null,
    readAt: null,
    error: 0,
    association: null,
    ...over,
  }
}

describe('ingest: messages from someone else', () => {
  it('records a message from a person in their direct chat, without its text', () => {
    const { core, fake, allEvents } = setup()
    const m = fake.receive({ from: person.address, text: 'secret inbound words' })
    expect(ingest(core, m)).toBe('event:message')
    const rows = allEvents()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      kind: 'message',
      backendGuid: m.guid,
      sender: person.address,
      chatKind: 'address',
      chatValue: person.address,
      occurredAt: m.createdAt.getTime(),
      messageId: null,
    })
    const dump = JSON.stringify(core.db.all(sql`select * from events`))
    expect(dump).not.toContain('secret inbound words')
  })

  // The feed and the catch-up scan can both report one message; it must reach callers once.
  it('treats the same message again as a duplicate', () => {
    const { core, fake, allEvents } = setup()
    const m = fake.receive({ from: person.address, text: 'hi' })
    expect(ingest(core, m)).toBe('event:message')
    expect(ingest(core, m)).toBe('duplicate')
    expect(allEvents()).toHaveLength(1)
  })

  it('records a group message with the group chat, and ignores a message with no chat', () => {
    const { core, fake, allEvents } = setup()
    const group = fake.receive({ from: person.address, chat: { kind: 'group', chatId: 'chat123' } })
    expect(ingest(core, group)).toBe('event:message')
    expect(allEvents()[0]).toMatchObject({ chatKind: 'group', chatValue: 'chat123', sender: person.address })
    const noChat = { ...fake.receive({ from: stranger.address }), chat: null }
    expect(ingest(core, noChat)).toBe('ignored:no-chat')
    expect(allEvents()).toHaveLength(1)
  })

  it('records a tapback, naming the Homeline message and caller it points at when there is one', async () => {
    const { core, fake, caller, q, allEvents } = setup()
    const sent = await attempt(core, q('hello').id)
    const onOurs = fake.receive({ from: person.address, association: { kind: 'tapback', targetGuid: sent.backendGuid!, tapback: 'like', removed: false } })
    expect(ingest(core, onOurs)).toBe('event:tapback')
    const onOther = fake.receive({ from: person.address, association: { kind: 'tapback', targetGuid: 'not-ours', tapback: 'love', removed: true } })
    expect(ingest(core, onOther)).toBe('event:tapback')
    const [first, second] = allEvents()
    expect(first).toMatchObject({
      kind: 'tapback', backendGuid: onOurs.guid, targetGuid: sent.backendGuid, tapback: 'like', removed: 0,
      sender: person.address, chatKind: 'address', chatValue: person.address, messageId: sent.id, callerId: caller.id,
    })
    expect(second).toMatchObject({ kind: 'tapback', targetGuid: 'not-ours', tapback: 'love', removed: 1, messageId: null, callerId: null })
  })

  it('ignores other associations', () => {
    const { core, fake, allEvents } = setup()
    const m = fake.receive({ from: person.address, association: { kind: 'other', targetGuid: 'x' } })
    expect(ingest(core, m)).toBe('ignored:association')
    expect(allEvents()).toHaveLength(0)
  })
})

describe('ingest: messages from this account', () => {
  it('marks a sent message delivered once, with one delivered event for the sending caller', async () => {
    const { core, fake, caller, q, allEvents } = setup()
    const sent = await attempt(core, q('hello').id)
    const deliveredAt = new Date(core.clock().getTime() + 1_400)
    const m = fake.patch(sent.backendGuid!, { deliveredAt })
    expect(ingest(core, m)).toBe('own:delivered')
    expect(loadMessage(core, sent.id)).toMatchObject({ status: 'delivered', deliveredAt })
    expect(allEvents()).toEqual([expect.objectContaining({
      kind: 'delivered', messageId: sent.id, callerId: caller.id, occurredAt: deliveredAt.getTime(), chatKind: 'address', chatValue: person.address,
    })])
    expect(ingest(core, m)).toBe('own:unchanged')
    expect(allEvents()).toHaveLength(1)
  })

  it('treats a read receipt with no delivery as delivered and read', async () => {
    const { core, fake, q, allEvents } = setup()
    const sent = await attempt(core, q('hello').id)
    const readAt = new Date(core.clock().getTime() + 5_000)
    expect(ingest(core, fake.patch(sent.backendGuid!, { readAt }))).toBe('own:read')
    expect(loadMessage(core, sent.id)).toMatchObject({ status: 'delivered', deliveredAt: readAt, readAt })
    expect(allEvents().map(e => [e.kind, e.messageId, e.occurredAt])).toEqual([
      ['delivered', sent.id, readAt.getTime()],
      ['read', sent.id, readAt.getTime()],
    ])
  })

  it('marks a queued message sent when it turns up by its temporary id, so the queue does not send it again', async () => {
    const { core, fake, q, tempIdOf } = setup()
    fake.script('ambiguous')
    const m = q('hello')
    expect((await attempt(core, m.id)).status).toBe('queued')
    expect(ingest(core, own('guid-late'), { tempId: tempIdOf(m.id) })).toBe('own:sent')
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'sent', backendGuid: 'guid-late', sentAt: core.clock() })
    core.advance(AMBIGUOUS_RETRY_MS + 1); await tick(core)
    expect(fake.sent).toHaveLength(0)
    expect(loadMessage(core, m.id)?.status).toBe('sent')
  })

  it('marks a sending message sent, and the send that returns afterwards changes nothing', async () => {
    const { core, fake, q, tempIdOf, rowOf } = setup()
    const m = q('hello')
    let release!: () => void
    let entered!: () => void
    const held = new Promise<void>(resolve => { entered = resolve })
    fake.sendText = () => {
      entered()
      return new Promise(resolve => { release = () => resolve({ kind: 'accepted', guid: 'guid-held' }) })
    }
    const pending = attempt(core, m.id)
    await held
    expect(rowOf(m.id).status).toBe('sending')
    expect(ingest(core, own('guid-held'), { tempId: tempIdOf(m.id) })).toBe('own:sent')
    const before = rowOf(m.id)
    expect(before).toMatchObject({ status: 'sent', backendGuid: 'guid-held' })
    release()
    await expect(pending).resolves.toMatchObject({ status: 'sent', backendGuid: 'guid-held' })
    expect(rowOf(m.id)).toEqual(before)
  })

  it('fails an expired sent message the backend reports an error for; leaves a queued one to the queue', async () => {
    const { core, fake, caller, q, rowOf, tempIdOf } = setup()
    const sent = await attempt(core, q('one', 10_000).id)
    core.advance(10_000)
    expect(ingest(core, fake.patch(sent.backendGuid!, { error: 22 }))).toBe('own:failed')
    expect(rowOf(sent.id)).toMatchObject({ status: 'failed', failureReason: 'send_error', lastError: 'backend error 22' })
    const failed = listAudit(core, { action: 'message.failed' })
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ actor: { kind: 'system' }, result: 'error', reason: 'send_error', messageId: sent.id, to: person, detail: { callerId: caller.id } })

    fake.script('ambiguous')
    const waiting = q('two')
    await attempt(core, waiting.id)
    expect(ingest(core, own('guid-err', { error: 22 }), { tempId: tempIdOf(waiting.id) })).toBe('own:unchanged')
    expect(rowOf(waiting.id)).toMatchObject({ status: 'queued', backendGuid: null })
    expect(listAudit(core, { action: 'message.failed' })).toHaveLength(1)
  })

  // Sends are accepted and retried until they expire: a send Messages later reports as failed goes back to the queue.
  it('puts an unexpired sent message the backend reports an error for back in the queue', async () => {
    const { core, fake, caller, q, rowOf } = setup()
    const sent = await attempt(core, q('one').id)
    const attempts = rowOf(sent.id).attempts
    expect(ingest(core, fake.patch(sent.backendGuid!, { error: 22 }))).toBe('own:requeued')
    const row = rowOf(sent.id)
    expect(row).toMatchObject({ status: 'queued', backendGuid: null, sentAt: null, claimedAt: null, lastError: 'backend error 22', attempts, failureReason: null })
    expect(row.nextAttemptAt).toBe(core.clock().getTime() + backoffAfter(attempts))
    expect(row.nextAttemptAt).toBeGreaterThan(core.clock().getTime())
    const requeued = listAudit(core, { action: 'message.requeued' })
    expect(requeued).toHaveLength(1)
    expect(requeued[0]).toMatchObject({ actor: { kind: 'system' }, result: 'error', reason: 'send_error', messageId: sent.id, to: person, detail: { callerId: caller.id } })
    expect(requeued[0]!.text).toBeUndefined()
    expect(JSON.stringify(requeued[0])).not.toContain('one')
    expect(listAudit(core, { action: 'message.failed' })).toHaveLength(0)
  })

  it('fails a delivered message the backend reports an error for', async () => {
    const { core, fake, q, rowOf } = setup()
    const sent = await attempt(core, q('one').id)
    ingest(core, fake.patch(sent.backendGuid!, { deliveredAt: core.clock() }))
    expect(rowOf(sent.id).status).toBe('delivered')
    expect(ingest(core, fake.patch(sent.backendGuid!, { error: 22 }))).toBe('own:failed')
    expect(rowOf(sent.id)).toMatchObject({ status: 'failed', failureReason: 'send_error' })
    expect(listAudit(core, { action: 'message.requeued' })).toHaveLength(0)
  })

  // The feed and the catch-up scan can both report the same failure; the second report must change nothing.
  it('changes nothing when the same error is reported again after the message was put back in the queue', async () => {
    const { core, fake, q, rowOf, tempIdOf } = setup()
    const sent = await attempt(core, q('one').id)
    const errored = fake.patch(sent.backendGuid!, { error: 22 })
    expect(ingest(core, errored)).toBe('own:requeued')
    const before = rowOf(sent.id)
    const auditBefore = listAudit(core).length
    expect(ingest(core, errored)).toBe('own:unknown')
    expect(ingest(core, errored, { tempId: tempIdOf(sent.id) })).toBe('own:unchanged')
    expect(rowOf(sent.id)).toEqual(before)
    expect(listAudit(core)).toHaveLength(auditBefore)
  })

  // A report about an earlier attempt must not undo a later one.
  it('does not requeue a message on a report about a GUID it no longer holds', async () => {
    const { core, q, rowOf, tempIdOf } = setup()
    const sent = await attempt(core, q('one').id)
    const before = rowOf(sent.id)
    expect(ingest(core, own('guid-older-attempt', { error: 22 }), { tempId: tempIdOf(sent.id) })).toBe('own:unchanged')
    expect(rowOf(sent.id)).toEqual(before)
    expect(requeueAfterSendError(core, sent.id, 'guid-older-attempt', 'backend error 22')).toBe(false)
    expect(rowOf(sent.id)).toEqual(before)
    expect(listAudit(core, { action: 'message.requeued' })).toHaveLength(0)
  })

  it('corrects a message failed as expired that did go out; leaves other failures alone', async () => {
    const { core, fake, caller, q, tempIdOf } = setup()
    fake.setInfo('down')
    const expired = q('late', 10_000)
    await attempt(core, expired.id)
    core.advance(10_000); await tick(core)
    expect(loadMessage(core, expired.id)).toMatchObject({ status: 'failed', failureReason: 'expired' })
    const createdAt = new Date(core.clock().getTime() - 2_000)
    expect(ingest(core, own('guid-expired', { createdAt }), { tempId: tempIdOf(expired.id) })).toBe('own:corrected')
    expect(loadMessage(core, expired.id)).toMatchObject({ status: 'sent', failureReason: null, backendGuid: 'guid-expired', sentAt: createdAt })
    const corrected = listAudit(core, { action: 'message.corrected' })
    expect(corrected).toHaveLength(1)
    expect(corrected[0]).toMatchObject({ actor: { kind: 'system' }, result: 'ok', messageId: expired.id, detail: { from: 'failed', was: 'expired', callerId: caller.id } })

    fake.setInfo({})
    const revoked = q('never')
    revokeCaller(core, caller.id)
    await attempt(core, revoked.id)
    expect(loadMessage(core, revoked.id)).toMatchObject({ status: 'failed', failureReason: 'caller_revoked' })
    expect(ingest(core, own('guid-revoked'), { tempId: tempIdOf(revoked.id) })).toBe('own:unchanged')
    expect(loadMessage(core, revoked.id)).toMatchObject({ status: 'failed', failureReason: 'caller_revoked', backendGuid: null })
  })

  it('reports a message Homeline never sent as unknown and writes nothing', () => {
    const { core, allEvents } = setup()
    const auditBefore = listAudit(core).length
    expect(ingest(core, own('guid-elsewhere', { deliveredAt: core.clock() }), { tempId: 'no-such-temp-id' })).toBe('own:unknown')
    expect(allEvents()).toHaveLength(0)
    expect(core.db.select().from(messages).all()).toHaveLength(0)
    expect(listAudit(core)).toHaveLength(auditBefore)
  })

  // A reply can arrive before Homeline learns its own message's identifier; the earlier event is left as it was.
  it('handles a tapback that arrives before the message it points at is known', async () => {
    const { core, fake, q, tempIdOf, allEvents } = setup()
    fake.script('ambiguous')
    const m = q('hello')
    await attempt(core, m.id)
    const tapback = fake.receive({ from: person.address, association: { kind: 'tapback', targetGuid: 'guid-own', tapback: 'like', removed: false } })
    expect(ingest(core, tapback)).toBe('event:tapback')
    expect(ingest(core, own('guid-own'), { tempId: tempIdOf(m.id) })).toBe('own:sent')
    expect(allEvents()).toEqual([expect.objectContaining({ kind: 'tapback', targetGuid: 'guid-own', messageId: null, callerId: null })])
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'sent', backendGuid: 'guid-own' })
  })
})

describe('waitForEvent', () => {
  it('resolves when an event is recorded, and after its timeout when none is; leaves no waiter behind', async () => {
    const { core, fake } = setup()
    const waiting = waitForEvent(core, 10_000)
    expect(core.state.eventWaiters.size).toBe(1)
    const started = Date.now()
    ingest(core, fake.receive({ from: person.address }))
    await waiting
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(core.state.eventWaiters.size).toBe(0)

    const t0 = Date.now()
    await waitForEvent(core, 30)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25)
    expect(core.state.eventWaiters.size).toBe(0)
  })

  it('resolves at once when its signal aborts, and removes its waiter', async () => {
    const { core } = setup()
    const controller = new AbortController()
    const waiting = waitForEvent(core, 10_000, controller.signal)
    expect(core.state.eventWaiters.size).toBe(1)
    const started = Date.now()
    controller.abort()
    await waiting
    expect(Date.now() - started).toBeLessThan(500)
    expect(core.state.eventWaiters.size).toBe(0)
    await waitForEvent(core, 10_000, AbortSignal.abort())
    expect(core.state.eventWaiters.size).toBe(0)
  })
})

describe('inbound message ids', () => {
  it('round-trips a guid and rejects anything else', () => {
    const id = inboundMessageId('p:0/ABC-123')
    expect(id.startsWith('in_')).toBe(true)
    expect(guidFromInboundId(id)).toBe('p:0/ABC-123')
    expect(guidFromInboundId('msg_abc')).toBeNull()
    expect(guidFromInboundId('in_')).toBeNull()
    expect(guidFromInboundId('in_not+base64')).toBeNull()
  })
})
