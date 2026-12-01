import { react } from '../../../../../core/actions/actions'
import { defineApiHandler, errorBody, failureBody, freshCaller, readJsonObject, REVOKED_BODY } from '../../../../utils/respond'

const BODY_SHAPE = 'The body must be a JSON object with "type" set to a tapback name, and nothing else.'

export default defineApiHandler(async (event, caller, core) => {
  const id = getRouterParam(event, 'id') ?? ''
  const body = await readJsonObject(event)
  const fields = body.ok ? body.value : undefined
  if (!fields || Object.keys(fields).some(name => name !== 'type') || typeof fields.type !== 'string') {
    setResponseStatus(event, 400)
    return errorBody('invalid', BODY_SHAPE)
  }
  const clientAddress = event.context.clientAddress ?? null
  const fresh = freshCaller(core, caller, 'reaction.add', clientAddress)
  if (!fresh) {
    setResponseStatus(event, 403)
    return REVOKED_BODY
  }
  const result = await react(core, fresh, id, fields.type, false, { clientAddress })
  if (!result.ok) return failureBody(event, result)
  return { ok: true }
})
