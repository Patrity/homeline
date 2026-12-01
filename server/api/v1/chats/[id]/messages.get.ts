import { readChat } from '../../../../../core/chats/read'
import { defineApiHandler, errorBody, failureBody, serialiseThreadItem } from '../../../../utils/respond'

const WHOLE = /^\d{1,15}$/

type Parsed = { ok: true; limit?: number; before?: number } | { ok: false; name: string }

/** `limit` and `before` as plain decimal digits, each given once. Other parameters are ignored. */
function parseQuery(query: Record<string, unknown>): Parsed {
  const out: { limit?: number; before?: number } = {}
  for (const name of ['limit', 'before'] as const) {
    const value = query[name]
    if (value === undefined) continue
    if (typeof value !== 'string' || !WHOLE.test(value)) return { ok: false, name }
    out[name] = Number(value)
  }
  return { ok: true, ...out }
}

export default defineApiHandler(async (event, caller, core) => {
  const chat = getRouterParam(event, 'id') ?? ''
  const parsed = parseQuery(getQuery(event))
  if (!parsed.ok) {
    setResponseStatus(event, 400)
    return errorBody('invalid', `${parsed.name} must be a whole number written in digits, given once.`)
  }
  const { ok: _ok, ...options } = parsed
  const result = await readChat(core, caller, chat, options, { clientAddress: event.context.clientAddress ?? null })
  if (!result.ok) return failureBody(event, result)
  return { messages: result.items.map(serialiseThreadItem), next_before: result.nextBefore }
})
