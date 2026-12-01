import { describe, expect, it } from 'vitest'
import { scrubFixture, scrubFixtureWithReport } from './scrub-fixture'

const TEXT = '[homeline test] fixture'
const G1 = '00000000-0000-4000-8000-000000000001'
const G2 = '00000000-0000-4000-8000-000000000002'
// Tests index into arbitrary scrubbed shapes.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const scrub = (v: unknown) => scrubFixture(v) as any

describe('scrubFixture', () => {
  it('replaces phone numbers in any string, including nested objects and arrays', () => {
    const out = scrub({ a: { b: ['call +15555550123 now', { c: 'x 5555550123 y' }] } })
    expect(out).toEqual({ a: { b: ['call +15555550100 now', { c: 'x +15555550100 y' }] } })
  })

  it('replaces email addresses', () => {
    expect(scrub({ note: 'mail real.person@realdomain.test please' })).toEqual({ note: 'mail agent@example.com please' })
  })

  it('maps the same GUID to the same placeholder and distinct GUIDs to sequential ones', () => {
    const a = 'AAAAAAAA-1111-2222-3333-444444444444'
    const b = 'bbbbbbbb-1111-2222-3333-444444444444'
    const out = scrub({ list: [a, b, a.toLowerCase()], inner: { guid: `p:0/${a}` } })
    expect(out.list).toEqual([G1, G2, G1])
    expect(out.inner.guid).toBe(`p:0/${G1}`)
  })

  it('keeps a chat identifier prefix and scrubs the phone after it', () => {
    expect(scrub({ chatIdentifier: 'iMessage;-;+15555550123', x: 'SMS;-;5555550123' })).toEqual({
      chatIdentifier: 'iMessage;-;+15555550100',
      x: 'SMS;-;+15555550100',
    })
  })

  it('keeps a chat identifier prefix and scrubs the email after it', () => {
    expect(scrub({ v: 'any;-;real.person@realdomain.test' }).v).toBe('any;-;agent@example.com')
  })

  it('scrubs a group chat identifier whose tail is a long number or a GUID', () => {
    const out = scrub({ a: 'iMessage;+;chat123456789012345678', b: 'iMessage;+;AAAAAAAA-1111-2222-3333-444444444444' })
    expect(out.a).toBe('iMessage;+;chat+15555550100')
    expect(out.b).toBe(`iMessage;+;${G1}`)
  })

  it('does not let the phone rule eat a placeholder GUID', () => {
    expect(scrub({ g: 'AAAAAAAA-1111-2222-3333-444444444444' }).g).toBe(G1)
  })

  describe('message content', () => {
    it('replaces non-empty text, subject and similar fields with the fixture text', () => {
      const out = scrub({ data: { guid: 'x', text: 'secret words', subject: 'hi there', isFromMe: true, customText: 'more' } })
      expect(out.data).toEqual({ guid: 'x', text: TEXT, subject: TEXT, isFromMe: true, customText: TEXT })
    })

    it('leaves a null text null and an empty text empty', () => {
      const out = scrub({ data: [{ text: null }, { text: '' }] })
      expect(out.data).toEqual([{ text: null }, { text: '' }])
    })

    it('turns a non-string attributedBody, messageSummaryInfo and payloadData into null', () => {
      const out = scrub({ data: { attributedBody: [{ string: 'Real Person Name', attributes: { a: 1 } }], messageSummaryInfo: { x: 'y' }, payloadData: ['z'] } })
      expect(out.data).toEqual({ attributedBody: null, messageSummaryInfo: null, payloadData: null })
    })

    it('replaces a string attributedBody with the fixture text', () => {
      expect(scrub({ data: { attributedBody: 'Real Person Name' } }).data.attributedBody).toBe(TEXT)
    })

    it('keeps the envelope status message but scrubs message content in nested objects', () => {
      const out = scrub({ status: 200, message: 'Message sent!', data: { message: 'private words', guid: 'x' } })
      expect(out.message).toBe('Message sent!')
      expect(out.data.message).toBe(TEXT)
    })

    it('keeps an error object own words, but removes the text when it holds an identifier', () => {
      const out = scrub({ status: 400, message: 'Bad request', error: { type: 'Validation Error', message: 'no chat +15555550123' } })
      expect(out.error).toEqual({ type: 'Validation Error', message: '[text removed]' })
    })

    it('replaces server text that holds a path, however long, with [text removed]', () => {
      const trace = 'Error: boom at run (/Users/someone/project/file.js:10:5) and C:\\Users\\someone\\app\\x.js ' + 'x'.repeat(300)
      const out = scrub({ status: 500, message: trace, error: { type: 'Server Error', message: trace } })
      expect(out.message).toBe('[text removed]')
      expect(out.error.message).toBe('[text removed]')
      expect(JSON.stringify(out)).not.toMatch(/someone|file\.js/)
      expect(out.error.type).toBe('Server Error')
    })

    it('replaces a path in error.type', () => {
      expect(scrub({ status: 500, error: { type: '/Users/someone/app/x.js' } }).error.type).toBe('[text removed]')
    })

    it('replaces a message with an IP address and a name', () => {
      const out = scrub({ status: 500, message: 'connect ECONNREFUSED 198.51.100.7:1234 Real Person Name' })
      expect(out.message).toBe('[text removed]')
    })

    it('keeps only conservative server text', () => {
      const keep = ['Message sent!', 'Validation Error', "chatGuid is required (see: docs/api)", 'It works, ok? Yes: "fine"']
      for (const m of keep) expect(scrub({ message: m }).message).toBe(m)
      const drop = ['1 starts with a digit', 'has 1234 digits', 'ip 203.0.113.9 here', 'a@b.test', 'caf\u00e9', 'a'.repeat(201), '', '[brackets]', 'a\nb']
      for (const m of drop) expect(scrub({ message: m }).message, m).toBe('[text removed]')
      expect(scrub({ message: 'a'.repeat(200) }).message).toBe('a'.repeat(200))
      expect(scrub({ message: 'v 1.9.12 ok' }).message).toBe('v 1.9.12 ok')
    })

    it('counts a replaced server text as scrubbed and still reports success', () => {
      const r = scrubFixtureWithReport({ status: 500, message: '/a/b/c' })
      expect(r.scrubbed).toBe(1)
    })

    it('leaves a plain server message alone', () => {
      expect(scrub({ status: 200, message: 'Message sent!' }).message).toBe('Message sent!')
    })

    it('replaces string originalROWID content and keeps a numeric one', () => {
      expect(scrub({ data: { originalROWID: 'words' } }).data.originalROWID).toBe(TEXT)
      expect(scrub({ data: { originalROWID: 42 } }).data.originalROWID).toBe(42)
    })
  })

  describe('named fields', () => {
    it('redacts a detected account email and a local IP list in server info', () => {
      const out = scrub({
        status: 200,
        message: 'Success',
        data: {
          server_version: '1.9.12',
          os_version: '15.8',
          private_api: true,
          helper_connected: true,
          detected_imessage: 'real.person@realdomain.test',
          detected_icloud: 'real.person@realdomain.test',
          local_ipv4s: ['198.51.100.5', '203.0.113.2'],
          local_ipv6s: ['fe80::1'],
          server_address: 'https://host.realdomain.test',
          computer_name: 'Real Person Name',
          proxy_service: 'dynamic-dns',
          ip: 7,
        },
      })
      expect(out.data.server_version).toBe('1.9.12')
      expect(out.data.os_version).toBe('15.8')
      expect(out.data.private_api).toBe(true)
      expect(out.data.helper_connected).toBe(true)
      expect(out.data.detected_imessage).toBe('agent@example.com')
      expect(out.data.detected_icloud).toBe('redacted')
      expect(out.data.local_ipv4s).toEqual(['redacted', 'redacted'])
      expect(out.data.local_ipv6s).toEqual(['redacted'])
      expect(out.data.server_address).toBe('redacted')
      expect(out.data.ip).toBe(0)
      expect(JSON.stringify(out)).not.toMatch(/realdomain|198\.51|Real Person/)
    })

    it('matches field names case-insensitively and by substring', () => {
      const out = scrub({ data: { PASSWORD: 'p', Api_Token: 't', userName: 'n', DisplayName: 'Real Person Name', Secret: 1, flag: true, none: null, ServerURL: 'u' } })
      expect(out.data).toEqual({ PASSWORD: 'redacted', Api_Token: 'redacted', userName: 'redacted', DisplayName: 'redacted', Secret: 0, flag: true, none: null, ServerURL: 'redacted' })
    })

    it('redacts everything under a redacted field name that holds an object', () => {
      const out = scrub({ data: { accountInfo: { id: 5, label: 'Real Person Name', on: true } } })
      expect(out.data.accountInfo).toEqual({ id: 0, label: 'redacted', on: true })
    })

    it('scrubs rather than redacts address inside a chat entry or a handle object', () => {
      const out = scrub({
        data: [
          {
            chats: [{ guid: 'iMessage;-;+15555550123', address: '+15555550123', displayName: 'Real Person Name' }],
            handle: { address: 'real.person@realdomain.test', country: 'us', uncanonicalizedId: '(555) 555-0123', service: 'iMessage' },
            handles: [{ address: '+15555550123' }],
            address: '+15555550123',
          },
        ],
      })
      const d = out.data[0]
      expect(d.chats[0]).toEqual({ guid: 'iMessage;-;+15555550100', address: '+15555550100', displayName: 'redacted' })
      expect(d.handle).toEqual({ address: 'agent@example.com', country: 'redacted', uncanonicalizedId: 'redacted', service: 'iMessage' })
      expect(d.handles[0]).toEqual({ address: '+15555550100' })
      expect(d.address).toBe('redacted')
    })

    it('redacts a string handle but leaves a numeric handleId', () => {
      const out = scrub({ data: { handle: 'real', handleId: 3, lastAddressedHandle: 'x' } })
      expect(out.data).toEqual({ handle: 'redacted', handleId: 3, lastAddressedHandle: 'redacted' })
    })
  })

  describe('dates', () => {
    // The real distances between messages say when someone was writing; only their order is kept.
    it('rewrites date fields to one minute apart, newest at 2026-01-01, keeping order and zero', () => {
      const out = scrub({ data: [{ dateCreated: 1780315500000, dateRead: 1780315400000, dateDelivered: 0, text: 'a' }, { dateCreated: 1780315000000 }] })
      expect(out.data[0].dateCreated).toBe(1767225600000)
      expect(out.data[0].dateRead).toBe(1767225600000 - 60_000)
      expect(out.data[0].dateDelivered).toBe(0)
      expect(out.data[1].dateCreated).toBe(1767225600000 - 120_000)
    })
    it('spaces dates the same whatever the real gaps were, and whatever order they appear in', () => {
      const real = [1780315500000, 1780315499999, 1780229100000, 1700000000000, 5]
      const expected = real.map((_, i) => 1767225600000 - i * 60_000)
      const newestFirst = scrub({ data: real.map(dateCreated => ({ dateCreated })) })
      expect(newestFirst.data.map((m: { dateCreated: number }) => m.dateCreated)).toEqual(expected)
      const oldestFirst = scrub({ data: [...real].reverse().map(dateCreated => ({ dateCreated })) })
      expect(oldestFirst.data.map((m: { dateCreated: number }) => m.dateCreated)).toEqual([...expected].reverse())
    })
    it('keeps equal dates equal', () => {
      const out = scrub({ data: [{ dateCreated: 900, dateDelivered: 900 }, { dateCreated: 100 }, { dateCreated: 900 }] })
      expect(out.data).toEqual([
        { dateCreated: 1767225600000, dateDelivered: 1767225600000 },
        { dateCreated: 1767225600000 - 60_000 },
        { dateCreated: 1767225600000 },
      ])
    })
    it('leaves a document with one date, or with none, at the fixed instant or untouched', () => {
      expect(scrub({ data: { dateCreated: 1780315500000 } }).data.dateCreated).toBe(1767225600000)
      expect(scrub({ data: { dateCreated: 0, dateRead: null } }).data).toEqual({ dateCreated: 0, dateRead: null })
    })

    it('leaves numbers whose names do not start with date alone', () => {
      expect(scrub({ data: { ROWID: 12, count: 5 } }).data).toEqual({ ROWID: 12, count: 5 })
    })
  })

  it('does not mutate its input and returns a new value', () => {
    const input = { data: { text: 'real', dateCreated: 5, list: ['+15555550123'] } }
    const copy = JSON.parse(JSON.stringify(input))
    const out = scrub(input)
    expect(input).toEqual(copy)
    expect(out).not.toBe(input)
  })

  it('reports kept field names and the count of strings changed, never values', () => {
    const r = scrubFixtureWithReport({ status: 200, message: 'Success', data: { server_version: '1.9.12', detected_imessage: 'real.person@realdomain.test', isFromMe: true, text: 'x' } })
    expect(r.keptFields).toEqual(expect.arrayContaining(['status', 'message', 'data.server_version', 'data.isFromMe']))
    expect(r.keptFields).not.toContain('data.text')
    expect(r.keptFields).not.toContain('data.detected_imessage')
    expect(r.scrubbed).toBe(2)
    expect(JSON.stringify(r.keptFields)).not.toContain('realdomain')
  })

  it('removes every marker from a document that holds them in every covered position', () => {
    const M = ['REALNUMBER15551234567', 'real.person@realdomain.test', 'SECRETVALUE', 'Real Person Name']
    const [num, mail, secret, who] = M
    const doc = {
      status: 200,
      message: 'Success',
      [`key ${num}`]: 'v',
      data: [
        {
          guid: `p:0/AAAAAAAA-1111-2222-3333-444444444444`,
          text: `${who} ${num}`,
          subject: who,
          attributedBody: [{ run: who }],
          messageSummaryInfo: { who },
          payloadData: [who],
          originalROWID: who,
          message: who,
          password: secret,
          apiToken: secret,
          secret: { nested: secret },
          address: mail,
          server_address: `https://${mail}`,
          ipList: [num],
          url: who,
          uri: who,
          path: `/${who}`,
          host: who,
          name: who,
          displayName: who,
          icloud: mail,
          account: mail,
          email: mail,
          phone: num,
          handle: { address: num, country: who, uncanonicalizedId: num, other: `${mail}` },
          handleName: who,
          chats: [{ chatIdentifier: `iMessage;-;${num}`, guid: `iMessage;-;${mail}`, address: mail, participants: [{ address: num }] }],
          handles: [{ address: mail }],
          neutral: `${num} ${mail}`,
          nested: { deeper: [{ deepest: `${num} ${mail}` }] },
          error: { message: `${num} ${mail}` },
        },
      ],
    }
    const text = JSON.stringify(scrubFixture(doc))
    for (const bad of ['15551234567', 'realdomain', 'SECRETVALUE', 'Real Person', 'real.person']) {
      expect(text).not.toContain(bad)
    }
  })
})
