import { setTyping } from '../../../../../core/actions/actions'
import { defineApiHandler, errorBody, failureBody, freshCaller, readJsonObject, REVOKED_BODY } from '../../../../utils/respond'

const BODY_SHAPE = 'The body must be a JSON object with "on" set to true or false, and nothing else.'

export default defineApiHandler(async (event, caller, core) => {
  const chat = getRouterParam(event, 'id') ?? ''
  const body = await readJsonObject(event)
  const fields = body.ok ? body.value : undefined
  if (!fields || Object.keys(fields).some(name => name !== 'on') || typeof fields.on !== 'boolean') {
    setResponseStatus(event, 400)
    return errorBody('invalid', BODY_SHAPE)
  }
  const clientAddress = event.context.clientAddress ?? null
  // The body was awaited: the core function trusts the caller it is given, so look the caller up again.
  const fresh = freshCaller(core, caller, 'presence.typing', clientAddress)
  if (!fresh) {
    setResponseStatus(event, 403)
    return REVOKED_BODY
  }
  const result = await setTyping(core, fresh, chat, fields.on, { clientAddress })
  if (!result.ok) return failureBody(event, result)
  return { ok: true }
})
