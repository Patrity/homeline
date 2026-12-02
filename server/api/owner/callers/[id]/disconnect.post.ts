import { getCaller, listCallers, revokeCaller } from '../../../../../core/callers/callers'
import { callerFailure, defineOwnerHandler, ownerActor, serialiseCaller } from '../../../../utils/owner'
import { errorBody } from '../../../../utils/respond'

// Ends an OAuth connection: the same as revoking it (the revoke route does the same for a connection), named for what
// the owner sees. A key has no connection to end.
export default defineOwnerHandler((event, owner, core) => {
  const id = getRouterParam(event, 'id') ?? ''
  const found = getCaller(core, id)
  if (found === null || found.id !== id || found.kind !== 'oauth') {
    setResponseStatus(event, 404)
    return errorBody('not_found', 'no such connection')
  }
  try {
    // The core writes the one audit entry (oauth.revoke), with the owner as its actor.
    const caller = revokeCaller(core, id, { actor: ownerActor(owner), clientAddress: event.context.clientAddress ?? null })
    return { caller: serialiseCaller(core, caller, listCallers(core)) }
  }
  catch (error) {
    return callerFailure(event, core, owner, 'caller.revoke', error, id.slice(0, 64))
  }
})
