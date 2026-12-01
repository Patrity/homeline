import { recordAudit } from '../../../core/audit/audit'
import { defineOwnerHandler, ownerActor, serialiseAllCallers } from '../../utils/owner'

export default defineOwnerHandler((event, owner, core) => {
  const callers = serialiseAllCallers(core)
  recordAudit(core, { actor: ownerActor(owner), action: 'owner.callers_read', result: 'ok', clientAddress: event.context.clientAddress ?? null, detail: { count: callers.length } })
  return { callers }
})
