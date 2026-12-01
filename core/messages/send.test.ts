import { describe, expect, it, vi } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTestCore, person } from '../testing'
import type { FakeBackend } from '../backend/fake'
import { createCaller, updateCaller } from '../callers/callers'
import { listAudit } from '../audit/audit'
import { getMessage, sendMessage, whoami, type SendInput, type SendResult } from './send'
import { audit, idempotencyKeys, messages } from '../db/schema'
import { bodyHash } from './idempotency'
import type { Caller } from '../types'
import { tick } from './queue'

/** The accepted message, failing the test if the send was refused. */
function accepted(r: SendResult) {
  if (!r.ok) throw new Error(`send refused: ${r.code}`)
  return r.message
}

function setup() {
  const core = createTestCore()
  const fake = core.backend as FakeBackend
  const { caller } = createCaller(core, { kind: 'key', name: 'send-test', permissions: ['send'], recipients: [person] })
  return { core, fake, caller }
}

it('sends and audits', async () => {
  const { core, fake, caller } = setup()
  const r = await sendMessage(core, caller, { to: '+1 (555) 555-0100', text: 'hello' }, { clientAddress: '192.0.2.10' })
  expect(r).toMatchObject({ ok: true, replay: false, message: { status: 'sent', text: 'hello' } })
  expect(fake.sent[0]!.to).toEqual(person)
  expect(listAudit(core, { action: 'message.send' })[0]).toMatchObject({ result: 'ok', text: 'hello', clientAddress: '192.0.2.10', to: person })
})
it('applies the prefix', async () => {
  const { core, fake } = setup()
  const c = createCaller(core, { kind: 'key', name: 'p', permissions: ['send'], recipients: [person], prefix: '[pool] ' }).caller
  await sendMessage(core, c, { to: '+15555550100', text: 'hot' }, {})
  expect(fake.sent[0]!.text).toBe('[pool] hot')
})
it('answers queued when BlueBubbles is down, and the message goes out later', async () => {
  const { core, fake, caller } = setup()
  fake.setInfo('down'); await core.health.check(true)
  const r = await sendMessage(core, caller, { to: '+15555550100', text: 'hello' }, {})
  expect(r).toMatchObject({ ok: true, message: { status: 'queued' } })
  fake.setInfo({}); core.advance(30_001); await tick(core)
  expect(getMessage(core, caller, accepted(r).id)).toMatchObject({ ok: true, message: { status: 'sent' } })
})
// The message is committed before the first attempt runs. If that attempt throws, the caller must still be told
// "accepted": a caller told "error" sends again, and the person gets two texts.
it('answers accepted when the first attempt throws, and logs the error by name only', async () => {
  const { core, fake, caller } = setup()
  core.health.check = async () => {
    throw Object.assign(new Error('SECRET words from the failure'), { code: 'SQLITE_BUSY' })
  }
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    const r = await sendMessage(core, caller, { to: '+15555550100', text: 'hello' }, {})
    expect(r).toMatchObject({ ok: true, replay: false, message: { status: 'queued', text: 'hello', attempts: 0 } })
    expect(getMessage(core, caller, accepted(r).id)).toMatchObject({ ok: true, message: { status: 'queued' } })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(unhandled).toEqual([])
    expect(logged.mock.calls).toEqual([['[homeline] first send attempt failed: Error (SQLITE_BUSY)']])
    expect(fake.sent).toHaveLength(0)
  }
  finally {
    process.off('unhandledRejection', onUnhandled)
    logged.mockRestore()
  }
})
it('refuses a local-format number with a message that names E.164', async () => {
  const { core, caller } = setup()
  const r = await sendMessage(core, caller, { to: '555-555-0100', text: 'hi' }, {})
  expect(r).toMatchObject({ ok: false, status: 400, code: 'invalid_recipient' })
  expect(r.ok ? '' : r.message).toMatch(/E\.164/)
})
// An address over 254 characters is not an address, so it never reaches the audit log as a recipient.
it('refuses a 300-character address as invalid_recipient, and its audit entry holds no recipient and not the address', async () => {
  const { core, caller } = setup()
  const address = `${'a'.repeat(300 - '@example.com'.length)}@example.com`
  expect(address).toHaveLength(300)
  expect(await sendMessage(core, caller, { to: address, text: 'hi' }, {})).toMatchObject({ ok: false, status: 400, code: 'invalid_recipient' })
  const rows = core.db.select().from(audit).where(eq(audit.action, 'message.send')).all()
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ reason: 'invalid_recipient', toKind: null, toValue: null })
  for (const value of Object.values(rows[0]!)) expect(String(value)).not.toContain(address)
})
it('keeps the text of a refused send in the audit log', async () => {
  const { core, fake, caller } = setup()
  const r = await sendMessage(core, caller, { to: '+15555550199', text: 'to a stranger' }, {})
  expect(r).toMatchObject({ ok: false, status: 403, code: 'recipient_not_allowed' })
  expect(fake.sent).toHaveLength(0)
  expect(listAudit(core, { action: 'message.send' })[0]).toMatchObject({ result: 'refused', reason: 'recipient_not_allowed', text: 'to a stranger' })
})
it('refuses on an unsupported server', async () => {
  const { core, fake, caller } = setup()
  fake.setInfo({ version: '1.9.9' }); await core.health.check(true)
  expect(await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, {})).toMatchObject({ ok: false, status: 503, code: 'backend_unsupported' })
})
it('validates the expiry', async () => {
  const { core, caller } = setup()
  for (const bad of [0, 9, 86_401, 1.5]) expect(await sendMessage(core, caller, { to: '+15555550100', text: 'hi', expiresInSeconds: bad }, {})).toMatchObject({ ok: false, code: 'invalid_expiry' })
  const ok = await sendMessage(core, caller, { to: '+15555550100', text: 'hi', expiresInSeconds: 60 }, {})
  expect(accepted(ok).expiresAt.getTime() - accepted(ok).acceptedAt.getTime()).toBe(60_000)
})
describe('idempotency', () => {
  it('returns the original for the same key and body, without counting or sending again', async () => {
    const { core, fake } = setup()
    const c = createCaller(core, { kind: 'key', name: 'one', permissions: ['send'], recipients: [person], dailyCap: 1 }).caller
    const a = await sendMessage(core, c, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' })
    const b = await sendMessage(core, c, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' }) // cap is 1: a replay must not hit it
    expect(b).toMatchObject({ ok: true, replay: true })
    expect(accepted(b).id).toBe(accepted(a).id)
    expect(fake.sent).toHaveLength(1)
    expect(listAudit(core, { action: 'message.replay' })).toHaveLength(1)
  })
  it('refuses the same key with a different body', async () => {
    const { core, caller } = setup()
    await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' })
    expect(await sendMessage(core, caller, { to: '+15555550100', text: 'different' }, { idempotencyKey: 'k1' })).toMatchObject({ ok: false, status: 409, code: 'idempotency_conflict' })
  })
  it('keys belong to a caller', async () => {
    const { core, fake, caller } = setup()
    const other = createCaller(core, { kind: 'key', name: 'other', permissions: ['send'], recipients: [person] }).caller
    await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' })
    await sendMessage(core, other, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' })
    expect(fake.sent).toHaveLength(2)
  })
  // Two requests racing on one key must not both send.
  it('two simultaneous requests with one key make one message', async () => {
    const { core, fake, caller } = setup()
    const [a, b] = await Promise.all([
      sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'race' }),
      sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'race' }),
    ])
    expect(accepted(a).id).toBe(accepted(b).id)
    expect(fake.sent).toHaveLength(1)
  })
  // A caller that sent a key believes its retries are safe; a key that cannot be used must be refused, not dropped.
  it('refuses a key that is empty, blank or longer than 255 characters, and sends nothing', async () => {
    const { core, fake, caller } = setup()
    for (const bad of ['', '   ', 'k'.repeat(256)]) {
      expect(await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: bad })).toMatchObject({ ok: false, status: 400, code: 'invalid_idempotency_key' })
    }
    expect(fake.sent).toHaveLength(0)
    expect(core.db.select().from(messages).all()).toHaveLength(0)
  })
  it('accepts a key of exactly 255 characters, and no key at all', async () => {
    const { core, fake, caller } = setup()
    const longest = 'k'.repeat(255)
    const a = await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: longest })
    const b = await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: longest })
    expect(b).toMatchObject({ ok: true, replay: true })
    expect(accepted(b).id).toBe(accepted(a).id)
    expect(await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, {})).toMatchObject({ ok: true, replay: false })
    expect(fake.sent).toHaveLength(2)
  })
  it('forgets keys after 24 hours', async () => {
    const { core, fake, caller } = setup()
    await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' })
    core.advance(24 * 3_600_000 + 1)
    await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' })
    expect(fake.sent).toHaveLength(2)
  })
  it('still knows a key one millisecond short of 24 hours', async () => {
    const { core, fake, caller } = setup()
    const a = await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' })
    core.advance(24 * 3_600_000 - 1)
    const b = await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' })
    expect(b).toMatchObject({ ok: true, replay: true })
    expect(accepted(b).id).toBe(accepted(a).id)
    expect(fake.sent).toHaveLength(1)
  })
  // The lookup and the clean-up must agree on the instant a key stops counting; otherwise the key is neither found nor replaceable.
  it('forgets a key at exactly 24 hours and accepts it again as a new message', async () => {
    const { core, fake, caller } = setup()
    const a = await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' })
    core.advance(24 * 3_600_000)
    const b = await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' })
    expect(b).toMatchObject({ ok: true, replay: false })
    expect(accepted(b).id).not.toBe(accepted(a).id)
    expect(fake.sent).toHaveLength(2)
    expect(await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' })).toMatchObject({ ok: true, replay: true, message: { id: accepted(b).id } })
  })
  // A key that is held but cannot be replayed must end in an answer, never in an endless loop.
  it('gives up with a conflict after three passes when a key is held but its message cannot be found', async () => {
    const { core, fake, caller } = setup()
    const input = { to: '+15555550100', text: 'hi' }
    core.db.$client.pragma('foreign_keys = OFF')
    core.db.insert(idempotencyKeys).values({ callerId: caller.id, key: 'k1', bodyHash: bodyHash(input), messageId: 'msg_gone', createdAt: core.clock().getTime() }).run()
    core.db.$client.pragma('foreign_keys = ON')
    const auditBefore = listAudit(core, { action: 'message.send' }).length
    expect(await sendMessage(core, caller, input, { idempotencyKey: 'k1' })).toMatchObject({ ok: false, status: 409, code: 'idempotency_conflict' })
    expect(fake.sent).toHaveLength(0)
    expect(core.db.select().from(messages).all()).toHaveLength(0)
    expect(listAudit(core, { action: 'message.send' })).toHaveLength(auditBefore + 1)
  })
})
it('a caller sees only its own messages', async () => {
  const { core, caller } = setup()
  const other = createCaller(core, { kind: 'key', name: 'other', permissions: ['send'], recipients: [person] }).caller
  const r = await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, {})
  expect(getMessage(core, other, accepted(r).id)).toMatchObject({ ok: false, status: 404, code: 'not_found' })
  expect(getMessage(core, caller, 'msg_doesnotexist')).toMatchObject({ ok: false, status: 404, code: 'not_found' })
  expect(listAudit(core, { action: 'message.read' }).map(e => [e.result, e.reason])).toEqual([['refused', 'not_found'], ['refused', 'not_found']])
  expect(getMessage(core, caller, accepted(r).id)).toMatchObject({ ok: true, message: { id: accepted(r).id } })
  expect(listAudit(core, { action: 'message.read' })[0]).toMatchObject({ result: 'ok', messageId: accepted(r).id })
})
it('reading a message needs the send or the read permission', async () => {
  const { core, caller } = setup()
  const id = accepted(await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, {})).id
  // The same caller with its permissions changed: the message is its own, and that is not enough.
  const without = updateCaller(core, caller.id, { permissions: ['react', 'presence', 'events'] })
  expect(getMessage(core, without, id, { clientAddress: '192.0.2.10' })).toMatchObject({ ok: false, status: 403, code: 'permission_denied' })
  expect(listAudit(core, { action: 'message.read' })[0]).toMatchObject({ result: 'refused', reason: 'permission_denied', clientAddress: '192.0.2.10' })
  // Nothing about the message is told to a caller that may not read: an unknown id answers the same.
  expect(getMessage(core, without, 'msg_doesnotexist')).toMatchObject({ ok: false, status: 403, code: 'permission_denied' })
  for (const permissions of [['send'], ['read']] as const) {
    expect(getMessage(core, updateCaller(core, caller.id, { permissions: [...permissions] }), id)).toMatchObject({ ok: true, message: { id } })
  }
})
it('whoami reports limits and usage', async () => {
  const { core, caller } = setup()
  await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, {})
  expect(whoami(core, caller)).toMatchObject({ permissions: ['send'], anyone: false, recipients: ['+15555550100'], limits: { ratePerMinute: 5, dailyCap: 30, maxLength: 1500 }, usage: { messagesToday: 1, tapbacksToday: 0, lastMinute: 1 } })
})

describe('every refused send is audited once', () => {
  type Case = { code: string; result: 'refused' | 'error'; prepare: (core: ReturnType<typeof createTestCore>, fake: FakeBackend) => Promise<{ caller: Caller; input: SendInput; ctx?: { idempotencyKey?: string } }> }
  const send = (extra: Partial<Parameters<typeof createCaller>[1]> = {}) => (core: ReturnType<typeof createTestCore>) =>
    createCaller(core, { kind: 'key', name: 'refused-test', permissions: ['send'], recipients: [person], ...extra, } as Parameters<typeof createCaller>[1]).caller
  const cases: Case[] = [
    { code: 'invalid_recipient', result: 'refused', prepare: async core => ({ caller: send()(core), input: { to: '555-555-0100', text: 'refused text' } }) },
    { code: 'invalid_idempotency_key', result: 'refused', prepare: async core => ({ caller: send()(core), input: { to: '+15555550100', text: 'refused text' }, ctx: { idempotencyKey: ' ' } }) },
    { code: 'invalid_expiry', result: 'refused', prepare: async core => ({ caller: send()(core), input: { to: '+15555550100', text: 'refused text', expiresInSeconds: 1 } }) },
    { code: 'empty_message', result: 'refused', prepare: async core => ({ caller: send()(core), input: { to: '+15555550100', text: '   ' } }) },
    { code: 'message_too_long', result: 'refused', prepare: async core => ({ caller: send({ maxLength: 5 })(core), input: { to: '+15555550100', text: 'refused text' } }) },
    { code: 'permission_denied', result: 'refused', prepare: async core => ({ caller: send({ permissions: [] })(core), input: { to: '+15555550100', text: 'refused text' } }) },
    { code: 'recipient_not_allowed', result: 'refused', prepare: async core => ({ caller: send()(core), input: { to: '+15555550199', text: 'refused text' } }) },
    {
      code: 'idempotency_conflict',
      result: 'refused',
      prepare: async (core) => {
        const caller = send()(core)
        await sendMessage(core, caller, { to: '+15555550100', text: 'first' }, { idempotencyKey: 'k' })
        return { caller, input: { to: '+15555550100', text: 'refused text' }, ctx: { idempotencyKey: 'k' } }
      },
    },
    {
      code: 'rate_limited',
      result: 'refused',
      prepare: async (core) => {
        const caller = send({ ratePerMinute: 1 })(core)
        await sendMessage(core, caller, { to: '+15555550100', text: 'first' }, {})
        return { caller, input: { to: '+15555550100', text: 'refused text' } }
      },
    },
    {
      code: 'daily_cap_reached',
      result: 'refused',
      prepare: async (core) => {
        const caller = send({ dailyCap: 1, ratePerMinute: 10 })(core)
        await sendMessage(core, caller, { to: '+15555550100', text: 'first' }, {})
        core.advance(61_000)
        return { caller, input: { to: '+15555550100', text: 'refused text' } }
      },
    },
    {
      code: 'backend_unsupported',
      result: 'error',
      prepare: async (core, fake) => {
        fake.setInfo({ version: '1.9.9' }); await core.health.check(true)
        return { caller: send()(core), input: { to: '+15555550100', text: 'refused text' } }
      },
    },
  ]
  it.each(cases)('$code', async ({ code, result, prepare }) => {
    const core = createTestCore()
    const fake = core.backend as FakeBackend
    const { caller, input, ctx } = await prepare(core, fake)
    const auditBefore = listAudit(core, { limit: 1000 }).length
    const messagesBefore = core.db.select().from(messages).all().length
    const r = await sendMessage(core, caller, input, { ...ctx, clientAddress: '192.0.2.10' })
    expect(r).toMatchObject({ ok: false, code })
    const added = listAudit(core, { limit: 1000 }).slice(0, listAudit(core, { limit: 1000 }).length - auditBefore)
    expect(added).toHaveLength(1)
    expect(added[0]).toMatchObject({ action: 'message.send', result, reason: code, text: input.text, clientAddress: '192.0.2.10' })
    expect(core.db.select().from(messages).all()).toHaveLength(messagesBefore)
  })
  // Refused text is stored, uncounted by any limit; without a bound, one valid key could fill the disk.
  it('cuts the recorded text of a refused send to 4,000 code points and says so', async () => {
    const core = createTestCore()
    const caller = send()(core)
    const long = '\u{1F600}'.repeat(5_000) // one code point each, two UTF-16 units
    expect(await sendMessage(core, caller, { to: '+15555550100', text: long }, {})).toMatchObject({ ok: false, code: 'message_too_long' })
    const entry = listAudit(core, { action: 'message.send' })[0]!
    expect([...entry.text!]).toHaveLength(4_000)
    expect(entry.text).toBe('\u{1F600}'.repeat(4_000))
    expect(entry.detail).toEqual({ truncated: true, length: 5_000 })
  })
  it('records a refused text of exactly 4,000 code points whole, with no truncation note', async () => {
    const core = createTestCore()
    const caller = send()(core)
    const text = '\u{1F600}'.repeat(4_000)
    await sendMessage(core, caller, { to: '+15555550100', text }, {})
    const entry = listAudit(core, { action: 'message.send' })[0]!
    expect(entry.reason).toBe('message_too_long')
    expect(entry.text).toBe(text)
    expect(entry.detail).toBeUndefined()
  })
  it('cuts the recorded text of a send refused with an error, and keeps the unparseable recipient beside the note', async () => {
    const core = createTestCore()
    const fake = core.backend as FakeBackend
    fake.setInfo({ version: '1.9.9' }); await core.health.check(true)
    const caller = send({ maxLength: 20_000 })(core)
    await sendMessage(core, caller, { to: '+15555550100', text: 'a'.repeat(4_001) }, {})
    expect(listAudit(core, { action: 'message.send' })[0]).toMatchObject({ result: 'error', reason: 'backend_unsupported', text: 'a'.repeat(4_000), detail: { truncated: true, length: 4_001 } })
    await sendMessage(core, caller, { to: 'nobody', text: 'b'.repeat(4_001) }, {})
    expect(listAudit(core, { action: 'message.send' })[0]).toMatchObject({ reason: 'invalid_recipient', text: 'b'.repeat(4_000), detail: { to: 'nobody', truncated: true, length: 4_001 } })
  })
  it('keeps the whole text of an accepted send', async () => {
    const core = createTestCore()
    const caller = send({ maxLength: 20_000 })(core)
    const text = 'c'.repeat(5_000)
    expect(await sendMessage(core, caller, { to: '+15555550100', text }, {})).toMatchObject({ ok: true })
    expect(listAudit(core, { action: 'message.send' })[0]).toMatchObject({ result: 'ok', text })
  })
  it('puts an unparseable recipient in detail, truncated, and omits to', async () => {
    const core = createTestCore()
    const caller = send()(core)
    await sendMessage(core, caller, { to: 'x'.repeat(300), text: 'hi' }, {})
    const entry = listAudit(core, { action: 'message.send' })[0]!
    expect(entry.to).toBeUndefined()
    expect((entry.detail as { to: string }).to).toHaveLength(200)
  })
})
