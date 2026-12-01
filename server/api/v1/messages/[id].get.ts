import { getMessage } from '../../../../core/messages/send'
import { defineApiHandler, errorBody, serialiseMessage } from '../../../utils/respond'

export default defineApiHandler((event, caller, core) => {
  const id = getRouterParam(event, 'id') ?? ''
  const message = getMessage(core, caller, id, { clientAddress: event.context.clientAddress ?? null })
  if (!message) {
    setResponseStatus(event, 404)
    return errorBody('not_found', 'No such message.')
  }
  return serialiseMessage(message)
})
