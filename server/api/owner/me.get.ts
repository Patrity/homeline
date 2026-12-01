import { defineOwnerHandler } from '../../utils/owner'

export default defineOwnerHandler((_event, owner) => ({ email: owner.email, totp_enabled: owner.totpEnabled }))
