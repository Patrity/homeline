import { describe, expect, it } from 'vitest'
import { guidFromInboundId, inboundMessageId } from './ids'

describe('guidFromInboundId', () => {
  it('round-trips a normal id', () => {
    const guid = 'p:0/AAAA-BBBB-CCCC'
    expect(guidFromInboundId(inboundMessageId(guid))).toBe(guid)
  })

  // An id reaches the audit log, so its length is bounded.
  it('refuses an id longer than 200 characters', () => {
    const id = inboundMessageId('g'.repeat(150))
    expect(id.length).toBeGreaterThan(200)
    const exactly201 = id.slice(0, 201)
    expect(exactly201).toHaveLength(201)
    expect(guidFromInboundId(exactly201)).toBeNull()
    // A canonical id of 201 characters is refused too, not only a cut one; one of 199 is accepted.
    expect(inboundMessageId('g'.repeat(148))).toHaveLength(201)
    expect(guidFromInboundId(inboundMessageId('g'.repeat(148)))).toBeNull()
    expect(inboundMessageId('g'.repeat(147))).toHaveLength(199)
    expect(guidFromInboundId(inboundMessageId('g'.repeat(147)))).toBe('g'.repeat(147))
  })

  // A guid of '.' or '..' would walk up a path when it is put into a backend URL.
  it('refuses ids that decode to . and ..', () => {
    expect(guidFromInboundId(inboundMessageId('.'))).toBeNull()
    expect(guidFromInboundId(inboundMessageId('..'))).toBeNull()
  })
})
