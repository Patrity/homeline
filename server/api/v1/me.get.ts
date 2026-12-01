import { whoami } from '../../../core/messages/send'
import { defineApiHandler } from '../../utils/respond'

export default defineApiHandler((event, caller, core) => {
  const me = whoami(core, caller, { clientAddress: event.context.clientAddress ?? null })
  return {
    name: me.name,
    kind: me.kind,
    permissions: me.permissions,
    anyone: me.anyone,
    recipients: me.recipients,
    limits: { rate_per_minute: me.limits.ratePerMinute, daily_cap: me.limits.dailyCap, max_length: me.limits.maxLength },
    prefix: me.prefix,
    expires_at: me.expiresAt ? me.expiresAt.toISOString() : null,
    usage: { messages_today: me.usage.messagesToday, tapbacks_today: me.usage.tapbacksToday, last_minute: me.usage.lastMinute },
  }
})
