import { readEvents } from '../../../core/events/read'
import { defineApiHandler, errorBody, serialiseEvent } from '../../utils/respond'

const WHOLE = /^\d{1,15}$/

type Parsed = { ok: true; after?: number; waitSeconds?: number; limit?: number } | { ok: false; name: string }

/** `after`, `wait` and `limit` as plain decimal digits. A repeated parameter or any other text is refused; other parameters are ignored. */
function parseQuery(query: Record<string, unknown>): Parsed {
  const out: { after?: number; waitSeconds?: number; limit?: number } = {}
  for (const [name, target] of [['after', 'after'], ['wait', 'waitSeconds'], ['limit', 'limit']] as const) {
    const value = query[name]
    if (value === undefined) continue
    if (typeof value !== 'string' || !WHOLE.test(value)) return { ok: false, name }
    out[target] = Number(value)
  }
  return { ok: true, ...out }
}

export default defineApiHandler(async (event, caller, core) => {
  const parsed = parseQuery(getQuery(event))
  if (!parsed.ok) {
    setResponseStatus(event, 400)
    return errorBody('invalid', `${parsed.name} must be a whole number written in digits, given once.`)
  }
  const { ok: _ok, ...options } = parsed
  const result = await readEvents(core, caller, options, { clientAddress: event.context.clientAddress ?? null })
  if (!result.ok) {
    setResponseStatus(event, result.status)
    if (result.status === 503) setResponseHeader(event, 'retry-after', result.retryAfterSeconds)
    return errorBody(result.code, result.message)
  }
  return { events: result.events.map(serialiseEvent), next_after: result.nextAfter }
})
