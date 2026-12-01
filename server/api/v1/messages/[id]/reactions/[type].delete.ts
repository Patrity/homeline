import { react } from '../../../../../../core/actions/actions'
import { defineApiHandler, failureBody } from '../../../../../utils/respond'

export default defineApiHandler(async (event, caller, core) => {
  const id = getRouterParam(event, 'id') ?? ''
  const type = getRouterParam(event, 'type') ?? ''
  const result = await react(core, caller, id, type, true, { clientAddress: event.context.clientAddress ?? null })
  if (!result.ok) return failureBody(event, result)
  return { ok: true }
})
