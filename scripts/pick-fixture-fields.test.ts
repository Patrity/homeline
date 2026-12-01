import { describe, expect, it } from 'vitest'
import { FIELD_ALLOWLIST, pickFixtureFields } from './pick-fixture-fields'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const pick = (kind: Parameters<typeof pickFixtureFields>[0], raw: unknown) => pickFixtureFields(kind, raw) as any

describe('pickFixtureFields', () => {
  it('lists exactly the fields the client reads', () => {
    expect(FIELD_ALLOWLIST['server-info'].data).toEqual(['server_version', 'os_version', 'private_api', 'helper_connected', 'detected_imessage'])
    expect(FIELD_ALLOWLIST['send-ok'].data).toEqual(['guid', 'tempGuid', 'text', 'isFromMe', 'dateCreated'])
    expect(FIELD_ALLOWLIST['chat-messages'].data).toEqual(['guid', 'text', 'isFromMe', 'dateCreated'])
    expect(FIELD_ALLOWLIST['send-400'].error).toEqual(['type', 'message'])
  })

  it('never outputs a field that is not on the list, and names it in _otherFields', () => {
    const out = pick('server-info', {
      status: 200,
      message: 'Success',
      extra: 'LEAK',
      data: { server_version: '1.9.12', private_api: true, helper_connected: true, local_ipv4s: ['192.0.2.1'], computer_id: 'LEAK' },
    })
    expect(out.data).toEqual({ server_version: '1.9.12', private_api: true, helper_connected: true, _otherFields: ['computer_id', 'local_ipv4s'] })
    expect(out._otherFields).toEqual(['extra'])
    expect(JSON.stringify(out)).not.toContain('LEAK')
    expect(JSON.stringify(out)).not.toContain('192.0.2.1')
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
    expect(pick('chat-messages', [])).toEqual({ _otherFields: [] })
    expect(pick('chat-messages', { status: 200, data: ['x'] }).data).toEqual([{ _otherFields: [] }])
  })
})
