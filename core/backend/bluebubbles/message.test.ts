import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parseBackendMessage, recipientFromChatGuid } from './message'

const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8')).data

describe('parseBackendMessage', () => {
  it('parses an inbound text', () => {
    expect(parseBackendMessage(fixture('message-inbound'))).toEqual({
      guid: '00000000-0000-4000-8000-000000000021',
      text: 'hello there',
      isFromMe: false,
      sender: '+15555550100',
      chat: { kind: 'address', address: '+15555550100' },
      createdAt: new Date(1780316000000),
      deliveredAt: new Date(1780316001000),
      readAt: null, // dateRead of 0 means not read
      error: 0,
      association: null,
    })
  })
  it('parses an own message with a delivery time', () => {
    const m = parseBackendMessage(fixture('message-own-delivered'))!
    expect(m.isFromMe).toBe(true)
    expect(m.deliveredAt).toEqual(new Date(1780316101400))
    expect(m.readAt).toBeNull()
  })
  it('parses a tapback and strips the part prefix from its target', () => {
    const m = parseBackendMessage(fixture('message-tapback'))!
    expect(m.sender).toBe('person@example.com')
    expect(m.association).toEqual({ kind: 'tapback', targetGuid: '00000000-0000-4000-8000-000000000022', tapback: 'like', removed: false })
  })
  it('parses every message in a query result, items without a guid being dropped by the caller', () => {
    const items = fixture('message-query') as unknown[]
    const parsed = items.map(parseBackendMessage)
    expect(parsed.map((m) => m?.guid ?? null)).toEqual(['00000000-0000-4000-8000-000000000031', null, '00000000-0000-4000-8000-000000000032'])
    expect(parsed[2]!.chat).toEqual({ kind: 'group', chatId: 'chat123456' })
  })

  const withAssociation = (type: unknown, target = 'bp:00000000-0000-4000-8000-000000000099') => parseBackendMessage({ guid: 'g', associatedMessageGuid: target, associatedMessageType: type })!.association
  it('reads tapback codes and names, added and removed', () => {
    expect(withAssociation(2000)).toEqual({ kind: 'tapback', targetGuid: '00000000-0000-4000-8000-000000000099', tapback: 'love', removed: false })
    expect(withAssociation(2005)).toMatchObject({ tapback: 'question', removed: false })
    expect(withAssociation(3001)).toMatchObject({ tapback: 'like', removed: true })
    expect(withAssociation('laugh')).toMatchObject({ tapback: 'laugh', removed: false })
    expect(withAssociation('-emphasize')).toMatchObject({ tapback: 'emphasize', removed: true })
  })
  it('treats any other association type with a target as other', () => {
    expect(withAssociation(2006)).toEqual({ kind: 'other', targetGuid: '00000000-0000-4000-8000-000000000099' })
    expect(withAssociation(undefined)).toMatchObject({ kind: 'other' })
  })
  it('treats a fractional tapback code as other, not a tapback with no name', () => {
    expect(withAssociation(2000.5)).toMatchObject({ kind: 'other' })
    expect(withAssociation(3004.2)).toMatchObject({ kind: 'other' })
  })
  it('uses the epoch or null for dates too large to represent', () => {
    const m = parseBackendMessage({ guid: 'g', dateCreated: 1e300, dateDelivered: 1e300, dateRead: -5 })!
    expect(m.createdAt).toEqual(new Date(0))
    expect(m.deliveredAt).toBeNull()
    expect(m.readAt).toBeNull()
  })
  // A stored Date that is invalid throws RangeError at toISOString, so none may leave the parser.
  it.each([1e300, -1, 0, 'x', null, 8.64e15, 8.64e15 + 1e3])('returns only valid dates for %j', (v) => {
    const m = parseBackendMessage({ guid: 'g', dateCreated: v, dateDelivered: v, dateRead: v })!
    for (const d of [m.createdAt, m.deliveredAt, m.readAt]) {
      if (d !== null) expect(Number.isNaN(d.getTime())).toBe(false)
    }
  })
  it('has no association without a target', () => {
    expect(parseBackendMessage({ guid: 'g', associatedMessageType: 2000 })!.association).toBeNull()
    expect(parseBackendMessage({ guid: 'g', associatedMessageGuid: '' })!.association).toBeNull()
  })
  it('falls back to defaults and does not throw on a message with no chats', () => {
    expect(parseBackendMessage({ guid: 'g', text: 5, isFromMe: 'yes', error: 'x', dateCreated: -1, dateDelivered: 'x', handle: { address: 'nope' } })).toEqual({
      guid: 'g', text: '', isFromMe: false, sender: null, chat: null, createdAt: new Date(0), deliveredAt: null, readAt: null, error: 0, association: null,
    })
    expect(parseBackendMessage({ guid: 'g', chats: [null] })!.chat).toBeNull()
  })
  it('gives null for something that is not a message', () => {
    expect(parseBackendMessage(null)).toBeNull()
    expect(parseBackendMessage('text')).toBeNull()
    expect(parseBackendMessage({})).toBeNull()
    expect(parseBackendMessage({ guid: '' })).toBeNull()
  })
})

describe('recipientFromChatGuid', () => {
  // The chat is the access boundary, so an identifier that cannot be read must never become a recipient.
  it('reads a direct chat whatever the service prefix', () => {
    expect(recipientFromChatGuid('iMessage;-;+15555550100')).toEqual({ kind: 'address', address: '+15555550100' })
    expect(recipientFromChatGuid('SMS;-;+15555550100')).toEqual({ kind: 'address', address: '+15555550100' })
    expect(recipientFromChatGuid('any;-;person@example.com')).toEqual({ kind: 'address', address: 'person@example.com' })
  })
  it('reads a group chat', () => {
    expect(recipientFromChatGuid('iMessage;+;chat123456')).toEqual({ kind: 'group', chatId: 'chat123456' })
  })
  it.each(['iMessage;?;x', 'iMessage;-;not-a-number', 'iMessage;+;bad id!', '', 42, 'iMessage;-', 'a;-;b;c', `iMessage;+;${'a'.repeat(129)}`])('gives null for %j', (v) => {
    expect(recipientFromChatGuid(v)).toBeNull()
  })
})
