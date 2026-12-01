import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { CallerError, createCaller, getCallerByName, listCallers, revokeCaller, updateCaller, type CallerInput } from '../core/callers/callers'
import { ConfigError, loadConfig } from '../core/config'
import { createCore } from '../core/index'
import { parseRecipient } from '../core/addresses'
import { READING_PERMISSIONS, SENDING_PERMISSIONS, type Caller, type Permission, type Recipient } from '../core/types'

interface Io {
  out(line: string): void
  err(line: string): void
  env: Record<string, string | undefined>
}

const OK = 0
const REFUSED = 1
const USAGE = 64

const USAGE_TEXT = [
  'Usage: pnpm key <command>',
  '  create <name> [options]   create a key; it is shown once',
  '  list                      list callers',
  '  show <name>               show one caller (never the key)',
  '  set <name> [options]      change the options given; --to replaces the whole list',
  '  revoke <name>             revoke a caller',
  'Options: --may send,react,presence,read,events  --to <address-or-chat:id> (repeatable)  --anyone',
  '         --per-minute N  --per-day N  --max-length N  --prefix TEXT  --expires ISO-DATE',
]

const OPTIONS = {
  may: { type: 'string' },
  to: { type: 'string', multiple: true },
  anyone: { type: 'boolean' },
  'per-minute': { type: 'string' },
  'per-day': { type: 'string' },
  'max-length': { type: 'string' },
  prefix: { type: 'string' },
  expires: { type: 'string' },
} as const

const ALL_PERMISSIONS: readonly string[] = [...SENDING_PERMISSIONS, ...READING_PERMISSIONS]

class UsageError extends Error {}

function whole(flag: string, value: string): number {
  if (!/^\d+$/.test(value)) throw new UsageError(`${flag} needs a whole number`)
  return Number(value)
}

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values']

/** Turns parsed flags into a caller patch. Only the flags given appear in it. */
function toInput(values: Values): Partial<CallerInput> {
  if (values.anyone && values.to !== undefined && values.to.length > 0) throw new UsageError('--anyone cannot be combined with --to')
  const input: Partial<CallerInput> = {}
  if (values.may !== undefined) {
    const list = values.may.split(',').map(p => p.trim()).filter(Boolean)
    const unknown = list.find(p => !ALL_PERMISSIONS.includes(p))
    if (unknown) throw new UsageError(`unknown permission "${unknown}"; use ${ALL_PERMISSIONS.join(', ')}`)
    input.permissions = list as Permission[]
  }
  if (values.to !== undefined) {
    const recipients: Recipient[] = []
    for (const raw of values.to) {
      const parsed = parseRecipient(raw)
      if (!parsed.ok) {
        throw new CallerError('invalid', `"${raw}" is not a usable recipient. Phone numbers must be in E.164 form, for example +15555550100; a group is chat:<id>`)
      }
      recipients.push(parsed.recipient)
    }
    input.recipients = recipients
  }
  if (values.anyone) input.anyone = true
  else if (values.to !== undefined) input.anyone = false
  if (values['per-minute'] !== undefined) input.ratePerMinute = whole('--per-minute', values['per-minute'])
  if (values['per-day'] !== undefined) input.dailyCap = whole('--per-day', values['per-day'])
  if (values['max-length'] !== undefined) input.maxLength = whole('--max-length', values['max-length'])
  if (values.prefix !== undefined) input.prefix = values.prefix === '' ? null : values.prefix
  if (values.expires !== undefined) {
    const date = new Date(values.expires)
    if (!/^\d{4}-\d{2}-\d{2}/.test(values.expires) || Number.isNaN(date.getTime())) {
      throw new UsageError('--expires needs an ISO date or date-time, for example 2027-01-31')
    }
    input.expiresAt = date
  }
  return input
}

function describeRecipients(caller: Caller): string {
  if (caller.anyone) return 'anyone'
  return String(caller.recipients.length)
}

function state(caller: Caller, now: Date): string[] {
  const flags: string[] = []
  if (caller.revokedAt) flags.push('revoked')
  if (caller.expiresAt && caller.expiresAt.getTime() <= now.getTime()) flags.push('expired')
  return flags
}

const ANYONE_WARNING = 'Warning: this key may message anyone.'

function showLines(caller: Caller, now: Date): string[] {
  const recipients = caller.anyone
    ? ['anyone']
    : caller.recipients.map(r => (r.kind === 'address' ? r.address : `chat:${r.chatId}`))
  const flags = state(caller, now)
  return [
    `Name:         ${caller.name}`,
    `Id:           ${caller.id}`,
    `Status:       ${flags.length ? flags.join(', ') : 'active'}`,
    `Permissions:  ${[...caller.permissions].join(', ') || '(none)'}`,
    `Talk to:      ${recipients.join(', ') || '(none)'}`,
    `Per minute:   ${caller.ratePerMinute}`,
    `Per day:      ${caller.dailyCap}`,
    `Max length:   ${caller.maxLength}`,
    `Prefix:       ${caller.prefix ?? '(none)'}`,
    `Expires:      ${caller.expiresAt?.toISOString() ?? 'never'}`,
    ...(caller.permissions.has('events') ? [`Events from:  ${caller.eventsCursor}`] : []),
    `Created:      ${caller.createdAt.toISOString()}`,
    `Last used:    ${caller.lastUsedAt?.toISOString() ?? 'never'}`,
  ]
}

/** Runs one command against the database in the configured data directory. Returns the exit code. */
export function runKeyCommand(argv: string[], io: Io): number {
  let parsed
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true })
  } catch (error) {
    io.err((error as Error).message)
    USAGE_TEXT.forEach(l => io.err(l))
    return USAGE
  }
  const [command, name, ...extra] = parsed.positionals
  const needsName = command === 'create' || command === 'show' || command === 'set' || command === 'revoke'
  const takesOptions = command === 'create' || command === 'set'
  const hasOptions = Object.keys(parsed.values).length > 0
  if (!['create', 'list', 'show', 'set', 'revoke'].includes(command ?? '') || (needsName && !name) || extra.length > 0 || (!needsName && name !== undefined) || (hasOptions && !takesOptions)) {
    USAGE_TEXT.forEach(l => io.err(l))
    return USAGE
  }

  let input: Partial<CallerInput> = {}
  if (takesOptions) {
    try {
      input = toInput(parsed.values)
    } catch (error) {
      if (error instanceof UsageError) {
        io.err(error.message)
        return USAGE
      }
      if (error instanceof CallerError) {
        io.err(error.message)
        return REFUSED
      }
      throw error
    }
  }

  // Never contacts BlueBubbles: the fake backend only lets the Core be built without a password.
  let core
  try {
    const config = loadConfig({ ...io.env, HOMELINE_BACKEND: 'fake' })
    // A key lives in one database. Saying which one makes a key made in the wrong place visible at once.
    io.err(`Data directory: ${config.dataDir}`)
    core = createCore({ config })
  } catch (error) {
    if (error instanceof ConfigError) {
      io.err(error.message)
      return REFUSED
    }
    throw error
  }
  try {
    const now = core.clock()
    if (command === 'list') {
      for (const c of listCallers(core)) {
        const flags = state(c, now)
        io.out([c.name, [...c.permissions].join(',') || '-', describeRecipients(c), ...flags].join('  '))
      }
      return OK
    }
    if (command === 'create') {
      const { caller, key } = createCaller(core, { ...input, name: name!, kind: 'key' })
      showLines(caller, now).forEach(l => io.out(l))
      if (caller.anyone) io.err(ANYONE_WARNING)
      io.out(`Key (shown once): ${key}`)
      return OK
    }
    const existing = getCallerByName(core, name!)
    if (!existing) {
      io.err(`not_found: no caller named "${name}"`)
      return REFUSED
    }
    if (command === 'show') {
      showLines(existing, now).forEach(l => io.out(l))
    } else if (command === 'set') {
      const updated = updateCaller(core, existing.id, input)
      showLines(updated, now).forEach(l => io.out(l))
      if (updated.anyone) io.err(ANYONE_WARNING)
    } else {
      showLines(revokeCaller(core, existing.id), now).forEach(l => io.out(l))
    }
    return OK
  } catch (error) {
    if (error instanceof CallerError) {
      io.err(error.message)
      return REFUSED
    }
    throw error
  } finally {
    core.db.$client.close()
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  process.exitCode = runKeyCommand(process.argv.slice(2), {
    out: line => console.log(line),
    err: line => console.error(line),
    env: process.env,
  })
}
