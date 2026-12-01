import { describe, expect, it } from 'vitest'
import { createTestCore, person, stranger } from '../testing'
import type { FakeBackend } from './fake'
import { BackendUnavailable } from './types'
import type { FeedEvent } from '../types'

function setup() {
  const core = createTestCore()
  return { core, fake: core.backend as FakeBackend }
}

describe('fake backend reads and feed', () => {
  it('receive returns a message that getMessage then returns, and unknown guids give null', async () => {
    const { fake } = setup()
    const m = fake.receive({ from: '+15555550101', text: 'hello' })
    expect(m.isFromMe).toBe(false)
    expect(m.chat).toEqual({ kind: 'address', address: '+15555550101' })
    expect(await fake.getMessage(m.guid)).toEqual(m)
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
