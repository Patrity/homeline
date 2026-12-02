import { oauthEnabled } from '../../../../core/config'
import { getAuth } from '../../../utils/auth'
import { ConsentError, decideAuthorization, type ConsentGrant } from '../../../utils/oauth-consent'
import { defineOwnerHandler, ownerActor, parseCallerFields } from '../../../utils/owner'
import { errorBody, readJsonObject } from '../../../utils/respond'

const FIELDS = new Set(['query', 'decision', 'name', 'permissions', 'recipients', 'rate_per_minute', 'daily_cap', 'max_length'])
const SHAPE = 'The body must be a JSON object with "query", "decision" ("allow" or "deny") and, to allow, "permissions" and optionally "recipients", "name", "rate_per_minute", "daily_cap" and "max_length", and nothing else.'

export default defineOwnerHandler(async (event, owner, core) => {
  const auth = getAuth(core)
  if (auth === null || !oauthEnabled(core.config)) {
    setResponseStatus(event, 404)
    return errorBody('not_found', 'OAuth is off.')
  }
  const bad = (message: string) => {
    setResponseStatus(event, 400)
    return errorBody('invalid', message)
  }
  const body = await readJsonObject(event)
  const fields = body.ok ? body.value : undefined
  if (!fields || Object.keys(fields).some(name => !FIELDS.has(name)) || (fields.decision !== 'allow' && fields.decision !== 'deny')) return bad(SHAPE)

  let grant: ConsentGrant | undefined
  if (fields.decision === 'allow') {
    if (fields.name !== undefined && typeof fields.name !== 'string') return bad('name must be text')
    if (!Array.isArray(fields.permissions)) return bad('permissions must be a list of text')
    // Recipients and limits are read as a key's are; "anyone", a prefix and an expiry are not fields here.
    const { query: _query, decision: _decision, name: _name, ...rest } = fields
    const parsed = parseCallerFields({ recipients: [], ...rest }, { name: false, now: core.clock().getTime() })
    if (!parsed.ok) return bad(parsed.message)
    grant = {
      ...(typeof fields.name === 'string' ? { name: fields.name } : {}),
      permissions: parsed.fields.permissions ?? [],
      recipients: parsed.fields.recipients ?? [],
      ...(parsed.fields.ratePerMinute !== undefined ? { ratePerMinute: parsed.fields.ratePerMinute } : {}),
      ...(parsed.fields.dailyCap !== undefined ? { dailyCap: parsed.fields.dailyCap } : {}),
      ...(parsed.fields.maxLength !== undefined ? { maxLength: parsed.fields.maxLength } : {}),
    }
  }

  // The owner's own session goes to the library, which records the consent for it.
  const headers = new Headers({ origin: core.config.baseUrl! })
  const cookie = getRequestHeader(event, 'cookie')
  if (cookie) headers.set('cookie', cookie)
  const clientAddress = event.context.clientAddress ?? null
  if (clientAddress !== null) headers.set('x-forwarded-for', clientAddress)

  try {
    const { redirect } = await decideAuthorization(core, auth, { query: fields.query, decision: fields.decision, ...(grant ? { grant } : {}) }, { headers, actor: ownerActor(owner), clientAddress })
    return { redirect }
  }
  catch (error) {
    if (!(error instanceof ConsentError)) throw error
    setResponseStatus(event, error.status)
    return errorBody(error.code, error.message)
  }
})
