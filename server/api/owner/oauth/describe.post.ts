import { oauthEnabled } from '../../../../core/config'
import { getAuth } from '../../../utils/auth'
import { ConsentError, describeAuthorization } from '../../../utils/oauth-consent'
import { defineOwnerHandler } from '../../../utils/owner'
import { errorBody, readJsonObject } from '../../../utils/respond'

const SHAPE = 'The body must be a JSON object with "query", the signed query the consent page received, and nothing else.'

// Reading what a client asks for changes nothing and is not recorded; the decision is (consent.post.ts).
export default defineOwnerHandler(async (event, _owner, core) => {
  const auth = getAuth(core)
  if (auth === null || !oauthEnabled(core.config)) {
    setResponseStatus(event, 404)
    return errorBody('not_found', 'OAuth is off.')
  }
  const body = await readJsonObject(event)
  const fields = body.ok ? body.value : undefined
  if (!fields || Object.keys(fields).some(name => name !== 'query')) {
    setResponseStatus(event, 400)
    return errorBody('invalid', SHAPE)
  }
  try {
    return await describeAuthorization(core, auth, fields.query)
  }
  catch (error) {
    if (!(error instanceof ConsentError)) throw error
    setResponseStatus(event, error.status)
    return errorBody(error.code, error.message)
  }
})
