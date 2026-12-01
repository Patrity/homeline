import { describe, expect, it } from 'vitest'
import { normaliseAddress, parseRecipient, recipientAllowed, recipientKey } from './addresses'

describe('normaliseAddress', () => {
  it.each([
    ['+15555550100', '+15555550100'],
    ['+1 (555) 555-0100', '+15555550100'],
    ['+1.555.555.0100', '+15555550100'],
    ['  Person@Example.COM ', 'person@example.com'],
  ])('%s -> %s', (input, address) => expect(normaliseAddress(input)).toEqual({ ok: true, address }))

  it.each([
    ['555-555-0100', 'not_e164'],        // never guess a country
    ['(555) 555-0100', 'not_e164'],
    ['15555550100', 'not_e164'],
    ['+0555555010', 'not_e164'],
    ['+1555', 'not_e164'],
    ['iMessage;-;+15555550100', 'not_an_address'],
    ['SMS;-;+15555550100', 'not_an_address'],
    ['', 'not_an_address'],
    ['hello', 'not_an_address'],
  ])('%s is refused as %s', (input, error) => expect(normaliseAddress(input)).toEqual({ ok: false, error }))

  // An address reaches the audit log, so its length is bounded; 254 is the longest valid email address.
  it('accepts a 254-character email and refuses a 255-character one', () => {
    const at254 = `${'a'.repeat(254 - '@example.com'.length)}@example.com`
    expect(at254).toHaveLength(254)
    expect(normaliseAddress(at254)).toEqual({ ok: true, address: at254 })
    expect(normaliseAddress(`a${at254}`)).toEqual({ ok: false, error: 'not_an_address' })
  })

  // The length is checked before any regular expression runs on a huge input.
  it('refuses a 300 000-character input promptly', () => {
    const huge = `${'+1'.repeat(150_000)}`
    const started = performance.now()
    expect(normaliseAddress(huge)).toEqual({ ok: false, error: 'not_an_address' })
    expect(performance.now() - started).toBeLessThan(50)
  })
})

describe('parseRecipient', () => {
  it('reads an address and a group', () => {
    expect(parseRecipient('+15555550100')).toEqual({ ok: true, recipient: { kind: 'address', address: '+15555550100' } })
    expect(parseRecipient('chat:chat123456789')).toEqual({ ok: true, recipient: { kind: 'group', chatId: 'chat123456789' } })
  })
  it('refuses a malformed group reference', () => {
    expect(parseRecipient('chat:')).toEqual({ ok: false, error: 'bad_chat_id' })
    expect(parseRecipient('chat:a;b')).toEqual({ ok: false, error: 'bad_chat_id' })
  })
})

describe('recipientAllowed', () => {
  const person = { kind: 'address', address: '+15555550100' } as const
  const group = { kind: 'group', chatId: 'chat1' } as const
  it('matches on the normalised value', () => {
    expect(recipientAllowed(person, [person], false)).toBe(true)
    expect(recipientAllowed({ kind: 'address', address: '+15555550199' }, [person], false)).toBe(false)
  })
  it('does not let a person stand for a group they are in', () => {
    expect(recipientAllowed(group, [person], false)).toBe(false)
  })
  it('allows everything for anyone, and nothing for an empty list', () => {
    expect(recipientAllowed(group, [], true)).toBe(true)
    expect(recipientAllowed(person, [], false)).toBe(false)
  })
  it('keys are stable', () => expect(recipientKey(person)).toBe('address:+15555550100'))
})
