import { describe, expect, it } from 'vitest'
import { createTestCore, person } from '../testing'
import type { FakeBackend } from '../backend/fake'
import { createCaller } from '../callers/callers'
import { listAudit } from '../audit/audit'
import { getMessage, sendMessage, whoami, type SendResult } from './send'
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
  expect(getMessage(core, caller, accepted(r).id)?.status).toBe('sent')
})
it('refuses a local-format number with a message that names E.164', async () => {
  const { core, caller } = setup()
  const r = await sendMessage(core, caller, { to: '555-555-0100', text: 'hi' }, {})
  expect(r).toMatchObject({ ok: false, status: 400, code: 'invalid_recipient' })
  expect(r.ok ? '' : r.message).toMatch(/E\.164/)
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
  it('ignores a key longer than 255 characters', async () => {
    const { core, fake, caller } = setup()
    const long = 'k'.repeat(300)
    await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: long })
    await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: long })
    expect(fake.sent).toHaveLength(2)
  })
  it('forgets keys after 24 hours', async () => {
    const { core, fake, caller } = setup()
    await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' })
    core.advance(24 * 3_600_000 + 1)
    await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' })
    expect(fake.sent).toHaveLength(2)
  })
})
it('a caller sees only its own messages', async () => {
  const { core, caller } = setup()
  const other = createCaller(core, { kind: 'key', name: 'other', permissions: ['send'], recipients: [person] }).caller
  const r = await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, {})
  expect(getMessage(core, other, accepted(r).id)).toBeNull()
  expect(getMessage(core, caller, 'msg_doesnotexist')).toBeNull()
  expect(listAudit(core, { action: 'message.read' }).map(e => e.result)).toEqual(['refused', 'refused'])
  getMessage(core, caller, accepted(r).id)
  expect(listAudit(core, { action: 'message.read' })[0]).toMatchObject({ result: 'ok', messageId: accepted(r).id })
})
it('whoami reports limits and usage', async () => {
  const { core, caller } = setup()
  await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, {})
  expect(whoami(core, caller)).toMatchObject({ permissions: ['send'], anyone: false, recipients: ['+15555550100'], limits: { ratePerMinute: 5, dailyCap: 30, maxLength: 1500 }, usage: { messagesToday: 1, lastMinute: 1 } })
})
