import type { Clock } from '../clock'
import { recipientKey } from '../addresses'
import type { Address, BackendMessage, FeedEvent, Recipient, Tapback } from '../types'
import { BackendUnavailable, type Backend, type BackendInfo, type SendOutcome } from './types'

export interface FakeBackend extends Backend {
  /** Every text the fake "sent", in order. An entry with a non-zero `error` failed inside Messages: it is held but was not sent. */
  sent: { to: Recipient; text: string; tempId: string; guid: string; at: Date; error?: number }[]
  /** Outcomes for the next sendText calls, consumed in order; when empty, sends are accepted. */
  script(...outcomes: (SendOutcome['kind'] | 'accepted-then-ambiguous')[]): void
  setInfo(patch: Partial<BackendInfo> | 'down'): void
  /** Make findOwnMessage throw BackendUnavailable until cleared. */
  setLookupDown(down: boolean): void
  /** Every message the fake "holds", own and others'. Own sends are added here as well as to `sent`. This is the live store, so a test may inspect it; reads return copies of its entries. */
  inbox: BackendMessage[]
  /** Add a message from someone else and return it. Defaults: createdAt = now, chat = the direct chat with `from`. */
  receive(input: { from: Address; text?: string; chat?: Recipient; association?: BackendMessage['association']; guid?: string }): BackendMessage
  /** Change a held message (for example set deliveredAt, readAt or error). Throws if the guid is unknown. */
  patch(guid: string, change: Partial<Pick<BackendMessage, 'deliveredAt' | 'readAt' | 'error' | 'text'>>): BackendMessage
  /** Deliver a feed event to every subscriber. */
  emit(e: FeedEvent): void
  /** Make getMessage and messagesSince throw BackendUnavailable until cleared (separate from setLookupDown). */
  setReadsDown(down: boolean): void
  /** Every tapback the fake "sent", in order. */
  tapbacks: { chat: Recipient; targetGuid: string; tapback: Tapback; remove: boolean }[]
  /** Every typing call, in order. */
  typing: { chat: Recipient; on: boolean }[]
  /** Every chat marked read, in order. */
  reads: Recipient[]
  /** Make sendTapback, setTyping and markRead throw BackendUnavailable until cleared. */
  setActionsDown(value: boolean): void
  /** Every `raw` call, in order. */
  rawCalls: { method: string; path: string; query?: Record<string, string>; body?: unknown }[]
  /** What `raw` answers from now on (`{ status: 200, body: {} }` at first), or 'down' to make it throw BackendUnavailable. */
  setRaw(answer: { status: number; body: unknown } | 'down'): void
  /** Make sendTapback answer `{ ok: false, error }` until cleared with null. */
  refuseTapbacks(error: string | null): void
}

function copyRecipient(r: Recipient | null): Recipient | null {
  return r ? { ...r } : null
}

function copyMessage(m: BackendMessage, errorOverride?: number): BackendMessage {
  return {
    ...m,
    chat: copyRecipient(m.chat),
    createdAt: new Date(m.createdAt),
    deliveredAt: m.deliveredAt ? new Date(m.deliveredAt) : null,
    readAt: m.readAt ? new Date(m.readAt) : null,
    error: errorOverride ?? m.error,
    association: m.association ? { ...m.association } : null,
  }
}

export function createFakeBackend(clock: Clock): FakeBackend {
  let info: BackendInfo = { version: '1.9.12', privateApi: true, helperConnected: true, identity: 'fake@example.com' }
  let down = false
  let lookupDown = false
  let readsDown = false
  let actionsDown = false
  let tapbackRefusal: string | null = null
  const tapbacks: FakeBackend['tapbacks'] = []
  const typing: FakeBackend['typing'] = []
  const reads: FakeBackend['reads'] = []
  const rawCalls: FakeBackend['rawCalls'] = []
  let rawAnswer: { status: number; body: unknown } | 'down' = { status: 200, body: {} }
  const subscribers = new Set<(e: FeedEvent) => void>()
  const inbox: BackendMessage[] = []
  let counter = 0
  let scripted: (SendOutcome['kind'] | 'accepted-then-ambiguous')[] = []
  const sent: FakeBackend['sent'] = []

  // A fresh snapshot, as a real backend returns. For an own message the send record's `error` wins, so the two never disagree.
  function snapshot(m: BackendMessage): BackendMessage {
    const own = m.isFromMe ? sent.find((s) => s.guid === m.guid) : undefined
    return copyMessage(m, own?.error)
  }

  function record(to: Recipient, text: string, tempId: string): string {
    const guid = `fake-guid-${++counter}`
    const at = clock()
    sent.push({ to, text, tempId, guid, at })
    inbox.push({ guid, text, isFromMe: true, sender: null, chat: to, createdAt: at, deliveredAt: null, readAt: null, error: 0, association: null })
    return guid
  }

  return {
    sent,
    inbox,
    tapbacks,
    typing,
    reads,
    rawCalls,
    setRaw(answer) {
      rawAnswer = answer
    },
    async raw(input) {
      if (rawAnswer === 'down') throw new BackendUnavailable('fake backend is down')
      rawCalls.push({ ...input })
      return structuredClone(rawAnswer)
    },
    setActionsDown(value) {
      actionsDown = value
    },
    refuseTapbacks(error) {
      tapbackRefusal = error
    },
    async chatMessages(chat, { limit, before }) {
      if (readsDown) throw new BackendUnavailable('fake reads are down')
      const key = recipientKey(chat)
      return inbox
        .filter((m) => m.chat !== null && recipientKey(m.chat) === key && (before === undefined || m.createdAt < before))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, limit)
        .map(snapshot)
    },
    async sendTapback(input) {
      if (actionsDown) throw new BackendUnavailable('fake actions are down')
      if (tapbackRefusal !== null) return { ok: false, error: tapbackRefusal }
      tapbacks.push({ ...input, chat: { ...input.chat } })
      return { ok: true }
    },
    async setTyping(chat, on) {
      if (actionsDown) throw new BackendUnavailable('fake actions are down')
      typing.push({ chat: { ...chat }, on })
    },
    async markRead(chat) {
      if (actionsDown) throw new BackendUnavailable('fake actions are down')
      reads.push({ ...chat })
    },
    receive({ from, text = '', chat, association = null, guid }) {
      const message: BackendMessage = {
        guid: guid ?? `fake-guid-${++counter}`,
        text,
        isFromMe: false,
        sender: from,
        chat: chat ?? { kind: 'address', address: from },
        createdAt: clock(),
        deliveredAt: null,
        readAt: null,
        error: 0,
        association,
      }
      if (inbox.some((m) => m.guid === message.guid)) throw new Error(`fake backend already holds message ${message.guid}`)
      inbox.push(message)
      return snapshot(message)
    },
    patch(guid, change) {
      const message = inbox.find((m) => m.guid === guid)
      if (!message) throw new Error(`fake backend holds no message ${guid}`)
      Object.assign(message, change)
      // Keep the send record in step so findOwnMessage agrees with what the inbox says.
      const own = sent.find((s) => s.guid === guid)
      if (own && change.error !== undefined) own.error = change.error
      return snapshot(message)
    },
    emit(e) {
      for (const handler of [...subscribers]) handler(e)
    },
    setReadsDown(value) {
      readsDown = value
    },
    async getMessage(guid) {
      if (readsDown) throw new BackendUnavailable('fake reads are down')
      const found = inbox.find((m) => m.guid === guid)
      return found ? snapshot(found) : null
    },
    async messagesSince(since, limit) {
      if (readsDown) throw new BackendUnavailable('fake reads are down')
      return inbox
        .filter((m) => m.createdAt >= since)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .slice(0, limit)
        .map(snapshot)
    },
    subscribe(onEvent) {
      subscribers.add(onEvent)
      return () => {
        subscribers.delete(onEvent)
      }
    },
    script(...outcomes) {
      scripted = [...outcomes]
    },
    setInfo(patch) {
      if (patch === 'down') {
        down = true
        return
      }
      down = false
      info = { ...info, ...patch }
    },
    setLookupDown(value) {
      lookupDown = value
    },
    async info() {
      if (down) throw new BackendUnavailable('fake backend is down')
      return { ...info }
    },
    async sendText({ to, text, tempId }) {
      const next = scripted.shift() ?? 'accepted'
      switch (next) {
        case 'accepted':
          return { kind: 'accepted', guid: record(to, text, tempId) }
        case 'accepted-then-ambiguous':
          record(to, text, tempId)
          return { kind: 'ambiguous', error: 'reply lost' }
        case 'retryable':
          return { kind: 'retryable', error: 'scripted retryable failure' }
        case 'final':
          return { kind: 'final', error: 'scripted final failure' }
        case 'ambiguous':
          return { kind: 'ambiguous', error: 'scripted ambiguous failure' }
      }
    },
    async findOwnMessage({ to, text, since, exclude = [] }) {
      if (lookupDown) throw new BackendUnavailable('fake lookup is down')
      const key = recipientKey(to)
      for (let i = sent.length - 1; i >= 0; i--) {
        const s = sent[i]!
        if (recipientKey(s.to) === key && s.text === text && s.at >= since && !exclude.includes(s.guid) && (s.error ?? 0) === 0) return s.guid
      }
      return null
    },
  }
}
