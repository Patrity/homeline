import { listCallers, revokeCaller } from '../../../../../core/callers/callers'
import { callerFailure, defineOwnerHandler, ownerActor, serialiseCaller } from '../../../../utils/owner'

export default defineOwnerHandler((event, owner, core) => {
  const id = getRouterParam(event, 'id') ?? ''
  try {
    // The core writes the one audit entry for the change, with the owner as its actor. For an OAuth connection it also
    // ends what the authorization server holds for the client, as disconnecting does.
    const caller = revokeCaller(core, id, { actor: ownerActor(owner), clientAddress: event.context.clientAddress ?? null })
    return { caller: serialiseCaller(core, caller, listCallers(core)) }
  }
  catch (error) {
    return callerFailure(event, core, owner, 'caller.revoke', error, id.slice(0, 64))
  }
})
