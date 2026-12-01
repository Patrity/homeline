import { listAudit, recordAudit, type AuditEntry } from '../../../core/audit/audit'
import { defineOwnerHandler, ownerActor } from '../../utils/owner'
import { errorBody, recipientText } from '../../utils/respond'

const WHOLE = /^\d{1,15}$/
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200

function serialiseEntry(e: AuditEntry) {
  return {
    id: e.id,
    at: e.at.toISOString(),
    actor: e.actor.kind === 'system' ? { kind: 'system', id: null, name: 'system' } : { kind: e.actor.kind, id: e.actor.id, name: e.actor.name },
    action: e.action,
    result: e.result,
    reason: e.reason ?? null,
    to: e.to ? recipientText(e.to) : null,
    message_id: e.messageId ?? null,
    // What a caller asked to send is kept in the log and shown to the owner; inbound text is never stored.
    text: e.text ?? null,
    client_address: e.clientAddress ?? null,
    detail: e.detail ?? null,
  }
}

export default defineOwnerHandler((event, owner, core) => {
  const query = getQuery(event)
  const bad = (message: string) => {
    setResponseStatus(event, 400)
    return errorBody('invalid', message)
  }
  for (const name of ['caller', 'action']) {
    if (query[name] !== undefined && (typeof query[name] !== 'string' || query[name] === '')) return bad(`${name} must be given once, as text`)
  }
  for (const name of ['before', 'limit']) {
    if (query[name] !== undefined && (typeof query[name] !== 'string' || !WHOLE.test(query[name]))) return bad(`${name} must be a whole number written in digits, given once`)
  }
  const limit = query.limit === undefined ? DEFAULT_LIMIT : Number(query.limit)
  if (limit < 1 || limit > MAX_LIMIT) return bad(`limit must be from 1 to ${MAX_LIMIT}`)
  const before = query.before === undefined ? undefined : new Date(Number(query.before))
  if (before !== undefined && !Number.isFinite(before.getTime())) return bad('before is not a time')

  // One more than the page, to see whether another page follows.
  const found = listAudit(core, {
    ...(query.caller !== undefined ? { actorId: query.caller as string } : {}),
    ...(query.action !== undefined ? { action: query.action as string } : {}),
    ...(before !== undefined ? { before } : {}),
    limit: limit + 1,
  })
  let page = found.slice(0, limit)
  if (found.length > limit) {
    // `before` compares whole milliseconds, so a page that ended in the middle of one would lose the rest of it:
    // the entries of the last millisecond go to the next page, unless the whole page is that one millisecond.
    const edge = page[page.length - 1]!.at.getTime()
    const trimmed = page.filter(e => e.at.getTime() !== edge)
    if (trimmed.length > 0 && found[limit]!.at.getTime() === edge) page = trimmed
  }
  const nextBefore = found.length > limit ? page[page.length - 1]!.at.getTime() : null

  // The first page records that the owner read the log; paging further does not, so reading cannot grow the log.
  if (before === undefined) {
    recordAudit(core, {
      actor: ownerActor(owner), action: 'owner.audit_read', result: 'ok', clientAddress: event.context.clientAddress ?? null,
      detail: { count: page.length },
    })
  }
  return { entries: page.map(serialiseEntry), next_before: nextBefore }
})
