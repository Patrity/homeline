import { normaliseAddress } from '../../addresses'
import type { Address, BackendMessage, Recipient, Tapback } from '../../types'

const GROUP_ID = /^[A-Za-z0-9._-]{1,128}$/
const TAPBACKS: readonly Tapback[] = ['love', 'like', 'dislike', 'laugh', 'emphasize', 'question']

function addressOf(value: unknown): Address | null {
  if (typeof value !== 'string') return null
  const result = normaliseAddress(value)
  return result.ok ? result.address : null
}

/** 'iMessage;-;+15555550100' -> the address; 'iMessage;+;chat123' -> the group. The service prefix is ignored. Null when unreadable. */
export function recipientFromChatGuid(guid: unknown): Recipient | null {
  if (typeof guid !== 'string') return null
  const parts = guid.split(';')
  if (parts.length !== 3) return null
  const [, kind, id] = parts as [string, string, string]
  if (kind === '-') {
    const address = addressOf(id)
    return address ? { kind: 'address', address } : null
  }
  if (kind === '+') return GROUP_ID.test(id) ? { kind: 'group', chatId: id } : null
  return null
}

function tapbackFrom(type: unknown): { tapback: Tapback; removed: boolean } | null {
  if (typeof type === 'number' && Number.isInteger(type)) {
    if (type >= 2000 && type <= 2005) return { tapback: TAPBACKS[type - 2000]!, removed: false }
    if (type >= 3000 && type <= 3005) return { tapback: TAPBACKS[type - 3000]!, removed: true }
    return null
  }
  if (typeof type === 'number') return null
  if (typeof type === 'string') {
    const removed = type.startsWith('-')
    const name = removed ? type.slice(1) : type
    const tapback = TAPBACKS.find((t) => t === name)
    return tapback ? { tapback, removed } : null
  }
  return null
}

function associationOf(raw: Record<string, unknown>): BackendMessage['association'] {
  const target = raw.associatedMessageGuid
  if (typeof target !== 'string' || target === '') return null
  const targetGuid = target.replace(/^(?:p:\d+\/|bp:)/, '')
  const tb = tapbackFrom(raw.associatedMessageType)
  return tb ? { kind: 'tapback', targetGuid, ...tb } : { kind: 'other', targetGuid }
}

/** The largest time a Date can hold; anything above makes an Invalid Date. */
const MAX_DATE = 8.64e15
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= MAX_DATE

/** One BlueBubbles message object -> BackendMessage, or null when it has no usable `guid`. Never throws. */
export function parseBackendMessage(raw: unknown): BackendMessage | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const m = raw as Record<string, unknown>
  if (typeof m.guid !== 'string' || m.guid === '') return null
  const chats = Array.isArray(m.chats) ? m.chats : []
  const firstChat = chats[0] as { guid?: unknown } | null | undefined
  const handle = m.handle as { address?: unknown } | null | undefined
  return {
    guid: m.guid,
    text: typeof m.text === 'string' ? m.text : '',
    isFromMe: m.isFromMe === true,
    sender: addressOf(handle?.address),
    chat: recipientFromChatGuid(firstChat?.guid),
    createdAt: new Date(positive(m.dateCreated) ? m.dateCreated : 0),
    deliveredAt: positive(m.dateDelivered) ? new Date(m.dateDelivered) : null,
    readAt: positive(m.dateRead) ? new Date(m.dateRead) : null,
    error: typeof m.error === 'number' ? m.error : 0,
    association: associationOf(m),
  }
}
