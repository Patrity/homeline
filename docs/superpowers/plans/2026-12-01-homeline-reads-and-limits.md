# Reads and Limits (Step B) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A caller can read a chat, add and remove tapbacks, show typing and mark a chat read, all under its limits; every caller has a request limit; old events, audit entries and messages are pruned.

**Architecture:** Four new operations on the backend seam (`chatMessages`, `sendTapback`, `setTyping`, `markRead`). Core functions in `core/chats/` and `core/actions/` apply permissions, the recipient list and the rate limits, then call the seam; a small `actions` table lets tapbacks and presence calls count against the per-minute rate and the daily cap. A request limiter in the HTTP gate caps every key. A retention job deletes what is past its retention. Routes are thin and call the core functions, as the existing ones do.

**Tech Stack:** TypeScript strict, Nuxt 4 / Nitro, drizzle-orm + better-sqlite3, Vitest, pnpm, Node 22. No new dependency.

**Spec:** `docs/superpowers/specs/2026-11-30-homeline-design.md` (sections "Callers and limits", "REST API", "Audit log", "Data and backup", "Revised build order", and both "Amendments" sections).

## Global Constraints

- `core/` imports nothing from `nuxt`, `nitro`, `h3`, `server/` or `bin/` (the lint rule enforces it).
- The repository is public. No real hostname, address, phone number, email, name or identifier in code, tests, fixtures, docs or commit messages. Placeholders: `example.com`, `+15555550100`, `192.0.2.10`.
- Tests use the fake backend. No test contacts a real server or sends a real message.
- Message text is never logged, never written to the audit log for a read, and never stored in a new table. Text written by another person is returned with `"untrusted": true`.
- The BlueBubbles password never appears in an error string, a log line or the database; every error string from the client leaves through its existing `safe` function.
- Every authenticated action writes an audit entry: actor, action, result, reason on refusal, `to` when there is a chat, client address. Refusals are explicit: 403 with a code, 429 with `Retry-After`.
- Permissions: `react` for tapbacks, `presence` for typing and mark-as-read, `read` for chats. The recipient list is checked with the existing `recipientAllowed`; a chat is named the way `to` is (`+15555550100`, `name@example.com`, `chat:<id>`) and parsed with the existing `parseRecipient`.
- The per-minute rate counts messages, tapbacks, typing and mark-as-read calls. The daily cap counts messages and tapbacks. Refused requests do not count. Reads count against neither.
- Tapback types are exactly `love`, `like`, `dislike`, `laugh`, `emphasize`, `question`.
- Every `await` on the backend is followed by a fresh look at the caller (`getCaller`) before anything is returned or sent: a caller revoked, expired or narrowed during the wait gets nothing.
- TDD. `pnpm test`, `pnpm lint`, `pnpm typecheck` pass before every commit. Commit messages carry no co-author line and name no tool or model.
- Nothing outside this plan: no attachments, no chat list from the backend, no edits to the queue.

## Review Focus

1. **A chat named another way.** `iMessage;-;+15555550100`, an upper-case email, or a `chat:` id of a group that contains an allowed person must not read, tapback or mark a chat the caller's list does not hold. Expected: 400 for a backend identifier, the normalised address for the email, 403 for the group. (Tests in Tasks 3 and 4.)
2. **A forged inbound id.** `in_<base64 of a GUID>` for a message in a chat not on the list must not be reacted to. Expected: 404, and the backend receives no tapback. (Task 4.)
3. **A caller narrowed during the backend wait.** Its list loses the chat, or it is revoked, while `chatMessages` is pending. Expected: no text is returned. (Task 3.)
4. **A message from another chat in the backend's answer.** Expected: it is dropped, not returned. (Task 3.)
5. **Pruning under use.** Pruning never deletes a `queued` or `sending` message, never moves a caller's event position backwards into redelivery, and a key granted `events` after every event was pruned starts after the last sequence number ever used. (Task 6.)

---

### Task 1: Actions table and limits that count them

**Files:**
- Modify: `core/db/schema.ts`, new migration under `core/db/migrations/` (generate it with the project's drizzle command; do not hand-edit the journal)
- Modify: `core/callers/limits.ts`, `core/messages/send.ts` (`whoami`), `server/api/v1/me.get.ts`
- Test: `core/callers/limits.test.ts`, the existing `me` route test

**Interfaces:**
- Produces:
  - table `actions`: `id` integer primary key autoincrement, `caller_id` text not null references `callers.id`, `kind` text (`'tapback' | 'typing' | 'read'`) not null, `at` integer not null; index `actions_caller_at_idx` on (`caller_id`, `at`).
  - `export type ActionKind = 'tapback' | 'typing' | 'read'`
  - `export function checkAction(core: Core, caller: Caller, kind: ActionKind, chat: Recipient): { ok: true } | { ok: false; refusal: Refusal }` — checks, in this order: permission (`react` for `tapback`, `presence` for the other two) → 403 `permission_denied`; recipient → 403 `recipient_not_allowed`; per-minute rate → 429 `rate_limited`; for `tapback` only, daily cap → 429 `daily_cap_reached`. Writes nothing.
  - `export function recordAction(core: Core, callerId: string, kind: ActionKind): number` — inserts one row at the clock's now, returns its id.
  - `export function forgetAction(core: Core, id: number): void` — deletes that row.
  - `usageToday` returns, in addition to what it returns now, `tapbacksToday: number`; `lastMinute` includes actions.
- Changes: `checkSend`'s per-minute count is messages plus all actions in the last minute; its daily count is messages plus `tapback` actions today. `Retry-After` for the rate is taken from the oldest counted row of either table. `GET /me` adds `usage.tapbacks_today`.

- [ ] **Step 1: Failing tests** in `limits.test.ts`:
  - `checkAction` refuses `tapback` without `react`, and `typing` and `read` without `presence`, with 403 `permission_denied`.
  - `checkAction` refuses a chat not on the list with 403 `recipient_not_allowed`; the permission check comes first.
  - With `ratePerMinute: 3`: two sends and one recorded `typing` in the last minute → `checkAction('read')` is 429 `rate_limited` and `checkSend` is 429 `rate_limited`; 61 seconds later both pass.
  - `retryAfterSeconds` is the time until the oldest counted row (message or action) leaves the minute.
  - With `dailyCap: 2`: one send and one recorded `tapback` today → `checkAction('tapback')` and `checkSend` are 429 `daily_cap_reached`; `checkAction('typing')` still passes; a recorded `typing` does not count toward the daily cap.
  - `forgetAction` removes the row from both counts.
  - `usageToday` reports `tapbacksToday` and a `lastMinute` that includes actions.
- [ ] **Step 2:** Run `pnpm vitest run core/callers/limits.test.ts`; expect failures for missing exports.
- [ ] **Step 3:** Add the table and migration; implement the functions; extend `whoami` and `me.get.ts`.
- [ ] **Step 4:** Run the focused tests, then the full suite, lint and typecheck.
- [ ] **Step 5:** Commit: `feat: tapbacks and presence calls count against a caller's rate and daily cap`

### Task 2: Four backend operations

**Files:**
- Modify: `core/backend/types.ts`, `core/backend/fake.ts`, `core/backend/bluebubbles/client.ts`
- Create: fixtures under `core/backend/bluebubbles/fixtures/` (`chat-thread.json`, `react-ok.json`, `react-400.json`), hand-written with placeholders
- Test: `core/backend/fake.test.ts`, `core/backend/bluebubbles/client.test.ts`

**Interfaces:**
- Produces, on `Backend` (each resolves or throws within 30 seconds, like the existing reads):
  - `chatMessages(chat: Recipient, opts: { limit: number; before?: Date }): Promise<BackendMessage[]>` — messages of that chat created strictly before `before` (or the newest when it is absent), newest first, at most `limit`. `[]` when the backend has no such chat. Throws `BackendUnavailable`.
  - `sendTapback(input: { chat: Recipient; targetGuid: string; tapback: Tapback; remove: boolean }): Promise<{ ok: true } | { ok: false; error: string }>` — `{ ok: false }` when the backend refused it (it was not applied). Throws `BackendUnavailable` when the backend cannot be reached, times out, or answers 5xx.
  - `setTyping(chat: Recipient, on: boolean): Promise<void>` and `markRead(chat: Recipient): Promise<void>` — throw `BackendUnavailable` on any failure.
- BlueBubbles calls (checked against a 1.9.12 server: the listing carries `handle` and `chats` on every message, its `before` is inclusive, and an unknown chat answers 404):
  - `chatMessages`: `GET /chat/{guid}/message` with `limit` = `limit + 1`, `sort=DESC`, and `before` in milliseconds when given. Parse each row with `parseBackendMessage`; drop rows it rejects; drop rows not created strictly before `before`; return at most `limit`. 404 → `[]`. The chat GUID comes from the existing `chatGuidFor`, percent-encoded.
  - `sendTapback`: `POST /message/react` with body `{ chatGuid, selectedMessageGuid: targetGuid, reaction, partIndex: 0 }`, where `reaction` is the tapback name, prefixed with `-` to remove. 2xx with a numeric `data.error` other than 0 → `{ ok: false, error: 'backend error <code>' }`. 4xx → `{ ok: false, error }`. Network failure, timeout, 5xx, 401 or 403 → `BackendUnavailable`.
  - `setTyping`: `POST /chat/{guid}/typing` to start, `DELETE /chat/{guid}/typing` to stop. `markRead`: `POST /chat/{guid}/read`. Any non-2xx → `BackendUnavailable`.
- Fake: public arrays `tapbacks: { chat; targetGuid; tapback; remove }[]`, `typing: { chat; on }[]`, `reads: Recipient[]`; `setActionsDown(value: boolean)` makes the three writes throw `BackendUnavailable`; `refuseTapbacks(error: string | null)` makes `sendTapback` answer `{ ok: false, error }` until cleared. `chatMessages` reads the fake's `inbox` (which already holds own sends), compares chats with `recipientKey`, honours `setReadsDown`, and returns copies.

- [ ] **Step 1: Failing tests.**
  - Fake: `chatMessages` returns only that chat's messages, newest first, strictly before `before`, at most `limit`, as copies; `[]` for a chat it has never seen; throws with reads down. The three writes record their input; throw with actions down; `sendTapback` answers the refusal when set.
  - Client (against the test HTTP server the existing client tests use): `chatMessages` requests `limit + 1`, sends `before` as milliseconds, drops the row whose date equals `before`, returns `[]` on 404, throws `BackendUnavailable` on 500 and on a body that is not a list; the password is absent from every thrown message. `sendTapback` posts the exact body above for add and for remove (`-like`); maps 2xx-with-error and 400 to `{ ok: false }`; throws on 500, 401 and a timeout. `setTyping(true)` is a POST and `setTyping(false)` a DELETE to the same path; `markRead` is a POST; each throws on 400 and on 500. A group chat's GUID is percent-encoded in the path.
- [ ] **Step 2:** Run the two test files; expect failures.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Focused tests, full suite, lint, typecheck.
- [ ] **Step 5:** Commit: `feat: the backend can list a chat, send a tapback, show typing and mark a chat read`

### Task 3: Listing and reading chats

**Files:**
- Create: `core/chats/read.ts`
- Test: `core/chats/read.test.ts`

**Interfaces:**
- Consumes: `Backend.chatMessages` (Task 2); existing `parseRecipient`, `recipientAllowed`, `getCaller`, `recordAudit`, `actorOf`, `inboundMessageId`.
- Produces:

```ts
export const THREAD_PAGE_DEFAULT = 25
export const THREAD_PAGE_MAX = 50
export interface ThreadItem {
  id: string                    // `msg_…` when Homeline sent it, otherwise `in_…`
  type: 'message' | 'tapback'
  at: Date
  fromMe: boolean
  from: Address | null          // the other person's address when !fromMe
  sentBy: string | null         // name of the caller that sent it through Homeline
  text: string | null           // null for a tapback
  untrusted: boolean            // true for every text except a message this same caller sent through Homeline
  targetMessageId: string | null
  tapback: Tapback | null
  removed: boolean
}
export type ChatsResult =
  | { ok: true; chats: Recipient[]; anyone: boolean }
  | { ok: false; status: 403; code: 'permission_denied'; message: string }
export type ThreadResult =
  | { ok: true; items: ThreadItem[]; nextBefore: number | null }
  | { ok: false; status: 400; code: 'invalid_chat' | 'invalid'; message: string }
  | { ok: false; status: 403; code: 'permission_denied' | 'recipient_not_allowed'; message: string }
  | { ok: false; status: 503; code: 'backend_unavailable'; message: string; retryAfterSeconds: number }
type Ctx = { clientAddress?: string | null }
export function listChats(core: Core, caller: Caller, ctx?: Ctx): ChatsResult
export function readChat(core: Core, caller: Caller, chat: string, opts: { limit?: number; before?: number }, ctx?: Ctx): Promise<ThreadResult>
```

- Rules for `listChats`: needs `read`. Returns the caller's own list as it is stored, and `anyone`. A caller set to "anyone" gets its (usually empty) list and `anyone: true`; Homeline does not list the backend's chats in this version. Audit `chats.list`.
- Rules for `readChat`, in order:
  1. `read` permission, else 403 `permission_denied`.
  2. `chat` parsed with `parseRecipient`, else 400 `invalid_chat`. `limit` a whole number 1 to `THREAD_PAGE_MAX` (default `THREAD_PAGE_DEFAULT`) and `before` a whole number of milliseconds greater than 0 when given, else 400 `invalid`.
  3. The chat is on the caller's list (or the caller is "anyone"), else 403 `recipient_not_allowed`.
  4. `core.backend.chatMessages(recipient, { limit, before })`. `BackendUnavailable` → 503 `backend_unavailable` with the same `Retry-After` the events read uses.
  5. Reload the caller. If it is gone, revoked, expired, without `read`, or the chat is no longer allowed: 403 with the matching code, and no text.
  6. Drop any message whose `chat` is not this chat (compare with `recipientKey`), and any with `association.kind === 'other'`.
  7. Map. Own messages are looked up in `messages` by `backend_guid` in one query: when found, `id` is the Homeline message id and `sentBy` the name of its caller (null when that caller no longer exists). Everything else gets `inboundMessageId(guid)`. A tapback's `targetMessageId` follows the same rule for its target. `text` is the backend's text for a message and null for a tapback.
  8. `nextBefore` is the creation time in milliseconds of the oldest message the backend returned, when it returned exactly `limit`; otherwise null.
  9. Audit `chat.read`, result `ok`, with `to` and `detail: { count }`. Every refusal is audited with its reason. No text in any entry.

- [ ] **Step 1: Failing tests** in `read.test.ts` (fake backend, `createTestCore`):
  - `listChats`: 403 without `read`; returns the list and `anyone`; writes one `chats.list` entry.
  - `readChat` happy path: two inbound messages, one send through Homeline by caller `alpha`, and a tapback on that send. Items come newest first; the own send has `id` starting `msg_`, `sentBy: 'alpha'`, `fromMe: true`, `from: null`; the inbound ones have `in_` ids, `from` set, `sentBy: null`; the tapback has `type: 'tapback'`, `text: null`, `tapback: 'like'`, `targetMessageId` equal to the send's `msg_` id.
  - A second caller with `read` on the same chat sees the first caller's send labelled `sentBy: 'alpha'` (whole-thread reading).
  - Paging: 30 messages, `limit: 25` → 25 items and a `nextBefore`; reading again with `before: nextBefore` → the remaining 5 and `nextBefore: null`; no item appears twice.
  - Refusals: no `read` → 403 `permission_denied`; chat not on the list → 403 `recipient_not_allowed` and the backend's `chatMessages` was not called; `limit: 0`, `limit: 51`, `before: 0` → 400 `invalid`.
  - Review Focus 1: `'iMessage;-;+15555550100'` → 400 `invalid_chat`; an email in upper case reads the lower-case chat; a `chat:` id not on the list → 403 even when a person in the list is in that group.
  - Review Focus 3: hold `chatMessages` open, remove the chat from the caller's list (and, in a second test, revoke the caller), release → 403 and no items.
  - Review Focus 4: make the fake return one message whose `chat` is another address → it is not in the items.
  - Reads down → 503 `backend_unavailable` with `retryAfterSeconds`, audited as an error.
  - The audit entries for a read hold no message text (search every column for the text used).
  - A message with `association.kind === 'other'` is left out.
- [ ] **Step 2:** Run `pnpm vitest run core/chats/read.test.ts`; expect failures.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Focused tests, full suite, lint, typecheck.
- [ ] **Step 5:** Commit: `feat: a caller with read lists its chats and reads a thread`

### Task 4: Tapbacks, typing and mark-as-read

**Files:**
- Create: `core/actions/actions.ts`
- Test: `core/actions/actions.test.ts`

**Interfaces:**
- Consumes: `checkAction`, `recordAction`, `forgetAction` (Task 1); `Backend.sendTapback`, `setTyping`, `markRead`, `getMessage` (Task 2 and existing); `guidFromInboundId`; `getCaller`.
- Produces:

```ts
export type ActionResult =
  | { ok: true }
  | { ok: false; status: 400; code: 'invalid_chat' | 'invalid_tapback'; message: string }
  | { ok: false; status: 403; code: 'permission_denied' | 'recipient_not_allowed'; message: string }
  | { ok: false; status: 404; code: 'not_found'; message: string }
  | { ok: false; status: 429; code: 'rate_limited' | 'daily_cap_reached'; message: string; retryAfterSeconds: number }
  | { ok: false; status: 502; code: 'backend_refused'; message: string }
  | { ok: false; status: 503; code: 'backend_unavailable'; message: string; retryAfterSeconds: number }
type Ctx = { clientAddress?: string | null }
export function react(core: Core, caller: Caller, messageId: string, tapback: string, remove: boolean, ctx?: Ctx): Promise<ActionResult>
export function setTyping(core: Core, caller: Caller, chat: string, on: boolean, ctx?: Ctx): Promise<ActionResult>
export function markRead(core: Core, caller: Caller, chat: string, ctx?: Ctx): Promise<ActionResult>
```

- Rules for `react`, in order:
  1. `react` permission, else 403 `permission_denied`.
  2. `tapback` is one of the six, else 400 `invalid_tapback`.
  3. Find the target. A `msg_…` id: the row in `messages`, sent by any caller, with a backend GUID; its chat is the row's recipient. An `in_…` id: decode with `guidFromInboundId`, then `core.backend.getMessage(guid)`; its chat is the message's `chat`. `BackendUnavailable` → 503. No row, no GUID, no message, no chat, or any other id → 404 `not_found`.
  4. Reload the caller; gone, revoked, expired or without `react` → 403 `permission_denied`.
  5. The target's chat is on the caller's list, else **404 `not_found`** (the answer must not confirm that the message exists). The audit entry's reason is `recipient_not_allowed`.
  6. `checkAction(core, caller, 'tapback', chat)`; a refusal is returned as it is. Then `recordAction`, with no `await` between the two.
  7. `core.backend.sendTapback(...)`. `{ ok: false }` → `forgetAction`, 502 `backend_refused`. `BackendUnavailable` → 503, and the attempt stays counted (the outcome is unknown; the tapback may have been applied).
  8. Audit `reaction.add` or `reaction.remove`, result `ok`, with `to`, `messageId` as given, `detail: { tapback }`.
- Rules for `setTyping` and `markRead`: `presence` permission → parse the chat (400 `invalid_chat`) → `checkAction` (`'typing'` or `'read'`) and `recordAction` together → the backend call; `BackendUnavailable` → 503, and the call stays counted. Audit `presence.typing` with `detail: { on }`, or `presence.read`.
- Every refusal and every backend failure is audited (`refused` or `error`) with its reason. The 503 uses the same `Retry-After` value as the events read.

- [ ] **Step 1: Failing tests** in `actions.test.ts`:
  - `react` on an inbound message (`in_` id from `fake.receive`) by a caller with `react` and that chat: `{ ok: true }`; the fake holds one tapback with the right chat, target GUID, name and `remove: false`; one `reaction.add` audit entry; one `tapback` action counted.
  - `react` with `remove: true` → the fake's entry has `remove: true`; audit `reaction.remove`.
  - `react` on a `msg_` id that another caller sent in the same chat → ok.
  - 403 without `react`; 400 for `tapback: 'wow'`; 404 for an unknown `msg_` id, for a `msg_` id still queued (no GUID), for an `in_` id the backend does not hold, and for `'abc'`.
  - Review Focus 2: an `in_` id built from the GUID of a message in a chat not on the caller's list → 404, the fake holds no tapback, the audit reason is `recipient_not_allowed`.
  - Review Focus 1: a `msg_` id of a message sent to a group the caller's list does not hold → 404, even when the caller may message a person.
  - Rate: with `ratePerMinute: 2`, the third action in a minute (any mix of tapback, typing, read) → 429 `rate_limited`, and the backend was not called for it.
  - Daily cap: with `dailyCap: 1` and one send today → `react` is 429 `daily_cap_reached`; `setTyping` still works.
  - Backend refusal → 502 `backend_refused`, and the action is not counted afterwards (a following action within the rate passes).
  - Actions down → 503 with `retryAfterSeconds`, still counted, audited as an error.
  - Caller revoked while `getMessage` is pending (hold it open) → 403, no tapback sent.
  - `setTyping(true)` and `setTyping(false)` reach the fake with `on` as given; `markRead` reaches the fake; each needs `presence` (403), a parseable chat (400), and a chat on the list (403 `recipient_not_allowed`, backend not called).
  - No audit entry written by this module holds message text.
- [ ] **Step 2:** Run the file; expect failures.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Focused tests, full suite, lint, typecheck.
- [ ] **Step 5:** Commit: `feat: tapbacks, typing and mark-as-read under a caller's limits`

### Task 5: A request limit for every caller

**Files:**
- Create: `server/utils/requests.ts`
- Modify: `server/utils/gate.ts`, `server/middleware/gate.ts`, `core/events/read.ts`, `core/inbound/ingest.ts` (`waitForEvent`), `server/api/v1/events.get.ts`
- Test: `server/utils/requests.test.ts`, the existing gate tests, `core/events/read.test.ts`, the events route test

**Interfaces:**
- Produces:

```ts
export const REQUESTS_PER_MINUTE = 120
export const MAX_OPEN_WAITS = 2
export interface RequestLimiter {
  /** Counts one request. `first` is true for the first refusal of a window. */
  take(callerId: string, now: number): { ok: true } | { ok: false; retryAfterSeconds: number; first: boolean }
  /** Reserves one long-poll for the caller. Returns the function that frees it, or null when the caller holds MAX_OPEN_WAITS. */
  holdWait(callerId: string): (() => void) | null
}
export function createRequestLimiter(opts?: { perMinute?: number; maxWaits?: number }): RequestLimiter
```

- `take` uses one fixed window of 60 seconds per caller, starting at the caller's first request in it. Entries whose window has ended are dropped when the map is next touched.
- `runGate`'s `deps` gains `requests: RequestLimiter`, `now: number` and `onLimited(caller: Caller): void`. After a key authenticates, and before the request passes: `take`; when refused, reject with **429 `too_many_requests`**, header `retry-after`, and call `onLimited` only when `first` is true. The middleware's `onLimited` writes one audit entry (`request.limited`, result `refused`, reason `too_many_requests`, client address). Refusals after the first in a window write nothing, so a caller that keeps hammering cannot grow the audit log.
- A request refused for a bad credential, an unknown route or a malformed path is not counted.
- `waitForEvent(core, ms, signal?: AbortSignal)` resolves at once when the signal aborts, and removes its waiter and timer.
- `readEvents`'s options gain `signal?: AbortSignal`. When it aborts during a wait, `readEvents` returns `{ ok: true, events: [], nextAfter: <the caller's stored position> }` without fetching any text and without a second wait.
- `events.get.ts`: when `wait` is greater than 0, `holdWait`; null → **429 `too_many_waits`** with `Retry-After: 5`. The slot is freed in a `finally`. The route aborts the signal when the client's connection closes before the response is sent.
- The limiter is one instance for the process, created and held the way the failure limiter is.

- [ ] **Step 1: Failing tests.**
  - `requests.test.ts`: 120 `take` calls pass and the 121st is refused with `first: true` and a `retryAfterSeconds` between 1 and 60; the 122nd has `first: false`; after the window ends the next passes; two callers do not share a count; `holdWait` gives two functions then null; freeing one allows another; a free function called twice frees once.
  - Gate tests: an authenticated request over the limit is rejected 429 `too_many_requests` with `retry-after`; `onLimited` is called once for many refusals in one window; a request with a wrong key does not consume the caller's allowance; `/api/health` is not limited.
  - `read.test.ts`: a wait whose signal aborts returns empty within 50 ms, leaves no waiter in `core.state.eventWaiters`, and does not call the backend.
  - Events route test: a third concurrent long-poll for one key answers 429 `too_many_waits`; after one of the first two ends, a new one is accepted.
- [ ] **Step 2:** Run those files; expect failures.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Focused tests, full suite, lint, typecheck, `pnpm build`.
- [ ] **Step 5:** Commit: `feat: a request limit and a long-poll limit for every caller`

### Task 6: Retention

**Files:**
- Create: `core/retention.ts`
- Create: `core/events/log.ts`
- Modify: `core/config.ts`, `.env.example`, `core/events/read.ts` and `core/callers/callers.ts` (both use the one shared "end of the log"), `core/inbound/catchup.ts` (one constant), `server/utils/startup.ts`, `server/plugins/core.ts`
- Test: `core/retention.test.ts`, `core/config.test.ts`, `core/events/read.test.ts`, `core/inbound/catchup.test.ts`

**Interfaces:**
- Produces:
  - Config fields `eventsRetentionDays` (env `HOMELINE_EVENTS_RETENTION_DAYS`, default 30) and `auditRetentionDays` (env `HOMELINE_AUDIT_RETENTION_DAYS`, default 90). Each a whole number from 1 to 3650; anything else is a `ConfigError` naming the variable. Blank counts as unset.
  - `export const PRUNE_INTERVAL_MS = 3_600_000`
  - `export function prune(core: Core): { events: number; audit: number; messages: number; actions: number; idempotencyKeys: number }` — synchronous, one transaction:
    - events recorded (`at`) more than `eventsRetentionDays` ago;
    - audit entries more than `auditRetentionDays` ago;
    - messages whose status is `sent`, `delivered` or `failed` and that were accepted more than `auditRetentionDays` ago, after their idempotency keys;
    - idempotency keys older than 24 hours, for every caller;
    - actions older than 48 hours.
    When anything was deleted it writes one audit entry: actor system, action `retention.prune`, result `ok`, `detail` holding the five counts.
  - `export function endOfLog(core: Core): number` in the new `core/events/log.ts` (it imports only the database, so both users can import it without a cycle) — the highest sequence number the event log has ever used, read from SQLite's `sqlite_sequence` row for `events` (0 when there is none). `readEvents` (where it clamps `after`) and `createCaller`/`updateCaller` (where granting `events` sets the position) both use it, so pruning cannot lower either.
  - `export function createPruneTimer(core: Core, onError: (err: unknown) => void): () => void` in `server/utils/startup.ts` — first run 60 seconds after start, then every `PRUNE_INTERVAL_MS`; timers are unref'd; returns the stop function. It logs one line, `[homeline] pruned <n> events, <n> audit entries, <n> messages`, only when one of those three is above 0. The plugin starts it beside the queue timer and stops it on close.
  - `CATCH_UP_OVERLAP_MS` becomes `3_600_000` (was `300_000`): each scan re-reads the hour before its position, so a message that lands up to an hour late is still found. Adjust the tests that relied on the old value; do not weaken what they prove.

- [ ] **Step 1: Failing tests.**
  - `retention.test.ts`: with defaults, an event 31 days old is deleted and one 29 days old stays; an audit entry 91 days old is deleted and one 89 days old stays; a `sent` message accepted 91 days ago is deleted together with its idempotency key, and a `delivered` and a `failed` one likewise; Review Focus 5: a `queued` and a `sending` message accepted 91 days ago stay; an idempotency key 25 hours old is deleted and its message stays; an action 49 hours old is deleted and one 47 hours old stays; the returned counts match; one `retention.prune` audit entry exists after a run that deleted something and none after a run that deleted nothing; custom retention days from config are honoured.
  - Review Focus 5 in `read.test.ts`: record 3 events, a caller acknowledges `after: 3`, prune them all (advance the clock); `endOfLog` is still 3; a new key granted `events` has position 3; the old caller's read returns nothing and its position is still 3; a new event gets sequence 4 and both callers receive it exactly once. A long-poll waiting while `prune` runs returns normally.
  - `config.test.ts`: defaults; a valid value; `0`, `3651`, `1.5` and `abc` each throw naming the variable; blank is the default.
  - `catchup.test.ts`: an inbound message dated 50 minutes before the position, appearing after a run that moved the position, is recorded on the next run; one dated 70 minutes before is not.
  - Startup: `createPruneTimer` runs `prune` after 60 seconds and again an hour later (fake timers), reports a thrown error to `onError` and keeps running, and stops when its stop function is called.
- [ ] **Step 2:** Run those files; expect failures.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Focused tests, full suite, lint, typecheck, `pnpm build`.
- [ ] **Step 5:** Commit: `feat: retention for events, audit entries and old messages; the catch-up scan looks back an hour`

### Task 7: Routes and documentation

**Files:**
- Create: `server/api/v1/chats.get.ts`, `server/api/v1/chats/[id]/messages.get.ts`, `server/api/v1/chats/[id]/typing.post.ts`, `server/api/v1/chats/[id]/read.post.ts`, `server/api/v1/messages/[id]/reactions.post.ts`, `server/api/v1/messages/[id]/reactions/[type].delete.ts`
- Modify: `server/utils/gate.ts` (known routes), `server/utils/respond.ts` (serialisers), `README.md`, `docs/superpowers/specs/2026-11-30-homeline-design.md` (a new section "Amendments from the reads step")
- Test: the existing route test file(s) and gate tests

**Interfaces:**
- Consumes: `listChats`, `readChat` (Task 3); `react`, `setTyping`, `markRead` (Task 4); the gate's limiter (Task 5).
- Routes (all under `/api/v1`, all through `defineApiHandler`):

| Route | Calls | Success |
|---|---|---|
| `GET /chats` | `listChats` | 200 `{ "chats": [{ "id": "<recipientText>" }], "anyone": false }` |
| `GET /chats/{id}/messages?limit=&before=` | `readChat` | 200 `{ "messages": [...], "next_before": 1764600000000 \| null }` |
| `POST /chats/{id}/typing` body `{"on": true}` | `setTyping` | 200 `{ "ok": true }` |
| `POST /chats/{id}/read` (no body, or `{}`) | `markRead` | 200 `{ "ok": true }` |
| `POST /messages/{id}/reactions` body `{"type":"like"}` | `react(…, false)` | 200 `{ "ok": true }` |
| `DELETE /messages/{id}/reactions/{type}` | `react(…, true)` | 200 `{ "ok": true }` |

- `serialiseThreadItem(item: ThreadItem): Record<string, unknown>` in `respond.ts`: `id`, `type`, `at` (ISO), `from_me`, `from`, `sent_by`; for a message `text`, plus `"untrusted": true` when the item's `untrusted` is true (`ThreadItem.untrusted`, set in core: every text except a message this same caller sent); for a tapback `tapback`, `removed`, `target_message_id`. No key with a null tapback field on a message, and no `text` key on a tapback.
- Query parsing for the thread uses the same whole-number rule as the events route (digits only, given once, else 400 `invalid`).
- Bodies: an unknown field, a wrong type, or (for `typing`) a missing `on` → 400 `invalid` with one sentence saying what the body must be. `read` accepts an empty body or `{}` only.
- Every non-2xx maps `status`, `code`, `message` to the existing error body; 429 and 503 set `Retry-After`.
- Gate: the six routes are known routes, matched by method and exact shape (`/api/v1/chats`, `/api/v1/chats/<one segment>/messages|typing|read`, `/api/v1/messages/<one segment>/reactions`, `/api/v1/messages/<one segment>/reactions/<one segment>`). Any other method or shape stays unknown.

- [ ] **Step 1: Failing tests** against the running test server, with keys made by the test helpers:
  - Each route's happy path returns the body above; the thread's items are serialised as specified (an inbound message has `untrusted: true`; a message the reading key itself sent has `sent_by` and no `untrusted`; a message another key sent has `sent_by` and `untrusted: true`; a tapback has no `text` key).
  - `GET /chats/+15555550100/messages` works with the `+` unencoded; `GET /chats/chat:abc123/messages` reaches the handler for a group on the list.
  - Each route without its permission → 403 with the code; a chat not on the list → 403 `recipient_not_allowed` (404 `not_found` for the reactions routes).
  - `POST …/typing` with `{}`, `{"on":"yes"}` and `{"on":true,"x":1}` → 400 `invalid`; `POST …/read` with `{"x":1}` → 400.
  - `DELETE /messages/{id}/reactions/wow` → 400 `invalid_tapback`.
  - The fourth action in a minute for a key with rate 3 → 429 with `Retry-After`.
  - With the fake's actions down → 503 with `Retry-After`.
  - Gate: `PUT /api/v1/chats/x/typing`, `GET /api/v1/chats/x`, `GET /api/v1/chats/x/messages/y` and `POST /api/v1/messages/x/reactions/like` are refused as unknown routes; a key in the query string of a new route is refused as before.
- [ ] **Step 2:** Run the route and gate tests; expect failures.
- [ ] **Step 3:** Implement the routes, serialiser and gate entries.
- [ ] **Step 4: README.** Add, in the README's existing voice and with placeholders only: "Reading a chat" (the two `GET` routes, paging with `next_before`, `sent_by`, the untrusted rule); "Tapbacks, typing and read" (the four routes, the six tapback names, that an id is a `msg_…` or `in_…` id from a thread or an event); under limits, that tapbacks and presence calls count against the per-minute rate, tapbacks against the daily cap, that every key is limited to 120 requests a minute and 2 open long-polls, and what 429 `too_many_requests` and `too_many_waits` mean; the two retention settings. State that a chat id goes in the path as it is written (`+15555550100`), not percent-encoded. Remove or correct any sentence saying reads are not rate-limited.
- [ ] **Step 5: Design doc.** Add "Amendments from the reads step" before "Revised build order", listing in plain sentences: the six routes and their bodies; the request limit (120 a minute, one audit entry per refused window) and the long-poll limit (2); that tapbacks, typing and mark-as-read are not queued (a backend outage answers 503 and the caller retries); that a reaction to a message in a chat the caller may not use answers 404; that `GET /chats` returns the caller's own list and does not list the backend's chats; retention (30 and 90 days, old sent messages deleted with the audit entries, hourly); the catch-up overlap of one hour; and that a message of unknown outcome is reported `queued` until BlueBubbles can be asked, even past its expiry, and is never sent after its expiry (this is the intended behaviour, not a gap).
- [ ] **Step 6:** Full suite, lint, typecheck, `pnpm build`.
- [ ] **Step 7:** Commit: `feat: routes for chats, tapbacks, typing and mark-as-read`

### Task 8: Live check (the maintainer's deployment; run by the controller, not a subagent)

- [ ] Build, release, and confirm the migration ran and the service is healthy.
- [ ] With a test key limited to the test recipient: read the thread (items labelled, own sends carry `sent_by`); add and remove a tapback on the newest inbound message; typing on, then off; mark read. Each reaches the phone or the backend as expected and writes its audit entry.
- [ ] 121 requests in a minute → 429 `too_many_requests` and exactly one `request.limited` audit entry; a third concurrent long-poll → 429 `too_many_waits`.
- [ ] No message text in the audit table for reads or in the log; the backend's password in neither.
- [ ] Revoke the test key.
