# Homeline Core and Sending Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A service key can send a text through Homeline with one HTTP request, subject to its limits, with every attempt audited and queued sends surviving a restart.

**Architecture:** One Nuxt 4 application. All logic lives in `core/`, which imports nothing from Nuxt, Nitro or h3; server routes are thin adapters over core functions. BlueBubbles is reached only through `core/backend/`, which has a real HTTP implementation and an in-process fake with the same interface. State is one SQLite file.

**Tech Stack:** Node 22 LTS, pnpm, TypeScript (strict), Nuxt 4, drizzle-orm with better-sqlite3, drizzle-kit, Vitest, ESLint.

**Spec:** `docs/superpowers/specs/2026-11-30-homeline-design.md`

**This is plan 1 of 7.** The spec's build order has seven steps that each stand alone; each gets its own plan. Three things the spec lists under step 1 are moved, because they need parts built later:

| Moved | To | Why |
|---|---|---|
| Owner bootstrap command | Plan 4 (web app) | It creates a better-auth account. Nothing in this plan needs an owner: keys are made with the command-line tool in Task 12 |
| Attachments on `POST /messages` | Plan 3 (reads, tapbacks, presence) | Multipart upload and on-disk storage are separate from the text path |
| `delivered` status | Plan 2 (inbound) | It comes from the feed |

A decision the spec left to the builder, made here: **keys live in Homeline's own `callers` table**, not in better-auth's API-key plugin. A key and an OAuth connection are the same thing inside Homeline, so one table holds both, and `core/` stays free of the auth library.

## Global Constraints

- The repository is public. No hostname, domain, IP address, phone number, email address, Apple ID, password, key or token of any real deployment appears in any committed file. Examples use `example.com`, `+15555550100` and `192.0.2.10`. Read the diff for these before every commit.
- Commit messages carry no co-author line and no mention of an AI model or tool. Commit locally only. Never push and never create a remote.
- Package manager is `pnpm`. Node is 22 LTS.
- Nothing under `core/` imports from `nuxt`, `nitropack`, `nitro`, `h3`, `#imports`, `#app` or `~/server`. ESLint enforces it.
- Supported BlueBubbles is 1.9.12 and later. On an older server Homeline refuses messaging calls.
- No test sends through a real BlueBubbles server unless `HOMELINE_TEST_RECIPIENT` is set, and then only to that recipient, with text that starts `[homeline test]`.
- No credential of Homeline's is ever accepted from a URL.
- Inbound and outbound message text is data. It is never logged to the process log; outbound text is stored only in the `messages` and `audit` tables.
- The BlueBubbles password is read from configuration and never written to the database or any log.
- Secrets are never printed. A new key is printed exactly once, by the command that creates it.
- A change is not done until it has been run, not only type-checked.

## Review Focus

Inputs the spec implies but does not spell out, most likely first. Each has a test in the task named.

1. **A phone number in a local format** (`555-555-0100`, `(555) 555-0100`, no `+`). Expected: refused with 400 and a message that names E.164. It must never be guessed into a country or silently fail to match a list. Task 3.
2. **The process is killed between "BlueBubbles accepted the send" and "Homeline recorded it".** Expected after restart: the message is found in BlueBubbles and marked `sent`; it is not sent a second time. Task 8.
3. **Two requests with the same `Idempotency-Key` arrive at the same moment.** Expected: one message exists and both responses describe it. Task 9.
4. **BlueBubbles answers with something that is not its JSON envelope** (an HTML error page, an empty body, a connection reset), or does not answer. Expected: classified retryable or ambiguous; the process does not crash and the message stays queued. Task 10.
5. **The daily cap across midnight and across a daylight-saving change.** Expected: the count resets at local midnight on a 23-hour and a 25-hour day, and `Retry-After` is the number of seconds to that midnight. Task 5.

---

## File Structure

```
package.json  pnpm-lock.yaml  tsconfig.json  nuxt.config.ts
vitest.config.ts  eslint.config.mjs  drizzle.config.ts
LICENSE  .env.example
bin/homeline.mjs                  production launcher: applies listen defaults, starts the built server
app/app.vue                       placeholder page ("Homeline is running"); the web app is plan 4
core/
  index.ts                        createCore(), the Core type, re-exports
  types.ts                        Permission, Address, Recipient, Caller, Message, statuses
  config.ts                       loadConfig(env)
  ids.ts                          newId(prefix)
  clock.ts                        Clock type, local-day helpers
  testing.ts                      createTestCore() for tests: in-memory DB, fake backend, fixed clock
  db/client.ts                    openDb(path), migrate(db)
  db/schema.ts                    drizzle tables
  db/migrations/                  generated SQL
  addresses.ts                    normaliseAddress, parseRecipient, recipientKey, recipientAllowed
  callers/keys.ts                 generateKey, hashKey
  callers/callers.ts              createCaller, updateCaller, revokeCaller, getCaller, listCallers, authenticateKey
  callers/limits.ts               checkSend, usageToday, recheckBeforeAttempt
  audit/audit.ts                  recordAudit, listAudit
  backend/types.ts                Backend, BackendInfo, SendOutcome, BackendUnavailable
  backend/fake.ts                 createFakeBackend()
  backend/health.ts               createHealth(): cached info, version gate
  backend/bluebubbles/client.ts   createBlueBubblesBackend()
  backend/bluebubbles/fixtures/   recorded responses
  messages/queue.ts               enqueue, attempt, tick, recoverInterrupted, backoff
  messages/send.ts                sendMessage, getMessage, whoami
  messages/idempotency.ts         lookupIdempotent, rememberIdempotent
server/
  plugins/core.ts                 builds the Core once, starts and stops the queue timer
  utils/core.ts                   useCore()
  utils/gate.ts                   runGate(): pure request gate
  utils/client-address.ts         clientAddress()
  utils/failures.ts               createFailureLimiter()
  utils/respond.ts                error envelope helpers, message serialiser
  middleware/gate.ts              calls runGate, attaches the caller
  api/health.get.ts
  api/v1/messages.post.ts
  api/v1/messages/[id].get.ts
  api/v1/me.get.ts
scripts/key.ts                    command-line tool: create, list, show, set, revoke
scripts/record-fixtures.ts        records BlueBubbles responses for Task 13
```

Tests sit beside the file they test as `*.test.ts`.

---

### Task 1: Skeleton, configuration and launcher

**Files:**
- Create: `package.json`, `tsconfig.json`, `nuxt.config.ts`, `vitest.config.ts`, `eslint.config.mjs`, `LICENSE`, `.env.example`, `app/app.vue`, `bin/homeline.mjs`, `core/config.ts`, `core/config.test.ts`, `server/api/health.get.ts`
- Modify: `README.md` (replace "There is no code yet" with a "Development" section: `pnpm install`, `pnpm dev`, `pnpm test`), `CLAUDE.md` (status line: "Building. See `docs/superpowers/plans/`.")

**Interfaces:**
- Produces:

```ts
// core/config.ts
export interface Config {
  host: string                 // HOMELINE_HOST, default '127.0.0.1'
  port: number                 // HOMELINE_PORT, default 4747
  baseUrl: string | null       // HOMELINE_BASE_URL, default null
  dataDir: string              // HOMELINE_DATA_DIR, default './data'
  backend: 'bluebubbles' | 'fake'   // HOMELINE_BACKEND, default 'bluebubbles'
  blueBubblesUrl: string       // BLUEBUBBLES_URL, default 'http://127.0.0.1:1234'
  blueBubblesPassword: string  // BLUEBUBBLES_PASSWORD, required when backend is 'bluebubbles'
  trustedProxies: string[]     // HOMELINE_TRUSTED_PROXIES, comma-separated IPs, default []
  defaultExpirySeconds: number // HOMELINE_DEFAULT_EXPIRY_SECONDS, default 3600
  maxExpirySeconds: number     // HOMELINE_MAX_EXPIRY_SECONDS, default 86400
  testRecipient: string | null // HOMELINE_TEST_RECIPIENT, default null
}
export class ConfigError extends Error {}
export function loadConfig(env: Record<string, string | undefined>): Config
/** Startup warnings: currently one, when blueBubblesUrl is neither loopback nor https. */
export function configWarnings(config: Config): string[]
```

- [ ] **Step 1: Create the project.** `pnpm init`, then add `nuxt` (major 4), `drizzle-orm`, `better-sqlite3`; dev: `typescript`, `vitest`, `@nuxt/eslint`, `eslint`, `drizzle-kit`, `@types/better-sqlite3`, `tsx`. Scripts: `dev` (`nuxt dev --host 127.0.0.1`), `build` (`nuxt build`), `start` (`node bin/homeline.mjs`), `test` (`vitest run`), `lint` (`eslint .`), `typecheck` (`nuxt typecheck`), `db:generate` (`drizzle-kit generate`), `key` (`tsx scripts/key.ts`). Set `"license": "MIT"`, `"private": true`, `"type": "module"`, `"engines": { "node": ">=22" }`. Write the standard MIT text to `LICENSE` with the copyright line `Copyright (c) 2026 Homeline contributors`.

- [ ] **Step 2: Add the import boundary to `eslint.config.mjs`.** For `core/**/*.ts`, `no-restricted-imports` with patterns `nuxt`, `nuxt/*`, `nitropack`, `nitropack/*`, `nitro`, `nitro/*`, `h3`, `#imports`, `#app`, `~/server/*`, `~~/server/*`.

- [ ] **Step 3: Write the failing test** in `core/config.test.ts`

```ts
import { describe, expect, it } from 'vitest'
import { ConfigError, configWarnings, loadConfig } from './config'

describe('loadConfig', () => {
  it('applies the defaults', () => {
    const c = loadConfig({ BLUEBUBBLES_PASSWORD: 'x' })
    expect(c).toMatchObject({
      host: '127.0.0.1', port: 4747, baseUrl: null, dataDir: './data', backend: 'bluebubbles',
      blueBubblesUrl: 'http://127.0.0.1:1234', trustedProxies: [],
      defaultExpirySeconds: 3600, maxExpirySeconds: 86400, testRecipient: null,
    })
  })
  it('requires the BlueBubbles password for the real backend', () => {
    expect(() => loadConfig({})).toThrow(ConfigError)
    expect(() => loadConfig({ HOMELINE_BACKEND: 'fake' })).not.toThrow()
  })
  it('never puts the password in an error message', () => {
    try { loadConfig({ BLUEBUBBLES_PASSWORD: 'hunter2', HOMELINE_PORT: 'abc' }) }
    catch (e) { expect(String(e)).not.toContain('hunter2') }
  })
  it('rejects a port that is not 1-65535 and an expiry default above the maximum', () => {
    expect(() => loadConfig({ BLUEBUBBLES_PASSWORD: 'x', HOMELINE_PORT: '70000' })).toThrow(ConfigError)
    expect(() => loadConfig({ BLUEBUBBLES_PASSWORD: 'x', HOMELINE_DEFAULT_EXPIRY_SECONDS: '90000' })).toThrow(ConfigError)
  })
  it('splits trusted proxies', () => {
    expect(loadConfig({ BLUEBUBBLES_PASSWORD: 'x', HOMELINE_TRUSTED_PROXIES: '192.0.2.10, 192.0.2.11' }).trustedProxies)
      .toEqual(['192.0.2.10', '192.0.2.11'])
  })
})

describe('configWarnings', () => {
  it('warns when BlueBubbles is neither loopback nor https', () => {
    expect(configWarnings(loadConfig({ BLUEBUBBLES_PASSWORD: 'x', BLUEBUBBLES_URL: 'http://192.0.2.10:1234' }))).toHaveLength(1)
    expect(configWarnings(loadConfig({ BLUEBUBBLES_PASSWORD: 'x' }))).toEqual([])
    expect(configWarnings(loadConfig({ BLUEBUBBLES_PASSWORD: 'x', BLUEBUBBLES_URL: 'https://bb.example.com' }))).toEqual([])
    expect(configWarnings(loadConfig({ BLUEBUBBLES_PASSWORD: 'x', BLUEBUBBLES_URL: 'http://[::1]:1234' }))).toEqual([])
  })
})
```

- [ ] **Step 4: Run it.** `pnpm vitest run core/config.test.ts`. Expected: FAIL, cannot find `./config`.

- [ ] **Step 5: Implement `core/config.ts`** to the interface above.

- [ ] **Step 6: Write `bin/homeline.mjs`.** Nitro's node server listens on all interfaces unless told otherwise, and the spec requires loopback by default. The launcher sets `process.env.NITRO_HOST ??= process.env.HOMELINE_HOST ?? '127.0.0.1'` and `process.env.NITRO_PORT ??= process.env.HOMELINE_PORT ?? '4747'`, then `await import('../.output/server/index.mjs')`.

- [ ] **Step 7: Write `server/api/health.get.ts`** returning `{ ok: true }` and nothing else, and `app/app.vue` with one line of text. Write `.env.example` listing every variable from `Config` with its default and a one-line comment, with the password value empty.

- [ ] **Step 8: Verify.**

Run: `pnpm test && pnpm lint && pnpm build && HOMELINE_BACKEND=fake node bin/homeline.mjs & sleep 2; curl -s http://127.0.0.1:4747/api/health; lsof -nP -iTCP:4747 -sTCP:LISTEN | tail -1; kill %1`
Expected: tests pass, lint clean, `{"ok":true}`, and the listener line shows `127.0.0.1:4747`, not `*:4747`.

- [ ] **Step 9: Commit.** `git add -A && git commit -m "chore: project skeleton, configuration and launcher"`

---

### Task 2: Database

**Files:**
- Create: `core/db/schema.ts`, `core/db/client.ts`, `core/db/client.test.ts`, `drizzle.config.ts`, `core/db/migrations/` (generated), `core/ids.ts`, `core/clock.ts`

**Interfaces:**
- Produces:

```ts
// core/db/client.ts
export type Db = BetterSQLite3Database<typeof schema>
/** Opens (creating if needed) the SQLite file, or ':memory:'. Sets journal_mode=WAL, foreign_keys=ON, busy_timeout=5000. */
export function openDb(path: string): Db
/** Applies every migration in core/db/migrations. Idempotent. */
export function migrate(db: Db): void

// core/ids.ts: prefix + '_' + 20 lower-case base32 characters from crypto.randomBytes
export function newId(prefix: 'clr' | 'msg' | 'aud'): string

// core/clock.ts
export type Clock = () => Date
/** Local midnight at or before `now`, in the process time zone. */
export function startOfLocalDay(now: Date): Date
/** The next local midnight strictly after `now`. */
export function nextLocalMidnight(now: Date): Date
```

Tables (all times are integer epoch milliseconds; booleans are integers):

| Table | Columns |
|---|---|
| `callers` | `id` pk, `name` unique not null, `kind` ('key'\|'oauth'), `key_hash` unique nullable, `permissions` (JSON array text), `anyone` int, `rate_per_minute` int, `daily_cap` int, `max_length` int, `prefix` nullable, `expires_at` nullable, `revoked_at` nullable, `created_at`, `last_used_at` nullable |
| `caller_recipients` | `caller_id` fk → callers on delete cascade, `kind` ('address'\|'group'), `value`, pk (`caller_id`,`kind`,`value`) |
| `messages` | `id` pk, `caller_id` fk, `to_kind`, `to_value`, `text` not null, `status` ('queued'\|'sending'\|'sent'\|'delivered'\|'failed'), `failure_reason` nullable, `temp_id` unique not null, `backend_guid` unique nullable, `attempts` int default 0, `accepted_at`, `expires_at`, `next_attempt_at`, `first_attempt_at` nullable, `claimed_at` nullable, `sent_at` nullable, `last_error` nullable. Indexes: (`status`,`next_attempt_at`), (`caller_id`,`accepted_at`), (`to_kind`,`to_value`,`accepted_at`) |
| `idempotency_keys` | `caller_id` fk, `key`, `body_hash`, `message_id` fk, `created_at`, pk (`caller_id`,`key`) |
| `audit` | `id` pk, `at`, `actor_kind` ('key'\|'oauth'\|'owner'\|'system'), `actor_id` nullable, `actor_name`, `action`, `result` ('ok'\|'refused'\|'error'), `reason` nullable, `to_kind` nullable, `to_value` nullable, `message_id` nullable, `text` nullable, `client_address` nullable, `detail` (JSON text) nullable. Index: (`at`), (`actor_id`,`at`) |

The first migration also creates a trigger: `CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit entries cannot be changed'); END;`

- [ ] **Step 1: Write the failing test** in `core/db/client.test.ts`

```ts
import { describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { migrate, openDb } from './client'
import { nextLocalMidnight, startOfLocalDay } from '../clock'
import { newId } from '../ids'

describe('database', () => {
  it('migrates an empty database and is idempotent', () => {
    const db = openDb(':memory:')
    migrate(db); migrate(db)
    const names = db.all<{ name: string }>(sql`select name from sqlite_master where type = 'table'`).map(r => r.name)
    for (const t of ['callers', 'caller_recipients', 'messages', 'idempotency_keys', 'audit']) expect(names).toContain(t)
  })
  it('enforces foreign keys', () => {
    const db = openDb(':memory:'); migrate(db)
    expect(() => db.run(sql`insert into caller_recipients (caller_id, kind, value) values ('nope', 'address', '+15555550100')`)).toThrow()
  })
  it('refuses to change an audit entry', () => {
    const db = openDb(':memory:'); migrate(db)
    db.run(sql`insert into audit (id, at, actor_kind, actor_name, action, result) values ('aud_1', 1, 'system', 'system', 'test', 'ok')`)
    expect(() => db.run(sql`update audit set action = 'changed' where id = 'aud_1'`)).toThrow(/cannot be changed/)
  })
})

describe('ids and clock', () => {
  it('makes prefixed ids that do not collide', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newId('msg')))
    expect(ids.size).toBe(1000)
    expect([...ids][0]).toMatch(/^msg_[a-z2-7]{20}$/)
  })
  it('finds local midnight on either side of a moment', () => {
    const now = new Date(2026, 5, 15, 13, 30)
    expect(startOfLocalDay(now)).toEqual(new Date(2026, 5, 15, 0, 0))
    expect(nextLocalMidnight(now)).toEqual(new Date(2026, 5, 16, 0, 0))
  })
})
```

- [ ] **Step 2: Run it.** `pnpm vitest run core/db`. Expected: FAIL, cannot find `./client`.
- [ ] **Step 3: Write `core/db/schema.ts`** to the table above, `drizzle.config.ts` (dialect `sqlite`, schema `./core/db/schema.ts`, out `./core/db/migrations`), run `pnpm db:generate`, then append the trigger to the generated SQL file.
- [ ] **Step 4: Implement `core/db/client.ts`, `core/ids.ts`, `core/clock.ts`.** `migrate` uses drizzle's better-sqlite3 migrator with a folder path resolved from `import.meta.url`. `startOfLocalDay` and `nextLocalMidnight` build dates with the local-time `Date` constructor so they are correct on 23-hour and 25-hour days.
- [ ] **Step 5: Make the build carry what the database needs.** Two outcomes are required, and Task 12 Step 5 proves both: the built server can find the migration SQL files at run time, and `better-sqlite3`'s native binary is shipped in `.output` and not bundled. Configure Nitro in `nuxt.config.ts` to achieve them (a build hook that copies `core/db/migrations` beside the server output, and the package marked external); check Nitro's current documentation for the option names.
- [ ] **Step 6: Run the tests.** `pnpm vitest run core/db`. Expected: PASS.
- [ ] **Step 7: Commit.** `git add -A && git commit -m "feat: SQLite schema, migrations, ids and clock"`

---

### Task 3: Addresses and recipients

**Files:**
- Create: `core/types.ts`, `core/addresses.ts`, `core/addresses.test.ts`

**Interfaces:**
- Produces:

```ts
// core/types.ts
export type Permission = 'send' | 'react' | 'presence' | 'read' | 'events'
export const SENDING_PERMISSIONS = ['send', 'react', 'presence'] as const
export const READING_PERMISSIONS = ['read', 'events'] as const
/** Normalised: an E.164 phone number ('+' then 8-15 digits) or a lower-case email address. */
export type Address = string
export type Recipient = { kind: 'address'; address: Address } | { kind: 'group'; chatId: string }

// core/addresses.ts
export type AddressError = 'not_e164' | 'not_an_address'
export function normaliseAddress(input: string): { ok: true; address: Address } | { ok: false; error: AddressError }
/** `to` from an API caller: an address, or a group reference written 'chat:<id>'. */
export function parseRecipient(input: string): { ok: true; recipient: Recipient } | { ok: false; error: AddressError | 'bad_chat_id' }
/** Stable string for storage and comparison: 'address:+15555550100' | 'group:<id>'. */
export function recipientKey(r: Recipient): string
export function recipientAllowed(r: Recipient, list: readonly Recipient[], anyone: boolean): boolean
```

Rules: a phone number may contain spaces, hyphens, dots and parentheses, which are stripped; after stripping it must be `+` followed by 8 to 15 digits, first digit 1-9. A string with digits and no `+` is `not_e164`. An email is trimmed and lower-cased and must match `^[^\s@]+@[^\s@]+\.[^\s@]+$`. A BlueBubbles-style identifier such as `iMessage;-;+15555550100` is not accepted anywhere in the API: it is `not_an_address`. A group reference is `chat:` followed by 1 to 128 characters of `[A-Za-z0-9._-]`.

- [ ] **Step 1: Write the failing test** in `core/addresses.test.ts`

```ts
import { describe, expect, it } from 'vitest'
import { normaliseAddress, parseRecipient, recipientAllowed, recipientKey } from './addresses'

describe('normaliseAddress', () => {
  it.each([
    ['+15555550100', '+15555550100'],
    ['+1 (555) 555-0100', '+15555550100'],
    ['+1.555.555.0100', '+15555550100'],
    ['  Person@Example.COM ', 'person@example.com'],
  ])('%s -> %s', (input, address) => expect(normaliseAddress(input)).toEqual({ ok: true, address }))

  it.each([
    ['555-555-0100', 'not_e164'],        // Review Focus 1: never guess a country
    ['(555) 555-0100', 'not_e164'],
    ['15555550100', 'not_e164'],
    ['+0555555010', 'not_e164'],
    ['+1555', 'not_e164'],
    ['iMessage;-;+15555550100', 'not_an_address'],
    ['SMS;-;+15555550100', 'not_an_address'],
    ['', 'not_an_address'],
    ['hello', 'not_an_address'],
  ])('%s is refused as %s', (input, error) => expect(normaliseAddress(input)).toEqual({ ok: false, error }))
})

describe('parseRecipient', () => {
  it('reads an address and a group', () => {
    expect(parseRecipient('+15555550100')).toEqual({ ok: true, recipient: { kind: 'address', address: '+15555550100' } })
    expect(parseRecipient('chat:chat123456789')).toEqual({ ok: true, recipient: { kind: 'group', chatId: 'chat123456789' } })
  })
  it('refuses a malformed group reference', () => {
    expect(parseRecipient('chat:')).toEqual({ ok: false, error: 'bad_chat_id' })
    expect(parseRecipient('chat:a;b')).toEqual({ ok: false, error: 'bad_chat_id' })
  })
})

describe('recipientAllowed', () => {
  const person = { kind: 'address', address: '+15555550100' } as const
  const group = { kind: 'group', chatId: 'chat1' } as const
  it('matches on the normalised value', () => {
    expect(recipientAllowed(person, [person], false)).toBe(true)
    expect(recipientAllowed({ kind: 'address', address: '+15555550199' }, [person], false)).toBe(false)
  })
  it('does not let a person stand for a group they are in', () => {
    expect(recipientAllowed(group, [person], false)).toBe(false)
  })
  it('allows everything for anyone, and nothing for an empty list', () => {
    expect(recipientAllowed(group, [], true)).toBe(true)
    expect(recipientAllowed(person, [], false)).toBe(false)
  })
  it('keys are stable', () => expect(recipientKey(person)).toBe('address:+15555550100'))
})
```

- [ ] **Step 2: Run it.** `pnpm vitest run core/addresses.test.ts`. Expected: FAIL, cannot find `./addresses`.
- [ ] **Step 3: Implement `core/types.ts` and `core/addresses.ts`** to the interfaces and rules above.
- [ ] **Step 4: Run it.** Expected: PASS.
- [ ] **Step 5: Commit.** `git add -A && git commit -m "feat: address normalisation and recipient matching"`

---

### Task 4: Callers and keys

**Files:**
- Create: `core/callers/keys.ts`, `core/callers/callers.ts`, `core/callers/callers.test.ts`, `core/testing.ts`, `core/index.ts`
- Modify: `core/types.ts`

**Interfaces:**
- Consumes: `Db`, `migrate`, `openDb`, `newId`, `Clock`, `Recipient`, `Permission`, `recipientKey`.
- Produces:

```ts
// core/types.ts (added)
export interface Caller {
  id: string
  name: string
  kind: 'key' | 'oauth'
  permissions: ReadonlySet<Permission>
  anyone: boolean
  recipients: readonly Recipient[]
  ratePerMinute: number
  dailyCap: number
  maxLength: number
  prefix: string | null
  expiresAt: Date | null
  revokedAt: Date | null
  createdAt: Date
  lastUsedAt: Date | null
}

// core/index.ts
export interface Core {
  config: Config; db: Db; clock: Clock
  backend: Backend; health: Health        // arrive in Task 7
  state: { ticking: boolean }             // per-instance flags; used by the queue in Task 8
}
export function createCore(opts: { config: Config; db?: Db; clock?: Clock; backend?: Backend }): Core

// core/testing.ts
/** In-memory migrated DB, fake backend, and a clock the test can move. */
export function createTestCore(opts?: { now?: Date }): Core & { setNow(d: Date): void; advance(ms: number): void }
/** Recipients every test file shares. */
export const person = { kind: 'address', address: '+15555550100' } as const
export const stranger = { kind: 'address', address: '+15555550199' } as const

// core/callers/keys.ts
export const KEY_PREFIX = 'hl_'
/** KEY_PREFIX + 43 base64url characters (32 random bytes). */
export function generateKey(): string
/** Lower-case hex SHA-256 of the whole key. */
export function hashKey(key: string): string

// core/callers/callers.ts
export interface CallerInput {
  name: string
  permissions?: Permission[]      // default []
  anyone?: boolean                // default false
  recipients?: Recipient[]        // default []
  ratePerMinute?: number          // default 5
  dailyCap?: number               // default 30
  maxLength?: number              // default 1500
  prefix?: string | null          // default null
  expiresAt?: Date | null         // default null
}
export class CallerError extends Error { constructor(public code: 'name_taken' | 'invalid' | 'anyone_read_and_send' | 'anyone_oauth' | 'not_found', message: string) }
export function createCaller(core: Core, input: CallerInput & { kind: 'key' }): { caller: Caller; key: string }
export function createCaller(core: Core, input: CallerInput & { kind: 'oauth' }): { caller: Caller; key: null }
export function updateCaller(core: Core, id: string, patch: Partial<Omit<CallerInput, 'name'>>): Caller
export function revokeCaller(core: Core, id: string): Caller
export function getCaller(core: Core, idOrName: string): Caller | null
export function listCallers(core: Core): Caller[]
/** The caller for a presented key, or null. Null for an unknown key, a revoked caller and an expired caller alike. Updates lastUsedAt. */
export function authenticateKey(core: Core, key: string): Caller | null
```

Validation, applied by `createCaller` and `updateCaller` to the resulting state:
- `name`: 1 to 64 characters of `[A-Za-z0-9 ._-]`, unique; else `invalid` / `name_taken`.
- `ratePerMinute` 1 to 600, `dailyCap` 1 to 100000, `maxLength` 1 to 20000, `prefix` at most 64 characters; else `invalid`.
- `anyone` with `kind: 'oauth'` → `anyone_oauth`.
- `anyone` with at least one of `send`/`react`/`presence` **and** at least one of `read`/`events` → `anyone_read_and_send`.
- `anyone: true` clears `recipients`.

- [ ] **Step 1: Write the failing test** in `core/callers/callers.test.ts`

```ts
import { describe, expect, it } from 'vitest'
import { createTestCore } from '../testing'
import { authenticateKey, createCaller, getCaller, listCallers, revokeCaller, updateCaller } from './callers'
import { hashKey, KEY_PREFIX } from './keys'

describe('callers', () => {   // `person` comes from ../testing
  it('a new caller can do nothing', () => {
    const core = createTestCore()
    const { caller, key } = createCaller(core, { kind: 'key', name: 'alerts' })
    expect([...caller.permissions]).toEqual([])
    expect(caller.recipients).toEqual([])
    expect(caller.anyone).toBe(false)
    expect(caller).toMatchObject({ ratePerMinute: 5, dailyCap: 30, maxLength: 1500, prefix: null, expiresAt: null, revokedAt: null })
    expect(key).toMatch(new RegExp(`^${KEY_PREFIX}[A-Za-z0-9_-]{43}$`))
  })
  it('stores only the hash of the key', () => {
    const core = createTestCore()
    const { key } = createCaller(core, { kind: 'key', name: 'alerts' })
    const row = core.db.$client.prepare('select * from callers').get() as Record<string, unknown>
    expect(JSON.stringify(row)).not.toContain(key)
    expect(row.key_hash).toBe(hashKey(key))
  })
  it('authenticates a key, and not a revoked or expired one', () => {
    const core = createTestCore({ now: new Date('2026-06-01T12:00:00Z') })
    const a = createCaller(core, { kind: 'key', name: 'a', expiresAt: new Date('2026-06-02T00:00:00Z') })
    expect(authenticateKey(core, a.key)?.id).toBe(a.caller.id)
    expect(authenticateKey(core, a.key + 'x')).toBeNull()
    expect(authenticateKey(core, 'hl_')).toBeNull()
    core.setNow(new Date('2026-06-02T00:00:01Z'))
    expect(authenticateKey(core, a.key)).toBeNull()
    const b = createCaller(core, { kind: 'key', name: 'b' })
    revokeCaller(core, b.caller.id)
    expect(authenticateKey(core, b.key)).toBeNull()
  })
  it('round-trips limits and recipients', () => {
    const core = createTestCore()
    const { caller } = createCaller(core, { kind: 'key', name: 'agent', permissions: ['send', 'read'], recipients: [person], dailyCap: 50, prefix: '[agent] ' })
    expect(getCaller(core, 'agent')).toEqual(getCaller(core, caller.id))
    expect(getCaller(core, 'agent')).toMatchObject({ dailyCap: 50, prefix: '[agent] ', recipients: [person] })
    expect([...getCaller(core, 'agent')!.permissions].sort()).toEqual(['read', 'send'])
    expect(listCallers(core)).toHaveLength(1)
  })
  it('refuses "anyone" with both reading and sending permissions, on create and on update', () => {
    const core = createTestCore()
    expect(() => createCaller(core, { kind: 'key', name: 'x', anyone: true, permissions: ['send', 'read'] })).toThrow(/anyone_read_and_send|both/)
    const ok = createCaller(core, { kind: 'key', name: 'sender', anyone: true, permissions: ['send', 'react'] })
    expect(ok.caller.anyone).toBe(true)
    expect(() => updateCaller(core, ok.caller.id, { permissions: ['send', 'events'] })).toThrow()
    expect(createCaller(core, { kind: 'key', name: 'reader', anyone: true, permissions: ['read', 'events'] }).caller.anyone).toBe(true)
  })
  it('never allows "anyone" on an OAuth connection', () => {
    const core = createTestCore()
    expect(() => createCaller(core, { kind: 'oauth', name: 'connector', anyone: true, permissions: ['send'] })).toThrow()
  })
  it('refuses a duplicate name and out-of-range limits', () => {
    const core = createTestCore()
    createCaller(core, { kind: 'key', name: 'a' })
    expect(() => createCaller(core, { kind: 'key', name: 'a' })).toThrow()
    expect(() => createCaller(core, { kind: 'key', name: 'b', dailyCap: 0 })).toThrow()
    expect(() => createCaller(core, { kind: 'key', name: 'bad/name' })).toThrow()
  })
})
```

- [ ] **Step 2: Run it.** `pnpm vitest run core/callers`. Expected: FAIL, cannot find `../testing`.
- [ ] **Step 3: Implement** `core/index.ts`, `core/testing.ts`, `core/callers/keys.ts`, `core/callers/callers.ts`. `authenticateKey` returns null without a query when the key does not start with `KEY_PREFIX` or is longer than 128 characters; the lookup is by `key_hash`, so no timing comparison of secrets happens in JavaScript. Until Task 7, `createCore` leaves `backend` and `health` as a stub that throws when used.
- [ ] **Step 4: Run it.** Expected: PASS.
- [ ] **Step 5: Commit.** `git add -A && git commit -m "feat: callers, hashed keys and the anyone rule"`

---

### Task 5: Limits

**Files:**
- Create: `core/callers/limits.ts`, `core/callers/limits.test.ts`

**Interfaces:**
- Consumes: `Core`, `Caller`, `Recipient`, `recipientAllowed`, `startOfLocalDay`, `nextLocalMidnight`, the `messages` table.
- Produces:

```ts
export type Refusal =
  | { status: 403; code: 'permission_denied' | 'recipient_not_allowed'; message: string }
  | { status: 400; code: 'message_too_long' | 'empty_message'; message: string }
  | { status: 429; code: 'rate_limited' | 'daily_cap_reached'; message: string; retryAfterSeconds: number }

/** Checks, in this order: permission, recipient, empty text, length, per-minute rate, daily cap. Reads counts from `messages`. Writes nothing. */
export function checkSend(core: Core, caller: Caller, to: Recipient, text: string): { ok: true } | { ok: false; refusal: Refusal }

/** Counts for GET /me. */
export function usageToday(core: Core, caller: Caller): { messagesToday: number; dailyCap: number; lastMinute: number; ratePerMinute: number }

/** Before each send attempt: the reason this queued message must not go out now, or null. Caps are NOT rechecked. */
export function recheckBeforeAttempt(core: Core, callerId: string, to: Recipient): null | 'caller_revoked' | 'caller_expired' | 'permission_removed' | 'recipient_not_allowed'
```

Rules:
- Length is counted in Unicode code points of the text **with the caller's prefix applied**: `[...(prefix ?? '') + text].length`.
- The per-minute rate counts `messages` rows for the caller with `accepted_at > now - 60000`. `retryAfterSeconds` is the whole seconds until the oldest of those is 60 s old, minimum 1.
- The daily cap counts rows with `accepted_at >= startOfLocalDay(now)`. `retryAfterSeconds` is the whole seconds to `nextLocalMidnight(now)`, minimum 1.
- Text that is empty after trimming is `empty_message`.

- [ ] **Step 1: Write the failing test** in `core/callers/limits.test.ts`. Use a helper `accept(core, caller, at)` that inserts a `messages` row directly with the given `accepted_at`.

```ts
describe('checkSend', () => {
  it('refuses in order: permission, recipient, empty, length', () => {
    const core = createTestCore()
    const none = createCaller(core, { kind: 'key', name: 'none', recipients: [person] }).caller
    expect(checkSend(core, none, person, 'hi')).toMatchObject({ ok: false, refusal: { status: 403, code: 'permission_denied' } })
    const c = createCaller(core, { kind: 'key', name: 'c', permissions: ['send'], recipients: [person], maxLength: 10, prefix: '[x] ' }).caller
    expect(checkSend(core, c, stranger, 'hi')).toMatchObject({ ok: false, refusal: { status: 403, code: 'recipient_not_allowed' } })
    expect(checkSend(core, c, person, '   ')).toMatchObject({ ok: false, refusal: { status: 400, code: 'empty_message' } })
    expect(checkSend(core, c, person, '123456')).toEqual({ ok: true })            // 4 + 6 = 10
    expect(checkSend(core, c, person, '1234567')).toMatchObject({ ok: false, refusal: { code: 'message_too_long' } })
  })
  it('counts length in code points, not UTF-16 units', () => {
    const core = createTestCore()
    const c = createCaller(core, { kind: 'key', name: 'c', permissions: ['send'], recipients: [person], maxLength: 3 }).caller
    expect(checkSend(core, c, person, '👍👍👍')).toEqual({ ok: true })
  })
  it('applies the per-minute rate with a retry time', () => {
    const core = createTestCore({ now: new Date(2026, 5, 15, 12, 0, 0) })
    const c = createCaller(core, { kind: 'key', name: 'c', permissions: ['send'], recipients: [person], ratePerMinute: 2 }).caller
    accept(core, c, new Date(2026, 5, 15, 11, 59, 20)); accept(core, c, new Date(2026, 5, 15, 11, 59, 50))
    expect(checkSend(core, c, person, 'hi')).toMatchObject({ ok: false, refusal: { status: 429, code: 'rate_limited', retryAfterSeconds: 20 } })
    core.advance(20_000)
    expect(checkSend(core, c, person, 'hi')).toEqual({ ok: true })
  })
  it('applies the daily cap by local calendar day', () => {
    const core = createTestCore({ now: new Date(2026, 5, 15, 23, 59, 0) })
    const c = createCaller(core, { kind: 'key', name: 'c', permissions: ['send'], recipients: [person], dailyCap: 2, ratePerMinute: 600 }).caller
    accept(core, c, new Date(2026, 5, 15, 0, 0, 0)); accept(core, c, new Date(2026, 5, 15, 9, 0, 0))
    expect(checkSend(core, c, person, 'hi')).toMatchObject({ ok: false, refusal: { status: 429, code: 'daily_cap_reached', retryAfterSeconds: 60 } })
    core.setNow(new Date(2026, 5, 16, 0, 0, 0))
    expect(checkSend(core, c, person, 'hi')).toEqual({ ok: true })
  })
})

// Review Focus 5. Run with TZ=America/New_York (set in vitest.config.ts `test.env`).
describe('daily cap on daylight-saving days', () => {
  it('resets at local midnight on a 23-hour day (2026-03-08) and a 25-hour day (2026-11-01)', () => {
    for (const [y, m, d] of [[2026, 2, 8], [2026, 10, 1]] as const) {
      const core = createTestCore({ now: new Date(y, m, d, 0, 45, 0) })   // before the 02:00 clock change, so the day ahead is 23 or 25 hours
      const c = createCaller(core, { kind: 'key', name: 'c', permissions: ['send'], recipients: [person], dailyCap: 1, ratePerMinute: 600 }).caller
      accept(core, c, new Date(y, m, d, 0, 30, 0))
      const r = checkSend(core, c, person, 'hi')
      expect(r).toMatchObject({ ok: false, refusal: { code: 'daily_cap_reached' } })
      const seconds = (new Date(y, m, d + 1, 0, 0, 0).getTime() - new Date(y, m, d, 0, 45, 0).getTime()) / 1000
      expect((r as { refusal: { retryAfterSeconds: number } }).refusal.retryAfterSeconds).toBe(seconds)
      core.setNow(new Date(y, m, d + 1, 0, 0, 0))
      expect(checkSend(core, c, person, 'hi')).toEqual({ ok: true })
    }
  })
})

describe('recheckBeforeAttempt', () => {
  it('names why a queued message must not go out', () => {
    const core = createTestCore({ now: new Date('2026-06-01T12:00:00Z') })
    const c = createCaller(core, { kind: 'key', name: 'c', permissions: ['send'], recipients: [person], expiresAt: new Date('2026-06-02T00:00:00Z') }).caller
    expect(recheckBeforeAttempt(core, c.id, person)).toBeNull()
    updateCaller(core, c.id, { recipients: [] })
    expect(recheckBeforeAttempt(core, c.id, person)).toBe('recipient_not_allowed')
    updateCaller(core, c.id, { recipients: [person], permissions: [] })
    expect(recheckBeforeAttempt(core, c.id, person)).toBe('permission_removed')
    updateCaller(core, c.id, { permissions: ['send'] })
    core.setNow(new Date('2026-06-02T00:00:01Z'))
    expect(recheckBeforeAttempt(core, c.id, person)).toBe('caller_expired')
    revokeCaller(core, c.id)
    expect(recheckBeforeAttempt(core, c.id, person)).toBe('caller_revoked')
  })
})
```

- [ ] **Step 2: Set the test time zone.** In `vitest.config.ts`: `test: { env: { TZ: 'America/New_York' } }`.
- [ ] **Step 3: Run it.** `pnpm vitest run core/callers/limits.test.ts`. Expected: FAIL, cannot find `./limits`.
- [ ] **Step 4: Implement `core/callers/limits.ts`.**
- [ ] **Step 5: Run it.** Expected: PASS.
- [ ] **Step 6: Commit.** `git add -A && git commit -m "feat: per-caller limits and refusals"`

---

### Task 6: Audit log

**Files:**
- Create: `core/audit/audit.ts`, `core/audit/audit.test.ts`

**Interfaces:**
- Produces:

```ts
export type Actor = { kind: 'key' | 'oauth'; id: string; name: string } | { kind: 'owner'; id: string; name: string } | { kind: 'system' }
export interface AuditInput {
  actor: Actor
  action: 'message.send' | 'message.replay' | 'message.read' | 'me.read' | 'caller.create' | 'caller.update' | 'caller.revoke'
  result: 'ok' | 'refused' | 'error'
  reason?: string
  to?: Recipient
  messageId?: string
  text?: string            // outbound text only
  clientAddress?: string | null
  detail?: Record<string, unknown>
}
export interface AuditEntry extends AuditInput { id: string; at: Date }
export function recordAudit(core: Core, input: AuditInput): AuditEntry
export function listAudit(core: Core, filter?: { actorId?: string; action?: string; limit?: number; before?: Date }): AuditEntry[]   // newest first, default limit 100, max 1000
export function actorOf(caller: Caller): Actor
```

There is no function that updates or deletes an entry.

- [ ] **Step 1: Write the failing test** in `core/audit/audit.test.ts`

```ts
it('records and lists newest first, filtered by actor', () => {
  const core = createTestCore({ now: new Date('2026-06-01T12:00:00Z') })
  const a = createCaller(core, { kind: 'key', name: 'a' }).caller
  recordAudit(core, { actor: actorOf(a), action: 'message.send', result: 'refused', reason: 'recipient_not_allowed', to: person, text: 'hello', clientAddress: '192.0.2.10' })
  core.advance(1000)
  recordAudit(core, { actor: { kind: 'system' }, action: 'caller.create', result: 'ok', detail: { name: 'a' } })
  const all = listAudit(core)
  expect(all.map(e => e.action)).toEqual(['caller.create', 'message.send'])
  expect(listAudit(core, { actorId: a.id })).toHaveLength(1)
  expect(listAudit(core, { actorId: a.id })[0]).toMatchObject({ result: 'refused', reason: 'recipient_not_allowed', text: 'hello', to: person, clientAddress: '192.0.2.10' })
})
it('exports nothing that changes or removes an entry', async () => {
  const mod = await import('./audit')
  expect(Object.keys(mod).filter(k => /update|delete|remove|clear|edit/i.test(k))).toEqual([])
})
```

- [ ] **Step 2: Run it.** Expected: FAIL, cannot find `./audit`.
- [ ] **Step 3: Implement `core/audit/audit.ts`.**
- [ ] **Step 4: Record caller changes.** In `core/callers/callers.ts`, `createCaller`, `updateCaller` and `revokeCaller` each call `recordAudit` with actor `{ kind: 'system' }`, the matching `caller.*` action and `detail` holding the caller's name and the changed field names. Never the key. Add one assertion to `callers.test.ts`: after `createCaller`, `listAudit(core)[0].action` is `'caller.create'` and its JSON does not contain the key.
- [ ] **Step 5: Run all tests.** `pnpm test`. Expected: PASS.
- [ ] **Step 6: Commit.** `git add -A && git commit -m "feat: append-only audit log"`

---

### Task 7: The backend seam, the fake and health

**Files:**
- Create: `core/backend/types.ts`, `core/backend/fake.ts`, `core/backend/health.ts`, `core/backend/health.test.ts`
- Modify: `core/index.ts`, `core/testing.ts`

**Interfaces:**
- Produces:

```ts
// core/backend/types.ts
export interface BackendInfo { version: string; privateApi: boolean; helperConnected: boolean; identity: string | null }
export class BackendUnavailable extends Error {}
export type SendOutcome =
  | { kind: 'accepted'; guid: string }
  | { kind: 'retryable'; error: string }   // not sent; try again later
  | { kind: 'final'; error: string }       // not sent; never retry
  | { kind: 'ambiguous'; error: string }   // may have been sent
export interface Backend {
  /** Throws BackendUnavailable when the server cannot be reached or answers nonsense. */
  info(): Promise<BackendInfo>
  sendText(input: { to: Recipient; text: string; tempId: string }): Promise<SendOutcome>
  /** GUID of a message this account sent to `to` with exactly `text` at or after `since`, or null. Throws BackendUnavailable. */
  findOwnMessage(input: { to: Recipient; text: string; since: Date }): Promise<string | null>
}

// core/backend/fake.ts
export interface FakeBackend extends Backend {
  /** Every text the fake "sent", in order. */
  sent: { to: Recipient; text: string; tempId: string; guid: string; at: Date }[]
  /** Outcomes for the next sendText calls, consumed in order; when empty, sends are accepted. */
  script(...outcomes: (SendOutcome['kind'] | 'accepted-then-ambiguous')[]): void
  setInfo(patch: Partial<BackendInfo> | 'down'): void
  /** Make findOwnMessage throw BackendUnavailable until cleared. */
  setLookupDown(down: boolean): void
}
export function createFakeBackend(clock: Clock): FakeBackend

// core/backend/health.ts
export const MIN_BACKEND_VERSION = '1.9.12'
export type HealthState =
  | { state: 'ok'; info: BackendInfo }
  | { state: 'down'; error: string }
  | { state: 'unsupported'; info: BackendInfo }       // version below MIN_BACKEND_VERSION
  | { state: 'helper_disconnected'; info: BackendInfo } // Private API off or helper not connected
export interface Health {
  /** Cached for 30 s; `force` bypasses the cache. Never throws. */
  check(force?: boolean): Promise<HealthState>
  last(): HealthState | null
}
export function createHealth(backend: Backend, clock: Clock): Health
export function versionAtLeast(version: string, minimum: string): boolean
```

`'accepted-then-ambiguous'` in the fake records the message in `sent` (so `findOwnMessage` finds it) and then returns `{ kind: 'ambiguous' }`. It models a send that went out while the reply was lost. `setInfo('down')` makes `info` throw until `setInfo` is next called with an object; an object, even an empty one, brings the fake back up and merges into its info. The fake's default `info` is `{ version: '1.9.12', privateApi: true, helperConnected: true, identity: 'fake@example.com' }`.

- [ ] **Step 1: Write the failing test** in `core/backend/health.test.ts`

```ts
it('compares versions numerically', () => {
  expect(versionAtLeast('1.9.12', '1.9.12')).toBe(true)
  expect(versionAtLeast('1.10.0', '1.9.12')).toBe(true)
  expect(versionAtLeast('1.9.9', '1.9.12')).toBe(false)
  expect(versionAtLeast('garbage', '1.9.12')).toBe(false)
})
it('reports each state and never throws', async () => {
  const core = createTestCore()
  const fake = core.backend as FakeBackend
  expect((await core.health.check(true)).state).toBe('ok')
  fake.setInfo({ version: '1.9.9' });        expect((await core.health.check(true)).state).toBe('unsupported')
  fake.setInfo({ version: '1.9.12', helperConnected: false }); expect((await core.health.check(true)).state).toBe('helper_disconnected')
  fake.setInfo({ helperConnected: true, privateApi: false });  expect((await core.health.check(true)).state).toBe('helper_disconnected')
  fake.setInfo('down');                      expect((await core.health.check(true)).state).toBe('down')
})
it('caches for 30 seconds', async () => {
  const core = createTestCore()
  const fake = core.backend as FakeBackend
  await core.health.check(true)
  fake.setInfo('down')
  expect((await core.health.check()).state).toBe('ok')
  core.advance(30_001)
  expect((await core.health.check()).state).toBe('down')
})
it('the fake models a send whose reply was lost', async () => {
  const core = createTestCore()
  const fake = core.backend as FakeBackend
  fake.script('accepted-then-ambiguous')
  expect((await fake.sendText({ to: person, text: 'hi', tempId: 't1' })).kind).toBe('ambiguous')
  expect(await fake.findOwnMessage({ to: person, text: 'hi', since: new Date(0) })).toBe(fake.sent[0].guid)
})
```

- [ ] **Step 2: Run it.** Expected: FAIL, cannot find `./health`.
- [ ] **Step 3: Implement** the three files, and wire `backend` and `health` into `createCore` and `createTestCore`. `createCore` uses `opts.backend` when given, else the fake when `config.backend === 'fake'`, else throws "the BlueBubbles backend arrives in Task 10" until that task replaces the line.
- [ ] **Step 4: Run it.** Expected: PASS.
- [ ] **Step 5: Commit.** `git add -A && git commit -m "feat: backend seam, fake backend and health"`

---

### Task 8: The send queue

**Files:**
- Create: `core/messages/queue.ts`, `core/messages/queue.test.ts`
- Modify: `core/types.ts`

**Interfaces:**
- Consumes: `Core`, `Backend`, `Health`, `recheckBeforeAttempt`, the `messages` table.
- Produces:

```ts
// core/types.ts (added)
export type MessageStatus = 'queued' | 'sent' | 'delivered' | 'failed'
export interface Message {
  id: string
  callerId: string
  to: Recipient
  text: string                 // as sent: prefix already applied
  status: MessageStatus        // the internal 'sending' state is reported as 'queued'
  failureReason: string | null
  backendGuid: string | null
  attempts: number
  acceptedAt: Date
  expiresAt: Date
  sentAt: Date | null
}

// core/messages/queue.ts
export const IMMEDIATE_WAIT_MS = 5_000
export const BACKOFF_MS = [5_000, 15_000, 60_000] as const   // then every 300_000 until expiry
export const STEADY_RETRY_MS = 300_000
export const SENDING_STALE_MS = 60_000
/** Delay before the next try after `attempts` sends have been made. 0 and 1 → 5_000, 2 → 15_000, 3 → 60_000, more → 300_000. */
export function backoffAfter(attempts: number): number
/** Inserts a 'queued' row due now. `text` already has the prefix applied. */
export function enqueue(core: Core, input: { callerId: string; to: Recipient; text: string; expiresAt: Date }): Message
/** Tries one message once, if it is due and it is the oldest unfinished message for its recipient. Returns the message as it now stands. */
export function attempt(core: Core, messageId: string): Promise<Message>
/** Attempts every due message, oldest first; different recipients concurrently, one recipient in order. Also expires overdue messages and resolves stale 'sending' rows. Safe to call while a previous tick is still running (it returns at once). */
export function tick(core: Core): Promise<{ attempted: number }>
/** At startup: every 'sending' row becomes an ambiguous outcome to resolve, whatever its age. */
export function recoverInterrupted(core: Core): Promise<void>
export function loadMessage(core: Core, id: string): Message | null
```

What one attempt does, in order:

1. If `now >= expiresAt` → `failed`, reason `expired`. Stop.
2. If an earlier-accepted message to the same recipient is `queued` or `sending` → do nothing. (Order within a chat.)
3. `recheckBeforeAttempt`. A reason → `failed` with that reason. Stop.
4. `core.health.check()`. `down` or `helper_disconnected` → stay `queued`, `next_attempt_at = now + backoffAfter(attempts)`, `last_error` set, `attempts` unchanged. `unsupported` → the same, with `last_error` `backend_unsupported`. Stop.
5. Claim: `status = 'sending'`, `claimed_at = now`, `first_attempt_at` set if null. The update is conditional on `status = 'queued'`; if it changes no row, stop.
6. `backend.sendText({ to, text, tempId })`.
   - `accepted` → `sent`, `backend_guid`, `sent_at`, `attempts + 1`.
   - `final` → `failed`, reason `rejected`, `last_error` the backend's words, `attempts + 1`.
   - `retryable` → `queued`, `attempts + 1`, `next_attempt_at = now + backoffAfter(attempts + 1)`.
   - `ambiguous` or a thrown error → resolve as below.

Resolving an ambiguous outcome (also used for stale and interrupted `sending` rows): call `backend.findOwnMessage({ to, text, since: first_attempt_at − 5 s })`.
- Found → `sent` with that GUID.
- Not found → `queued`, `attempts + 1`, `next_attempt_at = now + backoffAfter(attempts + 1)`.
- The lookup throws → leave the row `sending` with `claimed_at = now`. It is looked up again when it goes stale. **It is never re-sent without a successful lookup.**

Every transition out of `sending` is conditional on `status = 'sending' AND claimed_at = <the value this attempt set>`.

- [ ] **Step 1: Write the failing test** in `core/messages/queue.test.ts`. Helper: `setup()` returns a test core, its fake, and a caller with `send` and recipient `person`; `q(text, expiresInMs = 3_600_000)` enqueues for that caller.

```ts
it('sends a queued message', async () => {
  const { core, fake, q } = setup()
  const m = q('hello')
  const after = await attempt(core, m.id)
  expect(after).toMatchObject({ status: 'sent', attempts: 1, failureReason: null })
  expect(after.backendGuid).toBe(fake.sent[0].guid)
  expect(fake.sent[0]).toMatchObject({ text: 'hello', to: person })
})
it('backs off 5 s, 15 s, 60 s, then every 300 s', () => {
  expect([1, 2, 3, 4, 5].map(backoffAfter)).toEqual([5_000, 15_000, 60_000, 300_000, 300_000])
})
it('retries a retryable failure on the backoff schedule', async () => {
  const { core, fake, q } = setup()
  fake.script('retryable', 'retryable')
  const m = q('hello')
  expect((await attempt(core, m.id)).status).toBe('queued')
  expect((await tick(core)).attempted).toBe(0)          // not due
  core.advance(5_000); await tick(core)
  core.advance(15_000); await tick(core)
  expect(loadMessage(core, m.id)).toMatchObject({ status: 'sent', attempts: 3 })
  expect(fake.sent).toHaveLength(1)
})
it('fails at once on a final error', async () => {
  const { core, fake, q } = setup()
  fake.script('final')
  expect(await attempt(core, q('hello').id)).toMatchObject({ status: 'failed', failureReason: 'rejected', attempts: 1 })
})
it('expires', async () => {
  const { core, fake, q } = setup()
  fake.setInfo('down')
  const m = q('hello', 10_000)
  await attempt(core, m.id)
  core.advance(10_000); await tick(core)
  expect(loadMessage(core, m.id)).toMatchObject({ status: 'failed', failureReason: 'expired' })
  expect(fake.sent).toHaveLength(0)
})
it('treats a disconnected helper and an unreachable server as "try later", without spending an attempt', async () => {
  const { core, fake, q } = setup()
  fake.setInfo({ helperConnected: false })
  const m = q('hello')
  expect(await attempt(core, m.id)).toMatchObject({ status: 'queued', attempts: 0 })
  fake.setInfo({ helperConnected: true }); core.advance(30_001)
  await tick(core)
  expect(loadMessage(core, m.id)?.status).toBe('sent')
})
it('does not send twice when the reply was lost', async () => {
  const { core, fake, q } = setup()
  fake.script('accepted-then-ambiguous')
  const after = await attempt(core, q('hello').id)
  expect(after.status).toBe('sent')
  expect(after.backendGuid).toBe(fake.sent[0].guid)
  expect(fake.sent).toHaveLength(1)
})
it('re-sends after an ambiguous outcome only when the message is not there', async () => {
  const { core, fake, q } = setup()
  fake.script('ambiguous')
  const m = q('hello')
  expect((await attempt(core, m.id)).status).toBe('queued')
  core.advance(5_000); await tick(core)
  expect(loadMessage(core, m.id)?.status).toBe('sent')
  expect(fake.sent).toHaveLength(1)
})
it('never re-sends while it cannot look the message up', async () => {
  const { core, fake, q } = setup()
  fake.script('accepted-then-ambiguous'); fake.setLookupDown(true)
  const m = q('hello')
  await attempt(core, m.id)
  for (let i = 0; i < 5; i++) { core.advance(SENDING_STALE_MS + 1); await tick(core) }
  expect(fake.sent).toHaveLength(1)
  fake.setLookupDown(false); core.advance(SENDING_STALE_MS + 1); await tick(core)
  expect(loadMessage(core, m.id)?.status).toBe('sent')
  expect(fake.sent).toHaveLength(1)
})
// Review Focus 2
it('after a crash mid-send, finds the message instead of sending it again', async () => {
  const { core, fake, q } = setup()
  const m = q('hello')
  // BlueBubbles accepted it, then the process died before recording that.
  await fake.sendText({ to: person, text: 'hello', tempId: 'whatever' })
  core.db.$client.prepare(`update messages set status = 'sending', claimed_at = ?, first_attempt_at = ? where id = ?`).run(core.clock().getTime(), core.clock().getTime(), m.id)
  await recoverInterrupted(core)
  expect(loadMessage(core, m.id)).toMatchObject({ status: 'sent', backendGuid: fake.sent[0].guid })
  expect(fake.sent).toHaveLength(1)
})
it('keeps one recipient in order and does not let it hold up another', async () => {
  const { core, fake, q, caller } = setup({ recipients: [person, stranger] })
  fake.script('retryable')
  const first = q('one'); const second = q('two')
  const elsewhere = enqueue(core, { callerId: caller.id, to: stranger, text: 'three', expiresAt: new Date(core.clock().getTime() + 3_600_000) })
  await tick(core)
  expect(loadMessage(core, first.id)?.status).toBe('queued')
  expect(loadMessage(core, second.id)?.status).toBe('queued')   // waits behind 'one'
  expect(loadMessage(core, elsewhere.id)?.status).toBe('sent')
  core.advance(5_000); await tick(core); await tick(core)
  expect(fake.sent.filter(s => s.to.kind === 'address' && s.to.address === person.address).map(s => s.text)).toEqual(['one', 'two'])
})
it('does not send for a caller revoked while the message waited', async () => {
  const { core, fake, q, caller } = setup()
  fake.script('retryable')
  const m = q('hello'); await attempt(core, m.id)
  revokeCaller(core, caller.id)
  core.advance(5_000); await tick(core)
  expect(loadMessage(core, m.id)).toMatchObject({ status: 'failed', failureReason: 'caller_revoked' })
  expect(fake.sent).toHaveLength(0)
})
it('a tick that overlaps a running tick does nothing', async () => {
  const { core, q } = setup()
  q('hello')
  const [a, b] = await Promise.all([tick(core), tick(core)])
  expect(a.attempted + b.attempted).toBe(1)
})
```

- [ ] **Step 2: Run it.** `pnpm vitest run core/messages/queue.test.ts`. Expected: FAIL, cannot find `./queue`.
- [ ] **Step 3: Implement `core/messages/queue.ts`** to the interface and the attempt sequence above. The tick's overlap guard is a flag on the `Core` object, not a module variable, so each test core is independent.
- [ ] **Step 4: Run it.** Expected: PASS.
- [ ] **Step 5: Commit.** `git add -A && git commit -m "feat: durable send queue with retries, expiry and duplicate prevention"`

---

### Task 9: Send, get and whoami

**Files:**
- Create: `core/messages/idempotency.ts`, `core/messages/send.ts`, `core/messages/send.test.ts`

**Interfaces:**
- Consumes: `checkSend`, `usageToday`, `enqueue`, `attempt`, `loadMessage`, `recordAudit`, `actorOf`, `parseRecipient`.
- Produces:

```ts
// core/messages/send.ts
export interface SendInput { to: string; text: string; expiresInSeconds?: number }
export type SendResult =
  | { ok: true; message: Message; replay: boolean }
  | { ok: false; status: 400; code: 'invalid_recipient' | 'invalid_expiry' | 'message_too_long' | 'empty_message'; message: string }
  | { ok: false; status: 403; code: 'permission_denied' | 'recipient_not_allowed'; message: string }
  | { ok: false; status: 409; code: 'idempotency_conflict'; message: string }
  | { ok: false; status: 429; code: 'rate_limited' | 'daily_cap_reached'; message: string; retryAfterSeconds: number }
  | { ok: false; status: 503; code: 'backend_unsupported'; message: string }
export function sendMessage(core: Core, caller: Caller, input: SendInput, ctx: { idempotencyKey?: string; clientAddress?: string | null }): Promise<SendResult>
/** A caller's own message, or null. (Reading other callers' messages arrives with `read` in plan 3.) Records `message.read`, result 'ok' or 'refused' with reason 'not_found'. */
export function getMessage(core: Core, caller: Caller, id: string, ctx?: { clientAddress?: string | null }): Message | null
/** Records `me.read`. */
export function whoami(core: Core, caller: Caller, ctx?: { clientAddress?: string | null }): {
  name: string; kind: 'key' | 'oauth'; permissions: Permission[]; anyone: boolean; recipients: string[]   // 'chat:<id>' for groups
  limits: { ratePerMinute: number; dailyCap: number; maxLength: number }; prefix: string | null; expiresAt: Date | null
  usage: { messagesToday: number; lastMinute: number }
}

// core/messages/idempotency.ts
export function bodyHash(input: SendInput): string   // SHA-256 of JSON with keys in a fixed order
/** Ignores rows older than 24 h. */
export function lookupIdempotent(core: Core, callerId: string, key: string): { messageId: string; bodyHash: string } | null
/** First deletes this caller's keys older than 24 h. Then inserts; returns false when (caller, key) already exists, leaving the existing row. */
export function rememberIdempotent(core: Core, callerId: string, key: string, hash: string, messageId: string): boolean
```

`sendMessage`, in order (this is the spec's sequence):

1. If an idempotency key was sent and is 1 to 255 characters long, look it up. (An empty or longer key is ignored and the request proceeds without idempotency.) Found with the same body hash → return the original with `replay: true`, record `message.replay`, stop. Found with a different hash → 409.
2. Parse `to`. A parse error → 400 `invalid_recipient`, with a message that says phone numbers must be in E.164 form, for example `+15555550100`.
3. `expiresInSeconds`: absent → `config.defaultExpirySeconds`. It must be an integer from 10 to `config.maxExpirySeconds`, else 400 `invalid_expiry`.
4. `core.health.last()` is `unsupported` → 503 `backend_unsupported`. (`down` and `helper_disconnected` are not refusals: the message queues.)
5. `checkSend`. A refusal → record `message.send` with result `refused`, the reason, the recipient and **the text**; return the refusal.
6. In one database transaction: `enqueue` (text with prefix applied), `rememberIdempotent`, `recordAudit` (`message.send`, `ok`, with the text and message id). If `rememberIdempotent` returns false (a concurrent request won), roll back and go to step 1.
7. Race `attempt(core, id)` against `IMMEDIATE_WAIT_MS`. Return the message as `loadMessage` shows it afterwards. The attempt keeps running in the background if the wait ends first.

- [ ] **Step 1: Write the failing test** in `core/messages/send.test.ts`

```ts
it('sends and audits', async () => {
  const { core, fake, caller } = setup()
  const r = await sendMessage(core, caller, { to: '+1 (555) 555-0100', text: 'hello' }, { clientAddress: '192.0.2.10' })
  expect(r).toMatchObject({ ok: true, replay: false, message: { status: 'sent', text: 'hello' } })
  expect(fake.sent[0].to).toEqual(person)
  expect(listAudit(core, { action: 'message.send' })[0]).toMatchObject({ result: 'ok', text: 'hello', clientAddress: '192.0.2.10', to: person })
})
it('applies the prefix', async () => {
  const { core, fake } = setup()
  const c = createCaller(core, { kind: 'key', name: 'p', permissions: ['send'], recipients: [person], prefix: '[pool] ' }).caller
  await sendMessage(core, c, { to: '+15555550100', text: 'hot' }, {})
  expect(fake.sent[0].text).toBe('[pool] hot')
})
it('answers queued when BlueBubbles is down, and the message goes out later', async () => {
  const { core, fake, caller } = setup()
  fake.setInfo('down'); await core.health.check(true)
  const r = await sendMessage(core, caller, { to: '+15555550100', text: 'hello' }, {})
  expect(r).toMatchObject({ ok: true, message: { status: 'queued' } })
  fake.setInfo({}); core.advance(30_001); await tick(core)
  expect(getMessage(core, caller, (r as any).message.id)?.status).toBe('sent')
})
it('refuses a local-format number with a message that names E.164', async () => {
  const { core, caller } = setup()
  const r = await sendMessage(core, caller, { to: '555-555-0100', text: 'hi' }, {})
  expect(r).toMatchObject({ ok: false, status: 400, code: 'invalid_recipient' })
  expect((r as any).message).toMatch(/E\.164/)
})
it('keeps the text of a refused send in the audit log', async () => {
  const { core, fake, caller } = setup()
  const r = await sendMessage(core, caller, { to: '+15555550199', text: 'to a stranger' }, {})
  expect(r).toMatchObject({ ok: false, status: 403, code: 'recipient_not_allowed' })
  expect(fake.sent).toHaveLength(0)
  expect(listAudit(core, { action: 'message.send' })[0]).toMatchObject({ result: 'refused', reason: 'recipient_not_allowed', text: 'to a stranger' })
})
it('refuses on an unsupported server', async () => {
  const { core, fake, caller } = setup()
  fake.setInfo({ version: '1.9.9' }); await core.health.check(true)
  expect(await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, {})).toMatchObject({ ok: false, status: 503, code: 'backend_unsupported' })
})
it('validates the expiry', async () => {
  const { core, caller } = setup()
  for (const bad of [0, 9, 86_401, 1.5]) expect(await sendMessage(core, caller, { to: '+15555550100', text: 'hi', expiresInSeconds: bad }, {})).toMatchObject({ ok: false, code: 'invalid_expiry' })
  const ok = await sendMessage(core, caller, { to: '+15555550100', text: 'hi', expiresInSeconds: 60 }, {})
  expect((ok as any).message.expiresAt.getTime() - (ok as any).message.acceptedAt.getTime()).toBe(60_000)
})
describe('idempotency', () => {
  it('returns the original for the same key and body, without counting or sending again', async () => {
    const { core, fake } = setup()
    const c = createCaller(core, { kind: 'key', name: 'one', permissions: ['send'], recipients: [person], dailyCap: 1 }).caller
    const a = await sendMessage(core, c, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' })
    const b = await sendMessage(core, c, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' })   // cap is 1: a replay must not hit it
    expect(b).toMatchObject({ ok: true, replay: true })
    expect((b as any).message.id).toBe((a as any).message.id)
    expect(fake.sent).toHaveLength(1)
    expect(listAudit(core, { action: 'message.replay' })).toHaveLength(1)
  })
  it('refuses the same key with a different body', async () => {
    const { core, caller } = setup()
    await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' })
    expect(await sendMessage(core, caller, { to: '+15555550100', text: 'different' }, { idempotencyKey: 'k1' })).toMatchObject({ ok: false, status: 409, code: 'idempotency_conflict' })
  })
  it('keys belong to a caller', async () => {
    const { core, fake, caller } = setup()
    const other = createCaller(core, { kind: 'key', name: 'other', permissions: ['send'], recipients: [person] }).caller
    await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' })
    await sendMessage(core, other, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' })
    expect(fake.sent).toHaveLength(2)
  })
  // Review Focus 3
  it('two simultaneous requests with one key make one message', async () => {
    const { core, fake, caller } = setup()
    const [a, b] = await Promise.all([
      sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'race' }),
      sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'race' }),
    ])
    expect((a as any).message.id).toBe((b as any).message.id)
    expect(fake.sent).toHaveLength(1)
  })
  it('ignores a key longer than 255 characters', async () => {
    const { core, fake, caller } = setup()
    const long = 'k'.repeat(300)
    await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: long })
    await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: long })
    expect(fake.sent).toHaveLength(2)
  })
  it('forgets keys after 24 hours', async () => {
    const { core, fake, caller } = setup()
    await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' })
    core.advance(24 * 3_600_000 + 1)
    await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, { idempotencyKey: 'k1' })
    expect(fake.sent).toHaveLength(2)
  })
})
it('a caller sees only its own messages', async () => {
  const { core, caller } = setup()
  const other = createCaller(core, { kind: 'key', name: 'other', permissions: ['send'], recipients: [person] }).caller
  const r = await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, {})
  expect(getMessage(core, other, (r as any).message.id)).toBeNull()
  expect(getMessage(core, caller, 'msg_doesnotexist')).toBeNull()
  expect(listAudit(core, { action: 'message.read' }).map(e => e.result)).toEqual(['refused', 'refused'])
  getMessage(core, caller, (r as any).message.id)
  expect(listAudit(core, { action: 'message.read' })[0]).toMatchObject({ result: 'ok', messageId: (r as any).message.id })
})
it('whoami reports limits and usage', async () => {
  const { core, caller } = setup()
  await sendMessage(core, caller, { to: '+15555550100', text: 'hi' }, {})
  expect(whoami(core, caller)).toMatchObject({ permissions: ['send'], anyone: false, recipients: ['+15555550100'], limits: { ratePerMinute: 5, dailyCap: 30, maxLength: 1500 }, usage: { messagesToday: 1, lastMinute: 1 } })
})
```

- [ ] **Step 2: Run it.** Expected: FAIL, cannot find `./send`.
- [ ] **Step 3: Implement `core/messages/idempotency.ts` and `core/messages/send.ts`.**
- [ ] **Step 4: Run all tests.** `pnpm test`. Expected: PASS.
- [ ] **Step 5: Commit.** `git add -A && git commit -m "feat: send, get and whoami with idempotency"`

---

### Task 10: The BlueBubbles backend

**Files:**
- Create: `core/backend/bluebubbles/client.ts`, `core/backend/bluebubbles/client.test.ts`, `core/backend/bluebubbles/fixtures/*.json` (hand-written in this task from the shapes below; replaced by recorded ones in Task 13)
- Modify: `core/index.ts` (use this backend when `config.backend === 'bluebubbles'`)

**Interfaces:**
- Consumes: `Backend`, `BackendInfo`, `SendOutcome`, `BackendUnavailable`, `Recipient`.
- Produces:

```ts
export function createBlueBubblesBackend(opts: { url: string; password: string; fetchImpl?: typeof fetch; timeoutMs?: number }): Backend
/** The BlueBubbles chat identifier for a recipient: 'iMessage;-;<address>' for an address, 'iMessage;+;<chatId>' for a group. */
export function chatGuidFor(r: Recipient): string
```

BlueBubbles calls this task uses (every request carries `?password=`, built with `URLSearchParams`):

| Operation | Request | Reads from the JSON envelope `{ status, message, data, error? }` |
|---|---|---|
| `info` | `GET /api/v1/server/info` | `data.server_version` (string), `data.private_api` (boolean), `data.helper_connected` (boolean), `data.detected_imessage` (string or null) |
| `sendText` | `POST /api/v1/message/text`, JSON body `{ chatGuid, tempGuid, message, method: 'private-api' }` | `data.guid` (string) |
| `findOwnMessage` | `GET /api/v1/chat/{chatGuid}/message?after={ms}&sort=DESC&limit=50` (chat GUID URL-encoded) | array of `{ guid, text, isFromMe, dateCreated }`; the first with `isFromMe === true`, `text === text` and `dateCreated >= since` |

Outcome classification for `sendText`:

| What happened | Outcome |
|---|---|
| 2xx with a string `data.guid` | `accepted` |
| 2xx without a usable `data.guid`, or a body that is not the JSON envelope | `ambiguous` |
| The request timed out (default 15 s), or the connection dropped after the request was written | `ambiguous` |
| Connection refused, DNS failure, or any error before the request was written | `retryable` |
| 5xx, 408, 429 | `retryable` |
| 401, 403 | `retryable`, error `backend_auth` (a wrong password is a configuration fault to fix, not a reason to drop the message) |
| Any other 4xx | `final`, error from `error.message` or `message` |

`info` and `findOwnMessage` throw `BackendUnavailable` on any failure, including a non-envelope body. A 404 from `findOwnMessage` means the chat does not exist yet and returns null.

No error message, thrown or returned, may contain the password or a URL that includes it.

- [ ] **Step 1: Write the fixtures** `server-info.json`, `send-text-ok.json`, `send-text-400.json`, `chat-messages.json` with the fields in the table and placeholder values (`+15555550100`, GUIDs such as `00000000-0000-4000-8000-000000000001`).

- [ ] **Step 2: Write the failing test** in `core/backend/bluebubbles/client.test.ts`. Use a `fetchImpl` stub that records each request and returns a scripted `Response` or throws.

```ts
it('puts the password in the query and nowhere else', async () => {
  const { backend, requests } = stub([json(200, fixture('server-info'))])
  await backend.info()
  expect(new URL(requests[0].url).searchParams.get('password')).toBe('secret')
  expect(JSON.stringify([...requests[0].headers])).not.toContain('secret')
})
it('reads server info', async () => {
  const { backend } = stub([json(200, fixture('server-info'))])
  expect(await backend.info()).toEqual({ version: '1.9.12', privateApi: true, helperConnected: true, identity: 'agent@example.com' })
})
it('sends through the private API to the direct chat', async () => {
  const { backend, requests } = stub([json(200, fixture('send-text-ok'))])
  const out = await backend.sendText({ to: person, text: 'hello', tempId: 't-1' })
  expect(out).toEqual({ kind: 'accepted', guid: '00000000-0000-4000-8000-000000000001' })
  expect(JSON.parse(requests[0].body)).toEqual({ chatGuid: 'iMessage;-;+15555550100', tempGuid: 't-1', message: 'hello', method: 'private-api' })
})
it('encodes the chat identifier in a path', async () => {
  const { backend, requests } = stub([json(200, fixture('chat-messages'))])
  await backend.findOwnMessage({ to: person, text: 'hello', since: new Date(0) })
  expect(requests[0].url).toContain('/api/v1/chat/iMessage%3B-%3B%2B15555550100/message')
})
it('finds only its own message with the same text since the given time', async () => { /* chat-messages.json holds: same text from someone else; same text from me but older; same text from me and new → returns the third guid */ })
it.each([
  ['500', () => json(500, { status: 500, message: 'boom' }), 'retryable'],
  ['429', () => json(429, {}), 'retryable'],
  ['401', () => json(401, { status: 401, message: 'Unauthorized' }), 'retryable'],
  ['400', () => json(400, fixture('send-text-400')), 'final'],
  // Review Focus 4
  ['an HTML page', () => new Response('<html>Bad gateway</html>', { status: 200, headers: { 'content-type': 'text/html' } }), 'ambiguous'],
  ['an empty 200', () => new Response('', { status: 200 }), 'ambiguous'],
  ['200 without a guid', () => json(200, { status: 200, data: {} }), 'ambiguous'],
  ['a timeout', () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) }, 'ambiguous'],
  ['connection refused', () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }) }, 'retryable'],
  ['a reset mid-flight', () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }) }, 'ambiguous'],
])('classifies %s', async (_name, respond, kind) => {
  const { backend } = stub([respond])
  expect((await backend.sendText({ to: person, text: 'hi', tempId: 't' })).kind).toBe(kind)
})
it('info throws BackendUnavailable on nonsense, and never leaks the password', async () => {
  const { backend } = stub([() => new Response('<html>', { status: 200 })])
  await expect(backend.info()).rejects.toBeInstanceOf(BackendUnavailable)
  const { backend: b2 } = stub([() => { throw new TypeError('fetch failed: http://127.0.0.1:1234/api/v1/server/info?password=secret') }])
  await expect(b2.info()).rejects.toSatisfy((e: Error) => !String(e).includes('secret') && !String((e as any).cause ?? '').includes('secret'))
})
it('treats a missing chat as "not found" in the lookup', async () => {
  const { backend } = stub([json(404, { status: 404, message: 'Chat does not exist' })])
  expect(await backend.findOwnMessage({ to: person, text: 'hi', since: new Date(0) })).toBeNull()
})
```

- [ ] **Step 3: Run it.** Expected: FAIL, cannot find `./client`.
- [ ] **Step 4: Implement `core/backend/bluebubbles/client.ts`** to the tables above, and wire it into `createCore`.
- [ ] **Step 5: Run all tests.** `pnpm test`. Expected: PASS.
- [ ] **Step 6: Commit.** `git add -A && git commit -m "feat: BlueBubbles backend for info, send and lookup"`

---

### Task 11: The HTTP gate and routes

**Files:**
- Create: `server/utils/client-address.ts`, `server/utils/failures.ts`, `server/utils/gate.ts`, `server/utils/gate.test.ts`, `server/utils/respond.ts`, `server/utils/core.ts`, `server/plugins/core.ts`, `server/middleware/gate.ts`, `server/api/v1/messages.post.ts`, `server/api/v1/messages/[id].get.ts`, `server/api/v1/me.get.ts`, `server/api/v1/routes.test.ts`

**Interfaces:**
- Consumes: `createCore`, `loadConfig`, `configWarnings`, `migrate`, `recoverInterrupted`, `tick`, `authenticateKey`, `sendMessage`, `getMessage`, `whoami`, `recordAudit`.
- Produces:

```ts
// server/utils/client-address.ts
/** The socket peer, unless the peer is a trusted proxy; then the right-most X-Forwarded-For entry that is not a trusted proxy. Null when there is no peer. */
export function clientAddress(peer: string | null, forwardedFor: string | null, trustedProxies: readonly string[]): string | null

// server/utils/failures.ts
export const FAILURE_LIMIT = 10
export const FAILURE_WINDOW_MS = 600_000
export interface FailureLimiter { check(address: string): { ok: true } | { ok: false; retryAfterSeconds: number }; fail(address: string): void }
export function createFailureLimiter(clock: Clock): FailureLimiter   // in memory

// server/utils/gate.ts
export const MAX_BODY_BYTES = 1_048_576
export interface GateRequest { method: string; url: string; headers: Headers; client: string | null }
export type GateOutcome = { action: 'pass'; caller?: Caller } | { action: 'reject'; status: number; code: string; message: string; headers?: Record<string, string> }
export function runGate(req: GateRequest, deps: { authenticate(key: string): Caller | null; failures: FailureLimiter }): GateOutcome

// server/utils/respond.ts
export function errorBody(code: string, message: string): { error: { code: string; message: string } }
export function serialiseMessage(m: Message): { id: string; status: MessageStatus; to: string; text: string; failure_reason: string | null; created_at: string; expires_at: string; sent_at: string | null }
```

The gate, in order, for a request whose path is `/api` or starts with `/api/`. Any other path passes untouched.

1. A query parameter named `key`, `api_key`, `apikey`, `token`, `access_token`, `password` or `authorization` (any case) → 400 `credential_in_url`, "Credentials are accepted only in the Authorization header." Checked before anything else, on every API path including `/api/health`.
2. `Transfer-Encoding` present → 411 `length_required`. `Content-Length` not digits → 400 `invalid`. Greater than `MAX_BODY_BYTES` → 413 `too_large`. All three add `Connection: close`.
3. `GET` or `HEAD /api/health` → pass.
4. Known routes: `POST /api/v1/messages`, `GET /api/v1/messages/{id}`, `GET /api/v1/me`. Anything else under `/api` → 404 `not_found`, before any credential is looked at.
5. No `Authorization` header → 401 `unauthenticated`, with `WWW-Authenticate: Bearer`. Not counted.
6. `failures.check(client)` not ok → 429 `rate_limited` with `Retry-After`. Not counted again.
7. The header must be `Bearer <token>` (scheme case-insensitive, one space or more, surrounding whitespace trimmed). `authenticate(token)` null, or a malformed header → `failures.fail(client)`, 401 `unauthenticated`.
8. `POST` with a body whose `Content-Type` is not `application/json` → 415 `invalid`.
9. Pass with the caller.

`client` null is bucketed as the string `'unknown'`.

Routes:

| Route | Does | Success | Errors |
|---|---|---|---|
| `POST /api/v1/messages` | Body `{ to: string, text: string, expires_in?: number }`; anything else in the body, or a wrong type → 400 `invalid`. Calls `sendMessage` with the `Idempotency-Key` header and the client address | 201 with the serialised message; 200 when `replay` | The `SendResult` status and code; 429 carries `Retry-After` |
| `GET /api/v1/messages/{id}` | `getMessage` | 200 | 404 `not_found` |
| `GET /api/v1/me` | `whoami`, with snake_case keys | 200 | none |

Every response from `/api` carries `Cache-Control: no-store`.

`server/plugins/core.ts`: builds the `Core` once from `process.env`; logs each `configWarnings` line; opens the database at `<dataDir>/homeline.db` (creating the directory, mode 0700); runs `migrate`; runs `health.check(true)` and logs the state in one line; awaits `recoverInterrupted`; starts `setInterval(() => tick(core), 2000)`; on Nitro's `close` hook clears the interval and closes the database. It logs the BlueBubbles URL without its query string, and never the password.

- [ ] **Step 1: Write the failing gate test** in `server/utils/gate.test.ts` (plain inputs, no framework). `gate(method, url, headers?, client?)` is a helper that calls `runGate` with a test core's `authenticateKey`, a real `createFailureLimiter` on a movable clock, and a wrapper that records each address passed to `fail` in `failures.failed`. `goodKey` belongs to a caller named `alerts`.

```ts
const pass = (o: GateOutcome) => expect(o.action).toBe('pass')
const rejected = (o: GateOutcome, status: number, code: string) => expect(o).toMatchObject({ action: 'reject', status, code })

it('leaves non-API paths alone', () => pass(gate('GET', '/')))
it('rejects a credential in the URL before anything else, even on health', () => {
  for (const p of ['key', 'API_KEY', 'token', 'access_token', 'password', 'Authorization'])
    rejected(gate('GET', `/api/health?${p}=hl_abc`), 400, 'credential_in_url')
})
it('caps and frames bodies from the headers', () => {
  rejected(gate('POST', '/api/v1/messages', { 'content-length': '1048577', authorization: `Bearer ${goodKey}` }), 413, 'too_large')
  rejected(gate('POST', '/api/v1/messages', { 'transfer-encoding': 'chunked' }), 411, 'length_required')
  rejected(gate('POST', '/api/v1/messages', { 'content-length': 'abc' }), 400, 'invalid')
})
it('lets health through without a credential', () => pass(gate('GET', '/api/health')))
it('404s an unknown API path before looking at any credential', () => {
  const o = gate('GET', '/api/v1/nope', { authorization: 'Bearer hl_wrong' })
  rejected(o, 404, 'not_found')
  expect(failures.failed).toEqual([])
})
it('401s a missing credential without counting it', () => {
  const o = gate('GET', '/api/v1/me')
  rejected(o, 401, 'unauthenticated')
  expect((o as any).headers['www-authenticate']).toBe('Bearer')
  expect(failures.failed).toEqual([])
})
it('authenticates a key, tolerating scheme case and spacing', () => {
  for (const h of [`Bearer ${goodKey}`, `bearer ${goodKey}`, `  Bearer   ${goodKey}  `]) {
    const o = gate('GET', '/api/v1/me', { authorization: h })
    expect(o).toMatchObject({ action: 'pass', caller: { name: 'alerts' } })
  }
})
it('counts a bad key against the address and locks it out after 10', () => {
  for (let i = 0; i < 10; i++) rejected(gate('GET', '/api/v1/me', { authorization: 'Bearer hl_wrong' }, '192.0.2.10'), 401, 'unauthenticated')
  const locked = gate('GET', '/api/v1/me', { authorization: `Bearer ${goodKey}` }, '192.0.2.10')
  rejected(locked, 429, 'rate_limited')
  expect(Number((locked as any).headers['retry-after'])).toBeGreaterThan(0)
  pass(gate('GET', '/api/v1/me', { authorization: `Bearer ${goodKey}` }, '192.0.2.11'))   // another address is unaffected
  clock.advance(600_001)
  pass(gate('GET', '/api/v1/me', { authorization: `Bearer ${goodKey}` }, '192.0.2.10'))
})
it('requires JSON for a POST body', () => rejected(gate('POST', '/api/v1/messages', { authorization: `Bearer ${goodKey}`, 'content-length': '5', 'content-type': 'text/plain' }), 415, 'invalid'))

describe('clientAddress', () => {
  it('ignores forwarded headers from an untrusted peer', () => expect(clientAddress('203.0.113.5', '198.51.100.1', [])).toBe('203.0.113.5'))
  it('takes the right-most untrusted hop behind a trusted proxy', () => expect(clientAddress('192.0.2.10', '198.51.100.1, 203.0.113.7', ['192.0.2.10'])).toBe('203.0.113.7'))
  it('skips trusted hops in the chain', () => expect(clientAddress('192.0.2.10', '203.0.113.7, 192.0.2.11', ['192.0.2.10', '192.0.2.11'])).toBe('203.0.113.7'))
  it('falls back to the peer when the header is absent or all trusted', () => expect(clientAddress('192.0.2.10', null, ['192.0.2.10'])).toBe('192.0.2.10'))
})
```

- [ ] **Step 2: Run it.** `pnpm vitest run server/utils`. Expected: FAIL, cannot find `./gate`.
- [ ] **Step 3: Implement** `client-address.ts`, `failures.ts`, `gate.ts`, `respond.ts`.
- [ ] **Step 4: Run it.** Expected: PASS.
- [ ] **Step 5: Write the failing route test** in `server/api/v1/routes.test.ts` using `@nuxt/test-utils/e2e` (`setup`, `fetch`, `url`). The server must start with `HOMELINE_BACKEND=fake` and `HOMELINE_DATA_DIR` set to a fresh temp directory; check the package's current documentation for how `setup` passes environment variables to the server it starts. Before the server starts, create two callers in that directory with core functions (`openDb`, `migrate`, `createCore`, `createCaller`): `alerts` with `send` to `+15555550100`, and `slow` with the same plus `ratePerMinute: 1`. `post` and `get` below are small helpers that add the `Authorization` header.

```ts
it('sends a message with one request', async () => {
  const res = await post('/api/v1/messages', { to: '+15555550100', text: 'The backup finished.' }, key)
  expect(res.status).toBe(201)
  expect(await res.json()).toMatchObject({ status: 'sent', to: '+15555550100', text: 'The backup finished.', failure_reason: null })
  expect(res.headers.get('cache-control')).toBe('no-store')
})
it('returns the same message for a repeated Idempotency-Key, with 200', async () => {
  const a = await post('/api/v1/messages', { to: '+15555550100', text: 'once' }, key, { 'idempotency-key': 'abc' })
  const b = await post('/api/v1/messages', { to: '+15555550100', text: 'once' }, key, { 'idempotency-key': 'abc' })
  expect([a.status, b.status]).toEqual([201, 200])
  expect((await a.json()).id).toBe((await b.json()).id)
})
it('reports a refusal in the error envelope', async () => {
  const res = await post('/api/v1/messages', { to: '+15555550199', text: 'hi' }, key)
  expect(res.status).toBe(403)
  expect(await res.json()).toEqual({ error: { code: 'recipient_not_allowed', message: expect.any(String) } })
})
it('sends Retry-After with a cap refusal', async () => { /* a key with ratePerMinute 1: the second send is 429 with a numeric Retry-After */ })
it('rejects an unknown field and a wrong type', async () => {
  expect((await post('/api/v1/messages', { to: '+15555550100', text: 'hi', extra: 1 }, key)).status).toBe(400)
  expect((await post('/api/v1/messages', { to: 15555550100, text: 'hi' }, key)).status).toBe(400)
})
it('gets a message and whoami', async () => {
  const sent = await (await post('/api/v1/messages', { to: '+15555550100', text: 'hi' }, key)).json()
  expect((await get(`/api/v1/messages/${sent.id}`, key)).status).toBe(200)
  expect((await get('/api/v1/messages/msg_nope', key)).status).toBe(404)
  expect(await (await get('/api/v1/me', key)).json()).toMatchObject({ name: 'alerts', permissions: ['send'], recipients: ['+15555550100'], limits: { daily_cap: 30 } })
})
it('refuses a key in the query string', async () => {
  expect((await fetch(url(`/api/v1/me?key=${key}`))).status).toBe(400)
})
```

- [ ] **Step 6: Run it.** Expected: FAIL (routes return 404).
- [ ] **Step 7: Implement** `server/plugins/core.ts`, `server/utils/core.ts`, `server/middleware/gate.ts` and the three routes. Add `@nuxt/test-utils` as a dev dependency.
- [ ] **Step 8: Run everything.** `pnpm test && pnpm lint && pnpm typecheck`. Expected: PASS, clean.
- [ ] **Step 9: Commit.** `git add -A && git commit -m "feat: HTTP gate and the messages and me routes"`

---

### Task 12: The key command

**Files:**
- Create: `scripts/key.ts`, `scripts/key.test.ts`
- Modify: `README.md` (a "Keys" section showing `create` and the curl example from the spec)

**Interfaces:**
- Consumes: `loadConfig`, `openDb`, `migrate`, `createCore`, `createCaller`, `updateCaller`, `revokeCaller`, `getCaller`, `listCallers`, `parseRecipient`.
- Produces:

```ts
/** Runs one command against the database in the configured data directory. Returns the exit code. */
export function runKeyCommand(argv: string[], io: { out(line: string): void; err(line: string): void; env: Record<string, string | undefined> }): number
```

Commands (`pnpm key <command>`):

| Command | Does |
|---|---|
| `create <name> [--may send,react,presence,read,events] [--to <address-or-chat:id>]... [--anyone] [--per-minute N] [--per-day N] [--max-length N] [--prefix TEXT] [--expires ISO-DATE]` | Creates a key caller. Prints the caller as `show` does, then one line: `Key (shown once): hl_…` |
| `list` | One line per caller: name, permissions, recipient count or `anyone`, `revoked`/`expired` when so |
| `show <name>` | All limits, recipients, created and last-used times. Never the key |
| `set <name> [the same options as create]` | Replaces the options given; `--to` replaces the whole list |
| `revoke <name>` | Revokes |

Exit codes: 0 success, 1 a refused operation (`CallerError`, unknown name), 64 bad usage. It uses the backend `fake` setting only to build the `Core`; it never contacts BlueBubbles and does not need `BLUEBUBBLES_PASSWORD`.

- [ ] **Step 1: Write the failing test** in `scripts/key.test.ts` (each test uses a fresh temp `HOMELINE_DATA_DIR`)

```ts
it('creates a key and shows it once', () => {
  const { code, out } = run(['create', 'alerts', '--may', 'send', '--to', '+1 (555) 555-0100', '--per-day', '50'])
  expect(code).toBe(0)
  expect(out.filter(l => /hl_[A-Za-z0-9_-]{43}/.test(l))).toHaveLength(1)
  const shown = run(['show', 'alerts'])
  expect(shown.out.join('\n')).toMatch(/\+15555550100/)
  expect(shown.out.join('\n')).not.toMatch(/hl_/)
})
it('the created key authenticates', () => {
  const { out } = run(['create', 'alerts', '--may', 'send', '--to', '+15555550100'])
  const key = out.join('\n').match(/hl_[A-Za-z0-9_-]{43}/)![0]
  expect(authenticateKey(coreFor(dir), key)?.name).toBe('alerts')
})
it('refuses a local-format number, the anyone rule, and unknown options', () => {
  expect(run(['create', 'a', '--to', '555-555-0100']).code).toBe(1)
  expect(run(['create', 'b', '--anyone', '--may', 'send,read']).code).toBe(1)
  expect(run(['create', 'c', '--frobnicate']).code).toBe(64)
  expect(run([]).code).toBe(64)
})
it('sets, lists and revokes', () => {
  run(['create', 'alerts', '--may', 'send', '--to', '+15555550100'])
  expect(run(['set', 'alerts', '--per-minute', '10', '--to', '+15555550101']).code).toBe(0)
  expect(run(['show', 'alerts']).out.join('\n')).toMatch(/\+15555550101/)
  expect(run(['revoke', 'alerts']).code).toBe(0)
  expect(run(['list']).out.join('\n')).toMatch(/alerts.*revoked/)
  expect(run(['revoke', 'nobody']).code).toBe(1)
})
```

- [ ] **Step 2: Run it.** Expected: FAIL, cannot find `./key`.
- [ ] **Step 3: Implement `scripts/key.ts`** with `node:util` `parseArgs`. The bottom of the file runs `runKeyCommand(process.argv.slice(2), …)` and sets `process.exitCode` only when the file is the entry point.
- [ ] **Step 4: Run it.** Expected: PASS.
- [ ] **Step 5: Check the built server end to end with the fake backend.** This is the first point where a build, a migration from an empty directory, a key and a send all exist together.

Run:
```bash
export HOMELINE_BACKEND=fake HOMELINE_DATA_DIR="$(mktemp -d)"
pnpm build
KEY=$(pnpm -s key create alerts --may send --to +15555550100 | grep -o 'hl_[A-Za-z0-9_-]*')
node bin/homeline.mjs & sleep 2
curl -s -o /dev/stderr -w '%{http_code}\n' http://127.0.0.1:4747/api/v1/messages \
  -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"to":"+15555550100","text":"The backup finished."}'
curl -s -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:4747/api/v1/me?key=$KEY"
kill %1
```
Expected: a JSON message with `"status":"sent"` and `201`, then `400`. If the server fails to start because the migrations folder or the SQLite binary is missing from `.output`, fix the Nitro configuration from Task 2 Step 5 and run this again.

- [ ] **Step 6: Commit.** `git add -A && git commit -m "feat: key command for creating and managing callers"`

---

### Task 13: Recorded fixtures and the end-to-end check

**Precondition:** a BlueBubbles **1.9.12** server you control, with the Private API connected, and a test recipient the owner has named. Do not start this task without both. Tasks 1 to 12 do not need either.

**Files:**
- Create: `scripts/record-fixtures.ts`, `core/backend/bluebubbles/live.test.ts`
- Modify: `core/backend/bluebubbles/fixtures/*.json` (replaced by recorded, scrubbed responses), `core/backend/bluebubbles/client.test.ts` (only if a recorded shape differs from the hand-written one)

**Interfaces:**
- Produces: `pnpm tsx scripts/record-fixtures.ts` writes the four fixture files. It refuses to run unless `HOMELINE_TEST_RECIPIENT` and `BLUEBUBBLES_PASSWORD` are set and `info` reports a version of at least 1.9.12.

Scrubbing, applied to every recorded value before it is written: phone numbers → `+15555550100`, email addresses → `agent@example.com`, GUIDs → sequential placeholder GUIDs, message text → `[homeline test] fixture`, any field whose name contains `password`, `token`, `address`, `ip`, `url` or `path` → a placeholder of the same type. The script prints the names of the fields it kept, never their values.

- [ ] **Step 1: Write `scripts/record-fixtures.ts`.** It calls `info`, sends one text `[homeline test] fixture` to the test recipient, reads that chat's last 5 messages, and makes one deliberately invalid send (empty `chatGuid`) for the 400 shape.
- [ ] **Step 2: Run it** against the real server. Expected: four files rewritten, one text received by the test recipient.
- [ ] **Step 3: Read the diff of the fixtures.** Confirm by eye that no real number, address, name, hostname or message text is in them. Then `pnpm vitest run core/backend`. Expected: PASS. If a shape differs from Task 10's hand-written fixture, fix the client and its test, not the fixture.
- [ ] **Step 4: Write `core/backend/bluebubbles/live.test.ts`**, skipped unless `HOMELINE_TEST_RECIPIENT` is set:

```ts
describe.skipIf(!process.env.HOMELINE_TEST_RECIPIENT)('live BlueBubbles', () => {
  it('reports a supported server', async () => {
    const info = await backend.info()
    expect(versionAtLeast(info.version, MIN_BACKEND_VERSION)).toBe(true)
    expect(info.helperConnected).toBe(true)
  })
  it('sends one text to the test recipient and can find it again', async () => {
    const text = `[homeline test] ${new Date().toISOString()}`
    const since = new Date(Date.now() - 5000)
    const out = await backend.sendText({ to, text, tempId: crypto.randomUUID() })
    expect(out.kind).toBe('accepted')
    expect(await backend.findOwnMessage({ to, text, since })).toBe((out as { guid: string }).guid)
  })
})
```

- [ ] **Step 5: Run it.** `HOMELINE_TEST_RECIPIENT=… BLUEBUBBLES_PASSWORD=… pnpm vitest run core/backend/bluebubbles/live.test.ts`. Expected: PASS, one text received.
- [ ] **Step 6: End to end, by hand.** Build and start Homeline against the real server, create a key with `send` to the test recipient, and send with `curl` exactly as the spec's example does. Confirm: the response is `201` with `"status":"sent"`; the text arrives; `pnpm key show <name>` shows a last-used time; the audit table holds the send. Stop BlueBubbles, send again, confirm `"status":"queued"`; start BlueBubbles, confirm the text arrives within five minutes and exactly once. Restart Homeline while a message is queued and confirm it still goes out once.
- [ ] **Step 7: Commit.** Read the whole diff for deployment specifics first. `git add -A && git commit -m "test: recorded BlueBubbles fixtures and live checks"`

---

## What this plan leaves for later plans

| Plan | Adds |
|---|---|
| 2. Inbound | The Socket.IO feed, doorbell handling, the catch-up scan, the event log, `GET /events`, `delivered` status, confirming ambiguous sends from the feed's echo of the temporary identifier |
| 3. Reads, tapbacks, presence | The remaining REST routes, attachments, whole-thread reading with sender labels, tapbacks counted in the daily cap, the general request limiter for reads |
| 4. Web app | better-auth, the owner bootstrap command, TOTP, sessions, the six screens, the pass-through |
| 5. MCP by service key | `/api/mcp` and the six tools |
| 6. OAuth MCP | The proof, the consent screen, connections |
| 7. Backup and retention | Scheduled database copies, pruning of events and audit entries |
