import { describe, expect, it } from 'vitest'
import type { Message } from '../../core/types'
import { sendResponse, serialiseMessage } from './respond'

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
