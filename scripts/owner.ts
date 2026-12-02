import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { realpathSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import { recordAudit } from '../core/audit/audit'
import { endEveryConnection, type EndedConnections } from '../core/callers/callers'
import { ConfigError, loadConfig, webAppEnabled } from '../core/config'
import { account, session, twoFactor, user, verification } from '../core/db/schema'
import { createCore, type Core } from '../core/index'
import { createAuth } from '../server/utils/auth'

interface Io {
  out(line: string): void
  err(line: string): void
  isTTY: boolean
  confirm(prompt: string): Promise<string>
}

type Env = Record<string, string | undefined>

const OK = 0
const REFUSED = 1
const USAGE = 64

const USAGE_TEXT = [
  'Usage: pnpm owner <command>',
  '  create <email>   create the owner account; the password is shown once',
  '  reset            delete the owner account and end every application connection (lost password or',
  '                   authenticator, or a changed HOMELINE_AUTH_SECRET), then run create again',
  '  show             say whether an owner exists, its email and whether TOTP is enrolled',
]

/** A plain check that the text is one address with a domain; the mail is never sent, so nothing stricter is needed. */
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function ownerRows(core: Core) {
  return core.db.select().from(user).all()
}

/** Removes every row that belongs to the owner, in one transaction. Keys and all other data are untouched. */
export function deleteOwner(core: Core, userId: string, email: string, alsoInTransaction?: () => void): void {
  // drizzle's better-sqlite3 transactions are synchronous: nothing in here may await.
  core.db.transaction((tx) => {
    tx.delete(session).where(eq(session.userId, userId)).run()
    tx.delete(twoFactor).where(eq(twoFactor.userId, userId)).run()
    tx.delete(account).where(eq(account.userId, userId)).run()
    tx.delete(verification).where(eq(verification.identifier, email)).run()
    tx.delete(user).where(eq(user.id, userId)).run()
    // Runs on the same connection, so it commits or rolls back with the deletions.
    alsoInTransaction?.()
  })
}

async function create(core: Core, email: string, io: Io): Promise<number> {
  const { config } = core
  if (!webAppEnabled(config)) {
    const missing = [config.baseUrl === null ? 'HOMELINE_BASE_URL' : null, config.authSecret === null ? 'HOMELINE_AUTH_SECRET' : null].filter(Boolean)
    io.err(`The web app is off: ${missing.join(' and ')} must be set before an owner can be created.`)
    return REFUSED
  }
  if (!EMAIL.test(email)) {
    io.err('That is not an email address.')
    return REFUSED
  }
  if (ownerRows(core).length > 0) {
    io.err('An owner already exists. Run reset first if the password or authenticator is lost.')
    return REFUSED
  }
  const password = randomBytes(24).toString('base64url')
  const startedAt = Date.now()
  let created: { id: string; email: string } | undefined
  try {
    const result = await createAuth(core, { allowSignUp: true }).api.signUpEmail({ body: { email, password, name: 'Owner' } })
    created = { id: result.user.id, email: result.user.email }
    // Sign-up opens a session nobody holds; the owner signs in for a real one.
    core.db.delete(session).where(eq(session.userId, created.id)).run()
    recordAudit(core, { actor: { kind: 'system' }, action: 'owner.create', result: 'ok', detail: { email: created.email } })
  } catch {
    // Nothing is printed but this line, and no partial account stays behind.
    // Whatever failed, the user row must not stay: without a printed password it could never be used.
    // Only a row this run made is removed: one with this email, created since this run began. An account that
    // another run of the command made meanwhile is never touched.
    try {
      const left = created ?? ownerRows(core).find(row => row.email === email.toLowerCase() && row.createdAt.getTime() >= startedAt - 1000)
      if (left) {
        try {
          deleteOwner(core, left.id, left.email)
        } catch {
          core.db.delete(user).where(eq(user.id, left.id)).run()
        }
      }
    } catch {
      // The database itself is failing; the line below is all that is said.
    }
    io.err('The owner account could not be created. Nothing was changed.')
    return REFUSED
  }
  io.out(`Owner:    ${created.email}`)
  io.out(`Password: ${password}`)
  io.out('The password is shown once. Two-factor sign-in (TOTP) is set up the first time the owner signs in.')
  return OK
}

async function reset(core: Core, io: Io): Promise<number> {
  const [owner] = ownerRows(core)
  if (!owner) {
    io.err('There is no owner account to reset.')
    return REFUSED
  }
  const typed = (await io.confirm(`This deletes the owner account and its sessions, and ends every application connection. Type the owner's email (${owner.email}) to confirm: `)).trim()
  if (typed.toLowerCase() !== owner.email.toLowerCase()) {
    io.err('That does not match. Nothing was deleted.')
    return REFUSED
  }
  // One transaction: the connections end, the owner goes, and the audit entry is written, or none of it happens. The
  // connections end first, before deleting the owner removes the library's rows that point at it.
  let ended: EndedConnections | undefined
  core.db.transaction(() => {
    ended = endEveryConnection(core)
    deleteOwner(core, owner.id, owner.email, () => {
      recordAudit(core, { actor: { kind: 'system' }, action: 'owner.reset', result: 'ok', detail: { email: owner.email, ...ended } })
    })
  })
  io.out('The owner account was deleted. Run create to make a new owner.')
  const connections = ended!.connections
  io.out(connections === 1
    ? 'The one application connection was ended, with its tokens and the signing keys: the application must connect again.'
    : `${connections} application connections were ended, with their tokens and the signing keys: each application must connect again.`)
  io.out('Keys and all other data are untouched.')
  return OK
}

function show(core: Core, io: Io): number {
  const [owner] = ownerRows(core)
  if (!owner) {
    io.out('Owner:  none')
    return OK
  }
  io.out(`Owner:  ${owner.email}`)
  io.out(`TOTP:   ${owner.twoFactorEnabled ? 'enrolled' : 'not enrolled'}`)
  return OK
}

/** Runs one command against the database in the configured data directory. Returns the exit code. */
export async function runOwner(argv: string[], io: Io, env: Env): Promise<number> {
  const [command, arg, ...extra] = argv
  const valid = (command === 'create' && arg !== undefined && extra.length === 0)
    || ((command === 'reset' || command === 'show') && arg === undefined)
  if (!valid) {
    USAGE_TEXT.forEach(l => io.err(l))
    return USAGE
  }
  if ((command === 'create' || command === 'reset') && !io.isTTY) {
    io.err(`${command} needs a terminal: run it yourself, not from a script or a pipe.`)
    return REFUSED
  }

  // Never contacts BlueBubbles: the fake backend only lets the Core be built without a password.
  let core: Core
  try {
    core = createCore({ config: loadConfig({ ...env, HOMELINE_BACKEND: 'fake' }) })
  } catch (error) {
    if (error instanceof ConfigError) {
      io.err(error.message)
      return REFUSED
    }
    throw error
  }
  try {
    io.err(`Data directory: ${core.config.dataDir}`)
    if (command === 'create') return await create(core, arg!, io)
    if (command === 'reset') return await reset(core, io)
    return show(core, io)
  } finally {
    core.db.$client.close()
  }
}

async function confirmOnTerminal(prompt: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    // End of input (Ctrl-D, a closed stdin) settles nothing in readline: it counts as an empty answer, which matches nothing.
    return await Promise.race([rl.question(prompt), once(rl, 'close').then(() => '')])
  } finally {
    rl.close()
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
  runOwner(
    process.argv.slice(2),
    { out: line => console.log(line), err: line => console.error(line), isTTY: process.stdout.isTTY === true, confirm: confirmOnTerminal },
    process.env,
  ).then(
    (code) => { process.exitCode = code },
    () => {
      // One plain line: an unexpected error's text could quote what was being written.
      console.error('The owner command failed unexpectedly.')
      process.exitCode = 1
    },
  )
}
