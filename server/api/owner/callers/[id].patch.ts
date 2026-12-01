import { recordAudit } from '../../../../core/audit/audit'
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
    const caller = updateCaller(core, id, parsed.fields)
    recordAudit(core, {
      actor: ownerActor(owner), action: 'caller.update', result: 'ok', clientAddress: event.context.clientAddress ?? null,
      detail: { callerId: caller.id, name: caller.name, changed: Object.keys(body.value) },
    })
    return { caller: serialiseCaller(core, caller, listCallers(core)) }
  }
  catch (error) {
    return callerFailure(event, core, owner, 'caller.update', error, id.slice(0, 64))
  }
})
