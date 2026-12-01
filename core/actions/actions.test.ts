import { describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTestCore, person, stranger } from '../testing'
import type { FakeBackend } from '../backend/fake'
import { listAudit } from '../audit/audit'
import { createCaller, revokeCaller } from '../callers/callers'
import { checkSend, usageToday } from '../callers/limits'
import { actions, audit } from '../db/schema'
import { inboundMessageId } from '../events/ids'
import { attempt, enqueue } from '../messages/queue'
import type { Caller, Permission, Recipient } from '../types'
import { markRead, react, setTyping } from './actions'

const group: Recipient = { kind: 'group', chatId: 'abc' }

function setup() {
  const core = createTestCore()
  const fake = core.backend as FakeBackend
  const make = (name: string, permissions: Permission[], recipients: Recipient[] = [person], extra: { ratePerMinute?: number; dailyCap?: number } = {}): Caller =>
    createCaller(core, { kind: 'key', name, permissions, recipients, anyone: false, ...extra }).caller
  const sendTo = async (by: Caller, to: Recipient) => {
    const m = enqueue(core, { callerId: by.id, to, text: 'outbound words', expiresAt: new Date(core.clock().getTime() + 3_600_000) })
    return attempt(core, m.id)
  }
  const actionCount = () => core.db.select().from(actions).all().length
  return { core, fake, make, sendTo, actionCount }
}

describe('react', () => {
  it('reacts to an inbound message: the backend gets the chat, target, name and add; one audit entry; one tapback counted', async () => {
    const { core, fake, make, actionCount } = setup()
    const caller = make('reactor', ['react'])
    const m = fake.receive({ from: person.address, text: 'hello' })
    const id = inboundMessageId(m.guid)
    expect(await react(core, caller, id, 'love', false)).toEqual({ ok: true })
    expect(fake.tapbacks).toEqual([{ chat: person, targetGuid: m.guid, tapback: 'love', remove: false }])
    const entries = listAudit(core, { actorId: caller.id, action: 'reaction.add' })
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ result: 'ok', to: person, messageId: id, detail: { tapback: 'love' } })
    expect(actionCount()).toBe(1)
  })

  it('removes a tapback and audits reaction.remove', async () => {
    const { core, fake, make } = setup()
    const caller = make('reactor', ['react'])
    const m = fake.receive({ from: person.address })
    expect(await react(core, caller, inboundMessageId(m.guid), 'like', true)).toEqual({ ok: true })
    expect(fake.tapbacks[0]).toMatchObject({ tapback: 'like', remove: true })
    expect(listAudit(core, { actorId: caller.id, action: 'reaction.remove' })).toHaveLength(1)
    expect(listAudit(core, { actorId: caller.id, action: 'reaction.add' })).toHaveLength(0)
  })

  it('reacts to a message another caller sent in the same chat', async () => {
    const { core, fake, make, sendTo } = setup()
    const sender = make('sender', ['send'])
    const caller = make('reactor', ['react'])
    const sent = await sendTo(sender, person)
    expect(await react(core, caller, sent.id, 'laugh', false)).toEqual({ ok: true })
    expect(fake.tapbacks[0]).toMatchObject({ chat: person, targetGuid: sent.backendGuid, tapback: 'laugh' })
  })

  it('refuses without react, and a tapback that is not one of the six', async () => {
    const { core, fake, make } = setup()
    const m = fake.receive({ from: person.address })
    const id = inboundMessageId(m.guid)
    const no = make('no', ['send'])
    expect(await react(core, no, id, 'love', false)).toMatchObject({ ok: false, status: 403, code: 'permission_denied' })
    const caller = make('reactor', ['react'])
    expect(await react(core, caller, id, 'wow', false)).toMatchObject({ ok: false, status: 400, code: 'invalid_tapback' })
    expect(fake.tapbacks).toHaveLength(0)
    expect(listAudit(core, { actorId: caller.id })[0]).toMatchObject({ result: 'refused', reason: 'invalid_tapback' })
  })

  it('answers 404 for an unknown msg_ id, a queued one with no GUID, an in_ id the backend lacks, and a malformed id', async () => {
    const { core, fake, make } = setup()
    const caller = make('reactor', ['react', 'send'])
    const queued = enqueue(core, { callerId: caller.id, to: person, text: 'waiting', expiresAt: new Date(core.clock().getTime() + 3_600_000) })
    for (const id of ['msg_unknown', queued.id, inboundMessageId('no-such-guid'), 'abc']) {
      expect(await react(core, caller, id, 'love', false)).toMatchObject({ ok: false, status: 404, code: 'not_found' })
    }
    expect(fake.tapbacks).toHaveLength(0)
  })

  // A caller chooses the id; an overlong one must not be stored in the audit log.
  it('answers 404 for a 5 000-character id without asking the backend, and does not record the id', async () => {
    const { core, fake, make } = setup()
    const caller = make('reactor', ['react'])
    const asked: string[] = []
    const original = fake.getMessage.bind(fake)
    fake.getMessage = async (guid) => {
      asked.push(guid)
      return original(guid)
    }
    const ids = [inboundMessageId('g'.repeat(3_750)).slice(0, 5_000), `msg_${'x'.repeat(4_996)}`]
    for (const id of ids) {
      expect(id).toHaveLength(5_000)
      expect(await react(core, caller, id, 'love', false)).toMatchObject({ ok: false, status: 404, code: 'not_found' })
    }
    expect(asked).toHaveLength(0)
    const rows = core.db.select().from(audit).where(eq(audit.action, 'reaction.add')).all()
    expect(rows).toHaveLength(2)
    for (const row of rows) {
      expect(row).toMatchObject({ result: 'refused', reason: 'not_found', messageId: null })
      for (const id of ids) expect(JSON.stringify(row)).not.toContain(id.slice(0, 100))
    }
  })

  // The answer for a message in a chat off the list must match "no such message", or it would confirm the message exists.
  it('answers 404, not 403, for an inbound message in a chat off the list, and sends nothing', async () => {
    const { core, fake, make } = setup()
    const caller = make('reactor', ['react'])
    const m = fake.receive({ from: stranger.address })
    expect(await react(core, caller, inboundMessageId(m.guid), 'love', false)).toMatchObject({ ok: false, status: 404, code: 'not_found' })
    expect(fake.tapbacks).toHaveLength(0)
    expect(listAudit(core, { actorId: caller.id })[0]).toMatchObject({ result: 'refused', reason: 'recipient_not_allowed', to: stranger })
  })

  // A caller that may message a person must not reach a group's messages by their ids.
  it('answers 404 for a message sent to a group the list does not hold, even when the caller may message a person', async () => {
    const { core, fake, make, sendTo } = setup()
    const sender = make('sender', ['send'], [group])
    const caller = make('reactor', ['react'], [person])
    const sent = await sendTo(sender, group)
    expect(sent.backendGuid).not.toBeNull()
    expect(await react(core, caller, sent.id, 'love', false)).toMatchObject({ ok: false, status: 404, code: 'not_found' })
    expect(fake.tapbacks).toHaveLength(0)
  })

  it('counts every kind of action against the per-minute rate and does not call the backend for the refused one', async () => {
    const { core, fake, make } = setup()
    const caller = make('busy', ['react', 'presence'], [person], { ratePerMinute: 2 })
    const m = fake.receive({ from: person.address })
    expect(await react(core, caller, inboundMessageId(m.guid), 'love', false)).toEqual({ ok: true })
    expect(await setTyping(core, caller, person.address, true)).toEqual({ ok: true })
    const third = await markRead(core, caller, person.address)
    expect(third).toMatchObject({ ok: false, status: 429, code: 'rate_limited' })
    expect(fake.reads).toHaveLength(0)
    const fourth = await react(core, caller, inboundMessageId(m.guid), 'like', false)
    expect(fourth).toMatchObject({ ok: false, status: 429, code: 'rate_limited' })
    expect(fake.tapbacks).toHaveLength(1)
  })

  it('refuses a tapback at the daily cap, while typing still works', async () => {
    const { core, fake, make, sendTo } = setup()
    const caller = make('capped', ['send', 'react', 'presence'], [person], { dailyCap: 1 })
    const sent = await sendTo(caller, person)
    expect(await react(core, caller, sent.id, 'love', false)).toMatchObject({ ok: false, status: 429, code: 'daily_cap_reached' })
    expect(fake.tapbacks).toHaveLength(0)
    expect(await setTyping(core, caller, person.address, true)).toEqual({ ok: true })
  })

  it('answers 502 when the backend refuses, and does not count the action', async () => {
    const { core, fake, make, actionCount } = setup()
    const caller = make('reactor', ['react'], [person], { ratePerMinute: 1 })
    const m = fake.receive({ from: person.address })
    fake.refuseTapbacks('nope')
    expect(await react(core, caller, inboundMessageId(m.guid), 'love', false)).toMatchObject({ ok: false, status: 502, code: 'backend_refused' })
    expect(actionCount()).toBe(0)
    expect(listAudit(core, { actorId: caller.id })[0]).toMatchObject({ result: 'error', reason: 'backend_refused' })
    fake.refuseTapbacks(null)
    expect(await react(core, caller, inboundMessageId(m.guid), 'love', false)).toEqual({ ok: true })
  })

  // An unreachable or slow backend may still have applied the tapback, so the attempt counts against the per-minute
  // rate; it does not count toward the day, so retries during an outage cannot use up the cap that sends share.
  it('answers 503 with a retry time when actions are down, counts the attempt in the minute but not the day, and audits an error', async () => {
    const { core, fake, make, actionCount } = setup()
    const caller = make('reactor', ['react'])
    const m = fake.receive({ from: person.address })
    fake.setActionsDown(true)
    expect(await react(core, caller, inboundMessageId(m.guid), 'love', false)).toMatchObject({ ok: false, status: 503, code: 'backend_unavailable', retryAfterSeconds: 5 })
    expect(actionCount()).toBe(1)
    expect(usageToday(core, caller)).toMatchObject({ tapbacksToday: 0, lastMinute: 1 })
    expect(listAudit(core, { actorId: caller.id })[0]).toMatchObject({ result: 'error', reason: 'backend_unavailable' })
  })

  it('does not let tapbacks retried during an outage use up the daily cap, and counts a successful one toward the day', async () => {
    const { core, fake, make } = setup()
    const caller = make('reactor', ['send', 'react'], [person], { dailyCap: 2, ratePerMinute: 10 })
    const id = inboundMessageId(fake.receive({ from: person.address }).guid)
    fake.setActionsDown(true)
    for (let i = 0; i < 3; i++) {
      expect(await react(core, caller, id, 'love', false)).toMatchObject({ ok: false, status: 503, code: 'backend_unavailable' })
    }
    expect(checkSend(core, caller, person, 'hi')).toEqual({ ok: true })
    expect(usageToday(core, caller)).toMatchObject({ tapbacksToday: 0, lastMinute: 3 })
    fake.setActionsDown(false)
    expect(await react(core, caller, id, 'love', false)).toEqual({ ok: true })
    expect(usageToday(core, caller)).toMatchObject({ tapbacksToday: 1, lastMinute: 4 })
  })

  it('answers 503 when the lookup is down', async () => {
    const { core, fake, make } = setup()
    const caller = make('reactor', ['react'])
    const m = fake.receive({ from: person.address })
    fake.setReadsDown(true)
    expect(await react(core, caller, inboundMessageId(m.guid), 'love', false)).toMatchObject({ ok: false, status: 503, retryAfterSeconds: 5 })
  })

  // The lookup takes time; a caller revoked meanwhile must get nothing.
  it('sends nothing for a caller revoked while the message lookup is pending', async () => {
    const { core, fake, make } = setup()
    const caller = make('reactor', ['react'])
    const m = fake.receive({ from: person.address })
    const original = fake.getMessage.bind(fake)
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    fake.getMessage = async (guid) => {
      const result = await original(guid)
      await gate
      return result
    }
    const pending = react(core, caller, inboundMessageId(m.guid), 'love', false)
    revokeCaller(core, caller.id)
    release()
    expect(await pending).toMatchObject({ ok: false, status: 403, code: 'permission_denied' })
    expect(fake.tapbacks).toHaveLength(0)
  })
})

describe('setTyping and markRead', () => {
  it('pass the chat and the flag to the backend and audit each', async () => {
    const { core, fake, make } = setup()
    const caller = make('present', ['presence'])
    expect(await setTyping(core, caller, person.address, true)).toEqual({ ok: true })
    expect(await setTyping(core, caller, person.address, false)).toEqual({ ok: true })
    expect(await markRead(core, caller, person.address)).toEqual({ ok: true })
    expect(fake.typing).toEqual([{ chat: person, on: true }, { chat: person, on: false }])
    expect(fake.reads).toEqual([person])
    const typing = listAudit(core, { actorId: caller.id, action: 'presence.typing' })
    expect(typing.map(e => e.detail)).toEqual([{ on: false }, { on: true }])
    expect(listAudit(core, { actorId: caller.id, action: 'presence.read' })).toHaveLength(1)
  })

  it('needs presence, a parseable chat, and a chat on the list, without calling the backend', async () => {
    const { core, fake, make } = setup()
    const no = make('no', ['react'])
    const caller = make('present', ['presence'])
    expect(await setTyping(core, no, person.address, true)).toMatchObject({ ok: false, status: 403, code: 'permission_denied' })
    expect(await markRead(core, no, person.address)).toMatchObject({ ok: false, status: 403, code: 'permission_denied' })
    expect(await setTyping(core, caller, 'not a chat', true)).toMatchObject({ ok: false, status: 400, code: 'invalid_chat' })
    expect(await markRead(core, caller, 'iMessage;-;+15555550100')).toMatchObject({ ok: false, status: 400, code: 'invalid_chat' })
    expect(await setTyping(core, caller, stranger.address, true)).toMatchObject({ ok: false, status: 403, code: 'recipient_not_allowed' })
    expect(await markRead(core, caller, stranger.address)).toMatchObject({ ok: false, status: 403, code: 'recipient_not_allowed' })
    expect(fake.typing).toHaveLength(0)
    expect(fake.reads).toHaveLength(0)
    expect(listAudit(core, { actorId: caller.id, action: 'presence.read' })[0]).toMatchObject({ result: 'refused', reason: 'recipient_not_allowed', to: stranger })
  })

  it('answers 503 when actions are down and still counts the calls', async () => {
    const { core, fake, make, actionCount } = setup()
    const caller = make('present', ['presence'])
    fake.setActionsDown(true)
    expect(await setTyping(core, caller, person.address, true)).toMatchObject({ ok: false, status: 503, retryAfterSeconds: 5 })
    expect(await markRead(core, caller, person.address)).toMatchObject({ ok: false, status: 503 })
    expect(actionCount()).toBe(2)
    expect(listAudit(core, { actorId: caller.id })[0]).toMatchObject({ result: 'error', reason: 'backend_unavailable' })
  })

  // Two calls in the same tick must not both pass a one-a-minute limit.
  it('lets only one of two simultaneous calls through a limit of one', async () => {
    const { core, fake, make } = setup()
    const caller = make('present', ['presence'], [person], { ratePerMinute: 1 })
    const results = await Promise.all([setTyping(core, caller, person.address, true), setTyping(core, caller, person.address, true)])
    expect(results.filter(r => r.ok)).toHaveLength(1)
    expect(fake.typing).toHaveLength(1)
  })
})

describe('audit entries', () => {
  it('hold no message text', async () => {
    const { core, fake, make } = setup()
    const caller = make('all', ['react', 'presence'])
    const m = fake.receive({ from: person.address, text: 'secret words from a person' })
    await react(core, caller, inboundMessageId(m.guid), 'love', false)
    await setTyping(core, caller, person.address, true)
    await markRead(core, caller, person.address)
    const all = listAudit(core, { actorId: caller.id })
    expect(all.length).toBe(3)
    for (const e of all) {
      expect(e.text).toBeUndefined()
      expect(JSON.stringify(e)).not.toContain('secret words')
    }
  })
})
