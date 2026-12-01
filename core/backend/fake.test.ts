import { describe, expect, it } from 'vitest'
import { createTestCore, person, stranger } from '../testing'
import type { FakeBackend } from './fake'
import { BackendUnavailable } from './types'
import type { FeedEvent } from '../types'

function setup() {
  const core = createTestCore()
  return { core, fake: core.backend as FakeBackend }
}

describe('fake backend snapshots and own sends', () => {
  it('an earlier read does not change when the message is patched', async () => {
    const { core, fake } = setup()
    const m = fake.receive({ from: '+15555550101' })
    const before = await fake.getMessage(m.guid)
    const listed = (await fake.messagesSince(new Date(0), 5))[0]!
    fake.patch(m.guid, { deliveredAt: core.clock() })
    expect(before?.deliveredAt).toBeNull()
    expect(m.deliveredAt).toBeNull()
    expect(listed.deliveredAt).toBeNull()
    expect((await fake.getMessage(m.guid))?.deliveredAt).toEqual(core.clock())
  })

  it('mutating a returned object does not change later reads', async () => {
    const { fake } = setup()
    const m = fake.receive({ from: '+15555550101', text: 'original' })
    const got = (await fake.getMessage(m.guid))!
    got.text = 'changed'
    got.createdAt.setTime(0)
    if (got.chat?.kind === 'address') got.chat.address = 'x'
    const listed = (await fake.messagesSince(new Date(0), 5))[0]!
    listed.text = 'changed again'
    const again = (await fake.getMessage(m.guid))!
    expect(again.text).toBe('original')
    expect(again.createdAt.getTime()).not.toBe(0)
    expect(again.chat).toEqual({ kind: 'address', address: '+15555550101' })
    m.text = 'from receive'
    expect((await fake.getMessage(m.guid))?.text).toBe('original')
  })

  it('receive with a guid the fake already holds throws', () => {
    const { fake } = setup()
    fake.receive({ from: '+15555550101', guid: 'dup' })
    expect(() => fake.receive({ from: '+15555550102', guid: 'dup' })).toThrow()
  })

  it('a send that went out despite a lost reply is held; final and ambiguous sends are not', async () => {
    const { fake } = setup()
    fake.script('final', 'ambiguous', 'accepted-then-ambiguous')
    await fake.sendText({ to: person, text: 'a', tempId: 't1' })
    await fake.sendText({ to: person, text: 'b', tempId: 't2' })
    expect(fake.inbox).toHaveLength(0)
    await fake.sendText({ to: person, text: 'c', tempId: 't3' })
    expect(fake.inbox).toHaveLength(1)
    expect(fake.inbox[0]).toMatchObject({ isFromMe: true, text: 'c' })
    expect(fake.inbox[0]!.guid).toBe(fake.sent[0]!.guid)
  })

  it('an error set directly on a sent entry shows in reads of the held message', async () => {
    const { fake } = setup()
    const out = await fake.sendText({ to: person, text: 'x', tempId: 't1' })
    if (out.kind !== 'accepted') throw new Error('expected accepted')
    fake.sent[0]!.error = 22
    expect((await fake.getMessage(out.guid))?.error).toBe(22)
    expect((await fake.messagesSince(new Date(0), 5))[0]?.error).toBe(22)
  })
})

describe('fake backend reads and feed', () => {
  it('receive returns a message that getMessage then returns, and unknown guids give null', async () => {
    const { fake } = setup()
    const m = fake.receive({ from: '+15555550101', text: 'hello' })
    expect(m.isFromMe).toBe(false)
    expect(m.chat).toEqual({ kind: 'address', address: '+15555550101' })
    expect(await fake.getMessage(m.guid)).toEqual(m)
    expect(await fake.getMessage(m.guid)).not.toBe(m)
    expect(await fake.getMessage('nope')).toBeNull()
  })

  it('patch changes what getMessage returns and throws for an unknown guid', async () => {
    const { core, fake } = setup()
    const m = fake.receive({ from: '+15555550101' })
    const at = core.clock()
    fake.patch(m.guid, { deliveredAt: at })
    expect((await fake.getMessage(m.guid))?.deliveredAt).toEqual(at)
    expect(() => fake.patch('nope', { error: 1 })).toThrow()
  })

  it('patching an error on an own message keeps findOwnMessage in agreement', async () => {
    const { fake } = setup()
    const out = await fake.sendText({ to: person, text: 'hi', tempId: 't1' })
    if (out.kind !== 'accepted') throw new Error('expected accepted')
    fake.patch(out.guid, { error: 22 })
    expect(fake.sent[0]!.error).toBe(22)
    expect(await fake.findOwnMessage({ to: person, text: 'hi', since: new Date(0) })).toBeNull()
  })

  it('an accepted send is held as an own message; a retryable one is not', async () => {
    const { fake } = setup()
    fake.script('retryable')
    await fake.sendText({ to: person, text: 'one', tempId: 't1' })
    expect(fake.inbox).toHaveLength(0)
    const out = await fake.sendText({ to: person, text: 'two', tempId: 't2' })
    expect(fake.inbox).toHaveLength(1)
    expect(fake.inbox[0]).toMatchObject({ isFromMe: true, text: 'two', chat: person, error: 0, sender: null })
    expect(out.kind === 'accepted' && out.guid).toBe(fake.inbox[0]!.guid)
  })

  it('messagesSince is oldest first, inclusive of since, and honours limit', async () => {
    const { core, fake } = setup()
    const first = fake.receive({ from: '+15555550101', text: 'a' })
    core.advance(1000)
    const second = fake.receive({ from: '+15555550102', text: 'b' })
    core.advance(1000)
    const third = fake.receive({ from: '+15555550101', text: 'c' })
    expect((await fake.messagesSince(first.createdAt, 10)).map((m) => m.guid)).toEqual([first.guid, second.guid, third.guid])
    expect((await fake.messagesSince(second.createdAt, 10)).map((m) => m.guid)).toEqual([second.guid, third.guid])
    expect((await fake.messagesSince(first.createdAt, 2)).map((m) => m.guid)).toEqual([first.guid, second.guid])
  })

  it('emit reaches a subscriber until its stop function is called', () => {
    const { fake } = setup()
    const seen: FeedEvent[] = []
    const stop = fake.subscribe((e) => seen.push(e))
    fake.emit({ type: 'connected' })
    stop()
    fake.emit({ type: 'disconnected' })
    expect(seen).toEqual([{ type: 'connected' }])
  })

  it('setReadsDown makes both reads throw and leaves findOwnMessage working', async () => {
    const { fake } = setup()
    await fake.sendText({ to: stranger, text: 'x', tempId: 't1' })
    fake.setReadsDown(true)
    await expect(fake.getMessage('g')).rejects.toBeInstanceOf(BackendUnavailable)
    await expect(fake.messagesSince(new Date(0), 5)).rejects.toBeInstanceOf(BackendUnavailable)
    expect(await fake.findOwnMessage({ to: stranger, text: 'x', since: new Date(0) })).toBe(fake.sent[0]!.guid)
    fake.setReadsDown(false)
    expect(await fake.messagesSince(new Date(0), 5)).toHaveLength(1)
  })
})

describe('fake backend chat reads and actions', () => {
  const group = { kind: 'group', chatId: 'chat123456' } as const

  it('lists only that chat, newest first, strictly before `before`, at most `limit`', async () => {
    const { core, fake } = setup()
    const base = core.clock().getTime()
    const at = (n: number) => new Date(base + n)
    const a = fake.receive({ from: person.address, text: 'a' })
    const b = fake.receive({ from: person.address, text: 'b' })
    const c = fake.receive({ from: person.address, text: 'c' })
    const other = fake.receive({ from: stranger.address, text: 'other' })
    const inGroup = fake.receive({ from: person.address, text: 'group', chat: group })
    for (const [m, n] of [[a, 1], [b, 2], [c, 3], [other, 4], [inGroup, 5]] as const) fake.inbox.find((x) => x.guid === m.guid)!.createdAt = at(n)

    expect((await fake.chatMessages(person, { limit: 10 })).map((m) => m.text)).toEqual(['c', 'b', 'a'])
    expect((await fake.chatMessages(person, { limit: 2 })).map((m) => m.text)).toEqual(['c', 'b'])
    expect((await fake.chatMessages(person, { limit: 10, before: at(3) })).map((m) => m.text)).toEqual(['b', 'a'])
    expect((await fake.chatMessages(group, { limit: 10 })).map((m) => m.text)).toEqual(['group'])
  })

  it('includes the fake\'s own sends in the chat', async () => {
    const { fake } = setup()
    await fake.sendText({ to: person, text: 'mine', tempId: 't' })
    const listed = await fake.chatMessages(person, { limit: 5 })
    expect(listed.map((m) => [m.text, m.isFromMe])).toEqual([['mine', true]])
  })

  it('returns copies, [] for a chat it has never seen, and throws with reads down', async () => {
    const { fake } = setup()
    const m = fake.receive({ from: person.address, text: 'original' })
    const [got] = await fake.chatMessages(person, { limit: 5 })
    got!.text = 'changed'
    got!.createdAt.setTime(0)
    expect(m.text).toBe('original')
    expect((await fake.chatMessages(person, { limit: 5 }))[0]!.text).toBe('original')
    expect(await fake.chatMessages(stranger, { limit: 5 })).toEqual([])
    fake.setReadsDown(true)
    await expect(fake.chatMessages(person, { limit: 5 })).rejects.toBeInstanceOf(BackendUnavailable)
  })

  it('records tapbacks, typing and reads', async () => {
    const { fake } = setup()
    expect(await fake.sendTapback({ chat: person, targetGuid: 'g1', tapback: 'like', remove: false })).toEqual({ ok: true })
    await fake.sendTapback({ chat: group, targetGuid: 'g2', tapback: 'love', remove: true })
    await fake.setTyping(person, true)
    await fake.setTyping(person, false)
    await fake.markRead(group)
    expect(fake.tapbacks).toEqual([
      { chat: person, targetGuid: 'g1', tapback: 'like', remove: false },
      { chat: group, targetGuid: 'g2', tapback: 'love', remove: true },
    ])
    expect(fake.typing).toEqual([{ chat: person, on: true }, { chat: person, on: false }])
    expect(fake.reads).toEqual([group])
  })

  it('throws from all three writes with actions down, and recovers', async () => {
    const { fake } = setup()
    fake.setActionsDown(true)
    await expect(fake.sendTapback({ chat: person, targetGuid: 'g', tapback: 'like', remove: false })).rejects.toBeInstanceOf(BackendUnavailable)
    await expect(fake.setTyping(person, true)).rejects.toBeInstanceOf(BackendUnavailable)
    await expect(fake.markRead(person)).rejects.toBeInstanceOf(BackendUnavailable)
    expect([fake.tapbacks, fake.typing, fake.reads].map((l) => l.length)).toEqual([0, 0, 0])
    fake.setActionsDown(false)
    await fake.markRead(person)
    expect(fake.reads).toHaveLength(1)
  })

  it('answers a tapback refusal until cleared, and records nothing for it', async () => {
    const { fake } = setup()
    fake.refuseTapbacks('no such message')
    expect(await fake.sendTapback({ chat: person, targetGuid: 'g', tapback: 'like', remove: false })).toEqual({ ok: false, error: 'no such message' })
    expect(fake.tapbacks).toHaveLength(0)
    fake.refuseTapbacks(null)
    expect(await fake.sendTapback({ chat: person, targetGuid: 'g', tapback: 'like', remove: false })).toEqual({ ok: true })
  })
})
