import { whoami } from '../../../core/messages/send'
import { defineApiHandler, serialiseMe } from '../../utils/respond'

export default defineApiHandler((event, caller, core) => {
  return serialiseMe(whoami(core, caller, { clientAddress: event.context.clientAddress ?? null }))
})
