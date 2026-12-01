import { getMessage } from '../../../../core/messages/send'
import { defineApiHandler, errorBody, serialiseMessage } from '../../../utils/respond'

export default defineApiHandler((event, caller, core) => {
  const id = getRouterParam(event, 'id') ?? ''
  const result = getMessage(core, caller, id, { clientAddress: event.context.clientAddress ?? null })
  if (!result.ok) {
    setResponseStatus(event, result.status)
    return errorBody(result.code, result.message)
  }
  return serialiseMessage(result.message)
})
