import type { Clock } from '../clock'
import { recipientKey } from '../addresses'
import type { Recipient } from '../types'
import { BackendUnavailable, type Backend, type BackendInfo, type SendOutcome } from './types'

export interface FakeBackend extends Backend {
  /** Every text the fake "sent", in order. An entry with a non-zero `error` failed inside Messages: it is held but was not sent. */
  sent: { to: Recipient; text: string; tempId: string; guid: string; at: Date; error?: number }[]
  /** Outcomes for the next sendText calls, consumed in order; when empty, sends are accepted. */
  script(...outcomes: (SendOutcome['kind'] | 'accepted-then-ambiguous')[]): void
  setInfo(patch: Partial<BackendInfo> | 'down'): void
  /** Make findOwnMessage throw BackendUnavailable until cleared. */
  setLookupDown(down: boolean): void
}

export function createFakeBackend(clock: Clock): FakeBackend {
  let info: BackendInfo = { version: '1.9.12', privateApi: true, helperConnected: true, identity: 'fake@example.com' }
  let down = false
  let lookupDown = false
  let counter = 0
  let scripted: (SendOutcome['kind'] | 'accepted-then-ambiguous')[] = []
  const sent: FakeBackend['sent'] = []

  function record(to: Recipient, text: string, tempId: string): string {
    const guid = `fake-guid-${++counter}`
    sent.push({ to, text, tempId, guid, at: clock() })
    return guid
  }

  return {
    sent,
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
