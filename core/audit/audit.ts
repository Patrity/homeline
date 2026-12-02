import { and, desc, eq, lt, sql, type SQL } from 'drizzle-orm'
import type { Core } from '../index'
import { audit } from '../db/schema'
import { newId } from '../ids'
import type { Caller, Recipient } from '../types'

export type Actor =
  | { kind: 'key' | 'oauth'; id: string; name: string }
  /** `id` is null for a failed sign-in, where no owner is known; `name` is then the attempted email, cut to 200 characters. */
  | { kind: 'owner'; id: string | null; name: string }
  | { kind: 'system' }

export interface AuditInput {
  actor: Actor
  action: 'message.send' | 'message.replay' | 'message.failed' | 'message.requeued' | 'message.corrected' | 'message.read' | 'me.read' | 'caller.create' | 'caller.update' | 'caller.revoke' | 'events.read' | 'chats.list' | 'chat.read' | 'reaction.add' | 'reaction.remove' | 'presence.typing' | 'presence.read' | 'request.limited' | 'retention.prune'
    | 'owner.sign_in' | 'owner.totp' | 'owner.totp_start' | 'owner.totp_enrol' | 'owner.password_change' | 'owner.sign_out' | 'owner.create' | 'owner.reset'
    | 'owner.callers_read' | 'owner.audit_read' | 'owner.status_read' | 'passthrough'
    | 'oauth.consent' | 'oauth.deny' | 'oauth.revoke'
  result: 'ok' | 'refused' | 'error'
  reason?: string
  to?: Recipient
  messageId?: string
  /** Outbound text only. Inbound text is never stored here. */
  text?: string
  clientAddress?: string | null
  detail?: Record<string, unknown>
}

export interface AuditEntry extends AuditInput {
  id: string
  at: Date
}

const DEFAULT_LIMIT = 100
const MAX_LIMIT = 1000

export function actorOf(caller: Caller): Actor {
  return { kind: caller.kind, id: caller.id, name: caller.name }
}

export function recordAudit(core: Core, input: AuditInput): AuditEntry {
  const id = newId('aud')
  const at = core.clock()
  core.db.insert(audit).values({
    id,
    at: at.getTime(),
    actorKind: input.actor.kind,
    actorId: input.actor.kind === 'system' ? null : input.actor.id,
    actorName: input.actor.kind === 'system' ? 'system' : input.actor.name,
    action: input.action,
    result: input.result,
    reason: input.reason ?? null,
    toKind: input.to?.kind ?? null,
    toValue: input.to ? (input.to.kind === 'address' ? input.to.address : input.to.chatId) : null,
    messageId: input.messageId ?? null,
    text: input.text ?? null,
    clientAddress: input.clientAddress ?? null,
    detail: input.detail === undefined ? null : JSON.stringify(input.detail),
  }).run()
  return { ...input, id, at }
}

type AuditRow = typeof audit.$inferSelect

function toEntry(row: AuditRow): AuditEntry {
  const entry: AuditEntry = {
    id: row.id,
    at: new Date(row.at),
    actor: row.actorKind === 'system'
      ? { kind: 'system' }
      : row.actorKind === 'owner'
        ? { kind: 'owner', id: row.actorId, name: row.actorName }
        : { kind: row.actorKind, id: row.actorId ?? '', name: row.actorName },
    action: row.action as AuditEntry['action'],
    result: row.result,
  }
  if (row.reason !== null) entry.reason = row.reason
  if (row.toKind !== null && row.toValue !== null) entry.to = row.toKind === 'group' ? { kind: 'group', chatId: row.toValue } : { kind: 'address', address: row.toValue }
  if (row.messageId !== null) entry.messageId = row.messageId
  if (row.text !== null) entry.text = row.text
  if (row.clientAddress !== null) entry.clientAddress = row.clientAddress
  if (row.detail !== null) entry.detail = JSON.parse(row.detail) as Record<string, unknown>
  return entry
}

/** Newest first. Entries with the same timestamp keep their recording order (newest first) via rowid. */
export function listAudit(core: Core, filter: { actorId?: string; action?: string; limit?: number; before?: Date } = {}): AuditEntry[] {
  const conditions: SQL[] = []
  if (filter.actorId !== undefined) conditions.push(eq(audit.actorId, filter.actorId))
  if (filter.action !== undefined) conditions.push(eq(audit.action, filter.action))
  if (filter.before !== undefined) conditions.push(lt(audit.at, filter.before.getTime()))
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT)
  return core.db.select().from(audit)
    .where(conditions.length ? and(...conditions) : undefined)
    .orderBy(desc(audit.at), sql`rowid desc`)
    .limit(limit)
    .all()
    .map(toEntry)
}
