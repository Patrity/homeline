import { markRead } from '../../../../../core/actions/actions'
import { defineApiHandler, errorBody, failureBody, freshCaller, readJsonObject, REVOKED_BODY } from '../../../../utils/respond'

const BODY_SHAPE = 'The body must be empty or an empty JSON object.'

export default defineApiHandler(async (event, caller, core) => {
  const chat = getRouterParam(event, 'id') ?? ''
  const body = await readJsonObject(event)
  if (!body.ok || (body.value !== undefined && Object.keys(body.value).length > 0)) {
    setResponseStatus(event, 400)
    return errorBody('invalid', BODY_SHAPE)
  }
  const clientAddress = event.context.clientAddress ?? null
  const fresh = freshCaller(core, caller, 'presence.read', clientAddress)
  if (!fresh) {
    setResponseStatus(event, 403)
    return REVOKED_BODY
  }
  const result = await markRead(core, fresh, chat, { clientAddress })
  if (!result.ok) return failureBody(event, result)
  return { ok: true }
})
