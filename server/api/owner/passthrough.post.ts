import { passthrough } from '../../../core/owner/passthrough'
import { defineOwnerHandler } from '../../utils/owner'
import { errorBody, failureBody, readJsonObject } from '../../utils/respond'

const FIELDS = new Set(['method', 'path', 'query', 'body'])
const SHAPE = 'The body must be a JSON object with "method" and "path" strings and an optional "query" and "body", and nothing else.'

export default defineOwnerHandler(async (event, owner, core) => {
  const parsed = await readJsonObject(event)
  const fields = parsed.ok ? parsed.value : undefined
  if (!fields || Object.keys(fields).some(name => !FIELDS.has(name)) || typeof fields.method !== 'string' || typeof fields.path !== 'string') {
    setResponseStatus(event, 400)
    return errorBody('invalid', SHAPE)
  }
  const result = await passthrough(
    core,
    owner,
    { method: fields.method, path: fields.path, query: fields.query, body: fields.body },
    { clientAddress: event.context.clientAddress ?? null },
  )
  if (!result.ok) return failureBody(event, result)
  return { status: result.status, body: result.body }
})
