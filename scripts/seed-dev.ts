/**
 * Helpers for exercising the owner's pages on a local development server. Never for a real deployment: every
 * command refuses to run unless the backend is the fake and the base URL is on this machine.
 *
 *   pnpm seed:dev owner           create owner@example.com with the fixed local password below, TOTP not enrolled
 *   pnpm seed:dev totp <secret>   print the current six-digit code for an otpauth:// URI or a base32 secret
 *
 * Run it with the same HOMELINE_* variables as the development server, so it opens the same database.
 */
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { eq } from 'drizzle-orm'
import { ConfigError, loadConfig } from '../core/config'
import { session, user } from '../core/db/schema'
import { createCore, type Core } from '../core/index'
import { createAuth } from '../server/utils/auth'
import { totp } from '../server/testing/totp'
import { deleteOwner } from './owner'

type Env = Record<string, string | undefined>

interface Io {
  out(line: string): void
  err(line: string): void
}

export const LOCAL_OWNER_EMAIL = 'owner@example.com'
/** Written here on purpose: this account exists only on a local server with the fake backend. */
export const LOCAL_OWNER_PASSWORD = 'local-dev-password'

const OK = 0
const REFUSED = 1
const USAGE = 64

const USAGE_TEXT = [
  'Usage: pnpm seed:dev <command>   (only with HOMELINE_BACKEND=fake and a 127.0.0.1 or localhost base URL)',
  '  owner            replace any owner with owner@example.com, TOTP not enrolled',
  '  totp <secret>    print the current code for an otpauth:// URI or a base32 secret',
  '  inbound          not available: the fake backend lives inside the server process',
]

const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost'])

/** Whether the environment names a local server with the fake backend; the reason when it does not. */
export function localOnly(env: Env): { ok: true } | { ok: false; reason: string } {
  if (env.HOMELINE_BACKEND !== 'fake') return { ok: false, reason: 'HOMELINE_BACKEND must be "fake": this script is for a local development server only.' }
  let host: string
  try {
    host = new URL(env.HOMELINE_BASE_URL ?? '').hostname
  }
  catch {
    return { ok: false, reason: 'HOMELINE_BASE_URL must be set to the local server, such as http://127.0.0.1:4788.' }
  }
  if (!LOCAL_HOSTS.has(host)) return { ok: false, reason: 'HOMELINE_BASE_URL must point at 127.0.0.1 or localhost: this script is for a local development server only.' }
  return { ok: true }
}

/** The RFC 6238 code at `at` for an otpauth:// URI, or for a bare base32 secret (any case, spaces allowed). */
export function totpCode(input: string, at = Date.now()): string {
  const trimmed = input.trim()
  if (trimmed.startsWith('otpauth://')) return totp(trimmed, at)
  const secret = trimmed.replace(/\s+/g, '').toUpperCase()
  if (!/^[A-Z2-7]+=*$/.test(secret)) throw new Error('not a base32 secret')
  return totp(`otpauth://totp/x?secret=${secret}`, at)
}

async function seedOwner(core: Core, io: Io): Promise<number> {
  for (const row of core.db.select().from(user).all()) deleteOwner(core, row.id, row.email)
  const result = await createAuth(core, { allowSignUp: true }).api.signUpEmail({
    body: { email: LOCAL_OWNER_EMAIL, password: LOCAL_OWNER_PASSWORD, name: 'Owner' },
  })
  // Sign-up opens a session nobody holds; the pages sign in for a real one.
  core.db.delete(session).where(eq(session.userId, result.user.id)).run()
  io.out(`Owner:    ${LOCAL_OWNER_EMAIL}`)
  io.out(`Password: ${LOCAL_OWNER_PASSWORD}`)
  io.out('TOTP is not enrolled: the setup page asks for it at the first sign-in.')
  return OK
}

/** Runs one command. Returns the exit code. */
export async function runSeed(argv: string[], io: Io, env: Env): Promise<number> {
  const [command, arg, ...extra] = argv
  const valid = (command === 'owner' && arg === undefined)
    || (command === 'totp' && arg !== undefined && extra.length === 0)
    || (command === 'inbound' && arg === undefined)
  if (!valid) {
    USAGE_TEXT.forEach(l => io.err(l))
    return USAGE
  }
  const local = localOnly(env)
  if (!local.ok) {
    io.err(local.reason)
    return REFUSED
  }
  if (command === 'totp') {
    try {
      io.out(totpCode(arg!))
      return OK
    }
    catch {
      io.err('That is neither an otpauth:// URI nor a base32 secret.')
      return REFUSED
    }
  }
  if (command === 'inbound') {
    io.err('Not available: the fake backend\'s messages live inside the server process, so another process cannot add to them.')
    return REFUSED
  }

  let core: Core
  try {
    core = createCore({ config: loadConfig({ ...env, HOMELINE_BACKEND: 'fake' }) })
  }
  catch (error) {
    if (error instanceof ConfigError) {
      io.err(error.message)
      return REFUSED
    }
    throw error
  }
  try {
    io.err(`Data directory: ${core.config.dataDir}`)
    return await seedOwner(core, io)
  }
  finally {
    core.db.$client.close()
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  }
  catch {
    return false
  }
}

if (isEntryPoint()) {
  runSeed(process.argv.slice(2), { out: line => console.log(line), err: line => console.error(line) }, process.env).then(
    (code) => { process.exitCode = code },
    (error: unknown) => {
      console.error(`The seed command failed: ${error instanceof Error ? error.name : 'unknown error'}`)
      process.exitCode = 1
    },
  )
}
