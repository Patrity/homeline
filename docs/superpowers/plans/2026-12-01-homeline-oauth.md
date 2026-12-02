# OAuth for MCP (Step D, part 2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An MCP client that signs in through a browser (a hosted assistant's connector, or a command-line client's OAuth flow) can connect to `/api/mcp`: the owner signs in with password and TOTP, approves the connection on Homeline's own consent screen with the permissions, people and limits it may have, and from then on the connection is a caller like any key.

**Architecture:** better-auth's `mcp()` plugin (an OAuth 2.1 authorization server with PKCE), with `jwt()` for signed access tokens and `cimd()` so that a client is identified by a metadata document at an https URL. Only client URLs on a configured list are accepted; there is no open registration. The gate admits three more of the library's routes and the metadata documents. `/api/mcp` accepts either a service key or an access token; a token is verified, mapped by its client id to a Homeline caller of kind `oauth`, and allowed only what both the token's scopes and that record grant. The record is created or updated by Homeline's own consent route, never by the library's. The proof that this fits is described in "Amendments" once this plan is built; the experiment it came from is the branch `spike/oauth-mcp`, which is reference only.

**Tech Stack:** better-auth 1.7.29 with `@better-auth/mcp`, `@better-auth/oauth-provider` (as the plugin requires), `@better-auth/cimd`; the existing drizzle schema and migrations; the existing MCP SDK; Vitest; pnpm.

**Spec:** `docs/superpowers/specs/2026-11-30-homeline-design.md`, section "MCP" ("OAuth and limits", "Reducing the risk of injected instructions"), "Authentication and the public edge", "Audit log", and all "Amendments" sections.

## Decisions already made by the owner

- **Clients are identified by metadata documents only, from a list.** No dynamic client registration. A client whose id is not on the list is refused.
- **Access tokens last 1 hour, refresh tokens 30 days.**
- **A reconnecting client reuses its connection.** The same client id maps to the same caller record, and the owner sees the consent screen again with the current grant filled in. Every authorization shows the consent screen.

## Global Constraints

- `core/` imports nothing from `nuxt`, `nitro`, `h3`, `server/`, `bin/`, `better-auth`, `@better-auth/*` or the MCP SDK.
- The repository is public. Placeholders only: `homeline.example.com`, `client.example.com`, `owner@example.com`, `+15555550100`.
- Tests use the fake backend and never contact a real server. A client metadata document in a test is served by the test itself (an injected fetch or a loopback listener), never fetched from the internet.
- better-auth's API is read from the installed packages (`node_modules/better-auth`, `node_modules/@better-auth/*`), not from memory. Where this plan's wording does not match the installed version, keep the intent and report the difference. If a difference leaves a security gap, stop and report it.
- **OAuth is off unless** the web app is on and `HOMELINE_OAUTH_CLIENTS` lists at least one client URL. When off, none of the new routes exist (404 at the gate, as today), `/api/mcp` behaves exactly as it does today, and the metadata documents answer 404.
- **No open registration.** The library's dynamic registration endpoint stays unreachable. Nothing an unauthenticated party sends creates a database row, except the audit entry for a sign-in attempt that already exists and the client row for a URL on the owner's own list (the library records a listed client when it first sees it).
- **TOTP always.** No authorization proceeds for a session whose user has not enrolled TOTP, and the sign-in step of an authorization asks for the code like any sign-in ("trust this device" stays refused).
- **Homeline's record is the authority.** A call with an access token is allowed only if a caller of kind `oauth` exists for the token's client id, is not revoked or expired, and holds the permission; the permission must also be among the token's scopes. Revoking the caller stops the very next call. An `oauth` caller can never be set to "anyone".
- **Consent is Homeline's.** The library's own consent endpoint is not reachable from outside. A consent is recorded only by Homeline's owner route, which requires the owner's session with TOTP and its same-origin rule, and which writes the caller record and the library's consent together.
- **Every authorization shows the consent screen**, whether or not the client asks for it and whether or not it connected before.
- The gate's existing rules keep their order for every path it already handles. The new token route takes a form-encoded body; every other body rule (size cap from the headers, no chunked bodies) applies to it.
- The client address every limit uses is the one Homeline derives. The failure limiter counts an access token that fails verification exactly as it counts a bad key.
- Secrets never reach a log line, an audit entry or an error message: authorization codes, access and refresh tokens, PKCE verifiers, signing keys, and the signed query the library passes between its pages.
- Audit entries (actor: the owner unless stated): `oauth.consent` (client id, the permissions granted, how many recipients, the caps, whether it was a first connection or a reconnect), `oauth.deny`, `oauth.revoke`; a refused token on `/api/mcp` is counted, not audited per request. Every tool call is audited by the core as today, with the `oauth` caller as actor.
- TDD for Tasks 1 to 4. `pnpm test`, `pnpm lint`, `pnpm typecheck`, `pnpm build` before every commit. No co-author line, no tool or model named in a commit.
- Not in this plan: dynamic registration, client secrets, an owner page to edit the client list (it is a setting), token introspection for other resource servers, anything for `/api/v1`.

## Review Focus

1. **A client that is not on the list.** Its authorization request is refused before any page is shown, nothing is stored, and one line is logged naming the client URL (cut to 200 characters), at most once per URL per process, so the owner can learn a new client's id without the log growing. (Task 1.)
2. **Skipping Homeline's consent.** No sequence of requests to the library's routes (a direct post to its consent or continue endpoints, a stored consent from an earlier connection, `prompt=none`) yields a code without Homeline's consent route having run for that authorization. (Tasks 1, 2 and 4.)
3. **A token that outlives its grant.** After the owner revokes the connection: the next call with a still-valid access token is 401, a refresh fails, and a new authorization starts from the consent screen. After the owner removes a permission: the next call needing it is refused, though the token still carries the scope. (Tasks 3 and 4.)
4. **More than was granted.** A token whose scopes include a permission the record does not hold, or a record that holds a permission the token's scopes lack, cannot use it. A consent request naming a permission the client did not ask for, "anyone", or a recipient that does not parse, is refused. (Tasks 3 and 4.)
5. **The wrong audience.** A token issued for another resource, by another issuer, expired, or signed with another key is refused with the 401 challenge, and counted by the failure limiter. A service key still works on `/api/mcp` and an access token never works on `/api/v1`. (Task 3.)

---

### Task 1: The authorization server in Homeline's database

**Files:**
- Modify: `package.json`, `core/config.ts`, `.env.example`, `core/db/auth-schema.ts`, `core/db/schema.ts`, a new migration (generated), `server/utils/auth.ts`, `core/audit/audit.ts`
- Test: `core/config.test.ts`, `server/utils/oauth.test.ts` (new)

**Interfaces:**
- Config: `oauthClients: string[]` from `HOMELINE_OAUTH_CLIENTS` (comma-separated; each an absolute `https:` URL with a path, no query, no fragment, no credentials, at most 500 characters; anything else is a `ConfigError` naming the variable). `export function oauthEnabled(config: Config): boolean` — the web app is on and the list is not empty.
- Schema: the plugin's tables exactly as the better-auth CLI generates them for the drizzle adapter with SQLite, appended to `core/db/auth-schema.ts`; and on `callers` a new nullable column `oauth_client_id` (text, unique). `Caller` gains `oauthClientId: string | null`; `createCaller` accepts it for kind `oauth` only.
- `server/utils/auth.ts`, when `oauthEnabled`:
  - `jwt()` configured so that it does not add a token header to session responses;
  - `mcp()` with the resource `<baseUrl>/api/mcp`, `loginPage: '/oauth/login'`, `consentPage: '/oauth/consent'`, scopes `send`, `react`, `presence`, `read`, `events`, `offline_access`, grant types authorization code and refresh token only, access tokens 3 600 seconds, refresh tokens 30 days, PKCE required, dynamic registration off;
  - `cimd()` with the package's own public-address-only fetch for metadata documents and an allow function that accepts exactly the URLs in `config.oauthClients`;
  - a `before` hook on the authorize route: a request with a session whose user has not enrolled TOTP is refused (403) and nothing resumes; a `client_id` not on the list is refused before any redirect, with the once-per-URL log line of Review Focus 1;
  - whatever setting or hook makes every authorization stop at the consent page (no stored consent may skip it; `prompt=none` is answered with the protocol's error, not a code).
  - `export function oauthResource(core: Core): string | null` — `<baseUrl>/api/mcp`, or null when OAuth is off.
  - `export async function verifyAccessToken(core: Core, token: string): Promise<{ clientId: string; scopes: string[] } | null>` — the plugin's own verification (signature against the instance's keys, issuer, audience equal to `oauthResource`, expiry); null for any failure; never throws for a bad token.
- When OAuth is off the instance is built exactly as it is today.

- [ ] **Step 1: Failing tests.**
  - `config.test.ts`: the list parses; `http://…`, a URL with a query, one with credentials, one over 500 characters, and an empty entry between commas each throw naming the variable; `oauthEnabled` is false with the web app off or the list empty.
  - `oauth.test.ts` (a test core with OAuth on; a client metadata document served through an injected fetch; requests through `auth.handler`):
    - the authorization-server metadata and the protected-resource metadata are served, name the resource and the issuer, list the six scopes, advertise metadata-document clients and PKCE `S256`, and do not advertise a registration endpoint or the client-credentials grant;
    - `POST /api/auth/oauth2/register` creates nothing and is refused;
    - Review Focus 1: an authorize request with a `client_id` not on the list is refused with no redirect to the login page, the client table is empty afterwards, and the log line appears once for two attempts;
    - an authorize request for a listed client with no session redirects to `/oauth/login` with the signed query; after the password step and the TOTP step (both carrying that query) the answer points at `/oauth/consent`;
    - an owner without TOTP: the password step yields a session, and the authorize step is refused, with no consent page and no code;
    - Review Focus 2 (library side): with a consent stored by `auth.api` for that client and user, a new authorize request still stops at the consent page; `prompt=none` yields an error redirect or error answer, never a code;
    - a full run using `auth.api` for the consent (granting `send read offline_access` of five requested): the code exchanges for an access token whose audience is the resource, whose scopes are the granted ones, expiring in 3 600 seconds, with a refresh token; `verifyAccessToken` returns the client id and scopes; it returns null for a token with one character changed, for a token from an instance with another secret, and for an expired one (move the clock or use a short lifetime instance);
    - a session response carries no token header from the jwt plugin;
    - with OAuth off: the metadata requests and the authorize route are not served by the instance (the same answers as today).
- [ ] **Step 2:** Run; expect failures.
- [ ] **Step 3:** Add the packages; generate the schema with the better-auth CLI and the migration with `pnpm db:generate` (check it only creates the new tables and adds the one column); implement.
- [ ] **Step 4:** Focused tests, full suite, lint, typecheck, build; the built server starts with OAuth off and with it on.
- [ ] **Step 5:** Commit: `feat: an OAuth authorization server for MCP clients on a configured list`

### Task 2: The gate and the metadata documents

**Files:**
- Modify: `server/utils/gate.ts`, `server/middleware/gate.ts`, `server/api/auth/[...all].ts` if needed
- Create: `server/middleware/well-known.ts` (or routes; the implementer's choice) for the metadata documents
- Test: `server/utils/gate.test.ts`, `server/utils/auth-routes.test.ts`, `server/middleware/well-known.test.ts`

**Interfaces:**
- `OAUTH_ROUTES` (admitted only when `oauthEnabled`; 404 otherwise, before anything is looked up): `GET /api/auth/oauth2/authorize`, `POST /api/auth/oauth2/token`, `GET /api/auth/jwks`. Nothing else of the plugins is reachable: not registration, not the library's consent or continue endpoints, not revoke, introspect, userinfo, or the jwt plugin's token route.
- `POST /api/auth/oauth2/token` accepts `application/x-www-form-urlencoded` (and only that); the size cap and the no-chunked rule apply. The failure limiter's lockout applies to all three routes as it does to the sign-in routes.
- `OWNER_ROUTES` gains `POST /api/owner/oauth/describe`, `POST /api/owner/oauth/consent` and `POST /api/owner/callers/:id/disconnect` (built in Task 4), under the existing owner rules (session, TOTP, same origin, JSON).
- `/api/mcp`: when OAuth is on, a bearer credential that does not start with `hl_` is not checked by the gate's key lookup; after the lockout check the request passes with `event.context.bearer` set to that token and no caller. The route (Task 3) verifies it. A request with no credential answers 401 with `WWW-Authenticate: Bearer resource_metadata="<baseUrl>/.well-known/oauth-protected-resource/api/mcp"` when OAuth is on, and exactly today's header when it is off. A bearer starting `hl_` is handled exactly as today.
- Metadata documents, served only when OAuth is on (404 otherwise), `GET` only, with no credential and no cookie forwarded to the library: `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/api/mcp`, `/.well-known/oauth-authorization-server/api/auth` (and the root form of it if the issuer is the origin: follow what the instance actually serves, and assert in a test that each document a client is told to fetch exists). They carry the same security headers as every answer.

- [ ] **Step 1: Failing tests.** For each new route: admitted with OAuth on, 404 with it off, wrong method 404; the token route with JSON → 415, with form encoding → passes to the library; a locked-out address → 429 on all three; `auth-routes.test.ts` enumerates the instance's endpoints with OAuth on and asserts every one outside the two lists is refused; Review Focus 2 (gate side): `POST /api/auth/oauth2/consent` and `/oauth2/continue` are 404. `/api/mcp`: the three credential cases above, and `PUT`/extra segments still unknown. The metadata routes: served with OAuth on, 404 off, a cookie on the request is not passed through, `POST` is refused. Every existing gate test passes unchanged.
- [ ] **Step 2:** Run; expect failures.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Focused tests, full suite, lint, typecheck, build.
- [ ] **Step 5:** Commit: `feat: the gate admits the OAuth routes and serves the metadata documents`

### Task 3: Access tokens on `/api/mcp`

**Files:**
- Modify: `server/api/mcp.post.ts`, `server/api/mcp.get.ts`, `server/api/mcp.delete.ts`, `server/mcp/server.ts` only if `whoami` needs it, `core/callers/callers.ts` (lookup by client id)
- Create: `server/mcp/bearer.ts`
- Test: `server/mcp/bearer.test.ts`, `server/api/mcp.test.ts`

**Interfaces:**
- `core/callers/callers.ts`: `export function getCallerByOAuthClient(core: Core, clientId: string): Caller | null`.
- `server/mcp/bearer.ts`: `export async function callerForToken(core: Core, token: string, deps: { verify: typeof verifyAccessToken }): Promise<{ ok: true; caller: Caller } | { ok: false; reason: 'invalid_token' | 'no_connection' | 'revoked' | 'expired' }>` — verifies the token; finds the `oauth` caller for its client id; refuses a revoked or expired one; returns a caller whose `permissions` are the record's permissions that are also among the token's scopes (the five names; `offline_access` is not a permission). Every other field is the record's.
- The three `/api/mcp` handlers: with `event.context.caller` (a key) nothing changes. With `event.context.bearer`: `callerForToken`; on failure, count a failed credential for the client address and answer 401 with `WWW-Authenticate: Bearer error="invalid_token", resource_metadata="…"`; on success, apply the per-caller request limit and (for POST) the JSON rule exactly as the gate does for a key, then continue as for a key. The long-poll slots, the audit entries and the tools are unchanged; `whoami` reports `kind: "oauth"`.

- [ ] **Step 1: Failing tests.**
  - `bearer.test.ts`: permissions are the intersection (record `send read` and scopes `send events` → `send`); Review Focus 4 both ways; no caller for the client id → `no_connection`; revoked → `revoked`; expired record → `expired`; an invalid token → `invalid_token` and the caller lookup is not made.
  - `mcp.test.ts` (running test server with OAuth on; tokens minted through the real flow with a helper that drives sign-in, TOTP and a consent through `auth.api`, or through Task 4's route once it exists): the SDK client connects with an access token, lists six tools, `whoami` shows the `oauth` caller with the intersected permissions; a tool beyond the grant is refused with the REST code; Review Focus 3: revoke the caller → the next call is 401 with the challenge; remove a permission → the next call needing it is refused while others work; Review Focus 5: a token for another audience, an expired one and a tampered one are 401 with `invalid_token` and ten of them lock the address out; a service key still works; the access token on `/api/v1/me` is 401; the request limit counts token calls (the 121st in a minute is 429); `GET` and `DELETE` with a valid token are 405; with OAuth off a non-key bearer is 401 exactly as today.
- [ ] **Step 2:** Run; expect failures.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Focused tests, full suite, lint, typecheck, build.
- [ ] **Step 5:** Commit: `feat: /api/mcp accepts an access token for a connection the owner approved`

### Task 4: Describing, approving and ending a connection

**Files:**
- Create: `server/utils/oauth-consent.ts`, `server/api/owner/oauth/describe.post.ts`, `server/api/owner/oauth/consent.post.ts`, `server/api/owner/callers/[id]/disconnect.post.ts`
- Modify: `server/utils/owner.ts` (serialise `kind`, the client id and its host for `oauth` callers; refuse edits that would set "anyone"), `core/retention.ts` (expired OAuth rows), `core/audit/audit.ts`
- Test: `server/utils/oauth-consent.test.ts`, `server/api/owner/routes.test.ts`, `core/retention.test.ts`

**Interfaces:**
- `POST /api/owner/oauth/describe` body `{ "query": "<the signed query string the consent page received>" }` → 200 `{ client: { id, name, host, redirect_hosts: string[] }, requested: string[], existing: null | { caller_id, name, permissions, recipients, limits, revoked } }`. The query's signature and freshness are checked by the library's own means; a bad or expired one is 400 `invalid_request`. `requested` holds only the five permission names the client asked for. `name` comes from the client's metadata document and is untrusted text; `host` is the host of the client id URL, which is what the owner should trust.
- `POST /api/owner/oauth/consent` body `{ "query", "decision": "allow" | "deny", "name"?, "permissions": string[], "recipients": string[], "rate_per_minute"?, "daily_cap"?, "max_length"? }` → 200 `{ "redirect": "<the URL to send the browser to>" }`.
  - `deny`: the library's denial for that authorization; audit `oauth.deny`; nothing else changes.
  - `allow`: `permissions` must be a subset of what the client requested (else 400); `recipients` are parsed like a key's and may be empty; "anyone" is not a field and cannot be set. In one transaction for Homeline's part: create the `oauth` caller for this client id, or update the existing one (un-revoking it only by this explicit approval); the record's name defaults to the client host and must be unique like any caller name. Then record the library's consent for exactly those permissions plus `offline_access` when the client asked for it, and return its redirect. If the library's step fails, the caller change is undone. Audit `oauth.consent`.
  - A stored library consent is removed (or made unusable) once the code is issued, so the next authorization asks again.
- `POST /api/owner/callers/{id}/disconnect` (for an `oauth` caller; 404 for a key): revokes the caller, deletes the client's refresh tokens and access-token rows and its stored consent, in one transaction where the tables allow it; audit `oauth.revoke`. The existing revoke route does the same when its target is an `oauth` caller.
- The existing `PATCH /api/owner/callers/{id}` works for an `oauth` caller (permissions, recipients, limits, expiry); it cannot set "anyone" (the core already refuses it for kind `oauth`) and cannot change the client id.
- Retention: the hourly prune also deletes the library's expired authorization codes, access-token rows and refresh tokens, and client rows that have no caller and are more than a day old.

- [ ] **Step 1: Failing tests.**
  - `oauth-consent.test.ts`: describe returns the client, the requested permissions and no existing record on a first connection, and the existing record on a second; a tampered or stale query is 400; allow with a subset creates the caller with `oauthClientId`, kind `oauth`, `anyone` false, and returns a redirect carrying a code; Review Focus 4: a permission the client did not request, an unparseable recipient, a duplicate name → 400 and nothing is created; a second approval for the same client updates the same caller (same id), including un-revoking it; deny returns the denial redirect and creates nothing; if the library's consent step throws, no caller is left behind; Review Focus 2: after the code is issued, a new authorization for the same client stops at the consent page again.
  - `routes.test.ts`: the whole flow through the running server with the SDK's OAuth client support or a scripted client: discover from the 401, authorize, sign in with TOTP, describe, approve `send` for one person, exchange, call `whoami` and `send_message`, refresh; then Review Focus 3 through the routes: disconnect → the access token is 401, the refresh fails, and the keys list shows the connection as revoked; reconnect → the consent step shows the existing record and approval revives the same caller. The owner routes refuse a key, a missing session, a foreign origin and an owner without TOTP, like every owner route.
  - `retention.test.ts`: expired OAuth rows and orphan clients are pruned; a live refresh token and a client with a caller are not.
- [ ] **Step 2:** Run; expect failures.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Focused tests, full suite, lint, typecheck, build.
- [ ] **Step 5:** Commit: `feat: the owner approves, narrows and ends an OAuth connection`

### Task 5: The pages (built directly; reviewed with the whole branch)

**Files:**
- Create: `app/pages/oauth/login.vue`, `app/pages/oauth/consent.vue`
- Modify: `app/composables/useOwner.ts`, `app/middleware/auth.global.ts`, `app/pages/keys/index.vue`, `app/pages/keys/[id].vue`, `app/utils/keys.ts`, `scripts/seed-dev.ts` if a local client helps testing

- `/oauth/login`: the sign-in form (password, then the code or a backup code), carrying the signed query through both steps exactly as the library expects, then following the redirect the library returns. If the owner is already signed in with TOTP the page goes straight on. An owner without TOTP is sent to `/setup` and told to start the connection again afterwards.
- `/oauth/consent`: calls describe; shows the client's host prominently, its self-given name as secondary text marked as the client's own claim, and where it will send the owner back to; the permissions the client asked for as checkboxes with the same one-line descriptions as the key form, `send` ticked and the others unticked on a first connection, the current grant on a reconnect; recipients one per line (empty on a first connection, with a line saying the connection can reach nobody until someone is listed); the three limits with the defaults; Allow and Deny. It sends the browser on with `location.assign` (the page's policy forbids posting a form to another origin). Errors in plain words.
- Keys page: connections are listed with the keys, marked "connection", showing the client host; their page has "Disconnect" instead of "Revoke" and no "anyone" control.
- Text from the client's metadata is rendered as text. No polling. Nothing from the signed query is stored anywhere but component state.
- Drive both pages in a real browser against the dev or built server with a local client on the list (see `.claude/skills/browser-testing/SKILL.md`): a first connection, a denial, a reconnect, a disconnect; at 375 px; console clean.

- [ ] Build, check in the browser, `pnpm lint`, `pnpm typecheck`, `pnpm build`. Commit: `feat: sign-in and consent pages for an OAuth connection`

### Task 6: Documentation

**Files:** `README.md` ("MCP": connecting through a browser sign-in; the `HOMELINE_OAUTH_CLIENTS` setting and how to learn a client's URL from the log line; what the consent screen grants; that a connection is revoked from the Keys page; that changing the auth secret also ends every connection), `.env.example`, `docs/superpowers/specs/2026-11-30-homeline-design.md` ("Amendments from the OAuth step" before "Revised build order"), `.claude/skills/browser-testing/SKILL.md` (how to exercise the two pages locally)

- [ ] Write them, each statement checked against the code. Commit: `docs: OAuth connections for MCP`

### Task 7: Live (the maintainer's deployment; run by the controller)

- [ ] Release with OAuth off; confirm nothing changed. Set the client list, restart; check the metadata documents, the 401 challenge and the refusal of an unlisted client from outside.
- [ ] The maintainer connects a command-line client and then the hosted connector. For a client that is refused, read its URL from the log, confirm it with the maintainer, add it to the list.
- [ ] Confirm from the audit log: the consent, the tool calls as the `oauth` caller; then a disconnect ends it.
