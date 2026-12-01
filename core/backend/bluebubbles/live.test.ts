import { beforeAll, describe, expect, it } from 'vitest'
import { parseRecipient } from '../../addresses'
import { MIN_BACKEND_VERSION, versionAtLeast } from '../health'
import { createBlueBubblesBackend } from './client'

// Runs against a real server and sends one real message, so it does nothing unless the owner names a test recipient.
const recipientText = process.env.HOMELINE_TEST_RECIPIENT

describe.skipIf(!recipientText)('live BlueBubbles', () => {
  const parsed = parseRecipient(recipientText ?? '')
  if (recipientText && !parsed.ok) throw new Error('HOMELINE_TEST_RECIPIENT is not a usable recipient')
  const to = parsed.ok ? parsed.recipient : { kind: 'address' as const, address: '+15555550100' }
  const backend = createBlueBubblesBackend({
    url: process.env.BLUEBUBBLES_URL || 'http://127.0.0.1:1234',
    password: process.env.BLUEBUBBLES_PASSWORD ?? '',
  })

  // Read once: a server that is too old or has no helper must not be sent a real text.
  let ready = false
  beforeAll(async () => {
    const info = await backend.info()
    ready = versionAtLeast(info.version, MIN_BACKEND_VERSION) && info.helperConnected
  })

  it('reports a supported server', () => {
    expect(ready).toBe(true)
  })

  it('sends one text to the test recipient and can find it again', async ctx => {
    if (!ready) ctx.skip()
    const text = `[homeline test] ${new Date().toISOString()}`
    const since = new Date(Date.now() - 5000)
    const out = await backend.sendText({ to, text, tempId: crypto.randomUUID() })
    expect(out.kind).toBe('accepted')
    expect(await backend.findOwnMessage({ to, text, since })).toBe((out as { guid: string }).guid)
  })
})
