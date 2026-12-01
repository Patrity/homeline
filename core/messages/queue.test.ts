import { describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { createTestCore, person, stranger } from '../testing'
import type { FakeBackend } from '../backend/fake'
import { listAudit } from '../audit/audit'
import { createCaller, revokeCaller, updateCaller } from '../callers/callers'
import type { Recipient } from '../types'
import { recipientKey } from '../addresses'
import { messages } from '../db/schema'
import { ingest } from '../inbound/ingest'
import { AMBIGUOUS_RETRY_MS, SENDING_STALE_MS, attempt, backoffAfter, enqueue, loadMessage, recoverInterrupted, tick } from './queue'

function setup(opts: { recipients?: Recipient[] } = {}) {
  const core = createTestCore()
  const fake = core.backend as FakeBackend
  const { caller } = createCaller(core, { kind: 'key', name: 'queue-test', permissions: ['send'], recipients: opts.recipients ?? [person] })
  const q = (text: string, expiresInMs = 3_600_000) =>
    enqueue(core, { callerId: caller.id, to: person, text, expiresAt: new Date(core.clock().getTime() + expiresInMs) })
  return { core, fake, caller, q }
}

describe('send queue', () => {
  it('sends a queued message', async () => {
    const { core, fake, q } = setup()
    const m = q('hello')
    const after = await attempt(core, m.id)
    expect(after).toMatchObject({ status: 'sent', attempts: 1, failureReason: null })
    expect(after.backendGuid).toBe(fake.sent[0].guid)
    expect(fake.sent[0]).toMatchObject({ text: 'hello', to: person })
  })
  it('backs off 5 s, 15 s, 60 s, then every 300 s', () => {
    expect([1, 2, 3, 4, 5].map(backoffAfter)).toEqual([5_000, 15_000, 60_000, 300_000, 300_000])
  })
  it('retries a retryable failure on the backoff schedule', async () => {
    const { core, fake, q } = setup()
    fake.script('retryable', 'retryable')
    const m = q('hello')
    expect((await attempt(core, m.id)).status).toBe('queued')
    expect((await tick(core)).attempted).toBe(0) // not due
    core.advance(5_000); await tick(core)
    core.advance(15_000); await tick(core)
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'sent', attempts: 3 })
    expect(fake.sent).toHaveLength(1)
  })
  it('fails at once on a final error', async () => {
    const { core, fake, q } = setup()
    fake.script('final')
    expect(await attempt(core, q('hello').id)).toMatchObject({ status: 'failed', failureReason: 'rejected', attempts: 1 })
  })
  it('expires', async () => {
    const { core, fake, q } = setup()
    fake.setInfo('down')
    const m = q('hello', 10_000)
    await attempt(core, m.id)
    core.advance(10_000); await tick(core)
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'failed', failureReason: 'expired' })
    expect(fake.sent).toHaveLength(0)
  })
  it('treats a disconnected helper and an unreachable server as "try later", without spending an attempt', async () => {
    const { core, fake, q } = setup()
    fake.setInfo({ helperConnected: false })
    const m = q('hello')
    expect(await attempt(core, m.id)).toMatchObject({ status: 'queued', attempts: 0 })
    fake.setInfo({ helperConnected: true }); core.advance(30_001)
    await tick(core)
    expect(loadMessage(core, m.id)?.status).toBe('sent')
  })
  it('does not send twice when the reply was lost', async () => {
    const { core, fake, q } = setup()
    fake.script('accepted-then-ambiguous')
    const after = await attempt(core, q('hello').id)
    expect(after.status).toBe('sent')
    expect(after.backendGuid).toBe(fake.sent[0].guid)
    expect(fake.sent).toHaveLength(1)
  })
  it('re-sends after an ambiguous outcome only when the message is not there', async () => {
    const { core, fake, q } = setup()
    fake.script('ambiguous')
    const m = q('hello')
    expect((await attempt(core, m.id)).status).toBe('queued')
    core.advance(AMBIGUOUS_RETRY_MS); await tick(core)
    expect(loadMessage(core, m.id)?.status).toBe('sent')
    expect(fake.sent).toHaveLength(1)
  })
  // A send that timed out may still be in flight inside the backend: a re-send too soon is refused there as a duplicate, or sent twice.
  it('waits 75 s after an ambiguous outcome before sending again', async () => {
    const { core, fake, q } = setup()
    expect(AMBIGUOUS_RETRY_MS).toBe(75_000)
    let sends = 0
    const sendText = fake.sendText
    fake.sendText = (input) => { sends++; return sendText(input) }
    fake.script('ambiguous')
    const m = q('hello')
    expect(await attempt(core, m.id)).toMatchObject({ status: 'queued', attempts: 1 })
    expect(sends).toBe(1)
    for (const step of [5_000, 10_000, 45_000, 14_999]) { core.advance(step); await tick(core) } // 74.999 s after the outcome
    expect(sends).toBe(1)
    core.advance(1); await tick(core)
    expect(sends).toBe(2)
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'sent', attempts: 2 })
  })
  it('waits the longer of 75 s and the normal backoff after an ambiguous outcome', async () => {
    const { core, fake, q } = setup()
    fake.script('retryable', 'retryable', 'retryable', 'ambiguous')
    const m = q('hello')
    await attempt(core, m.id)
    for (const step of [5_000, 15_000, 60_000]) { core.advance(step); await tick(core) }
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'queued', attempts: 4 })
    core.advance(AMBIGUOUS_RETRY_MS); await tick(core) // the backoff after four sends is 300 s
    expect(fake.sent).toHaveLength(0)
    core.advance(300_000 - AMBIGUOUS_RETRY_MS); await tick(core)
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'sent', attempts: 5 })
  })
  it('waits 75 s after startup recovery finds nothing for an interrupted send', async () => {
    const { core, fake, q } = setup()
    const m = q('hello')
    core.db.$client.prepare(`update messages set status = 'sending', claimed_at = ?, first_attempt_at = ? where id = ?`).run(core.clock().getTime(), core.clock().getTime(), m.id)
    await recoverInterrupted(core)
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'queued', attempts: 1 })
    core.advance(AMBIGUOUS_RETRY_MS - 1); await tick(core)
    expect(fake.sent).toHaveLength(0)
    core.advance(1); await tick(core)
    expect(loadMessage(core, m.id)?.status).toBe('sent')
    expect(fake.sent).toHaveLength(1)
  })
  it('waits 75 s after a stale sending row is looked up and not found', async () => {
    const { core, fake, q } = setup()
    fake.script('ambiguous'); fake.setLookupDown(true)
    const m = q('hello')
    await attempt(core, m.id) // left 'sending': the outcome is unknown and the lookup failed
    fake.setLookupDown(false); core.advance(SENDING_STALE_MS + 1); await tick(core)
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'queued', attempts: 1 })
    core.advance(AMBIGUOUS_RETRY_MS - 1); await tick(core)
    expect(fake.sent).toHaveLength(0)
    core.advance(1); await tick(core)
    expect(fake.sent).toHaveLength(1)
  })
  it('never re-sends while it cannot look the message up', async () => {
    const { core, fake, q } = setup()
    fake.script('accepted-then-ambiguous'); fake.setLookupDown(true)
    const m = q('hello')
    await attempt(core, m.id)
    for (let i = 0; i < 5; i++) { core.advance(SENDING_STALE_MS + 1); await tick(core) }
    expect(fake.sent).toHaveLength(1)
    fake.setLookupDown(false); core.advance(SENDING_STALE_MS + 1); await tick(core)
    expect(loadMessage(core, m.id)?.status).toBe('sent')
    expect(fake.sent).toHaveLength(1)
  })
  // A crash between the backend accepting a send and the row recording it must not lead to a second send.
  it('after a crash mid-send, finds the message instead of sending it again', async () => {
    const { core, fake, q } = setup()
    const m = q('hello')
    // BlueBubbles accepted it, then the process died before recording that.
    await fake.sendText({ to: person, text: 'hello', tempId: 'whatever' })
    core.db.$client.prepare(`update messages set status = 'sending', claimed_at = ?, first_attempt_at = ? where id = ?`).run(core.clock().getTime(), core.clock().getTime(), m.id)
    await recoverInterrupted(core)
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'sent', backendGuid: fake.sent[0].guid })
    expect(fake.sent).toHaveLength(1)
  })
  it('keeps one recipient in order and does not let it hold up another', async () => {
    const { core, fake, q, caller } = setup({ recipients: [person, stranger] })
    fake.script('retryable')
    const first = q('one'); const second = q('two')
    const elsewhere = enqueue(core, { callerId: caller.id, to: stranger, text: 'three', expiresAt: new Date(core.clock().getTime() + 3_600_000) })
    await tick(core)
    expect(loadMessage(core, first.id)?.status).toBe('queued')
    expect(loadMessage(core, second.id)?.status).toBe('queued') // waits behind 'one'
    expect(loadMessage(core, elsewhere.id)?.status).toBe('sent')
    core.advance(5_000); await tick(core); await tick(core)
    expect(fake.sent.filter(s => s.to.kind === 'address' && s.to.address === person.address).map(s => s.text)).toEqual(['one', 'two'])
  })
  it('does not send for a caller revoked while the message waited', async () => {
    const { core, fake, q, caller } = setup()
    fake.script('retryable')
    const m = q('hello'); await attempt(core, m.id)
    revokeCaller(core, caller.id)
    core.advance(5_000); await tick(core)
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'failed', failureReason: 'caller_revoked' })
    expect(fake.sent).toHaveLength(0)
  })
  // The lookup for an ambiguous send must not mistake an earlier message with the same text for this one.
  it('resolves a lost reply to its own GUID when an identical text went just before', async () => {
    const { core, fake, q } = setup()
    // A backend may list matches oldest first; then only `exclude` keeps the earlier message from being taken for this one.
    fake.findOwnMessage = async ({ to, text, since, exclude = [] }) =>
      fake.sent.find(s => recipientKey(s.to) === recipientKey(to) && s.text === text && s.at >= since && !exclude.includes(s.guid))?.guid ?? null
    const first = await attempt(core, q('same').id)
    expect(first.status).toBe('sent')
    fake.script('accepted-then-ambiguous')
    const second = await attempt(core, q('same').id)
    expect(second.status).toBe('sent')
    expect(second.backendGuid).not.toBe(first.backendGuid)
    expect(second.backendGuid).toBe(fake.sent[1].guid)
    expect(fake.sent).toHaveLength(2)
  })
  it('re-sends an ambiguous send that did not go out, even when an identical text went just before', async () => {
    const { core, fake, q } = setup()
    const first = await attempt(core, q('same').id)
    fake.script('ambiguous')
    const m = q('same')
    expect((await attempt(core, m.id)).status).toBe('queued')
    core.advance(AMBIGUOUS_RETRY_MS); await tick(core)
    const second = loadMessage(core, m.id)
    expect(second?.status).toBe('sent')
    expect(fake.sent).toHaveLength(2)
    expect(second?.backendGuid).toBe(fake.sent[1].guid)
    expect(second?.backendGuid).not.toBe(first.backendGuid)
  })
  // A send reported as failed may still have gone out; every re-send is preceded by a lookup.
  it('looks before re-sending and records a message that did go out', async () => {
    const { core, fake, q } = setup()
    fake.script('retryable')
    const m = q('hello')
    expect((await attempt(core, m.id)).status).toBe('queued')
    await fake.sendText({ to: person, text: 'hello', tempId: 'whatever' })
    core.advance(5_000); await tick(core)
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'sent', backendGuid: fake.sent[0].guid })
    expect(fake.sent).toHaveLength(1)
  })
  // BlueBubbles answers 500 for a send that failed inside Messages and keeps the failed row; that row is not a sent message.
  it('re-sends a message whose first send left only a failed row behind', async () => {
    const { core, fake, q } = setup()
    fake.script('retryable')
    const m = q('hello')
    expect((await attempt(core, m.id)).status).toBe('queued')
    fake.sent.push({ to: person, text: 'hello', tempId: 'whatever', guid: 'errored-guid', at: core.clock(), error: 22 })
    core.advance(5_000); await tick(core)
    const after = loadMessage(core, m.id)
    expect(after).toMatchObject({ status: 'sent', attempts: 2 })
    expect(after?.backendGuid).not.toBe('errored-guid')
    expect(fake.sent.map(s => s.error ?? 0)).toEqual([22, 0])
    expect(after?.backendGuid).toBe(fake.sent[1].guid)
  })
  it('does not re-send while the lookup before a re-send is failing', async () => {
    const { core, fake, q } = setup()
    fake.script('retryable')
    const m = q('hello')
    await attempt(core, m.id)
    fake.setLookupDown(true)
    for (let i = 0; i < 4; i++) { core.advance(300_000); await tick(core) }
    expect(fake.sent).toHaveLength(0)
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'queued', attempts: 1 })
    fake.setLookupDown(false); core.advance(5_000); await tick(core)
    expect(loadMessage(core, m.id)?.status).toBe('sent')
    expect(fake.sent).toHaveLength(1)
  })
  // The caller is checked again at the claim, so a revocation during the health check still stops the send.
  it('does not send when the caller is revoked while the health check is pending', async () => {
    const { core, fake, q, caller } = setup()
    const info = fake.info
    fake.info = async () => {
      revokeCaller(core, caller.id)
      return info()
    }
    const m = q('hello')
    expect(await attempt(core, m.id)).toMatchObject({ status: 'failed', failureReason: 'caller_revoked' })
    expect(fake.sent).toHaveLength(0)
  })
  // An attempt whose pre-send lookup outlives its claim must not send after the tick path has already sent the message.
  it('does not send after a slow pre-send lookup when the row was taken over meanwhile', async () => {
    const { core, fake, q } = setup()
    fake.script('retryable')
    const m = q('hello')
    await attempt(core, m.id)
    const lookup = fake.findOwnMessage
    let release!: (guid: string | null) => void
    let entered!: () => void
    const held = new Promise<void>(resolve => { entered = resolve })
    let calls = 0
    fake.findOwnMessage = (input) => {
      if (++calls > 1) return lookup(input)
      entered()
      return new Promise(resolve => { release = resolve })
    }
    core.advance(5_000)
    const slow = attempt(core, m.id)
    await held
    core.advance(SENDING_STALE_MS + 1); await tick(core) // taken over, looked up, re-queued
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'queued', attempts: 2 })
    core.advance(AMBIGUOUS_RETRY_MS); await tick(core) // claimed, looked up, sent
    expect(fake.sent).toHaveLength(1)
    release(null)
    await slow
    expect(fake.sent).toHaveLength(1)
    expect(loadMessage(core, m.id)?.status).toBe('sent')
  })
  // The lookup before a re-send can take many seconds; a caller revoked in that time must not get the text out.
  it('does not send when the caller is revoked while the pre-send lookup is pending', async () => {
    const { core, fake, q, caller } = setup()
    fake.script('retryable')
    const m = q('hello')
    await attempt(core, m.id)
    let release!: (guid: string | null) => void
    let entered!: () => void
    const held = new Promise<void>(resolve => { entered = resolve })
    fake.findOwnMessage = () => {
      entered()
      return new Promise(resolve => { release = resolve })
    }
    core.advance(5_000)
    const slow = attempt(core, m.id)
    await held
    revokeCaller(core, caller.id)
    release(null)
    expect(await slow).toMatchObject({ status: 'failed', failureReason: 'caller_revoked', attempts: 1 })
    expect(fake.sent).toHaveLength(0)
  })
  it('fails a stale sending row as expired when the lookup finds nothing after its expiry', async () => {
    const { core, fake, q } = setup()
    fake.script('ambiguous'); fake.setLookupDown(true)
    const m = q('hello', 30_000)
    expect((await attempt(core, m.id)).status).toBe('queued') // 'sending', reported as queued
    fake.setLookupDown(false); core.advance(SENDING_STALE_MS + 1); await tick(core)
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'failed', failureReason: 'expired' })
    expect(fake.sent).toHaveLength(0)
  })
  // A rejection of a re-send can mean "the first send is still in flight", so it is not trusted: the message is looked up instead.
  it('does not fail a retried message on a final error: it looks the message up and queues it again', async () => {
    const { core, fake, q } = setup()
    fake.script('retryable', 'final')
    const m = q('hello')
    await attempt(core, m.id)
    core.advance(5_000); await tick(core)
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'queued', failureReason: null, attempts: 2 })
    expect(fake.sent).toHaveLength(0)
    core.advance(AMBIGUOUS_RETRY_MS - 1); await tick(core)
    expect(fake.sent).toHaveLength(0)
    core.advance(1); await tick(core)
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'sent', attempts: 3 })
    expect(fake.sent).toHaveLength(1)
  })
  it('records a retried message as sent when the re-send is rejected because the first send went out', async () => {
    const { core, fake, q } = setup()
    fake.script('retryable')
    const m = q('hello')
    await attempt(core, m.id)
    // The first send lands while the re-send is being refused as a duplicate.
    fake.sendText = async ({ to, text, tempId }) => {
      fake.sent.push({ to, text, tempId, guid: 'landed-late', at: core.clock() })
      return { kind: 'final', error: 'HTTP 400: duplicate' }
    }
    core.advance(5_000); await tick(core)
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'sent', backendGuid: 'landed-late', failureReason: null })
    expect(fake.sent).toHaveLength(1)
  })
  it('a retried message that keeps being rejected fails as expired, never as rejected', async () => {
    const { core, fake, q } = setup()
    fake.script('retryable', 'final', 'final', 'final')
    const m = q('hello', 600_000)
    await attempt(core, m.id)
    for (let i = 0; i < 8; i++) { core.advance(100_000); await tick(core) }
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'failed', failureReason: 'expired' })
    expect(fake.sent).toHaveLength(0)
  })
  // The accepted send is recorded as "ok". Without a second entry the log would show "ok" for a text that never went.
  describe('a message that fails is recorded in the audit log, once', () => {
    const failures = (core: ReturnType<typeof setup>['core']) => listAudit(core, { action: 'message.failed' })
    const entryFor = (m: { id: string }, callerId: string, reason: string) => ({
      actor: { kind: 'system' }, action: 'message.failed', result: 'error', reason, messageId: m.id, to: person, detail: { callerId },
    })

    it('rejected on its first send', async () => {
      const { core, fake, q, caller } = setup()
      fake.script('final')
      const m = q('private words')
      await attempt(core, m.id)
      expect(failures(core)).toHaveLength(1)
      expect(failures(core)[0]).toMatchObject(entryFor(m, caller.id, 'rejected'))
      expect(failures(core)[0]!.text).toBeUndefined()
      expect(JSON.stringify(failures(core))).not.toContain('private words')
      await tick(core); core.advance(600_000); await tick(core)
      expect(failures(core)).toHaveLength(1)
    })
    it('expired while waiting, found by a tick', async () => {
      const { core, fake, q, caller } = setup()
      fake.setInfo('down')
      const m = q('hello', 10_000); const other = q('second', 10_000)
      await attempt(core, m.id)
      core.advance(10_000); await tick(core)
      expect(loadMessage(core, m.id)).toMatchObject({ status: 'failed', failureReason: 'expired' })
      expect(failures(core).map(e => e.messageId).sort()).toEqual([m.id, other.id].sort())
      expect(failures(core).find(e => e.messageId === m.id)).toMatchObject(entryFor(m, caller.id, 'expired'))
      await tick(core)
      expect(failures(core)).toHaveLength(2)
    })
    it('expired, found by a direct attempt', async () => {
      const { core, q, caller } = setup()
      const m = q('hello', 10_000)
      core.advance(10_000)
      expect((await attempt(core, m.id)).status).toBe('failed')
      expect(failures(core)).toEqual([expect.objectContaining(entryFor(m, caller.id, 'expired'))])
    })
    it('expired after an unknown outcome that the lookup could not settle in time', async () => {
      const { core, fake, q, caller } = setup()
      fake.script('ambiguous'); fake.setLookupDown(true)
      const m = q('hello', 30_000)
      await attempt(core, m.id)
      expect(failures(core)).toHaveLength(0)
      fake.setLookupDown(false); core.advance(SENDING_STALE_MS + 1); await tick(core)
      expect(failures(core)).toEqual([expect.objectContaining(entryFor(m, caller.id, 'expired'))])
    })
    it('caller revoked while the message waited', async () => {
      const { core, fake, q, caller } = setup()
      fake.script('retryable')
      const m = q('hello'); await attempt(core, m.id)
      revokeCaller(core, caller.id)
      core.advance(5_000); await tick(core)
      expect(failures(core)).toEqual([expect.objectContaining(entryFor(m, caller.id, 'caller_revoked'))])
    })
    it('recipient removed from the caller\'s list while the pre-send lookup was pending', async () => {
      const { core, fake, q, caller } = setup()
      fake.script('retryable')
      const m = q('hello'); await attempt(core, m.id)
      const lookup = fake.findOwnMessage
      fake.findOwnMessage = async (input) => {
        updateCaller(core, caller.id, { recipients: [stranger] })
        return lookup(input)
      }
      core.advance(5_000); await tick(core)
      expect(loadMessage(core, m.id)).toMatchObject({ status: 'failed', failureReason: 'recipient_not_allowed' })
      expect(failures(core)).toEqual([expect.objectContaining(entryFor(m, caller.id, 'recipient_not_allowed'))])
      expect(fake.sent).toHaveLength(0)
    })
    it('writes nothing for a message that is sent', async () => {
      const { core, fake, q } = setup()
      fake.script('retryable', 'ambiguous')
      const m = q('hello'); await attempt(core, m.id)
      core.advance(5_000); await tick(core)
      core.advance(AMBIGUOUS_RETRY_MS); await tick(core)
      expect(loadMessage(core, m.id)?.status).toBe('sent')
      expect(failures(core)).toEqual([])
    })
    // One unit: a failure that cannot be recorded does not happen.
    it('does not mark the message failed when the audit entry cannot be written', async () => {
      const { core, fake, q } = setup()
      core.db.$client.exec(`create trigger audit_refuses_failures before insert on audit when new.action = 'message.failed' begin select raise(abort, 'audit is not writable'); end`)
      fake.script('final')
      const m = q('hello')
      await expect(attempt(core, m.id)).rejects.toThrow()
      const row = core.db.$client.prepare('select status, failure_reason from messages where id = ?').get(m.id)
      expect(row).toEqual({ status: 'sending', failure_reason: null })
      expect(failures(core)).toEqual([])
    })
  })
  it('a tick that overlaps a running tick does nothing', async () => {
    const { core, q } = setup()
    q('hello')
    const [a, b] = await Promise.all([tick(core), tick(core)])
    expect(a.attempted + b.attempted).toBe(1)
  })
})

// Messages can report a send as failed after the backend accepted it; the message is then sent again until it expires.
describe('a sent message the backend later reports as failed', () => {
  /** Marks the backend's copy of the message's current send errored and lets ingest see it, as the feed or the catch-up would. */
  function reportError(core: ReturnType<typeof setup>['core'], fake: FakeBackend, id: string): string {
    const guid = loadMessage(core, id)!.backendGuid!
    expect(ingest(core, fake.patch(guid, { error: 22 }))).toBe('own:requeued')
    return guid
  }

  it('is sent again after the backoff, and the second send is recorded with its own GUID', async () => {
    const { core, fake, q } = setup()
    const m = q('hello')
    expect((await attempt(core, m.id)).status).toBe('sent')
    const first = reportError(core, fake, m.id)
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'queued', backendGuid: null })
    core.advance(backoffAfter(1))
    await tick(core)
    expect(fake.sent).toHaveLength(2)
    expect(fake.sent[1]!.error ?? 0).toBe(0)
    const after = loadMessage(core, m.id)!
    expect(after).toMatchObject({ status: 'sent', attempts: 2, backendGuid: fake.sent[1]!.guid })
    expect(after.backendGuid).not.toBe(first)
  })

  it('is not sent again when its caller was revoked meanwhile', async () => {
    const { core, fake, caller, q } = setup()
    const m = q('hello')
    await attempt(core, m.id)
    reportError(core, fake, m.id)
    revokeCaller(core, caller.id)
    core.advance(backoffAfter(1))
    await tick(core)
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'failed', failureReason: 'caller_revoked' })
    expect(fake.sent).toHaveLength(1)
  })

  it('keeps being sent on the backoff schedule while it keeps failing, and stops at its expiry', async () => {
    const { core, fake, q } = setup()
    const m = q('hello') // expires in one hour
    const expiresAt = loadMessage(core, m.id)!.expiresAt.getTime()
    await attempt(core, m.id)
    for (let i = 0; i < 100 && loadMessage(core, m.id)!.status !== 'failed'; i++) {
      const row = loadMessage(core, m.id)!
      if (row.status === 'sent') reportError(core, fake, m.id)
      core.setNow(new Date(core.db.select().from(messages).where(eq(messages.id, m.id)).get()!.nextAttemptAt))
      await tick(core)
    }
    // Sends at 0 s, 5 s, 20 s, 80 s, then every 300 s up to 3380 s; the next would be at 3680 s, past the hour.
    expect(fake.sent).toHaveLength(15)
    expect(loadMessage(core, m.id)).toMatchObject({ status: 'failed', failureReason: 'expired' })
    for (const s of fake.sent) expect(s.at.getTime()).toBeLessThan(expiresAt)
  })
})
