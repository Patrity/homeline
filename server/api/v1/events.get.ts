import { readEvents } from '../../../core/events/read'
import { defineApiHandler, errorBody, serialiseEvent } from '../../utils/respond'
import { requestLimiter } from '../../utils/requests'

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
  // A long-poll holds a connection open, so each caller may hold only a few at once.
  const release = (options.waitSeconds ?? 0) > 0 ? requestLimiter.holdWait(caller.id) : null
  if ((options.waitSeconds ?? 0) > 0 && !release) {
    setResponseStatus(event, 429)
    setResponseHeader(event, 'retry-after', 5)
    return errorBody('too_many_waits', 'This key already has the most long-polls open that it may hold.')
  }
  // Abort the wait when the client's connection closes before the response has been sent. Only the response's
  // 'close' is used: the request's fires as soon as its (empty) body has been read.
  const controller = new AbortController()
  const res = event.node.res
  const onClose = (): void => {
    if (!res.writableFinished) controller.abort()
  }
  res.on('close', onClose)
  try {
    const result = await readEvents(core, caller, { ...options, signal: controller.signal }, { clientAddress: event.context.clientAddress ?? null })
    if (!result.ok) {
      setResponseStatus(event, result.status)
      if (result.status === 503) setResponseHeader(event, 'retry-after', result.retryAfterSeconds)
      return errorBody(result.code, result.message)
    }
    return { events: result.events.map(serialiseEvent), next_after: result.nextAfter }
  }
  finally {
    res.off('close', onClose)
    release?.()
  }
})
