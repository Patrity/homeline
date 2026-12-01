/* eslint-disable @typescript-eslint/no-explicit-any -- tests index into arbitrary picked shapes */
import { describe, expect, it } from 'vitest'
import { scrubFixture } from './scrub-fixture'
import { FIELD_ALLOWLIST, pickFixtureFields, pickFixtureFieldsChecked } from './pick-fixture-fields'

const GOOD = 'AAAAAAAA-1111-2222-3333-444444444444'
const GOOD2 = 'BBBBBBBB-1111-2222-3333-444444444444'
const pick = (kind: Parameters<typeof pickFixtureFields>[0], raw: unknown) => pickFixtureFields(kind, raw) as any

describe('pickFixtureFields', () => {
  it('lists exactly the fields the client reads, each with its type', () => {
    expect(FIELD_ALLOWLIST['server-info'].data).toEqual({
      shape: 'object',
      fields: { server_version: 'version', private_api: 'boolean', helper_connected: 'boolean', detected_imessage: 'detected-address' },
    })
    expect(FIELD_ALLOWLIST['send-ok'].data).toEqual({
      shape: 'object',
      fields: { guid: 'guid', tempGuid: 'guid', text: 'string', isFromMe: 'boolean', dateCreated: 'number', error: 'number' },
    })
    expect(FIELD_ALLOWLIST['chat-messages'].data).toEqual({
      shape: 'objects',
      fields: { guid: 'guid', text: 'string', isFromMe: 'boolean', dateCreated: 'number', error: 'number' },
    })
    expect(FIELD_ALLOWLIST['send-400'].error).toEqual({ fields: { type: 'string', message: 'string' } })
    expect(FIELD_ALLOWLIST['send-400'].data).toBeUndefined()
  })

  it('never outputs a field that is not on the list, and names it in _otherFields', () => {
    const out = pick('server-info', {
      status: 200,
      message: 'Success',
      extra: 'LEAK',
      data: { server_version: '1.9.12', private_api: true, helper_connected: true, local_ipv4s: ['198.51.100.1'], computer_id: 'LEAK' },
    })
    expect(out.data).toEqual({ server_version: '1.9.12', private_api: true, helper_connected: true, _otherFields: ['computer_id', 'local_ipv4s'] })
    expect(out._otherFields).toEqual(['extra'])
    expect(JSON.stringify(out)).not.toContain('LEAK')
    expect(JSON.stringify(out)).not.toContain('198.51.100.1')
  })

  // The client never reads the operating system version, and it describes the machine the recording was made on.
  it('drops the operating system version, whatever it holds, and keeps only its name', () => {
    for (const os_version of ['15.8.0', 'Real Person Name', 15, null]) {
      const r = pickFixtureFieldsChecked('server-info', { status: 200, message: 'Success', data: { server_version: '1.9.12', os_version } })
      expect((r.value as any).data).toEqual({ server_version: '1.9.12', _otherFields: ['os_version'] })
      expect(r.unexpected).toEqual([])
    }
  })

  it('picks inside every item of a data array', () => {
    const out = pick('chat-messages', {
      status: 200,
      message: 'Success',
      data: [
        { guid: GOOD, text: 't', isFromMe: true, dateCreated: 1, handle: { address: 'x' }, attachments: [] },
        { guid: GOOD2, isFromMe: false, chats: [] },
      ],
    })
    expect(out.data[0]).toEqual({ guid: GOOD, text: 't', isFromMe: true, dateCreated: 1, _otherFields: ['attachments', 'handle'] })
    expect(out.data[1]).toEqual({ guid: GOOD2, isFromMe: false, _otherFields: ['chats'] })
  })

  it('keeps only type and message of an error, and the envelope status and message', () => {
    const out = pick('send-400', { status: 400, message: 'Bad request', error: { type: 'Validation Error', message: 'm', trace: 'LEAK' }, data: { x: 1 } })
    expect(out).toEqual({ status: 400, message: 'Bad request', error: { type: 'Validation Error', message: 'm', _otherFields: ['trace'] }, _otherFields: ['data'] })
  })

  it('keeps a send success to the six fields', () => {
    const out = pick('send-ok', { status: 200, message: 'Message sent!', data: { guid: GOOD, tempGuid: GOOD, text: 'x', isFromMe: true, dateCreated: 5, error: 0, handle: {}, chats: [] } })
    expect(Object.keys(out.data).sort()).toEqual(['_otherFields', 'dateCreated', 'error', 'guid', 'isFromMe', 'tempGuid', 'text'])
    expect(out.data._otherFields).toEqual(['chats', 'handle'])
  })

  // The client reads `error` to tell a message that failed inside Messages from a sent one.
  it('keeps a numeric error on a message and drops any other kind', () => {
    const out = pick('chat-messages', { status: 200, message: 'Success', data: [{ guid: GOOD, error: 22 }, { guid: GOOD2, error: 'Real Person Name' }] })
    expect(out.data[0]).toEqual({ guid: GOOD, error: 22, _otherFields: [] })
    expect(out.data[1]).toEqual({ guid: GOOD2, error: null, _otherFields: ['error(unexpected type)'] })
  })

  it('does not mutate its input', () => {
    const raw = { status: 200, message: 'm', data: { guid: GOOD, other: 1 } }
    const copy = JSON.parse(JSON.stringify(raw))
    pick('send-ok', raw)
    expect(raw).toEqual(copy)
  })

  it('survives a body that is not the expected shape', () => {
    expect(pick('chat-messages', [])).toEqual({ _otherFields: ['body(unexpected type)'] })
    expect(pick('chat-messages', { status: 200, data: ['x'] }).data).toEqual([null])
  })

  describe('values of an unexpected type', () => {
    it('drops a string data and names it', () => {
      const out = pick('send-ok', { status: 200, message: 'm', data: 'Real Person Name' })
      expect(out.data).toBeNull()
      expect(out._otherFields).toEqual(['data(unexpected type)'])
      expect(JSON.stringify(out)).not.toContain('Real Person')
    })

    it('drops a number data', () => {
      const out = pick('server-info', { status: 200, message: 'm', data: 12345 })
      expect(out.data).toBeNull()
      expect(out._otherFields).toEqual(['data(unexpected type)'])
    })

    it('drops a string error', () => {
      const out = pick('send-400', { status: 400, message: 'm', error: 'at /Users/someone/app.js:1:2' })
      expect(out.error).toBeNull()
      expect(out._otherFields).toEqual(['error(unexpected type)'])
      expect(JSON.stringify(out)).not.toContain('someone')
    })

    it('drops an array error', () => {
      const out = pick('send-400', { status: 400, message: 'm', error: ['Real Person Name'] })
      expect(out.error).toBeNull()
      expect(out._otherFields).toEqual(['error(unexpected type)'])
    })

    it('replaces an object-valued guid with null and says why', () => {
      const out = pick('send-ok', { status: 200, message: 'm', data: { guid: { label: 'Real Person Name' }, text: 'x' } })
      expect(out.data.guid).toBeNull()
      expect(out.data._otherFields).toEqual(['guid(unexpected type)'])
      expect(JSON.stringify(out)).not.toContain('Real Person')
    })

    it('replaces a string-valued isFromMe with null', () => {
      const out = pick('chat-messages', { status: 200, message: 'm', data: [{ guid: GOOD, isFromMe: 'Real Person Name' }] })
      expect(out.data[0].isFromMe).toBeNull()
      expect(out.data[0]._otherFields).toEqual(['isFromMe(unexpected type)'])
    })

    it('drops a string item in a chat messages array and names data[]', () => {
      const out = pick('chat-messages', { status: 200, message: 'm', data: [{ guid: GOOD }, 'Real Person Name'] })
      expect(out.data).toEqual([{ guid: GOOD, _otherFields: [] }, null])
      expect(out._otherFields).toEqual(['data[](unexpected type)'])
    })

    it('drops a data object where an array is expected, and an array where an object is expected', () => {
      expect(pick('chat-messages', { status: 200, message: 'm', data: { guid: GOOD } }).data).toBeNull()
      expect(pick('send-ok', { status: 200, message: 'm', data: [{ guid: GOOD }] }).data).toBeNull()
    })

    it('requires a numeric status and a string message in the envelope', () => {
      const out = pick('send-ok', { status: '200', message: { x: 1 }, data: { guid: GOOD } })
      expect(out.status).toBeNull()
      expect(out.message).toBeNull()
      expect(out._otherFields).toEqual(['message(unexpected type)', 'status(unexpected type)'])
    })

    it('accepts null for an allowlisted field without complaint', () => {
      const out = pick('send-ok', { status: 200, message: 'm', data: { guid: GOOD, text: null } })
      expect(out.data.text).toBeNull()
      expect(out.data._otherFields).toEqual([])
    })

    it('reports every unexpected type found, by field name', () => {
      const r = pickFixtureFieldsChecked('send-ok', { status: 200, message: 'm', data: { guid: 5, isFromMe: 'x' } })
      expect(r.unexpected).toEqual(['data.guid', 'data.isFromMe'])
      expect(pickFixtureFieldsChecked('send-ok', { status: 200, message: 'm', data: { guid: GOOD } }).unexpected).toEqual([])
    })
  })

  describe('format of kept strings', () => {
    const sendOk = (data: Record<string, unknown>) => pick('send-ok', { status: 200, message: 'm', data })
    const info = (data: Record<string, unknown>) => pick('server-info', { status: 200, message: 'm', data })

    it('drops a guid holding free text built from marker strings and digits', () => {
      const r = pickFixtureFieldsChecked('send-ok', { status: 200, message: 'm', data: { guid: 'Real Person Name 5555550123 REALNUMBER15551234567' } })
      expect((r.value as any).data.guid).toBeNull()
      expect((r.value as any).data._otherFields).toEqual(['guid(unexpected format)'])
      expect(r.unexpected).toEqual(['data.guid'])
      expect(JSON.stringify(r.value)).not.toContain('Real Person')
    })

    it('accepts a guid with a part prefix or bp: prefix, and checks tempGuid the same way', () => {
      expect(sendOk({ guid: `p:0/${GOOD}`, tempGuid: `bp:${GOOD}` }).data).toEqual({ guid: `p:0/${GOOD}`, tempGuid: `bp:${GOOD}`, _otherFields: [] })
      expect(sendOk({ tempGuid: 'x-1' }).data._otherFields).toEqual(['tempGuid(unexpected format)'])
      expect(sendOk({ guid: `q:0/${GOOD}` }).data.guid).toBeNull()
    })

    it('drops a server_version holding more than a version', () => {
      const out = info({ server_version: '1.9.12 Real Person Name' })
      expect(out.data.server_version).toBeNull()
      expect(out.data._otherFields).toEqual(['server_version(unexpected format)'])
    })

    it('accepts versions of one to four numeric parts and rejects the rest', () => {
      for (const v of ['15', '15.8', '1.9.12', '1.2.3.4']) expect(info({ server_version: v }).data.server_version).toBe(v)
      for (const v of ['1.2.3.4.5', 'v1.9', '1.9.', '']) expect(info({ server_version: v }).data.server_version).toBeNull()
    })

    it('replaces detected_imessage unconditionally: email form, any other form, null', () => {
      expect(info({ detected_imessage: 'real.person@realdomain.test' }).data.detected_imessage).toBe('agent@example.com')
      expect(info({ detected_imessage: '(555) 555-0123' }).data.detected_imessage).toBe('+15555550100')
      expect(info({ detected_imessage: '555.555.0123' }).data.detected_imessage).toBe('+15555550100')
      expect(info({ detected_imessage: 'Real Person Name' }).data.detected_imessage).toBe('+15555550100')
      expect(info({ detected_imessage: null }).data.detected_imessage).toBeNull()
      expect(info({ detected_imessage: 5555550123 }).data.detected_imessage).toBeNull()
      expect(info({ detected_imessage: 5555550123 }).data._otherFields).toEqual(['detected_imessage(unexpected type)'])
    })

    it('requires a status that is an integer from 100 to 599', () => {
      for (const status of [15555550123, 99, 600, 200.5]) {
        const r = pickFixtureFieldsChecked('send-ok', { status, message: 'm', data: {} })
        expect((r.value as any).status).toBeNull()
        expect((r.value as any)._otherFields).toEqual(['status(unexpected format)'])
        expect(r.unexpected).toEqual(['status'])
      }
      expect(pick('send-ok', { status: 201, message: 'm', data: {} }).status).toBe(201)
    })

    it('handles fields named constructor and __proto__ as unknown fields', () => {
      const raw = JSON.parse('{"status":200,"message":"m","constructor":"LEAK1","data":{"guid":"' + GOOD + '","constructor":"LEAK2","__proto__":"LEAK3","toString":"LEAK4"}}')
      const r = pickFixtureFieldsChecked('send-ok', raw)
      const out = r.value as any
      expect(out.data._otherFields).toEqual(['__proto__', 'constructor', 'toString'])
      expect(out._otherFields).toEqual(['constructor'])
      expect(r.unexpected).toEqual([])
      expect(JSON.stringify(out)).not.toContain('LEAK')
    })
  })

  it('leaves no marker anywhere once every kept position holds one, after picking and scrubbing', () => {
    const M = 'Real Person Name REALNUMBER15551234567 real.person@realdomain.test SECRETVALUE'
    const docs: Array<[Parameters<typeof pickFixtureFields>[0], unknown]> = [
      ['server-info', { status: 15551234567, message: `connect ECONNREFUSED 198.51.100.7:1234 ${M}`, data: { server_version: `1.9.12 ${M}`, os_version: M, private_api: M, helper_connected: M, detected_imessage: '(555) 555-0123 REALNUMBER15551234567' } }],
      ['send-ok', { status: 200, message: M, data: { guid: M, tempGuid: `p:0/${M}`, text: M, isFromMe: M, dateCreated: M, error: M } }],
      ['send-400', { status: 400, message: M, error: { type: '/Users/someone/' + M, message: `/Users/someone/${M}` } }],
      ['chat-messages', { status: 200, message: M, data: [{ guid: M, text: M, isFromMe: M, dateCreated: M, error: M }, M] }],
    ]
    for (const [kind, raw] of docs) {
      const text = JSON.stringify(scrubFixture(pickFixtureFields(kind, raw)))
      for (const bad of ['15551234567', 'realdomain', 'SECRETVALUE', 'Real Person', 'real.person', 'someone', '198.51.100.7']) {
        expect(text, `${kind} holds ${bad}`).not.toContain(bad)
      }
    }
  })
})
