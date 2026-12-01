import { recordAudit } from '../../../core/audit/audit'
import { createCaller, listCallers } from '../../../core/callers/callers'
import { callerFailure, defineOwnerHandler, ownerActor, parseCallerFields, serialiseCaller } from '../../utils/owner'
import { errorBody, readJsonObject } from '../../utils/respond'

const SHAPE = 'The body must be a JSON object with a "name" and the fields of a key, and nothing else.'

export default defineOwnerHandler(async (event, owner, core) => {
  const body = await readJsonObject(event)
  if (!body.ok || body.value === undefined) {
    setResponseStatus(event, 400)
    return errorBody('invalid', SHAPE)
  }
  const parsed = parseCallerFields(body.value, { name: true, now: core.clock().getTime() })
  if (!parsed.ok) {
    setResponseStatus(event, 400)
    return errorBody('invalid', parsed.message)
  }
  const { name, ...rest } = parsed.fields
  try {
    const { caller, key } = createCaller(core, { kind: 'key', name: name!, ...rest })
    recordAudit(core, {
      actor: ownerActor(owner), action: 'caller.create', result: 'ok', clientAddress: event.context.clientAddress ?? null,
      detail: { callerId: caller.id, name: caller.name },
    })
    setResponseStatus(event, 201)
    // The key is in this answer and nowhere else: it is not stored, logged or audited.
    return { caller: serialiseCaller(core, caller, listCallers(core)), key }
  }
  catch (error) {
    return callerFailure(event, core, owner, 'caller.create', error)
  }
})
