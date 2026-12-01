import { describe, expect, it } from 'vitest'
import { FIELD_ALLOWLIST, pickFixtureFields, pickFixtureFieldsChecked } from './pick-fixture-fields'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const pick = (kind: Parameters<typeof pickFixtureFields>[0], raw: unknown) => pickFixtureFields(kind, raw) as any

describe('pickFixtureFields', () => {
  it('lists exactly the fields the client reads, each with its type', () => {
    expect(FIELD_ALLOWLIST['server-info'].data).toEqual({
      shape: 'object',
      fields: { server_version: 'string', os_version: 'string', private_api: 'boolean', helper_connected: 'boolean', detected_imessage: 'string' },
    })
    expect(FIELD_ALLOWLIST['send-ok'].data).toEqual({
      shape: 'object',
      fields: { guid: 'string', tempGuid: 'string', text: 'string', isFromMe: 'boolean', dateCreated: 'number' },
    })
    expect(FIELD_ALLOWLIST['chat-messages'].data).toEqual({
      shape: 'objects',
      fields: { guid: 'string', text: 'string', isFromMe: 'boolean', dateCreated: 'number' },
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

  it('picks inside every item of a data array', () => {
    const out = pick('chat-messages', {
      status: 200,
      message: 'Success',
      data: [
        { guid: 'g', text: 't', isFromMe: true, dateCreated: 1, handle: { address: 'x' }, attachments: [] },
        { guid: 'h', isFromMe: false, chats: [] },
      ],
    })
    expect(out.data[0]).toEqual({ guid: 'g', text: 't', isFromMe: true, dateCreated: 1, _otherFields: ['attachments', 'handle'] })
    expect(out.data[1]).toEqual({ guid: 'h', isFromMe: false, _otherFields: ['chats'] })
  })

  it('keeps only type and message of an error, and the envelope status and message', () => {
    const out = pick('send-400', { status: 400, message: 'Bad request', error: { type: 'Validation Error', message: 'm', trace: 'LEAK' }, data: { x: 1 } })
    expect(out).toEqual({ status: 400, message: 'Bad request', error: { type: 'Validation Error', message: 'm', _otherFields: ['trace'] }, _otherFields: ['data'] })
  })

  it('keeps a send success to the five fields', () => {
    const out = pick('send-ok', { status: 200, message: 'Message sent!', data: { guid: 'g', tempGuid: 't', text: 'x', isFromMe: true, dateCreated: 5, handle: {}, chats: [] } })
    expect(Object.keys(out.data).sort()).toEqual(['_otherFields', 'dateCreated', 'guid', 'isFromMe', 'tempGuid', 'text'])
    expect(out.data._otherFields).toEqual(['chats', 'handle'])
  })

  it('does not mutate its input', () => {
    const raw = { status: 200, message: 'm', data: { guid: 'g', other: 1 } }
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
      const out = pick('chat-messages', { status: 200, message: 'm', data: [{ guid: 'g', isFromMe: 'Real Person Name' }] })
      expect(out.data[0].isFromMe).toBeNull()
      expect(out.data[0]._otherFields).toEqual(['isFromMe(unexpected type)'])
    })

    it('drops a string item in a chat messages array and names data[]', () => {
      const out = pick('chat-messages', { status: 200, message: 'm', data: [{ guid: 'g' }, 'Real Person Name'] })
      expect(out.data).toEqual([{ guid: 'g', _otherFields: [] }, null])
      expect(out._otherFields).toEqual(['data[](unexpected type)'])
    })

    it('drops a data object where an array is expected, and an array where an object is expected', () => {
      expect(pick('chat-messages', { status: 200, message: 'm', data: { guid: 'g' } }).data).toBeNull()
      expect(pick('send-ok', { status: 200, message: 'm', data: [{ guid: 'g' }] }).data).toBeNull()
    })

    it('requires a numeric status and a string message in the envelope', () => {
      const out = pick('send-ok', { status: '200', message: { x: 1 }, data: { guid: 'g' } })
      expect(out.status).toBeNull()
      expect(out.message).toBeNull()
      expect(out._otherFields).toEqual(['message(unexpected type)', 'status(unexpected type)'])
    })

    it('accepts null for an allowlisted field without complaint', () => {
      const out = pick('send-ok', { status: 200, message: 'm', data: { guid: 'g', text: null } })
      expect(out.data.text).toBeNull()
      expect(out.data._otherFields).toEqual([])
    })

    it('reports every unexpected type found, by field name', () => {
      const r = pickFixtureFieldsChecked('send-ok', { status: 200, message: 'm', data: { guid: 5, isFromMe: 'x' } })
      expect(r.unexpected).toEqual(['data.guid', 'data.isFromMe'])
      expect(pickFixtureFieldsChecked('send-ok', { status: 200, message: 'm', data: { guid: 'g' } }).unexpected).toEqual([])
    })
  })
})
