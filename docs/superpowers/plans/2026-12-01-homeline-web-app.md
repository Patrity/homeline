# Web App (Step C) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The owner signs in with a password and a TOTP code and, in a browser, manages keys, reads the audit log and sees the service's status.

**Architecture:** better-auth (email and password, sign-up closed, the two-factor plugin) stores its tables in Homeline's own SQLite database through the drizzle adapter, so there is one migration path. It is mounted under `/api/auth`, behind the existing gate, which lets through a fixed list of its routes. The owner's own API lives under `/api/owner` and is authenticated by the session cookie; the gate requires TOTP to be enrolled and requires cookie-authenticated writes to come from Homeline's own origin. The single owner account is created by a terminal command. The pages are a client-only Nuxt app that calls `/api/owner`. The web app is off unless two settings are present, so a deployment that only uses keys is unchanged.

**Tech Stack:** TypeScript strict, Nuxt 4 / Nitro, better-auth 1.7 with `@better-auth/drizzle-adapter`, drizzle-orm + better-sqlite3, `uqr` for the QR code, Vitest, pnpm, Node 22. No UI library.

**Spec:** `docs/superpowers/specs/2026-11-30-homeline-design.md` (sections "Web app", "Owner pass-through", "Authentication and the public edge", "Audit log", "Revised build order").

## Global Constraints

- `core/` imports nothing from `nuxt`, `nitro`, `h3`, `server/`, `bin/` or `better-auth` (drizzle table definitions for the auth tables may live in `core/db/`; they import only drizzle).
- The repository is public. No real hostname, address, phone number, email, name or identifier in code, tests, fixtures, docs or commit messages. Placeholders: `example.com`, `owner@example.com`, `+15555550100`, `192.0.2.10`.
- Tests use the fake backend. No test contacts a real server or sends a real message.
- **Sign-up is closed.** No HTTP route creates an account. The owner is created only by the terminal command.
- **One owner.** Any row in the `user` table is the owner. There are no roles.
- **TOTP before anything else.** A signed-in owner whose `twoFactorEnabled` is false can reach only: the listed `/api/auth` routes and `GET /api/owner/me`. Every other `/api/owner` route answers 403 `totp_required`.
- **Cookie-authenticated writes come from Homeline's own origin.** A non-GET request authenticated by the session cookie must carry an `Origin` header equal to the origin of `HOMELINE_BASE_URL`, or, when it has no `Origin`, a `Sec-Fetch-Site` of `same-origin` or `none`. Otherwise 403 `bad_origin`.
- **A key never reaches `/api/owner` and a session never reaches `/api/v1`.** A request to `/api/owner` that carries an `Authorization` header is refused 403 `owner_session_required`; a session cookie on `/api/v1` is ignored.
- The gate's existing rules keep their order and still apply to every `/api` path: one reading of the path, no credential in the URL, body cap from the headers, unknown routes refused before any credential or session is looked up.
- The client address used for every limit is the one Homeline derives from its trusted-proxy list. better-auth must never see a client-supplied `X-Forwarded-For`.
- Secrets (the auth secret, the BlueBubbles password, passwords, TOTP secrets, backup codes, session tokens) never appear in a log line, an audit entry or an error message.
- The web app is off unless `HOMELINE_BASE_URL` and `HOMELINE_AUTH_SECRET` are both set. When off, `/api/auth` and `/api/owner` answer 503 `web_app_disabled` and everything under `/api/v1` works as before.
- Every owner action writes an audit entry with actor kind `owner`: sign-in results are recorded by Task 1's hook; each `/api/owner` route records what it did, to which caller, and the client address. Never a key, a password or message text beyond what the existing functions already record.
- TDD for Tasks 1 to 4. `pnpm test`, `pnpm lint`, `pnpm typecheck`, `pnpm build` pass before every commit. Commit messages carry no co-author line and name no tool or model.
- Not in this step: the Messages screen, a console for the pass-through, OAuth, MCP, roles, password reset by email, a forced password change, any UI library.

## Review Focus

1. **A route that should not exist.** better-auth exposes many endpoints (sign-up, account linking, delete-user, update-user, two-factor disable, list-accounts, and whatever plugins add). Expected: only the routes on the gate's list answer; a test lists every endpoint the configured better-auth instance exposes and asserts each one outside the list is refused 404 at the gate. (Task 3.)
2. **Signed in without TOTP.** Expected: every `/api/owner` route except `GET /api/owner/me` answers 403 `totp_required`, including creating a key and the pass-through. (Task 3.)
3. **A write from another origin.** A form on another site posts to `/api/owner/callers` with the owner's cookie. Expected: 403 `bad_origin`; nothing is created. A request with no `Origin` and `Sec-Fetch-Site: cross-site` is refused too. (Task 3.)
4. **A forged client address.** A sign-in request carries `X-Forwarded-For: 203.0.113.9` from an untrusted peer. Expected: better-auth's sign-in limit counts the socket peer, so rotating the header does not reset it. (Task 1.)
5. **The pass-through as an open door.** Expected: `path` must start with `/api/v1/`, may not contain `..`, a scheme, a host, `@`, or a `password` parameter; the request goes only to the configured BlueBubbles address; the answer never includes the password. (Task 4.)

---

### Task 1: better-auth in Homeline's database

**Files:**
- Modify: `package.json` (add `better-auth`, `@better-auth/drizzle-adapter` at the current 1.7 release), `core/config.ts`, `.env.example`, `core/db/schema.ts` (re-export), `core/audit/audit.ts` (action names)
- Create: `core/db/auth-schema.ts`, a new migration (generated), `server/utils/auth.ts`, `server/api/auth/[...all].ts`
- Test: `core/config.test.ts`, `server/utils/auth.test.ts`

**Interfaces:**
- Produces:
  - Config: `authSecret: string | null` (env `HOMELINE_AUTH_SECRET`; when set it must be at least 32 characters, else `ConfigError`), and `baseUrl` validated as an absolute `http:` or `https:` URL with no path, query or fragment (stored as its origin). `export function webAppEnabled(config: Config): boolean` is true when both are set. `configWarnings` gains a warning when `baseUrl` is `http:` and its host is not loopback.
  - `core/db/auth-schema.ts`: drizzle `sqliteTable` definitions for better-auth's tables `user`, `session`, `account`, `verification` and the two-factor plugin's table and `user.twoFactorEnabled` column, as the better-auth CLI generates them for the drizzle adapter with the SQLite dialect at this version (run the CLI, then move its output here; do not hand-write column types). No rate-limit table: the limit is kept in memory.
  - `server/utils/auth.ts`:
    - `export function createAuth(core: Core, overrides?: { allowSignUp?: boolean })` — builds the better-auth instance: `appName: 'Homeline'`, `baseURL: config.baseUrl`, `basePath: '/api/auth'`, `secret: config.authSecret`, the drizzle adapter over `core.db` with provider `sqlite`, `emailAndPassword: { enabled: true, disableSignUp: !overrides?.allowSignUp, minPasswordLength: 12, maxPasswordLength: 128 }`, `twoFactor({ issuer: 'Homeline' })`, `advanced.useSecureCookies` true exactly when the base URL is `https:`, `rateLimit: { enabled: true, storage: 'memory', window: 60, max: 120, customRules }` with 5 per 60 seconds on `/sign-in/email`, `/two-factor/verify-totp`, `/two-factor/verify-backup-code` and `/change-password`.
    - `export function getAuth(core: Core)` — the one instance for the process, or null when `webAppEnabled` is false.
    - `export async function ownerSession(core: Core, headers: Headers): Promise<{ userId: string; email: string; totpEnabled: boolean } | null>` — from `auth.api.getSession({ headers })`; null when there is no valid session or the web app is off.
    - An `after` hook that writes an audit entry for `/sign-in/email` (`owner.sign_in`, `ok` or `refused`), `/two-factor/verify-totp` and `/two-factor/verify-backup-code` (`owner.totp`, `ok` or `refused`), `/two-factor/enable` (`owner.totp_enrol`), `/change-password` (`owner.password_change`) and `/sign-out` (`owner.sign_out`), with the client address. Never the email of a failed attempt beyond 200 characters, never a password or code.
  - `server/api/auth/[...all].ts`: answers 503 `web_app_disabled` when `getAuth` is null; otherwise converts the event to a web request, **replaces** `X-Forwarded-For` with `event.context.clientAddress` (set by the gate; delete the header when it is null) and returns `auth.handler(request)`.

- [ ] **Step 1: Failing tests.**
  - `config.test.ts`: `HOMELINE_AUTH_SECRET` of 31 characters throws naming the variable; 32 is accepted; `HOMELINE_BASE_URL` of `https://homeline.example.com/` is stored as `https://homeline.example.com`; `ftp://x`, `https://homeline.example.com/app`, `not a url` throw; `webAppEnabled` is false with either missing; the warning appears for `http://192.0.2.10:4747` and not for `http://127.0.0.1:4747` or an `https:` URL.
  - `auth.test.ts` (a test core with the web app enabled; requests go through `auth.handler` with a `Request`, as a browser would send them):
    - `POST /api/auth/sign-up/email` is refused and creates no user.
    - A user created with `createAuth(core, { allowSignUp: true }).api.signUpEmail` can sign in through the normal instance and gets a session cookie; `ownerSession` returns its email and `totpEnabled: false`.
    - Enrolment: `two-factor/enable` with the password returns a TOTP URI; a correct code to `two-factor/verify-totp` sets `totpEnabled: true`. (Compute the code in the test from the URI's secret with an RFC 6238 helper written in the test file.)
    - After enrolment, a password-only sign-in returns the two-factor redirect and `ownerSession` for that response's cookies is null; after `verify-totp` it is the owner.
    - A wrong password six times within a minute from one address: the sixth answer is 429. Review Focus 4: the same six with a different `X-Forwarded-For` each time, sent through the route handler's header replacement with one client address, are still limited.
    - `getAuth` is null and `ownerSession` is null when the web app is off.
    - The audit log holds `owner.sign_in` `ok` and `refused` entries, and no column of any entry holds the password used.
- [ ] **Step 2:** Run those files; expect failures.
- [ ] **Step 3:** Add the dependencies, generate the auth schema with the better-auth CLI and the migration with the project's drizzle command, implement.
- [ ] **Step 4:** Focused tests, full suite, lint, typecheck, `pnpm build`. Check that the built server starts with the web app off (no new required setting).
- [ ] **Step 5:** Commit: `feat: owner sign-in with a password and TOTP, stored in Homeline's database`

### Task 2: The owner command

**Files:**
- Create: `scripts/owner.ts`, `bin/homeline-owner.mjs`
- Modify: `nuxt.config.ts` (bundle `owner.mjs` beside `key.mjs`, the same way), `package.json` (script `owner`), `README.md`
- Test: `scripts/owner.test.ts`

**Interfaces:**
- Consumes: `createAuth(core, { allowSignUp: true })` (Task 1); the way `scripts/key.ts` opens the core and resolves the data directory.
- Produces: `export async function runOwner(argv: string[], io: { out(line: string): void; err(line: string): void; isTTY: boolean; confirm(prompt: string): Promise<string> }, env: Env): Promise<number>` (exit code), and a thin `main` that calls it with the real terminal.
  - `create <email>`: refuses (exit 1, nothing written) when `io.isTTY` is false; when the web app is not enabled (says which setting is missing); when the email is not an email address; when any user exists. Otherwise generates a password of 24 random bytes as base64url, creates the user with `signUpEmail` (name `Owner`), writes an audit entry (`owner.create`, actor system), and only then prints the email and the password once, with one line saying TOTP is set up at first sign-in.
  - `reset`: for a lost password or authenticator. Refuses without a TTY. Asks the operator to type the owner's email to confirm; on a match deletes the owner's sessions, two-factor row, account and user rows in one transaction and writes an audit entry (`owner.reset`); prints that `create` can now be run. Keys and all other data are untouched.
  - `show`: prints whether an owner exists, its email and whether TOTP is enrolled. Never a secret.
  - Any failure prints one line without a stack and without the password, and leaves no user behind.

- [ ] **Step 1: Failing tests** (`runOwner` with a captured `io`, a temp data directory):
  - `create` without a TTY: exit 1, no user, the output holds no password.
  - `create` with the web app off: exit 1 and the message names the missing setting.
  - `create owner@example.com`: exit 0, one user, the printed password signs in through the normal auth instance, an `owner.create` audit entry exists and holds no password.
  - A second `create`: exit 1, still one user.
  - `reset` with the wrong email typed: nothing deleted. With the right one: no user, no session, no two-factor row; a key created before still authenticates; `create` works again.
  - `show` before and after `create`.
- [ ] **Step 2:** Run the file; expect failures.
- [ ] **Step 3:** Implement; add the bundle step and launcher; add a README section "The owner account" (create, what is printed, reset, that sign-up does not exist).
- [ ] **Step 4:** Tests, lint, typecheck, `pnpm build`; run `node bin/homeline-owner.mjs show` against the built output with a temp data directory.
- [ ] **Step 5:** Commit: `feat: a terminal command creates and resets the owner account`

### Task 3: The gate for `/api/auth` and `/api/owner`

**Files:**
- Modify: `server/utils/gate.ts`, `server/middleware/gate.ts`
- Test: `server/utils/gate.test.ts`, `server/utils/auth-routes.test.ts` (new)

**Interfaces:**
- Consumes: `ownerSession`, `getAuth`, `webAppEnabled` (Task 1).
- Produces:
  - `export const AUTH_ROUTES: ReadonlyArray<{ method: 'GET' | 'POST'; path: string }>` — exactly: `POST /api/auth/sign-in/email`, `POST /api/auth/sign-out`, `GET /api/auth/get-session`, `POST /api/auth/two-factor/enable`, `POST /api/auth/two-factor/verify-totp`, `POST /api/auth/two-factor/verify-backup-code`, `POST /api/auth/change-password`.
  - `export const OWNER_ROUTES` — the method and shape of each owner route Task 4 builds: `GET /api/owner/me`, `GET /api/owner/callers`, `POST /api/owner/callers`, `PATCH /api/owner/callers/<one segment>`, `POST /api/owner/callers/<one segment>/revoke`, `GET /api/owner/audit`, `GET /api/owner/status`, `POST /api/owner/passthrough`.
  - `event.context.owner?: { userId: string; email: string; totpEnabled: boolean }`, set when an owner route passes.
- Rules, in this order, for a path under `/api/auth` or `/api/owner` (the existing steps 0 to 2 — one reading of the path, no credential in the URL, body framing and cap — run first and unchanged; `/api/v1` and `/api/health` are untouched):
  1. Not on `AUTH_ROUTES` or `OWNER_ROUTES` → 404 `not_found`, before anything is looked up.
  2. The web app is off → 503 `web_app_disabled`.
  3. `/api/auth` routes: an address locked out by the failure limiter → 429; otherwise pass to better-auth (which has its own limit and its own origin check). No session is needed to reach them.
  4. `/api/owner` routes:
     - an `Authorization` header is present → 403 `owner_session_required` (a key is never an owner);
     - an address locked out by the failure limiter → 429 with `Retry-After`;
     - no session cookie → 401 `unauthenticated`, not counted;
     - a cookie that does not resolve to a session → the failure limiter counts it, 401 `unauthenticated`;
     - a non-GET request that fails the same-origin rule in Global Constraints → 403 `bad_origin`;
     - `totpEnabled` false and the route is not `GET /api/owner/me` → 403 `totp_required`;
     - a POST or PATCH body with a length above 0 must be `application/json` → else 415;
     - pass, with `event.context.owner` set.
- The session lookup is asynchronous and happens only after rule 2. Keep `runGate` pure and synchronous for `/api/v1`; how the owner path is structured (a second pure function fed the resolved session, for example) is the implementer's choice, as long as the order above is testable without a server.
- A session lookup that throws (the database is unavailable) answers 503, never 401.

- [ ] **Step 1: Failing tests.**
  - Pure gate tests for each rule and its order: unknown `/api/auth/x` and `/api/owner/x` are 404 with the web app off and on; a listed route is 503 when off; each `/api/owner` refusal in the order given (for example a request with both an `Authorization` header and a bad origin answers `owner_session_required`; one with a valid session, a bad origin and no TOTP answers `bad_origin`).
  - Review Focus 3: `POST /api/owner/callers` with a valid session and `Origin: https://evil.example` → 403 `bad_origin`; with no `Origin` and `Sec-Fetch-Site: cross-site` → 403; with no `Origin` and `Sec-Fetch-Site: same-origin` → pass; `GET` with a foreign `Origin` → pass (reads carry no side effect).
  - Review Focus 2: with `totpEnabled: false`, every entry of `OWNER_ROUTES` except `GET /api/owner/me` answers 403 `totp_required`.
  - An unresolvable cookie counts a failure and ten of them lock the address out; a request with no cookie does not count.
  - A key on `/api/owner/callers` → 403; a session cookie on `/api/v1/me` without a key → 401 as before.
  - The existing `/api/v1` gate tests pass unchanged.
  - Review Focus 1 (`auth-routes.test.ts`): build the real auth instance, enumerate every endpoint it exposes (method and path under `/api/auth`), and assert that each one not on `AUTH_ROUTES` is refused 404 by the gate, and that each entry of `AUTH_ROUTES` exists in the instance. If the instance offers no way to enumerate, read the endpoint table from the package the way its router does and say so in the report.
- [ ] **Step 2:** Run; expect failures.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Focused tests, full suite, lint, typecheck, `pnpm build`.
- [ ] **Step 5:** Commit: `feat: the gate admits the owner's session to the owner routes and a fixed list of sign-in routes`

### Task 4: The owner API

**Files:**
- Create: `core/owner/status.ts`, `core/owner/passthrough.ts`, `server/api/owner/me.get.ts`, `server/api/owner/callers.get.ts`, `server/api/owner/callers.post.ts`, `server/api/owner/callers/[id].patch.ts`, `server/api/owner/callers/[id]/revoke.post.ts`, `server/api/owner/audit.get.ts`, `server/api/owner/status.get.ts`, `server/api/owner/passthrough.post.ts`, `server/utils/owner.ts`
- Modify: `core/backend/types.ts`, `core/backend/fake.ts`, `core/backend/bluebubbles/client.ts` (one new operation, `raw`), `core/audit/audit.ts`
- Test: `core/owner/status.test.ts`, `core/owner/passthrough.test.ts`, `server/api/owner/routes.test.ts`

**Interfaces:**
- Consumes: `event.context.owner` (Task 3); existing `listCallers`, `createCaller`, `updateCaller`, `revokeCaller`, `getCaller`, `usageToday`, `listAudit`, `recipientText`, `parseRecipient`.
- Produces:
  - `server/utils/owner.ts`: `defineOwnerHandler(handler: (event, owner, core) => T)` — like `defineApiHandler`, but takes `event.context.owner`; answers 500 through the existing generic error path. `ownerActor(owner)` returns the audit actor `{ kind: 'owner', id: owner.userId, name: owner.email }`.
  - `GET /api/owner/me` → `{ email, totp_enabled }`.
  - `GET /api/owner/callers` → `{ callers: [{ id, name, kind, permissions, anyone, recipients: string[], limits: { rate_per_minute, daily_cap, max_length }, prefix, expires_at, revoked_at, created_at, last_used_at, usage: { messages_today, tapbacks_today }, shares_events_with: string[] }] }`. `shares_events_with` names the other active callers that hold `events` and share at least one chat with this one (empty unless this caller holds `events`).
  - `POST /api/owner/callers` body `{ name, permissions: string[], recipients: string[], anyone?: boolean, rate_per_minute?, daily_cap?, max_length?, prefix?, expires_at? }` → 201 `{ caller: {...}, key: "hl_…" }`. The key appears in this answer only. Validation errors from `createCaller` (`CallerError`) map to 400 with its code and message; a duplicate name to 409.
  - `PATCH /api/owner/callers/{id}` with any of the same fields except `name` → 200 `{ caller }`; unknown id → 404.
  - `POST /api/owner/callers/{id}/revoke` → 200 `{ caller }`.
  - `GET /api/owner/audit?caller=&action=&before=&limit=` → `{ entries: [...], next_before }`, newest first, `limit` 1 to 200 (default 50), `before` in milliseconds. Each entry as stored, including `text` for sends (the owner may read what callers asked to send).
  - `core/owner/status.ts`: `export function serviceStatus(core: Core): { backend: { state, version, privateApi, helperConnected, checkedAt }, feed: { connected, lastEventAt }, queue: { queued, sending, oldestQueuedAt }, events: { last: number, lastAt }, callers: { active }, retention: { lastPrunedAt } }` from the health object, `core.state`, and counts; `lastPrunedAt` from the newest `retention.prune` audit entry. `GET /api/owner/status` returns it in snake case.
  - `Backend.raw(input: { method: 'GET' | 'POST' | 'PUT' | 'DELETE'; path: string; query?: Record<string, string>; body?: unknown }): Promise<{ status: number; body: unknown }>` — sends one request to the backend's own API and returns its status and parsed JSON body (or the text when it is not JSON, cut at 262 144 characters). The real client adds the password itself and strips it from anything it returns or throws. The fake records calls in `rawCalls` and answers a scripted value.
  - `core/owner/passthrough.ts`: `export async function passthrough(core: Core, owner: { userId: string; email: string }, input: { method: string; path: string; query?: unknown; body?: unknown }, ctx: { clientAddress?: string | null }): Promise<{ ok: true; status: number; body: unknown } | { ok: false; status: 400 | 503; code: string; message: string }>`. Rules: `method` one of the four; `path` a string that starts with `/api/v1/`, at most 1 000 characters, holding none of `..`, `//`, `\`, `?`, `#`, `@`, whitespace or control characters; `query` an object of string values with no key equal to `password` in any letter case; `body` any JSON value or absent. It audits every call: action `passthrough`, actor owner, `detail: { method, path, status }`, never the query values or the body.
  - `POST /api/owner/passthrough` body `{ method, path, query?, body? }` → 200 `{ status, body }`.
- Every route audits what it did (`caller.create`, `caller.update`, `caller.revoke` already exist in `core/callers`: pass the owner as the actor if those functions take one, otherwise write the owner entry in the route and say so in the report; `owner.audit_read`, `owner.status_read`, `owner.callers_read` for reads).

- [ ] **Step 1: Failing tests.**
  - `status.test.ts`: counts of queued and sending messages; `oldestQueuedAt`; feed flags from `core.state`; `lastPrunedAt` after a prune that deleted something.
  - `passthrough.test.ts`: a valid call reaches the fake with its method, path, query and body and returns its status and body; Review Focus 5: each of these is refused 400 and the backend is not called — `path` `/api/v2/x`, `/api/v1/../x`, `http://example.com/api/v1/x`, `/api/v1/x?password=1`, `/api/v1/a b`, `//example.com/api/v1/x`, `/api/v1/x@example.com`; `query` `{ "Password": "x" }`; `method` `PATCH`; one audit entry per call with method, path and status and without query values or body; the backend down → 503.
  - Client test for `raw`: the password is added to the request and is absent from the returned body and from a thrown error; a non-JSON answer is returned as text.
  - `routes.test.ts` (the running test server with the web app enabled, an owner created and enrolled through the auth routes, requests carrying its cookie and a same-origin `Origin`): `me`; create a key and use it on `/api/v1/me`; the key is absent from the list afterwards; `PATCH` changes a limit; revoke makes the key answer 401; the audit list shows those actions with the owner as actor and filters by caller; `status` answers; the pass-through answers through the fake; a create with a bad permission name answers 400; `shares_events_with` names the other caller when two hold `events` on one chat.
- [ ] **Step 2:** Run; expect failures.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Focused tests, full suite, lint, typecheck, `pnpm build`.
- [ ] **Step 5:** Commit: `feat: the owner's API for keys, the audit log, status and the pass-through`

### Task 5: The pages (built directly; reviewed with the whole branch)

**Files:**
- Modify: `nuxt.config.ts` (`ssr: false`; response headers for pages: `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`), `app/app.vue`, `package.json` (`uqr`)
- Create: `app/composables/useOwner.ts` (the auth client with the two-factor client plugin, `me`, and a `call(method, path, body?)` helper that sends JSON and turns an error body into a message), `app/middleware/auth.global.ts`, `app/layouts/default.vue`, `app/assets/app.css`, and pages `login.vue`, `setup.vue`, `index.vue` (redirects to keys), `keys/index.vue`, `keys/new.vue`, `keys/[id].vue`, `audit.vue`, `status.vue`, `account.vue`

**What each does:**
- `login`: email and password; on the two-factor redirect, a code field (and "use a backup code"); errors in plain words, including 429 ("too many attempts; wait a minute").
- `setup`: shown when `totp_enabled` is false, and nothing else is reachable until it is done. Password → QR code (SVG from `uqr`) and the secret as text → a code to confirm → the backup codes, shown once, with a checkbox "I have stored these" before continuing.
- `keys`: the table from the spec (name, may, talk to, today, last used), a warning mark where `shares_events_with` is not empty, revoked keys greyed; `keys/new`: the form, a clear warning when "anyone" is ticked, and after creation the key shown once with a copy button and the sentence that it will not be shown again; `keys/[id]`: edit limits, list, permissions and expiry; revoke with a confirmation.
- `audit`: newest first, filter by caller and action, "older" paging, the text of a send shown on demand.
- `status`: the values from `GET /api/owner/status`, with plain labels and a clear mark when the backend is down or the feed is disconnected.
- `account`: change password; sign out.
- The route middleware is navigation only (the gate is the boundary): no session → `/login`; `totp_enabled` false → `/setup`.
- Plain HTML and one stylesheet; works at phone width; no external requests; nothing stored in `localStorage`.

- [ ] Build the pages; `pnpm lint`, `pnpm typecheck`, `pnpm build`.
- [ ] Commit: `feat: the owner's pages: sign-in, TOTP setup, keys, audit, status`

### Task 6: Browser check, the testing skill, documentation

**Files:**
- Create: `.claude/skills/browser-testing/SKILL.md` (how to start the dev server with the fake backend and a local data directory, seed a local-only owner, and drive the pages with `playwright-cli`; the fixture account's credentials live here and are for the local fake only), `scripts/seed-dev.ts` (creates the local owner with TOTP enrolled and prints a current code on request; refuses unless the backend is `fake`)
- Modify: `README.md` ("The web app": the two settings, the owner command, first sign-in, what each page is for, that plain `http:` on a network exposes the password), `docs/superpowers/specs/2026-11-30-homeline-design.md` (a section "Amendments from the web app step" before "Revised build order"), `.env.example`

- [ ] With `playwright-cli` against the dev server: sign in, enrol TOTP, see the backup codes, create a key and see it once, use it with `curl` on `/api/v1/me`, edit a limit, revoke it, find those actions in the audit page, open the status page, change the password, sign out, sign in again with the TOTP step. Fix what does not work.
- [ ] Write the skill, the README section and the design-doc amendments (the routes, the allow-list, TOTP rule, origin rule, the owner command and its reset, the rate limits, that the web app is off without its two settings, the pass-through's shape, and what was not built).
- [ ] `pnpm test`, `pnpm lint`, `pnpm typecheck`, `pnpm build`. Commit: `docs: the web app, the owner command and a browser-testing skill`

### Task 7: Live (the maintainer's deployment; run by the controller)

- [ ] Release with the web app off; confirm nothing changed for keys.
- [ ] Set the two settings in the deployment's env file, restart, and hand the owner the exact command to run in a terminal. The owner creates the account, signs in and enrols TOTP himself.
- [ ] Confirm from the audit log: `owner.create`, a sign-in, the enrolment. No secret in the log.
