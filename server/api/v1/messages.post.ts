import { sendMessage, type SendInput } from '../../../core/messages/send'
import { defineApiHandler, errorBody, serialiseMessage } from '../../utils/respond'

const FIELDS = new Set(['to', 'text', 'expires_in'])
const BODY_SHAPE = 'The body must be a JSON object with "to" and "text" strings and an optional "expires_in" number, and nothing else.'

/** The send input from a parsed body, or null when the body has an unknown field or a wrong type. */
function parseBody(body: unknown): SendInput | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null
  const fields = body as Record<string, unknown>
  if (Object.keys(fields).some(name => !FIELDS.has(name))) return null
  if (typeof fields.to !== 'string' || typeof fields.text !== 'string') return null
  if (fields.expires_in !== undefined && typeof fields.expires_in !== 'number') return null
  return {
    to: fields.to,
    text: fields.text,
    ...(fields.expires_in !== undefined ? { expiresInSeconds: fields.expires_in } : {}),
  }
}

export default defineApiHandler(async (event, caller, core) => {
  const raw = await readRawBody(event, 'utf8')
  let body: unknown
  try {
    body = raw === undefined ? undefined : JSON.parse(raw)
  }
  catch {
    body = undefined
  }
  const input = parseBody(body)
  if (!input) {
    setResponseStatus(event, 400)
    return errorBody('invalid', BODY_SHAPE)
  }

  const result = await sendMessage(core, caller, input, {
    idempotencyKey: getRequestHeader(event, 'idempotency-key'),
    clientAddress: event.context.clientAddress ?? null,
  })
  if (!result.ok) {
    setResponseStatus(event, result.status)
    if (result.status === 429) setResponseHeader(event, 'retry-after', result.retryAfterSeconds)
    return errorBody(result.code, result.message)
  }
  // An accepted message is never reported as a failure, whatever state it is in now.
  setResponseStatus(event, result.replay ? 200 : 201)
  return serialiseMessage(result.message)
})
