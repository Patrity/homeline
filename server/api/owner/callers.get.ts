import { defineOwnerHandler, serialiseAllCallers } from '../../utils/owner'

// Reading the list is not recorded: the audit log holds what was done, and the page reads the list on every visit.
export default defineOwnerHandler((_event, _owner, core) => ({ callers: serialiseAllCallers(core) }))
