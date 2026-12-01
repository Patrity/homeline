import { listCallers, updateCaller } from '../../../../core/callers/callers'
import { callerFailure, defineOwnerHandler, ownerActor, parseCallerFields, serialiseCaller } from '../../../utils/owner'
import { errorBody, readJsonObject } from '../../../utils/respond'

export default defineOwnerHandler(async (event, owner, core) => {
  const id = getRouterParam(event, 'id') ?? ''
  const body = await readJsonObject(event)
  if (!body.ok || body.value === undefined || Object.keys(body.value).length === 0) {
    setResponseStatus(event, 400)
    return errorBody('invalid', 'The body must be a JSON object with at least one field to change.')
  }
  const parsed = parseCallerFields(body.value, { name: false, now: core.clock().getTime() })
  if (!parsed.ok) {
    setResponseStatus(event, 400)
    return errorBody('invalid', parsed.message)
  }
  try {
    // The core writes the one audit entry for the change, with the owner as its actor; it refuses a revoked key.
    const caller = updateCaller(core, id, parsed.fields, { actor: ownerActor(owner), clientAddress: event.context.clientAddress ?? null })
    return { caller: serialiseCaller(core, caller, listCallers(core)) }
  }
  catch (error) {
    return callerFailure(event, core, owner, 'caller.update', error, id.slice(0, 64))
  }
})
