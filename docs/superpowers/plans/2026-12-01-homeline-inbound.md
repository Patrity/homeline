# Homeline Inbound and Send Fixes Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Homeline hears what BlueBubbles hears: it records inbound messages and tapbacks as events that callers can read, knows when its own sends were delivered or read, and closes the known gaps in the send path.

**Architecture:** The BlueBubbles module gains a live feed (Socket.IO client), a read of one message by identifier and a "messages since" query. Feed events are doorbells: Homeline re-reads the message from BlueBubbles and passes it to one `ingest` function, which either updates one of Homeline's own messages or writes a row to an event log. A catch-up scan covers what the feed missed. Callers with the `events` permission read the log through a long-poll route, from their own cursor.

**Tech Stack:** As step 1 (Node 22, pnpm, TypeScript, Nuxt 4, drizzle with better-sqlite3, Vitest), plus `socket.io-client` (and `socket.io` as a dev dependency, for the feed's test).

**Spec:** `docs/superpowers/specs/2026-11-30-homeline-design.md` (sections "Inbound", "REST API", "Amendments from the first build" and "Revised build order", step A)

**This is step A of the revised build order.** It deliberately leaves out: reading a thread, tapbacks sent by callers, typing and mark-as-read, the rate limit on reads, pruning by retention (all step B), and attachments (cut).

## Global Constraints

- The repository is public. No hostname, domain, IP address, phone number, email address, Apple ID, password, key or token of any real deployment appears in any committed file. Examples use `example.com`, `+15555550100`, `192.0.2.10`; phone-like test inputs use the `+1555555 01xx` range; IP-like inputs use `192.0.2.0/24`, `198.51.100.0/24` or `203.0.113.0/24`. Read the diff for these before every commit.
- Commit messages carry no co-author line and no mention of an AI model or tool. Commit locally only. Never push and never create a remote.
- Package manager is `pnpm`. Node is 22 LTS.
- Nothing under `core/` imports from `nuxt`, `nitropack`, `nitro`, `h3`, `#imports`, `#app`, `server/` or `bin/`. ESLint enforces it.
- No test contacts a real BlueBubbles server or sends a message. Tests use the fake backend, a stubbed `fetch`, or a Socket.IO server started inside the test on a loopback port.
- Inbound message text is untrusted data. It is never logged, never stored in the database, never used to decide anything, and is returned to callers only in a field marked as untrusted.
- Outbound text is stored only in the `messages` and `audit` tables, as in step 1.
- The BlueBubbles password is never written to the database or any log. Error strings from the BlueBubbles module pass through its existing scrubber.
- "Now" is read only from `core.clock()`. Waiting on real time (the long-poll, reconnect delays) uses real timers that are cleared and `unref()`ed.
- A message is never sent a second time without a successful lookup first; nothing in this plan weakens the queue's fencing.
- A change is not done until it has been run, not only type-checked.

## Review Focus

Inputs the spec implies but does not spell out, most likely first. Each has a test in the task named.

1. **The same message arrives three ways** (the feed twice, then the catch-up scan). Expected: one event. Task 5 and Task 6.
2. **The feed says "new message" for an identifier BlueBubbles does not have** (a forged or stale doorbell). Expected: nothing is recorded. Task 6.
3. **BlueBubbles is unreachable when a caller reads events.** Expected: 503, and the caller's position does not move, so nothing is skipped. Task 7.
4. **A caller's reply to a text arrives before Homeline has recorded that text as sent** (the feed's echo and the inbound message race). Expected: both end up recorded, in either order. Task 5.
5. **A chat identifier Homeline cannot read** (an unknown separator, a group identifier with odd characters, a missing chat). Expected: the message is ignored and nothing crashes. Task 3 and Task 5.

---

## File Structure

```
core/types.ts                       + Tapback, BackendMessage, FeedEvent; Message gains deliveredAt, readAt
core/db/schema.ts                   + events, meta; messages.delivered_at / read_at; callers.events_cursor
core/db/migrations/0001_*.sql       generated
core/backend/types.ts               Backend gains getMessage, messagesSince, subscribe
core/backend/fake.ts                the fake gains an inbox, a feed and helpers to script them
core/backend/health.ts              a clock that steps backwards no longer freezes the cache
core/backend/bluebubbles/message.ts parseBackendMessage, recipientFromChatGuid (pure)
core/backend/bluebubbles/client.ts  getMessage, messagesSince; 5xx on a send is ambiguous; a 2xx carrying an error is not accepted
core/backend/bluebubbles/feed.ts    connectFeed(): the Socket.IO client
core/inbound/ingest.ts              ingest(): the one place a backend message changes Homeline's state
core/inbound/feed.ts                handleFeedEvent(): doorbell -> re-read -> ingest
core/inbound/catchup.ts             catchUp(): the scan and the status refresh
core/events/ids.ts                  inboundMessageId, guidFromInboundId
core/events/read.ts                 readEvents(): cursor, visibility, long-poll, text at read time
core/callers/callers.ts             sets the events cursor when `events` is granted
server/api/v1/events.get.ts         the route
server/utils/gate.ts                + the route in the known list
server/utils/respond.ts             message serialiser gains delivered_at, read_at; event serialiser
server/plugins/core.ts              starts the feed and the catch-up timer after recovery; stops them on close
README.md                           a "Receiving" section
```

---

### Task 1: Schema and types

**Files:**
- Modify: `core/types.ts`, `core/db/schema.ts`, `core/messages/queue.ts` (the row-to-`Message` mapping only), `server/utils/respond.ts` (`serialiseMessage`)
- Create: `core/db/migrations/0001_*.sql` (generated with `pnpm db:generate`), `core/db/schema-inbound.test.ts`

**Interfaces:**
- Produces:

```ts
// core/types.ts
export type Tapback = 'love' | 'like' | 'dislike' | 'laugh' | 'emphasize' | 'question'
export interface BackendMessage {
  guid: string
  text: string                    // '' when the message has none
  isFromMe: boolean
  sender: Address | null          // the other party's normalised address; null when unknown
  chat: Recipient | null          // null when the chat identifier is missing or unreadable
  createdAt: Date
  deliveredAt: Date | null
  readAt: Date | null
  error: number                   // 0 = none
  association:
    | null
    | { kind: 'tapback'; targetGuid: string; tapback: Tapback; removed: boolean }
    | { kind: 'other'; targetGuid: string }
}
export type FeedEvent =
  | { type: 'message'; guid: string; tempId: string | null }
  | { type: 'updated'; guid: string }
  | { type: 'send-error'; guid: string | null; tempId: string | null }
  | { type: 'connected' }
  | { type: 'disconnected' }
// Message gains:
//   deliveredAt: Date | null
//   readAt: Date | null
```

New and changed tables (times are integer epoch milliseconds):

| Table | Columns |
|---|---|
| `messages` (changed) | add `delivered_at` nullable, `read_at` nullable |
| `callers` (changed) | add `events_cursor` integer not null default 0 |
| `events` (new) | `seq` integer primary key autoincrement; `kind` ('message'\|'tapback'\|'delivered'\|'read') not null; `at` not null (when Homeline recorded it); `occurred_at` not null (the message's own time); `chat_kind` nullable; `chat_value` nullable; `sender` nullable; `backend_guid` nullable (the inbound message's or the tapback's own identifier); `target_guid` nullable (what a tapback points at); `tapback` nullable; `removed` integer not null default 0; `message_id` nullable (a Homeline message: the one delivered or read, or the tapback's target when Homeline sent it); `caller_id` nullable (the caller that sent that Homeline message). Unique index on (`kind`, `backend_guid`); unique index on (`kind`, `message_id`) for rows where `kind` is 'delivered' or 'read' (a partial unique index: `WHERE kind IN ('delivered','read')`); index on (`chat_kind`, `chat_value`, `seq`) |
| `meta` (new) | `key` text primary key, `value` text not null |

No text column exists in `events`. That is deliberate and a test asserts it.

- [ ] **Step 1: Write the failing test** `core/db/schema-inbound.test.ts`: after `migrate`, the tables `events` and `meta` exist; `events` has no column named `text` or `body` (read `pragma table_info(events)`); inserting two `events` rows with the same `kind` and `backend_guid` throws; two `delivered` rows for one `message_id` throw while a `delivered` and a `read` row for the same `message_id` are both accepted; two `tapback` rows with different `backend_guid` and the same `message_id` are both accepted; `seq` increases by insertion; an existing step-1 database (apply migration 0000 only, insert a caller and a message, then run `migrate`) keeps its rows and gains the new columns with `events_cursor` 0.
- [ ] **Step 2: Run it.** Expected: FAIL, no such table `events`.
- [ ] **Step 3: Change `core/db/schema.ts`, run `pnpm db:generate`,** and check the generated SQL holds the partial unique index exactly as specified (write it into the migration by hand if drizzle-kit cannot express it, keeping drizzle's statement-breakpoint convention).
- [ ] **Step 4: Add the types; map the two new columns in the queue's row-to-`Message` function; add `delivered_at` and `read_at` (ISO strings or null) to `serialiseMessage`.** Update the tests that assert the serialised shape.
- [ ] **Step 5: Run everything.** `pnpm test && pnpm lint && pnpm typecheck`. Expected: PASS.
- [ ] **Step 6: Commit.** `git commit -m "feat: event log and delivery columns"`

---

### Task 2: The backend seam grows a feed and reads

**Files:**
- Modify: `core/backend/types.ts`, `core/backend/fake.ts`, `core/backend/health.ts`, `core/backend/health.test.ts`
- Create: `core/backend/fake.test.ts`

**Interfaces:**
- Produces:

```ts
// core/backend/types.ts: Backend gains
/** The message with this identifier, or null when the backend has none. Throws BackendUnavailable. Resolves or throws within 30 seconds. */
getMessage(guid: string): Promise<BackendMessage | null>
/** Messages created at or after `since`, oldest first, at most `limit`. Throws BackendUnavailable. Resolves or throws within 30 seconds. */
messagesSince(since: Date, limit: number): Promise<BackendMessage[]>
/** Starts the live feed and returns a function that stops it. Never throws; connection loss is reported as events. */
subscribe(onEvent: (e: FeedEvent) => void): () => void

// core/backend/fake.ts: FakeBackend gains
/** Every message the fake "holds", own and others'. Own sends are added here as well as to `sent`. */
inbox: BackendMessage[]
/** Add a message from someone else and return it. Defaults: createdAt = now, chat = the direct chat with `from`. */
receive(input: { from: Address; text?: string; chat?: Recipient; association?: BackendMessage['association']; guid?: string }): BackendMessage
/** Change a held message (for example set deliveredAt, readAt or error). Throws if the guid is unknown. */
patch(guid: string, change: Partial<Pick<BackendMessage, 'deliveredAt' | 'readAt' | 'error' | 'text'>>): BackendMessage
/** Deliver a feed event to every subscriber. */
emit(e: FeedEvent): void
/** Make getMessage and messagesSince throw BackendUnavailable until cleared (separate from setLookupDown). */
setReadsDown(down: boolean): void
```

Rules for the fake: an accepted `sendText` also adds a `BackendMessage` to `inbox` (`isFromMe: true`, `chat` = the recipient, `error` 0, `createdAt` = now). `findOwnMessage` keeps its behaviour. `messagesSince` returns `inbox` entries with `createdAt >= since`, oldest first, cut to `limit`. `subscribe` records the handler; the returned function removes it. The fake never emits by itself.

- [ ] **Step 1: Write the failing tests** in `core/backend/fake.test.ts`: `receive` returns a message that `getMessage` then returns; an unknown guid gives null; `patch` changes what `getMessage` returns; an accepted send appears in `inbox` with `isFromMe` true and a scripted `retryable` does not; `messagesSince` is oldest-first, honours `since` inclusively and `limit`; `emit` reaches a subscriber and stops reaching it after its stop function is called; `setReadsDown(true)` makes both reads throw `BackendUnavailable` and leaves `findOwnMessage` working. In `health.test.ts`: after a successful check, moving the clock backwards by an hour and checking again (not forced) performs a fresh check (assert by having changed the fake's info in between).
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** In `health.ts` a negative age counts as expired.
- [ ] **Step 4: Run everything.** Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat: backend interface for reads and a live feed, with the fake"`

---

### Task 3: BlueBubbles reads, and two send classifications

**Files:**
- Create: `core/backend/bluebubbles/message.ts`, `core/backend/bluebubbles/message.test.ts`, fixtures `core/backend/bluebubbles/fixtures/message-inbound.json`, `message-own-delivered.json`, `message-tapback.json`, `message-query.json` (hand-written; placeholder values only)
- Modify: `core/backend/bluebubbles/client.ts`, `core/backend/bluebubbles/client.test.ts`

**Interfaces:**
- Produces:

```ts
// core/backend/bluebubbles/message.ts (pure; no I/O)
/** 'iMessage;-;+15555550100' -> the address; 'iMessage;+;chat123' -> the group. The service prefix is ignored. Null when unreadable. */
export function recipientFromChatGuid(guid: unknown): Recipient | null
/** One BlueBubbles message object -> BackendMessage, or null when it has no usable `guid`. Never throws. */
export function parseBackendMessage(raw: unknown): BackendMessage | null
```

Parsing rules (every field is type-checked; anything else falls back to the stated default):

- `guid`: a non-empty string, else the whole message is null.
- `text`: string, else `''`. `isFromMe`: `=== true`. `error`: a number, else 0.
- `createdAt`: `dateCreated` when it is a positive number, else the epoch (`new Date(0)`); `deliveredAt` / `readAt`: `dateDelivered` / `dateRead` when a positive number, else null.
- `sender`: `handle.address` through `normaliseAddress`; null when absent or not an address.
- `chat`: `recipientFromChatGuid(chats[0].guid)`. A chat identifier has three parts separated by `;`. The middle part `-` means a direct chat: the third part must normalise as an address, else null. The middle part `+` means a group: the third part must be 1 to 128 characters of `[A-Za-z0-9._-]`, else null. Anything else is null.
- `association`: when `associatedMessageGuid` is a non-empty string, the target is that string with a leading `p:<digits>/` or `bp:` removed. `associatedMessageType` 2000 to 2005 is a tapback added and 3000 to 3005 a tapback removed, in the order love, like, dislike, laugh, emphasize, question; the strings `love` … `question` and `-love` … `-question` mean the same. Any other value with a target is `{ kind: 'other' }`. No target means null.

Requests added to the client (password in the query, 15-second timeout, errors through the scrubber, as the existing calls):

| Operation | Request | Result |
|---|---|---|
| `getMessage` | `GET /api/v1/message/{guid}?with=chats` (guid URL-encoded) | `parseBackendMessage(data)`; HTTP 404 → null; anything else that is not the envelope → `BackendUnavailable` |
| `messagesSince` | `POST /api/v1/message/query`, body `{ "with": ["chat", "handle"], "after": <ms>, "sort": "ASC", "limit": <n> }` | each array item through `parseBackendMessage`, nulls dropped |

Two changes to how `sendText` classifies an answer:

- **HTTP 5xx is `ambiguous`**, not `retryable`. BlueBubbles can answer 5xx while the send is still under way. (408 and 429 stay `retryable`.)
- **A 2xx answer whose `data.error` is a number other than 0 is `retryable`** with error text `backend error <code>`: BlueBubbles accepted the request and Messages failed it.

- [ ] **Step 1: Write the failing tests.** `message.test.ts`: each fixture parses to the expected `BackendMessage` (inbound text from `+15555550100`; an own message with `deliveredAt` set; a `like` tapback whose target had a `p:0/` prefix); tapback codes 2000, 2005, 3001 and the string forms; code 2006 with a target is `other`; `recipientFromChatGuid` for `iMessage;-;+15555550100`, `SMS;-;+15555550100` and `any;-;person@example.com` gives the address, for `iMessage;+;chat123456` the group, and for `iMessage;?;x`, `iMessage;-;not-a-number`, `iMessage;+;bad id!`, `''`, `42` and a two-part string gives null (Review Focus 5); a message with no chats has `chat` null and does not throw; `null`, a string and `{}` give null. `client.test.ts`: `getMessage` encodes the guid in the path and asks `with=chats`; 404 gives null; an HTML body throws `BackendUnavailable`; `messagesSince` sends the body above and drops unparseable items; `sendText` on 500 and 503 is `ambiguous` (change the existing rows that expected `retryable`); `sendText` on 200 with `data.error: 22` is `retryable` and its error text contains `22` and no message text.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run everything.** The queue's tests still pass unchanged (they use the fake). Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat: read messages from BlueBubbles; treat 5xx on a send as unknown"`

---

### Task 4: The BlueBubbles feed

**Files:**
- Create: `core/backend/bluebubbles/feed.ts`, `core/backend/bluebubbles/feed.test.ts`
- Modify: `core/backend/bluebubbles/client.ts` (`subscribe` uses it), `package.json` (`socket.io-client` dependency, `socket.io` dev dependency), `nuxt.config.ts` only if the build needs it

**Interfaces:**
- Produces:

```ts
export function connectFeed(opts: { url: string; password: string; onEvent: (e: FeedEvent) => void }): () => void
```

Rules:

- Connects with `socket.io-client` to `url`, with `query: { password }`, `transports: ['websocket']`, reconnection on with the library's backoff (first retry after 1 s, at most 30 s apart, forever).
- On connect → `{ type: 'connected' }`. On disconnect → `{ type: 'disconnected' }`.
- `new-message` with a payload whose `guid` is a non-empty string → `{ type: 'message', guid, tempId }`, where `tempId` is the payload's `tempGuid` when it is a non-empty string, else null.
- `updated-message` with a string `guid` → `{ type: 'updated', guid }`.
- `message-send-error` → `{ type: 'send-error', guid, tempId }` with each taken from the payload when it is a non-empty string, else null; if both are null the event is dropped.
- Every other event name, and any payload that is not an object, is ignored. Nothing from a payload other than those identifiers leaves this module. No payload is logged.
- `onEvent` throwing must not break the feed: catch and ignore.
- The returned function closes the socket and stops reconnection; after it, no further event is delivered.
- Connection errors are never thrown and never contain the password.

- [ ] **Step 1: Write the failing test** `feed.test.ts`. Start a real `socket.io` server on `127.0.0.1` port 0 inside the test, with a middleware that refuses a wrong `password` query. Tests: connecting with the right password yields `connected`; the server emitting `new-message` with `{ guid: 'g1', tempGuid: 't1', text: 'SECRET' }` yields exactly `{ type: 'message', guid: 'g1', tempId: 't1' }` (and nothing received by `onEvent` contains `SECRET`); `new-message` without a guid, with a number guid, or with a string payload yields nothing; `updated-message` and `message-send-error` map as specified; an unknown event name yields nothing; closing the server yields `disconnected`, and restarting it on the same port yields `connected` again without a new `connectFeed` call; a handler that throws does not stop later events; after the stop function, emitting yields nothing; with a wrong password no `connected` is delivered and nothing is thrown. Close every server and socket in `afterEach`. Keep each wait bounded (a helper that awaits the next event with a 3-second limit).
- [ ] **Step 2: Run it.** Expected: FAIL, cannot find `./feed`.
- [ ] **Step 3: Implement `feed.ts`; make the real backend's `subscribe` call it.**
- [ ] **Step 4: Run everything, and build.** `pnpm test && pnpm lint && pnpm typecheck && pnpm build`. The build must still produce a server that starts (`HOMELINE_BACKEND=fake node bin/homeline.mjs`, then `curl /api/health`, then stop it).
- [ ] **Step 5: Commit.** `git commit -m "feat: live feed from BlueBubbles over Socket.IO"`

---

### Task 5: Ingest

**Files:**
- Create: `core/inbound/ingest.ts`, `core/inbound/ingest.test.ts`, `core/events/ids.ts`
- Modify: `core/index.ts` (`Core.state` gains `eventWaiters`), `core/audit/audit.ts` (action `message.corrected`)

**Interfaces:**
- Produces:

```ts
// core/events/ids.ts
/** Opaque id for a message Homeline did not send: 'in_' + base64url(guid). */
export function inboundMessageId(guid: string): string
export function guidFromInboundId(id: string): string | null

// core/inbound/ingest.ts
export type IngestOutcome =
  | 'own:sent' | 'own:delivered' | 'own:read' | 'own:failed' | 'own:corrected' | 'own:unchanged' | 'own:unknown'
  | 'event:message' | 'event:tapback'
  | 'duplicate' | 'ignored:association' | 'ignored:no-chat'
/** The one place a message read from the backend changes Homeline's state. Synchronous; one database transaction. */
export function ingest(core: Core, m: BackendMessage, hint?: { tempId?: string | null }): IngestOutcome
/** Resolves when an event is next recorded, or after `ms` of real time; whichever is first. */
export function waitForEvent(core: Core, ms: number): Promise<void>
```

`Core.state` gains `eventWaiters: Set<() => void>`; `ingest` calls and clears them after its transaction commits whenever it inserted an event.

Rules, in order:

**A message from this account (`isFromMe`).** Find Homeline's message: by `backend_guid = m.guid`; if none and `hint.tempId` is given, by `temp_id = hint.tempId`. None → `own:unknown`, nothing recorded. Otherwise, in this order:

1. `m.error !== 0`: if the row is `sent` or `delivered` → `failed`, reason `send_error`, `last_error` `backend error <code>`, and one `message.failed` audit entry (as the queue writes them) → `own:failed`. If the row is `queued` or `sending`, change nothing (the queue owns it) → `own:unchanged`. If already `failed` → `own:unchanged`.
2. The row is `queued` or `sending`: → `sent`, with `backend_guid = m.guid`, `sent_at = now`, `last_error` cleared. The update is conditional on the status still being `queued` or `sending`. → `own:sent` (then continue to rules 4 and 5 in the same call).
3. The row is `failed` with reason `expired`: the message did go out. → `sent`, `failure_reason` cleared, `backend_guid`, `sent_at = m.createdAt`, and one audit entry: actor system, action `message.corrected`, result `ok`, `messageId`, `detail` `{ from: 'failed', was: 'expired', callerId }` → `own:corrected` (then rules 4 and 5). A row `failed` for any other reason is not changed → `own:unchanged`.
4. `m.deliveredAt` is set and the row's `delivered_at` is null: set `delivered_at`; a row that is `sent` becomes `delivered`; insert an event `kind: 'delivered'`, `message_id` = the row, `caller_id` = its caller, `occurred_at` = `m.deliveredAt`, chat from the row's recipient → `own:delivered`.
5. `m.readAt` is set and the row's `read_at` is null: set `read_at` (and, if `delivered_at` is still null, set it to `m.readAt`, make a `sent` row `delivered`, and insert the `delivered` event too); insert an event `kind: 'read'` → `own:read`.

The outcome reported is the last rule that changed something; `own:unchanged` if none did. If storing `backend_guid` violates its unique index (another row already holds that identifier), change nothing and return `own:unchanged`.

**A message from someone else.**

6. `m.chat` is null → `ignored:no-chat`.
7. `association.kind === 'other'` → `ignored:association`.
8. `association.kind === 'tapback'` → insert an event `kind: 'tapback'`, `backend_guid = m.guid`, `target_guid`, `tapback`, `removed`, `sender`, the chat, `occurred_at = m.createdAt`, and, when a Homeline message has `backend_guid = target_guid`, that message's id in `message_id` and its caller in `caller_id` → `event:tapback`.
9. Otherwise → insert an event `kind: 'message'`, `backend_guid = m.guid`, `sender`, the chat, `occurred_at = m.createdAt` → `event:message`.

For rules 8 and 9, a row that already exists for (`kind`, `backend_guid`) means `duplicate` and nothing changes. No text is written anywhere by this function.

- [ ] **Step 1: Write the failing tests** `core/inbound/ingest.test.ts` (test core, fake backend; build `BackendMessage` values with a small local helper):
  - a message from `person` in their direct chat → `event:message`; the row has the sender, the chat, `occurred_at`, and the database dump of the `events` row does not contain the message text;
  - the same message again → `duplicate`, still one row (Review Focus 1);
  - a group message and a message whose chat is null → an event with the group chat; `ignored:no-chat`;
  - a `like` tapback from `person` on a message Homeline sent → `event:tapback` carrying that message's id and its caller's id; the same tapback on a message Homeline did not send → an event with null `message_id`; `removed: true` is stored;
  - an `other` association → `ignored:association`;
  - own message, known by `backend_guid`, with `deliveredAt` → the row becomes `delivered`, one `delivered` event for the sending caller; again → `own:unchanged`, still one event;
  - own message with `readAt` and no `deliveredAt` on a `sent` row → the row is `delivered` with both times set, and both a `delivered` and a `read` event exist;
  - own message matched only by `hint.tempId` while the row is `queued` (after a scripted `ambiguous` send that left it waiting) → `own:sent` with the guid; a following `tick` past 75 s does NOT call `sendText` again (assert `fake.sent.length`);
  - own message matched by `tempId` while the row is `sending` (hold the send open) → the row is `sent`; when the held send then returns `accepted`, nothing changes and nothing throws;
  - own message with `error: 22` on a `sent` row → `failed`, reason `send_error`, one `message.failed` audit entry; on a `queued` row → `own:unchanged`;
  - a row `failed` as `expired` whose message turns up clean → `own:corrected`, status `sent`, one `message.corrected` audit entry; a row `failed` as `caller_revoked` is not changed;
  - an own message Homeline never sent → `own:unknown`, no rows written;
  - Review Focus 4: ingest `person`'s reply (a tapback targeting guid `G`) BEFORE the own message `G` is known; then ingest the own message `G` by `tempId`: the tapback event exists with null `message_id` (it is not rewritten), the row is `sent`, nothing throws;
  - `waitForEvent` resolves when `ingest` records an event and, with nothing recorded, resolves after its timeout (use a 30 ms timeout); it leaves no waiter behind.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run everything.** Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat: ingest backend messages into message status and the event log"`

---

### Task 6: The feed handler and the catch-up scan

**Files:**
- Create: `core/inbound/feed.ts`, `core/inbound/feed.test.ts`, `core/inbound/catchup.ts`, `core/inbound/catchup.test.ts`
- Modify: `core/index.ts` (`Core.state` gains `catchingUp: boolean`, `feedConnected: boolean`, `lastFeedEventAt: Date | null`)

**Interfaces:**
- Produces:

```ts
// core/inbound/feed.ts
/** One feed event: re-read the message from the backend and ingest it. Never throws. */
export function handleFeedEvent(core: Core, e: FeedEvent): Promise<void>

// core/inbound/catchup.ts
export const CATCH_UP_INTERVAL_MS = 120_000
export const CATCH_UP_OVERLAP_MS = 300_000
export const CATCH_UP_MAX_LOOKBACK_MS = 86_400_000
export const CATCH_UP_PAGE = 100
export const CATCH_UP_MAX_PAGES = 10
export const STATUS_REFRESH_LIMIT = 50
/** Scan for messages the feed missed, then refresh the status of recent sends. Never throws. Single flight. */
export function catchUp(core: Core): Promise<{ scanned: number; recorded: number; refreshed: number }>
```

`handleFeedEvent`:

- `connected` → `state.feedConnected = true`, then `catchUp(core)` (not awaited by the caller of the handler beyond this function's own await). `disconnected` → `feedConnected = false`.
- `message` and `updated` → `state.lastFeedEventAt = now`; `m = await core.backend.getMessage(e.guid)`; null → drop, nothing recorded (Review Focus 2); else `ingest(core, m, { tempId })`.
- `send-error` with a guid → the same as `updated`. With only a `tempId` → nothing (the queue owns a row that has no backend identifier yet).
- `BackendUnavailable` and any other error are caught; the error's name and code may be logged, never a payload. The catch-up scan covers what was dropped.

`catchUp`:

- Returns `{ 0, 0, 0 }` at once if `state.catchingUp` is set; clears it in a `finally`.
- The cursor is the `meta` row `inbound_cursor` (epoch milliseconds as text). **With no cursor yet: store `now` and return without scanning**, so a fresh install never replays old messages.
- Scan from `max(cursor - CATCH_UP_OVERLAP_MS, now - CATCH_UP_MAX_LOOKBACK_MS)`. Page with `messagesSince(from, CATCH_UP_PAGE)`; ingest every message; the next page starts from the newest `createdAt` seen; stop when a page is short, when a page makes no progress, or after `CATCH_UP_MAX_PAGES`.
- The new cursor is the newest `createdAt` ingested without error, never later than `now`, never earlier than the old cursor. A message whose ingest throws keeps the cursor before it.
- If `messagesSince` throws, stop; keep the cursor; go on to nothing else.
- Then refresh: Homeline's messages with status `sent`, a `backend_guid`, and `sent_at >= now - 24 h`, oldest first, at most `STATUS_REFRESH_LIMIT`: `getMessage(guid)` and `ingest` each. A null answer or a throw for one does not stop the others.
- `recorded` counts ingests whose outcome began `event:`; `refreshed` counts refreshes whose outcome was not `own:unchanged`.

- [ ] **Step 1: Write the failing tests.**
  - `feed.test.ts`: a `message` event for a held inbound message records one event; the same event twice records one (Review Focus 1); an event for a guid the backend does not have records nothing and does not throw (Review Focus 2); with reads down, the handler does not throw and records nothing, and a later `catchUp` records it; a `message` event carrying the `tempId` of a queued Homeline message marks it `sent`; an `updated` event after `patch(guid, { deliveredAt })` marks it `delivered`; a `send-error` with a guid whose held message has `error: 22` fails a `sent` row; a `send-error` with only a `tempId` changes nothing; `connected` sets the flag and runs a catch-up.
  - `catchup.test.ts`: the first run stores a cursor and records nothing even though the inbox holds older messages; a message received after that is recorded by the next run and the cursor moves to its time; the feed and the scan seeing the same message give one event (Review Focus 1); 250 messages are all recorded across pages in one run; with reads down it returns zeros, keeps the cursor, and does not throw; a message older than the lookback is not scanned; two overlapping calls scan once; a `sent` message that was delivered while the feed was down becomes `delivered` through the refresh; a refresh whose message is gone does not stop the next one; the cursor never moves backwards and never past `now` when a message is dated in the future.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run everything.** Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat: feed handler and catch-up scan"`

---

### Task 7: Reading events

**Files:**
- Create: `core/events/read.ts`, `core/events/read.test.ts`
- Modify: `core/callers/callers.ts` (cursor at grant), `core/callers/callers.test.ts`, `core/audit/audit.ts` (action `events.read`)

**Interfaces:**
- Produces:

```ts
export const MAX_WAIT_SECONDS = 25
export const EVENTS_PAGE_MAX = 50
export interface OutEvent {
  seq: number
  type: 'message' | 'tapback' | 'delivered' | 'read'
  at: Date                         // the message's own time (occurred_at)
  chat: string | null              // an address or 'chat:<id>'
  from: string | null              // the sender's address, for message and tapback
  messageId: string                // 'in_…' for someone else's message or tapback; 'msg_…' for delivered and read
  text?: string | null             // message events only; null when the backend no longer has it
  untrusted?: true                 // present on every event that carries text
  tapback?: Tapback
  removed?: boolean
  targetMessageId?: string         // tapback: 'msg_…' when Homeline sent the target, else 'in_…'
  targetSentBy?: string | null     // tapback: the name of the caller that sent the target, or null
}
export type EventsResult =
  | { ok: true; events: OutEvent[]; nextAfter: number }
  | { ok: false; status: 400; code: 'invalid'; message: string }
  | { ok: false; status: 403; code: 'permission_denied'; message: string }
  | { ok: false; status: 503; code: 'backend_unavailable'; message: string; retryAfterSeconds: number }
export function readEvents(core: Core, caller: Caller, input: { after?: number; waitSeconds?: number; limit?: number }, ctx?: { clientAddress?: string | null }): Promise<EventsResult>
```

Rules:

- Needs the `events` permission, else 403 (audited as `events.read`, `refused`).
- `after` must be an integer ≥ 0; `waitSeconds` an integer 0 to `MAX_WAIT_SECONDS` (default 0); `limit` an integer 1 to `EVENTS_PAGE_MAX` (default `EVENTS_PAGE_MAX`); else 400.
- **Acknowledge.** When `after` is given and is greater than the caller's stored `events_cursor`, store it. It is never lowered.
- **Position.** `after` when given, else the stored cursor.
- **Visibility.** A `message` or `tapback` event is visible when the caller's list allows its chat (`recipientAllowed`, or `anyone`). A `delivered` or `read` event is visible only to the caller in its `caller_id`. Read rows in `seq` order after the position, in batches, until `limit` visible events are collected or the log is exhausted.
- **`nextAfter`** is the highest `seq` examined (visible or not) when the log was exhausted, else the `seq` of the last event returned. With nothing after the position it equals the position.
- **Waiting.** With no visible event and `waitSeconds > 0`, wait with `waitForEvent` and look again, until an event is visible or the time is up.
- **Text.** For each `message` event returned, `text` comes from `core.backend.getMessage(guid)` at this moment (at most 5 at a time). A null answer gives `text: null`. If any of them throws `BackendUnavailable`, the whole call answers 503 with `retryAfterSeconds` 5 and returns no events; the acknowledgement already made stands, and nothing else is stored (Review Focus 3).
- **Audit.** One `events.read` entry, result `ok`, only when at least one event is returned, with `detail` `{ count, from, to }`. An empty read writes nothing.
- **Cursor at grant.** `createCaller` and `updateCaller`: when the resulting permissions include `events` and it was not held before (or the caller is new), set `events_cursor` to the highest `seq` in the log (0 when empty). A caller that already held `events` keeps its cursor.

- [ ] **Step 1: Write the failing tests** `core/events/read.test.ts`:
  - a caller with `events` and `person` on its list reads a message from `person`: one event with `type: 'message'`, the text, `untrusted: true`, `from`, `chat`, an `in_…` id, and `nextAfter` = its `seq`;
  - a message from `stranger` is not returned, and `nextAfter` moves past it;
  - an `anyone` caller with only reading permissions sees both;
  - `delivered` and `read` events go only to the caller that sent the message;
  - a tapback on a message another caller sent is returned with that caller's name in `targetSentBy` and a `msg_…` target id; on a message Homeline did not send, `targetSentBy` is null and the target id starts `in_`;
  - at-least-once: read with no `after` (events returned), read again with no `after` → the same events again; then read with `after` = `nextAfter` → nothing, and a later read with no `after` returns nothing; a lower `after` afterwards still returns the old events but does not lower the stored cursor;
  - Review Focus 3: with reads down, the call answers 503, and after reads come back the same events are returned;
  - a message the backend no longer has comes back with `text: null`;
  - no `events` permission → 403 with one refused audit entry; bad `after`, `waitSeconds` 26, `limit` 0 → 400;
  - long-poll: a read with `waitSeconds: 2` and nothing to return resolves as soon as `ingest` records a visible event (well under 2 s), and resolves empty after about the wait when nothing arrives (use `waitSeconds: 1`); an event the caller may not see does not end the wait early with an empty result before the time is up (it keeps waiting);
  - `limit` 2 over five visible events returns the first two and a `nextAfter` that a following read continues from without skipping;
  - an empty read writes no audit entry; a read with three events writes one, with `count: 3`;
  - `callers.test.ts`: a caller created with `events` starts at the current end of the log (three events recorded earlier are not returned); granting `events` later with `updateCaller` does the same; changing another field of a caller that already holds `events` does not move its cursor.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run everything.** Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "feat: callers read inbound events from their own cursor"`

---

### Task 8: The route and the wiring

**Files:**
- Create: `server/api/v1/events.get.ts`
- Modify: `server/utils/gate.ts` and its test (known routes), `server/utils/respond.ts` and its test (event serialiser), `server/utils/startup.ts` and its test (inbound timer), `server/plugins/core.ts`, `server/api/v1/routes.test.ts`, `README.md`, `scripts/key.ts` only if `show` should print the events cursor (it should: one line, `Events from: <seq>` when the caller holds `events`)

**Interfaces:**
- Consumes: `readEvents`, `handleFeedEvent`, `catchUp`, `CATCH_UP_INTERVAL_MS`.
- Produces:

```ts
// server/utils/respond.ts
export function serialiseEvent(e: OutEvent): Record<string, unknown>   // snake_case keys; dates as ISO strings; absent fields omitted
// server/utils/startup.ts
/** Subscribes to the feed and runs the catch-up scan now and every CATCH_UP_INTERVAL_MS. Returns a stop function. */
export function startInbound(core: Core, onError: (err: unknown) => void): () => void
```

The route: `GET /api/v1/events?after=<int>&wait=<int>&limit=<int>`. Query values must be plain decimal integers; anything else is 400 `invalid`. It answers `200 { "events": [...], "next_after": <int> }`; the errors of `EventsResult` map to their status and code, and 503 carries `Retry-After`. The gate's list of known routes gains `GET /api/v1/events`. The names `after`, `wait` and `limit` are not credential parameters and must pass the gate's query check.

An event on the wire: `seq`, `type`, `at`, `chat`, `from`, `message_id`, and, when present, `text`, `untrusted`, `tapback`, `removed`, `target_message_id`, `target_sent_by`.

The plugin: after the startup promise has finished recovery, call `startInbound`; on close, call its stop function before closing the database. The existing queue timer is unchanged. The startup log gains one line when the feed first connects and one when it disconnects, with no payload.

- [ ] **Step 1: Write the failing tests.** Gate: `GET /api/v1/events?after=3&wait=5&limit=10` with a valid key passes; `POST /api/v1/events` is 404. `respond.test.ts`: `serialiseEvent` for each of the four types gives exactly the keys above for that type. `startup.test.ts`: `startInbound` subscribes, runs one catch-up at once (assert through the fake: the cursor row exists afterwards), handles an emitted event, and after its stop function an emitted event records nothing. `routes.test.ts` (the running built server, fake backend): a key without `events` gets 403; with `events`, an empty read answers `{ "events": [], "next_after": <n> }`; `?after=abc` and `?wait=99` answer 400; a read with `wait=1` returns within about a second. (The fake cannot be fed from outside the server process, so events with content are covered by the core tests, not here; say so in a comment.)
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement the route, the serialiser, `startInbound`, the plugin change and the `show` line.**
- [ ] **Step 4: README.** Add a "Receiving" section: the `events` permission; `GET /api/v1/events` with `after` and `wait`; that delivery is at least once and how `after` acknowledges; the four event types; that `text` is what someone else wrote and must be treated as data; that 503 means try again. Placeholder values only.
- [ ] **Step 5: Verify for real.** `pnpm test && pnpm lint && pnpm typecheck && pnpm build`; then start the built server with `HOMELINE_BACKEND=fake` and a temp data directory, create a key with `--may send,events --to +15555550100` through `node bin/homeline-key.mjs`, and show: `GET /api/v1/events?wait=1` answers 200 with an empty list after about a second; the startup log has no error. Stop the server; nothing left listening.
- [ ] **Step 6: Commit.** `git commit -m "feat: events route, and the feed and catch-up running in the server"`

---

### Task 9: Live check

**Precondition:** a BlueBubbles 1.9.12 server you control and a test recipient the owner has named. This task changes no code unless it finds a fault.

- [ ] **Step 1:** Run the built server against the real BlueBubbles server. Confirm the log shows the feed connected.
- [ ] **Step 2:** Send one text through Homeline to the test recipient. Confirm `GET /api/v1/messages/{id}` reaches `delivered`, and that a caller with `events` reads a `delivered` event for it.
- [ ] **Step 3:** Have the owner send one text to the account and add one tapback to the message from step 2. Confirm a caller with `events` and the owner on its list reads a `message` event with that text marked untrusted, and a `tapback` event whose `target_sent_by` names the sending caller. Confirm the database's `events` table holds no text.
- [ ] **Step 4:** Restart Homeline while a message is in flight or just sent; confirm no duplicate text and that the catch-up scan logs no error.
- [ ] **Step 5:** Record what was checked. If a real payload's shape differed from Task 3's hand-written fixtures, fix the parser and its fixture, not the check.

---

## Left for step B

Reading a thread and listing chats; tapbacks, typing and mark-as-read sent by callers; counting those against the caps; a rate limit on reads and on the events route; pruning events after 30 days and audit entries after 90; re-recording fixtures with the recorder for the new message shapes.
