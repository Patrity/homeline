import { recordAudit } from '../../../../../core/audit/audit'
import { listCallers, revokeCaller } from '../../../../../core/callers/callers'
import { callerFailure, defineOwnerHandler, ownerActor, serialiseCaller } from '../../../../utils/owner'

export default defineOwnerHandler((event, owner, core) => {
  const id = getRouterParam(event, 'id') ?? ''
  try {
    const caller = revokeCaller(core, id)
    recordAudit(core, {
      actor: ownerActor(owner), action: 'caller.revoke', result: 'ok', clientAddress: event.context.clientAddress ?? null,
      detail: { callerId: caller.id, name: caller.name },
    })
    return { caller: serialiseCaller(core, caller, listCallers(core)) }
  }
  catch (error) {
    return callerFailure(event, core, owner, 'caller.revoke', error, id.slice(0, 64))
  }
})
