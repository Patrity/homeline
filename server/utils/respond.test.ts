import { describe, expect, it } from 'vitest'
import type { Message } from '../../core/types'
import type { OutEvent } from '../../core/events/read'
import type { ThreadItem } from '../../core/chats/read'
import { createTestCore, person, stranger } from '../../core/testing'
import { createCaller, revokeCaller, updateCaller } from '../../core/callers/callers'
import { listAudit } from '../../core/audit/audit'
import { freshCaller, sendResponse, serialiseEvent, serialiseMessage, serialiseThreadItem } from './respond'

function message(patch: Partial<Message>): Message {
  return {
    id: 'msg_1',
    callerId: 'clr_1',
    to: { kind: 'address', address: '+15555550100' },
    text: 'hello',
    status: 'sent',
    failureReason: null,
    backendGuid: null,
    attempts: 1,
    acceptedAt: new Date('2026-06-01T12:00:00Z'),
    expiresAt: new Date('2026-06-01T13:00:00Z'),
    sentAt: new Date('2026-06-01T12:00:01Z'),
    deliveredAt: null,
    readAt: null,
    ...patch,
  }
}

describe('the serialised message', () => {
  it('carries delivered_at and read_at as ISO strings, or null', () => {
    expect(serialiseMessage(message({}))).toMatchObject({ delivered_at: null, read_at: null })
    const m = message({ status: 'delivered', deliveredAt: new Date('2026-06-01T12:00:02Z'), readAt: new Date('2026-06-01T12:00:03Z') })
    expect(serialiseMessage(m)).toMatchObject({ delivered_at: '2026-06-01T12:00:02.000Z', read_at: '2026-06-01T12:00:03.000Z' })
  })
})

// A script that tests the exit code of `curl -f` must not read "accepted, then rejected at once" as success.
describe('the answer to an accepted send', () => {
  it('is 201 with the message when it was sent or is queued', () => {
    for (const status of ['sent', 'queued', 'delivered'] as const) {
      const m = message({ status })
      expect(sendResponse(m, false)).toEqual({ status: 201, body: serialiseMessage(m) })
    }
  })
  it('is 200 with the message for a replay', () => {
    const m = message({ status: 'queued', sentAt: null })
    expect(sendResponse(m, true)).toEqual({ status: 200, body: serialiseMessage(m) })
  })
  it('is 502 send_failed, with the reason and the message, when the message has already failed', () => {
    const m = message({ status: 'failed', failureReason: 'rejected', sentAt: null })
    expect(sendResponse(m, false)).toEqual({
      status: 502,
      body: { error: { code: 'send_failed', message: 'rejected' }, message: serialiseMessage(m) },
    })
    expect(serialiseMessage(m)).toMatchObject({ id: 'msg_1', status: 'failed', failure_reason: 'rejected' })
  })
  it('is 502 for a replay of a message that has failed', () => {
    const m = message({ status: 'failed', failureReason: 'expired', sentAt: null })
    expect(sendResponse(m, true)).toMatchObject({ status: 502, body: { error: { code: 'send_failed', message: 'expired' } } })
  })
})

describe('the serialised event', () => {
  const at = new Date('2026-06-01T12:00:00Z')
  const base = { seq: 7, at, chat: '+15555550100', from: '+15555550100' }
  const keys = (e: OutEvent) => Object.keys(serialiseEvent(e)).sort()

  it('gives a message its text and the untrusted marker, with the date as an ISO string', () => {
    const e: OutEvent = { ...base, type: 'message', messageId: 'in_abc', text: 'hello', untrusted: true }
    expect(serialiseEvent(e)).toEqual({ seq: 7, type: 'message', at: '2026-06-01T12:00:00.000Z', chat: '+15555550100', from: '+15555550100', message_id: 'in_abc', text: 'hello', untrusted: true })
    expect(keys({ ...e, text: null })).toEqual(['at', 'chat', 'from', 'message_id', 'seq', 'text', 'type', 'untrusted'])
  })
  it('gives a tapback its kind, whether it was removed, and its target', () => {
    const e: OutEvent = { ...base, type: 'tapback', messageId: 'in_def', tapback: 'love', removed: false, targetMessageId: 'msg_1', targetSentBy: 'alerts' }
    expect(keys(e)).toEqual(['at', 'chat', 'from', 'message_id', 'removed', 'seq', 'tapback', 'target_message_id', 'target_sent_by', 'type'])
    expect(serialiseEvent(e)).toMatchObject({ tapback: 'love', removed: false, target_message_id: 'msg_1', target_sent_by: 'alerts' })
    expect(serialiseEvent({ ...e, targetSentBy: null })).toMatchObject({ target_sent_by: null })
  })
  it('gives delivered and read only the common keys', () => {
    for (const type of ['delivered', 'read'] as const) {
      expect(keys({ ...base, from: null, type, messageId: 'msg_1' })).toEqual(['at', 'chat', 'from', 'message_id', 'seq', 'type'])
    }
  })
})

describe('the serialised thread item', () => {
  const base: ThreadItem = {
    id: 'in_abc', type: 'message', at: new Date('2026-06-01T12:00:00Z'), fromMe: false, from: '+15555550100', sentBy: null,
    text: 'are you home?', untrusted: true, targetMessageId: null, tapback: null, removed: false,
  }
  it('marks an inbound message untrusted and carries no tapback fields', () => {
    expect(serialiseThreadItem(base)).toEqual({
      id: 'in_abc', type: 'message', at: '2026-06-01T12:00:00.000Z', from_me: false, from: '+15555550100', sent_by: null,
      text: 'are you home?', untrusted: true,
    })
  })
  it('never writes untrusted: false', () => {
    const out = serialiseThreadItem({ ...base, id: 'msg_1', fromMe: true, from: null, sentBy: 'alerts', untrusted: false })
    expect(out).toMatchObject({ sent_by: 'alerts', text: 'are you home?' })
    expect('untrusted' in out).toBe(false)
  })
  it('gives a tapback its fields and no text', () => {
    const out = serialiseThreadItem({ ...base, type: 'tapback', text: null, untrusted: false, tapback: 'like', removed: true, targetMessageId: 'msg_1' })
    expect(out).toEqual({
      id: 'in_abc', type: 'tapback', at: '2026-06-01T12:00:00.000Z', from_me: false, from: '+15555550100', sent_by: null,
      tapback: 'like', removed: true, target_message_id: 'msg_1',
    })
    expect('text' in out).toBe(false)
  })
})

// Reading a request body is a wait; a key revoked or expired meanwhile must not act with the caller the request began with.
describe('the caller reloaded after a body was read', () => {
  const make = () => {
    const core = createTestCore()
    const { caller } = createCaller(core, { kind: 'key', name: 'present', permissions: ['presence'], recipients: [person] })
    return { core, caller }
  }

  it('is the caller as stored now, with a list narrowed since the request began', () => {
    const { core, caller } = make()
    updateCaller(core, caller.id, { recipients: [stranger] })
    const fresh = freshCaller(core, caller, 'presence.typing', null)
    expect(fresh?.recipients).toEqual([stranger])
    expect(listAudit(core, { actorId: caller.id, action: 'presence.typing' })).toHaveLength(0)
  })

  it('is null for a revoked caller, and the refusal is audited', () => {
    const { core, caller } = make()
    revokeCaller(core, caller.id)
    expect(freshCaller(core, caller, 'presence.typing', '192.0.2.10')).toBeNull()
    expect(listAudit(core, { actorId: caller.id, action: 'presence.typing' })[0]).toMatchObject({ result: 'refused', reason: 'permission_denied', clientAddress: '192.0.2.10' })
  })

  it('is null for a caller that has expired', () => {
    const { core, caller } = make()
    updateCaller(core, caller.id, { expiresAt: new Date(core.clock().getTime() + 1000) })
    core.advance(2000)
    expect(freshCaller(core, caller, 'presence.read', null)).toBeNull()
  })
})
