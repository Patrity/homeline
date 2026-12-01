import { describe, expect, it } from 'vitest'
import { createTestCore, person, stranger } from '../testing'
import type { FakeBackend } from '../backend/fake'
import { listAudit } from '../audit/audit'
import { createCaller, revokeCaller, updateCaller } from '../callers/callers'
import { audit as auditTable } from '../db/schema'
import { inboundMessageId } from '../events/ids'
import { attempt, enqueue } from '../messages/queue'
import type { Caller, Permission, Recipient } from '../types'
import { listChats, readChat, THREAD_PAGE_MAX } from './read'

function setup() {
  const core = createTestCore()
  const fake = core.backend as FakeBackend
  const make = (name: string, permissions: Permission[], recipients: Recipient[] = [person], anyone = false): Caller =>
    createCaller(core, { kind: 'key', name, permissions, recipients, anyone }).caller
  const sendOne = async (by: Caller, text = 'outbound words') => {
    const m = enqueue(core, { callerId: by.id, to: person, text, expiresAt: new Date(core.clock().getTime() + 3_600_000) })
    return attempt(core, m.id)
  }
  /** Replaces chatMessages so the test can hold the call open; returns a function that releases it. */
  const hold = () => {
    const original = fake.chatMessages.bind(fake)
    let release!: () => void
    const gate = new Promise<void>((r) => { release = r })
    fake.chatMessages = async (chat, opts) => {
      const result = await original(chat, opts)
      await gate
      return result
    }
    return release
  }
  return { core, fake, make, sendOne, hold }
}

function ok(r: Awaited<ReturnType<typeof readChat>>) {
  if (!r.ok) throw new Error(`expected ok, got ${r.status} ${r.code}`)
  return r
}

describe('listChats', () => {
  it('refuses a caller without read', () => {
    const { core, make } = setup()
    const caller = make('nope', ['send'])
    const r = listChats(core, caller)
    expect(r).toMatchObject({ ok: false, status: 403, code: 'permission_denied' })
    expect(listAudit(core, { actorId: caller.id, action: 'chats.list' })[0]).toMatchObject({ result: 'refused', reason: 'permission_denied' })
  })

  it('returns the caller\'s list and the anyone flag, and writes one chats.list entry', () => {
    const { core, make } = setup()
    const group: Recipient = { kind: 'group', chatId: 'abc' }
    const caller = make('reader', ['read'], [person, group])
    expect(listChats(core, caller)).toEqual({ ok: true, chats: [person, group], anyone: false })
    expect(listAudit(core, { actorId: caller.id, action: 'chats.list' })).toHaveLength(1)
    const wide = make('wide', ['read'], [], true)
    expect(listChats(core, wide)).toEqual({ ok: true, chats: [], anyone: true })
  })
})

describe('readChat', () => {
  it('returns the thread newest first, with Homeline sends labelled and a tapback pointing at its target', async () => {
    const { core, fake, make, sendOne } = setup()
    const alpha = make('alpha', ['send'])
    const reader = make('reader', ['read'])
    const first = fake.receive({ from: person.address, text: 'first inbound' })
    core.advance(1000)
    const sent = await sendOne(alpha)
    core.advance(1000)
    const second = fake.receive({ from: person.address, text: 'second inbound' })
    core.advance(1000)
    const tap = fake.receive({ from: person.address, text: '', association: { kind: 'tapback', targetGuid: sent.backendGuid!, tapback: 'like', removed: false } })

    const r = ok(await readChat(core, reader, person.address, {}))
    expect(r.items.map(i => i.type)).toEqual(['tapback', 'message', 'message', 'message'])
    const [tapItem, secondItem, ownItem, firstItem] = r.items
    expect(ownItem).toMatchObject({ id: sent.id, type: 'message', fromMe: true, from: null, sentBy: 'alpha', text: 'outbound words' })
    expect(ownItem!.id).toMatch(/^msg_/)
    expect(secondItem).toMatchObject({ id: inboundMessageId(second.guid), fromMe: false, from: person.address, sentBy: null, text: 'second inbound' })
    expect(firstItem!.id).toBe(inboundMessageId(first.guid))
    expect(firstItem!.id).toMatch(/^in_/)
    expect(tapItem).toMatchObject({ id: inboundMessageId(tap.guid), type: 'tapback', text: null, tapback: 'like', removed: false, targetMessageId: sent.id })
    expect(r.nextBefore).toBeNull()
  })

  it('shows a second caller with read what the first caller sent', async () => {
    const { core, make, sendOne } = setup()
    const alpha = make('alpha', ['send'])
    const one = make('one', ['read'])
    const two = make('two', ['read'])
    await sendOne(alpha)
    for (const c of [one, two]) {
      const r = ok(await readChat(core, c, person.address, {}))
      expect(r.items[0]).toMatchObject({ fromMe: true, sentBy: 'alpha' })
    }
  })

  it('pages with before and never repeats an item', async () => {
    const { core, fake, make } = setup()
    const reader = make('reader', ['read'])
    for (let i = 0; i < 30; i++) {
      core.advance(1000)
      fake.receive({ from: person.address, text: `m${i}` })
    }
    const page1 = ok(await readChat(core, reader, person.address, { limit: 25 }))
    expect(page1.items).toHaveLength(25)
    expect(page1.nextBefore).not.toBeNull()
    const page2 = ok(await readChat(core, reader, person.address, { limit: 25, before: page1.nextBefore! }))
    expect(page2.items).toHaveLength(5)
    expect(page2.nextBefore).toBeNull()
    const ids = [...page1.items, ...page2.items].map(i => i.id)
    expect(new Set(ids).size).toBe(30)
  })

  it('refuses without read, off the list (without asking the backend), and bad paging values', async () => {
    const { core, fake, make } = setup()
    const noRead = make('noread', ['send'])
    expect(await readChat(core, noRead, person.address, {})).toMatchObject({ ok: false, status: 403, code: 'permission_denied' })
    const reader = make('reader', ['read'])
    let calls = 0
    const original = fake.chatMessages.bind(fake)
    fake.chatMessages = async (...args) => { calls++; return original(...args) }
    expect(await readChat(core, reader, stranger.address, {})).toMatchObject({ ok: false, status: 403, code: 'recipient_not_allowed' })
    expect(calls).toBe(0)
    for (const opts of [{ limit: 0 }, { limit: THREAD_PAGE_MAX + 1 }, { before: 0 }, { limit: 1.5 }]) {
      expect(await readChat(core, reader, person.address, opts)).toMatchObject({ ok: false, status: 400, code: 'invalid' })
    }
    expect(calls).toBe(0)
  })

  // A chat is named the way `to` is; a backend chat identifier would let a different prefix slip past the list.
  it('takes only the names `to` takes: a chat identifier is invalid, an upper-case email matches the lower-case list entry', async () => {
    const { core, fake, make } = setup()
    const mail: Recipient = { kind: 'address', address: 'name@example.com' }
    const reader = make('reader', ['read'], [person, mail])
    expect(await readChat(core, reader, 'iMessage;-;+15555550100', {})).toMatchObject({ ok: false, status: 400, code: 'invalid_chat' })
    fake.receive({ from: 'name@example.com', text: 'by mail' })
    const r = ok(await readChat(core, reader, 'Name@Example.COM', {}))
    expect(r.items).toHaveLength(1)
  })

  // A person on the list who is also in a group does not put the group on the list.
  it('refuses a group not on the list even when a listed person is in it', async () => {
    const { core, fake, make } = setup()
    const reader = make('reader', ['read'], [person])
    fake.receive({ from: person.address, text: 'group talk', chat: { kind: 'group', chatId: 'g1' } })
    expect(await readChat(core, reader, 'chat:g1', {})).toMatchObject({ ok: false, status: 403, code: 'recipient_not_allowed' })
    const withGroup = make('withgroup', ['read'], [{ kind: 'group', chatId: 'g1' }])
    expect(ok(await readChat(core, withGroup, 'chat:g1', {})).items).toHaveLength(1)
  })

  // The backend call can take a while; a caller narrowed or revoked meanwhile must get no text.
  it('gives nothing when the chat is removed from the list while the backend call is open', async () => {
    const { core, fake, make, hold } = setup()
    const reader = make('reader', ['read'])
    fake.receive({ from: person.address, text: 'secret words' })
    const release = hold()
    const pending = readChat(core, reader, person.address, {})
    updateCaller(core, reader.id, { recipients: [stranger] })
    release()
    const r = await pending
    expect(r).toMatchObject({ ok: false, status: 403, code: 'recipient_not_allowed' })
    expect(JSON.stringify(r)).not.toContain('secret words')
  })

  it('gives nothing when the caller is revoked while the backend call is open', async () => {
    const { core, fake, make, hold } = setup()
    const reader = make('reader', ['read'])
    fake.receive({ from: person.address, text: 'secret words' })
    const release = hold()
    const pending = readChat(core, reader, person.address, {})
    revokeCaller(core, reader.id)
    release()
    const r = await pending
    expect(r).toMatchObject({ ok: false, status: 403, code: 'permission_denied' })
    expect(JSON.stringify(r)).not.toContain('secret words')
  })

  // The backend might return a message of another chat; it must never reach this caller.
  it('drops a message the backend returns from another chat', async () => {
    const { core, fake, make } = setup()
    const reader = make('reader', ['read'])
    fake.receive({ from: person.address, text: 'mine' })
    const original = fake.chatMessages.bind(fake)
    fake.chatMessages = async (chat, opts) => [
      ...(await original(chat, opts)),
      { ...fake.receive({ from: stranger.address, text: 'other chat' }) },
    ]
    const r = ok(await readChat(core, reader, person.address, {}))
    expect(r.items.map(i => i.text)).toEqual(['mine'])
  })

  it('answers 503 with a retry time when the backend is down, and audits an error', async () => {
    const { core, fake, make } = setup()
    const reader = make('reader', ['read'])
    fake.setReadsDown(true)
    const r = await readChat(core, reader, person.address, {})
    expect(r).toMatchObject({ ok: false, status: 503, code: 'backend_unavailable' })
    expect(r.ok === false && r.status === 503 && r.retryAfterSeconds).toBeGreaterThan(0)
    expect(listAudit(core, { actorId: reader.id, action: 'chat.read' })[0]).toMatchObject({ result: 'error', reason: 'backend_unavailable' })
  })

  it('writes audit entries that hold no message text in any column', async () => {
    const { core, fake, make } = setup()
    const reader = make('reader', ['read'])
    fake.receive({ from: person.address, text: 'needle-in-haystack' })
    ok(await readChat(core, reader, person.address, {}))
    await readChat(core, reader, stranger.address, {})
    const rows = core.db.select().from(auditTable).all()
    expect(JSON.stringify(rows)).not.toContain('needle-in-haystack')
    const entry = listAudit(core, { actorId: reader.id, action: 'chat.read' }).find(e => e.result === 'ok')!
    expect(entry).toMatchObject({ to: person, detail: { count: 1 } })
  })

  it('leaves out a message that is neither a message nor a tapback', async () => {
    const { core, fake, make } = setup()
    const reader = make('reader', ['read'])
    const base = fake.receive({ from: person.address, text: 'plain' })
    fake.receive({ from: person.address, text: 'an edit', association: { kind: 'other', targetGuid: base.guid } })
    const r = ok(await readChat(core, reader, person.address, {}))
    expect(r.items.map(i => i.text)).toEqual(['plain'])
  })

  it('gives nothing when the caller expires, or loses read, while the backend call is open', async () => {
    for (const change of ['expire', 'narrow'] as const) {
      const { core, fake, make, hold } = setup()
      const reader = make('reader', ['read', 'events'])
      fake.receive({ from: person.address, text: 'secret words' })
      const release = hold()
      const pending = readChat(core, reader, person.address, {})
      if (change === 'expire') {
        updateCaller(core, reader.id, { expiresAt: new Date(core.clock().getTime() + 1000) })
        core.advance(2000)
      } else {
        updateCaller(core, reader.id, { permissions: ['events'] })
      }
      release()
      const r = await pending
      expect(r).toMatchObject({ ok: false, status: 403, code: 'permission_denied' })
      expect(JSON.stringify(r)).not.toContain('secret words')
    }
  })

  // A message the backend could not place in a chat must not be shown to anyone.
  it('drops a message that carries no chat', async () => {
    const { core, fake, make } = setup()
    const reader = make('reader', ['read'])
    fake.receive({ from: person.address, text: 'mine' })
    const original = fake.chatMessages.bind(fake)
    fake.chatMessages = async (chat, opts) => [
      ...(await original(chat, opts)),
      { ...fake.receive({ from: stranger.address, text: 'no chat' }), chat: null },
    ]
    const r = ok(await readChat(core, reader, person.address, {}))
    expect(r.items.map(i => i.text)).toEqual(['mine'])
  })

  // A tapback could name a message Homeline sent in another chat; the reader must not learn that message's id or sender.
  it('does not give the Homeline id of a tapback target, or a label, for a message sent in another chat', async () => {
    const { core, fake, make } = setup()
    const alpha = make('alpha', ['send'], [person, stranger])
    const reader = make('reader', ['read'])
    const elsewhere = enqueue(core, { callerId: alpha.id, to: stranger, text: 'to someone else', expiresAt: new Date(core.clock().getTime() + 3_600_000) })
    const sentElsewhere = await attempt(core, elsewhere.id)
    core.advance(1000)
    fake.receive({ from: person.address, text: '', association: { kind: 'tapback', targetGuid: sentElsewhere.backendGuid!, tapback: 'like', removed: false } })
    const r = ok(await readChat(core, reader, person.address, {}))
    expect(r.items).toHaveLength(1)
    expect(r.items[0]!.targetMessageId).toBe(inboundMessageId(sentElsewhere.backendGuid!))
    expect(JSON.stringify(r)).not.toContain(sentElsewhere.id)
  })

  // Text is trusted only when this same caller sent it; everything else may have been written by anyone.
  it('marks every text untrusted except a message this caller itself sent', async () => {
    const { core, fake, make, sendOne } = setup()
    const alpha = make('alpha', ['send', 'read'])
    const beta = make('beta', ['send'])
    await sendOne(alpha, 'from alpha')
    core.advance(1000)
    await sendOne(beta, 'from beta')
    core.advance(1000)
    const inbound = fake.receive({ from: person.address, text: 'from the person' })
    core.advance(1000)
    fake.inbox.push({ ...inbound, guid: 'typed-on-the-account', isFromMe: true, text: 'typed outside', createdAt: core.clock() })
    core.advance(1000)
    fake.receive({ from: person.address, text: '', association: { kind: 'tapback', targetGuid: inbound.guid, tapback: 'like', removed: false } })
    const r = ok(await readChat(core, alpha, person.address, {}))
    expect(r.items.map(i => [i.text, i.untrusted])).toEqual([
      [null, false],
      ['typed outside', true],
      ['from the person', true],
      ['from beta', true],
      ['from alpha', false],
    ])
  })
})
