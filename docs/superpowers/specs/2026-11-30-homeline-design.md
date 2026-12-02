# Homeline design

Status: approved by the maintainer on 2026-11-30.

This document describes the first version of Homeline. It is written so that someone who was not in the design discussion can plan the build from it. Anything marked **builder's choice** is left open on purpose.

## What Homeline is

Homeline is a small service that runs on a Mac next to [BlueBubbles Server](https://github.com/BlueBubblesApp/bluebubbles-server). It is the one thing on that Mac that holds the BlueBubbles password. Everything else that wants to use iMessage (a shell script, a monitoring service, an AI agent) talks to Homeline with its own credential, and Homeline decides what that caller may do.

It has three faces on one port:

- a REST API with a separate key for each caller;
- a web app for the owner, to manage keys, read the audit log and use the same messaging functions;
- an MCP endpoint, so agents such as Claude can use it.

## Why

BlueBubbles has one password. Whoever holds it can read every conversation and send to anyone, and BlueBubbles keeps no record of who called it. In practice the password ends up copied into every script and service that sends a text, and BlueBubbles requires it in the URL of every request, where proxies and logs record it.

That leaves four problems, and Homeline exists to solve them:

1. **Access is all or nothing.** A script that sends one alert to one person holds the same power as the owner.
2. **Nothing is recorded.** There is no way to see which caller sent what.
3. **Inbound has one consumer.** If two services both listen to BlueBubbles, both act on the same message.
4. **Every new integration re-learns BlueBubbles.** Each one rediscovers the raw API and its traps.

## Goals

- A caller gets only the access it needs: what it may do, whom it may talk to, how much, and for how long.
- A new credential can do nothing until the owner grants something.
- Sending one message is one HTTP request with one header.
- Every authenticated action is recorded and the owner can read the record.
- One listener receives inbound from BlueBubbles, and callers read inbound from Homeline.
- An agent connected over MCP has the same limits as any other caller.
- The service is safe to put on the internet with no other login in front of it.
- Nothing in the code assumes a particular host, port, path, domain or proxy.

## Non-goals for the first version

- An installer, a setup wizard, or onboarding documentation.
- A mode that works without BlueBubbles' Private API.
- A backend other than BlueBubbles.
- More than one owner, or tenants.
- Outbound webhooks or a streaming feed for inbound events.
- Edit, unsend, message effects, group management, scheduled messages, contacts, FaceTime or Find My through the curated API. (The owner can still reach them through the raw pass-through described below.)
- Holding a message for the owner's approval before it is sent.
- Limits finer than the ones listed under "Callers and limits".

## Anti-goals

These would make Homeline a failure even if it worked.

- **A pass-through for service keys.** A key must never reach a BlueBubbles route that Homeline does not understand, because Homeline cannot apply a recipient list to a route it cannot interpret.
- **A secret in a URL.** No credential of Homeline's is accepted from a query string or a path, and Homeline's own documentation never shows one there.
- **A second copy of the owner's conversations.** Homeline's database is an index of messages plus a record of what callers asked to send. It does not store the text of inbound messages.
- **A limit that can be sidestepped.** If two ways of naming the same person or chat exist, the recipient list must treat them as the same.
- **Treating message text as instructions.** Inbound text is untrusted data everywhere, including in what is returned to agents.

## Constraints

- **BlueBubbles' extension points are its REST API, its webhooks and its Socket.IO feed.** It has no plugin system.
- **BlueBubbles authenticates with one password sent as a query parameter**, on REST and on the socket handshake. Homeline therefore talks to it over the loopback interface by default, and warns at startup if the configured BlueBubbles address is neither loopback nor HTTPS.
- **The first version requires the Private API** (which requires System Integrity Protection to be disabled on the Mac). Tapbacks, typing, read state and fast, confirmed sends depend on it.
- **Homeline supports BlueBubbles 1.9.12 and later**, and is built and tested against 1.9.12. Earlier versions differ in ways that matter: on 1.9.9 the call that stops a typing indicator starts one, and chat identifiers are not resolved across service prefixes. When Homeline finds an older server it does not send, read or record inbound. It answers messaging calls with a clear error and shows the reason on the Status screen.
- **From 1.9.10, BlueBubbles refuses webhooks registered through its API that point at local addresses** unless a setting is changed. This is one reason Homeline uses the socket feed for inbound.
- **The Private API helper's local port is unauthenticated** ([BlueBubbles issue #864](https://github.com/BlueBubblesApp/bluebubbles-server/issues/864)). Any process on the same Mac can interfere with it. Homeline cannot fix this and documents it as a known risk.
- **Homeline may share a small Mac with other services.** It should run in a few hundred megabytes and as one process.
- **Messages are real and reach real people.** Automated tests never send through a real BlueBubbles server unless a test recipient is configured, and then only to that recipient.
- **The repository is public.** Examples use placeholders such as `example.com`, `+15555550100` and `192.0.2.10`.

## Approaches considered

Five ways of sitting on BlueBubbles were considered. Two were dropped early:

- **Use the Messages database or a command-line tool directly, without BlueBubbles.** BlueBubbles is a decided dependency, and a mode without the Private API is not in the first version.
- **A thin authenticating proxy over BlueBubbles' own routes.** This is the pass-through named under anti-goals.

Three were compared.

| | 1. Separate service, BlueBubbles-shaped inside | 2. Separate service with one narrow seam | 3. Fork of BlueBubbles Server |
|---|---|---|---|
| What it is | Homeline's code uses BlueBubbles' message objects and chat identifiers throughout | One module holds every BlueBubbles call behind a small set of operations; the rest of Homeline uses its own types | Keys, limits and audit are built into the Electron app |
| Cost now | Lowest | Slightly more: a mapping layer | Highest: owning an Electron build, code signing and the helper |
| BlueBubbles upgrades | Version quirks leak into every caller of the client | Quirks stay in one module | Every upstream release is a merge |
| Tests without real sends | Need a fake BlueBubbles HTTP server | A fake behind the seam, in-process | Hard |
| Fixes the unauthenticated helper port | No | No | It could |
| Another backend later | A rewrite | Possible, not promised | No |

**Chosen: 2.** The seam costs little, because the tests need a fake in any case and the version differences need one home. A fork was rejected because it means maintaining an Electron application and losing the upstream signed build, in exchange for a fix to one local-only risk.

Two limits keep approach 2 from growing:

- There is one backend. No second implementation, no plugin loading and no capability negotiation are built.
- The seam is named for what Homeline needs. It is not designed to be general, and this document promises no backend other than BlueBubbles.

## Design

### Shape

Homeline is **one process**: a Nuxt application whose server (Nitro) serves the REST API, the web app and the MCP endpoint, and also holds the connection to BlueBubbles, the send queue and the timers.

One process was chosen over a web app plus a daemon because nothing needs to survive a restart of the web app as long as two things are durable: the send queue and the inbound cursor. Both live in SQLite. A restart then delays work and loses none. Two costs are accepted:

- A request that arrives during a restart is refused, so callers should retry once.
- A fault in the web app can take the send path down until the process supervisor restarts it.

```
  scripts, services            agents (MCP)            owner's browser
        |  key                   |  key or OAuth            |  session + TOTP
        v                        v                          v
  +---------------------------------------------------------------+
  |  Homeline (one process)                                       |
  |   REST  /api/v1      MCP  /api/mcp      web app               |
  |   ---------------------------------------------------------   |
  |   core (imports nothing from Nuxt)                            |
  |     callers and limits | send queue | inbound | audit         |
  |     BlueBubbles module (the seam)                             |
  |   SQLite                                                      |
  +---------------------------------------------------------------+
        |  REST (password)            ^  Socket.IO events
        v                             |
  +---------------------------------------------------------------+
  |  BlueBubbles Server (loopback only)                           |
  +---------------------------------------------------------------+
```

The **core** (callers and limits, the send queue, inbound handling, the audit log and the BlueBubbles module) lives in a folder that imports nothing from Nuxt or Nitro. REST routes, MCP tools and the web app's server routes are thin adapters that call the same core functions. This is what makes limits enforceable in one place, and it keeps a later split into two processes a deployment change.

**Storage is SQLite**, one file in a configured data directory. It suits a single-owner service on one machine and needs no database server.

**Stack.** Nuxt 4, better-auth (current release) for the owner's sign-in, TOTP, API keys and OAuth, an ORM with a SQLite driver, and Node 22 LTS. Which SQLite driver and ORM is the **builder's choice**.

### The BlueBubbles module

Every call to BlueBubbles goes through one module. Nothing outside it knows a BlueBubbles route, a chat GUID format or the password.

Its operations:

| Operation | Purpose |
|---|---|
| `info` | Server version, whether the Private API is enabled and its helper connected, the detected iMessage identity |
| `sendText`, `sendAttachment` | Send to a chat, with a client-supplied temporary identifier |
| `react` | Add or remove a tapback |
| `setTyping`, `markRead` | Presence |
| `listChats`, `listMessages`, `getMessage` | Reads |
| `downloadAttachment` | Fetch an attachment's bytes and type |
| `messagesSince` | Messages after a point in time, oldest first, for the catch-up scan |
| `subscribe` | The live event feed |
| `raw` | Forward an arbitrary request, for the owner's pass-through only |

Rules for the module:

- It converts BlueBubbles' objects into Homeline's own types on the way out, and Homeline's addresses and chat references into BlueBubbles' identifiers on the way in.
- Version differences are handled here and nowhere else.
- It reports errors as retryable or not. A timeout is reported as *ambiguous*: the request may have been acted on.
- A fake implementation with the same interface exists for tests and local development.

### Callers and limits

A **caller** is anything that acts through Homeline. There are three kinds:

- a **service key**, created by the owner in the web app;
- an **OAuth connection**, created when the owner approves an MCP client on the consent screen;
- the **owner**, signed in to the web app.

Keys and connections are the same thing inside Homeline and carry the same four limits. A new one has none of them granted, so it can do nothing.

**1. What it may do.** Five permissions, each off by default.

| Permission | Allows |
|---|---|
| `send` | Send text and attachments |
| `react` | Add and remove tapbacks |
| `presence` | Show a typing indicator, mark a chat read |
| `read` | List its chats, read their messages, download attachments |
| `events` | Receive inbound events for its chats |

**2. Whom it may talk to.** One list of people, by phone number or email address, plus group chats by chat ID. The same list governs sending, reading and events.

- A service key may be set to "anyone" as an explicit choice, with a warning in the UI.
- **An OAuth connection can never be set to "anyone".** An agent that can read messages can be told what to do by a message. With a fixed list, the worst an injected instruction can do is text someone already on it.
- **A key set to "anyone" may hold the sending permissions (`send`, `react`, `presence`) or the reading permissions (`read`, `events`), but not both.** The danger above comes from reading and sending together, whichever credential or protocol the agent uses, and a service key works on the MCP endpoint too. A script that only sends cannot be steered by a message, so "anyone" stays available to it.
- Addresses are normalised before matching: phone numbers to E.164, email addresses to lower case. A chat is matched by the people in it, not by the service prefix in its identifier, so naming the same direct chat another way does not get around the list.
- A group is its own entry. Being allowed to message a person does not allow a group that person is in.
- The first version sends over iMessage only. It does not fall back to SMS.

**3. How much.** A per-minute rate, a daily cap and a maximum message length, set per caller.

- The daily cap counts messages and tapbacks accepted in a calendar day in the server's time zone.
- The per-minute rate counts everything that reaches a person's phone: messages, tapbacks, typing and mark-as-read calls.
- Refused requests and idempotent replays do not count.
- Reads and event reads are not counted against these. A separate, generous per-caller request limit protects the service itself; its size is the **builder's choice**.

**4. How long.** An optional expiry date. The owner can revoke a caller at any time. Revocation takes effect on the caller's next request and on any of its messages still in the queue.

A caller may also have an optional **text prefix**, off by default, which Homeline puts in front of every message it sends. It lets a person tell senders apart when several callers write into the same chat.

**Whole-thread reading.** A caller with `read` sees the whole thread of each chat on its list, including messages sent by other callers. Each message that was sent through Homeline is labelled with the caller that sent it. The chat is the boundary, not the caller. This was chosen over showing a caller only its own messages, because tapbacks and replies point at messages other callers sent, and an agent needs that context to understand a reply.

**Refusals are explicit and recorded.** A blocked recipient or a missing permission returns 403 with the reason. A cap returns 429 with a `Retry-After` header. Both are written to the audit log.

**The owner** acts through the same core functions as a caller with every permission and no recipient list, and is audited the same way.

### Sending

`POST /api/v1/messages` does the following, in order:

1. Authenticate the caller.
2. Look up the idempotency key if one was sent. If this caller has used it before with the same body, return the original message and stop: the replay is not checked or counted again, and it is noted in the audit log.
3. Check the permission, the recipient list, the caps and the length.
4. Write the audit entry, including the text.
5. Put the message in the durable queue.
6. Try to send it immediately, waiting a few seconds for BlueBubbles.
7. Answer `sent` if BlueBubbles accepted it in that time, and `queued` otherwise.

**A send is accepted and retried, with an expiry.** This was chosen over failing fast, because many callers are simple scripts that will not retry on their own. A queued message is retried with backoff until it expires. The default expiry is one hour. A caller can set a different one per message, up to a configured maximum of 24 hours. The expiry stops a backlog of stale messages arriving after a long outage.

Message status:

| Status | Meaning |
|---|---|
| `queued` | Accepted by Homeline, not yet accepted by BlueBubbles |
| `sent` | Accepted by BlueBubbles |
| `delivered` | BlueBubbles reported delivery to the recipient's device |
| `failed` | Will not be sent; carries a reason, such as a rejection by BlueBubbles or `expired` |

Behaviour the builder must keep:

- **Limits are checked again before every attempt.** If the caller has been revoked or has expired, or the recipient is no longer on its list, a queued message fails with that reason and is not sent. Caps are counted once, when the message is accepted.
- **"BlueBubbles is down" includes "the Private API helper is not connected".** The message stays queued and is retried.
- **Messages to one chat go out in the order they were accepted.** Only one send per chat is in flight at a time. Different chats do not wait for each other.
- **A retry must not send twice.** Each message keeps one temporary identifier for all its attempts. After an ambiguous outcome, Homeline looks for the message in BlueBubbles before it sends again: the feed echoes the temporary identifier, and the chat can be searched for the caller's text since the first attempt.
- **Delivery comes from the feed.** BlueBubbles emits an update when a message is delivered, and Homeline moves the message to `delivered`.
- **Errors BlueBubbles reports as final are final.** They fail the message at once and are not retried.
- **The queue survives a restart.** A message that was mid-send when the process stopped is treated as an ambiguous outcome.

An `Idempotency-Key` header makes a caller's own retries safe. The same key with the same body returns the original message. The same key with a different body returns 409. Keys are remembered per caller for 24 hours.

Attachments are sent as a multipart upload to the same route. They are size-capped by configuration, held on disk until the message is sent or fails, and then deleted.

The backoff schedule, the immediate-wait time and the default attachment cap are the **builder's choice**.

### Inbound

Homeline connects to BlueBubbles' Socket.IO feed as a client. It does not register a webhook. This was chosen because it changes nothing in BlueBubbles' configuration, it is unaffected by the restriction on local webhooks, and it lets Homeline run beside an existing webhook consumer while that consumer is being replaced. The feed and the webhooks carry the same events: BlueBubbles emits each event to both from one function.

**Each event is a doorbell.** Homeline does not trust the event's payload. It reads the message again from BlueBubbles by its identifier and uses that. An event for a message that is not in the Messages database is dropped.

**A catch-up scan covers missed events.** On a timer and after every reconnect, Homeline asks BlueBubbles for messages since its stored cursor, with an overlap, and runs them through the same handling. On first start the cursor begins at the present, so old messages are not replayed. There is a limit to how far back a scan reaches after a long outage.

**Every message is handled once.** BlueBubbles can emit the same new message twice. Handling is keyed on the message identifier with a uniqueness constraint, so the feed and the scan cannot both record it.

What happens to a message that arrives:

| The message is | Homeline does |
|---|---|
| One Homeline sent | Updates that message's status. No event. |
| From the account's owner but not sent through Homeline (typed on the Mac, or sent by another tool) | Nothing is recorded. It appears in threads, labelled as sent outside Homeline. |
| From someone else | Writes an event to the log. |
| A tapback from someone else | Writes an event that names the target message and, if Homeline sent the target, the caller that sent it. |

**The event log.** Each event gets a sequence number. The log holds identifiers and times, not text. When a caller reads an event, Homeline fetches the text from BlueBubbles at that moment. If BlueBubbles cannot be reached, the read fails with 503 and the caller's cursor does not move.

Events in the first version: a new message, a tapback added or removed, and a change of delivery or read status for the caller's own sends. Typing indicators are not events.

**Reading events.** `GET /api/v1/events?after=<sequence>&wait=<seconds>` returns the events after that sequence number that the caller may see. With `wait`, the request stays open for up to that long until an event arrives. This is the only way to receive inbound in the first version. It was chosen over outbound webhooks because the subscriber needs no reachable address, and webhooks bring a retry queue, signing and the need to stop a caller pointing Homeline at internal addresses. Webhooks can be added later over the same log.

**Delivery is at least once.** Homeline stores, for each caller, the highest `after` that caller has sent. Sending `after=N` is the caller's acknowledgement that it has handled everything up to N. A call without `after` returns events from the stored position. A response that was lost is therefore delivered again, and nothing is skipped. Every event carries its sequence number so a caller can discard repeats, and every response carries the value to send as `after` next time.

**Who receives what.** Every caller with `events` whose list includes the chat receives every inbound message in it. Homeline does not enforce a single responder per chat. Two things help prevent two services answering the same message: the event names the caller that sent the message it points at, and the web app warns when two callers hold `events` on the same chat.

**Messages nobody is subscribed to** stay in the log for the retention period, 30 days by default, and are visible to the owner in the web app. A caller granted `events` later starts from the present, or from an older sequence number within retention if it asks for one.

### REST API

All routes are under `/api/v1`. Credentials go in `Authorization: Bearer <key>`.

| Route | Needs | Does |
|---|---|---|
| `POST /messages` | `send` | Send text or an attachment |
| `GET /messages/{id}` | `send` or `read` | A message and its status |
| `POST /messages/{id}/reactions` | `react` | Add a tapback |
| `DELETE /messages/{id}/reactions/{type}` | `react` | Remove a tapback |
| `GET /chats` | `read` | The chats on the caller's list |
| `GET /chats/{id}/messages` | `read` | The thread, newest first, paged |
| `GET /attachments/{id}` | `read` | An attachment's bytes |
| `POST /chats/{id}/typing` | `presence` | Start or stop the typing indicator |
| `POST /chats/{id}/read` | `presence` | Mark the chat read |
| `GET /events` | `events` | Inbound events, with long-poll |
| `GET /me` | none | What this caller may do, whom it may talk to, and its usage today |

The smallest useful call:

```
curl -fsS https://homeline.example.com/api/v1/messages \
  -H "Authorization: Bearer $HOMELINE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"to":"+15555550100","text":"The backup finished."}'
```

Conventions:

- `to` is an address for a direct chat, or a chat ID for a group. Callers never build a BlueBubbles identifier.
- Message, chat and attachment IDs are opaque strings issued by Homeline. A queued message has an ID before BlueBubbles knows about it. Their encoding is the **builder's choice**.
- Errors are JSON: `{"error": {"code": "...", "message": "..."}}`.
- `GET /api/health` is unauthenticated and returns only whether the process is up.
- Tapback types are `love`, `like`, `dislike`, `laugh`, `emphasize` and `question`.

### MCP

The MCP endpoint is at `/api/mcp`. It accepts two credentials:

- **A service key** as a bearer header, for agents and command-line clients that can be configured with a header.
- **An OAuth access token**, for clients that connect through a browser sign-in, such as a hosted assistant's connector.

Both resolve to a caller with limits, and both get the same tools.

| Tool | Needs | Does |
|---|---|---|
| `whoami` | none | What this connection may do, whom it may message, usage today |
| `send_message` | `send` | Send a text |
| `list_chats` | `read` | The chats on the list |
| `read_messages` | `read` | A thread |
| `react` | `react` | Add or remove a tapback |
| `check_inbox` | `events` | Events since the cursor, with an optional wait. Takes an optional `after` and returns the value to pass next time, as the REST route does |

Attachments, typing and mark-as-read are not offered over MCP in the first version. The raw pass-through is never offered over MCP.

**OAuth and limits.** The five permissions are OAuth scopes. When a client asks to connect, the owner sees Homeline's own consent screen and chooses the permissions, the recipient list and the caps for that connection.

```
Claude wants to connect to Homeline

  May        [x] send   [ ] react   [ ] read   [ ] events
  Talk to    +15555550100
  Limits     20 a day · 5 a minute

  [ Deny ]   [ Allow ]
```

- `read` and `events` are unticked by default.
- The recipient list cannot be "anyone".
- The scopes are in the token. The permissions, the recipient list and the caps are also in Homeline's own record for that client, and Homeline checks that record on every call.
- **The record is authoritative.** A call is allowed only if its permission is in both the token and the record. The owner can remove a permission or revoke the connection in the web app, and that takes effect at once, even though an access token that has already been issued stays valid for its lifetime. Adding a permission the token does not carry requires the client to connect again.
- A client that has registered but has no approved record can do nothing.

**Reducing the risk of injected instructions.** Message text is returned in a field marked as untrusted content from a third party, never mixed into tool descriptions or instructions. Tools that send are annotated as not read-only, so clients ask the user before calling them.

**Not yet proven.** better-auth's MCP and OAuth provider support is documented to provide custom scopes, a consent page that can grant a subset of them, and a request handler that fits a Nitro route. It has not been run for this design. Two things are unknown: whether it works on SQLite, and which client registration method the target MCP clients use (dynamic registration or client metadata documents; better-auth supports both and enables neither by default). **The first task on this part of the build is to prove OAuth MCP end to end against a local instance.** If it does not fit, MCP by service key is unaffected and only browser-based connectors wait. The approach has since been built; what was decided and what is still unproven are under "Amendments from the OAuth step".

### Web app

The web app is for the owner. It is plain and functional; its layout is the **builder's choice**. Screens:

| Screen | Purpose |
|---|---|
| Sign in, TOTP setup | The only way in |
| Keys and connections | List, create, edit limits, revoke. A new key is shown once |
| Audit | Every recorded action, filterable by caller |
| Messages | Chat list, a thread with each message labelled by sender, a send box, tapbacks |
| Status | BlueBubbles version, Private API state, feed connected or not, queue depth, last event, last backup |
| Raw | A console for the pass-through |

```
Keys and connections                                        [ New key ]

  Name            May            Talk to        Today     Last used
  pool-alerts     send           +1555…0100     3 / 30    2 min ago
  house-agent     send read      +1555…0100     11 / 50   just now     ! shares events
                  react events
  Claude (OAuth)  send           +1555…0100     0 / 20    yesterday
```

The Messages screen uses the same core functions as every other caller. It is deliberately simple: Homeline is not trying to be a full Messages client.

### Owner pass-through

The owner can send any request to BlueBubbles' own API through Homeline, which adds the password on the server side. This keeps every BlueBubbles capability reachable without widening what a key can do.

- It requires the owner's signed-in session. A service key or an OAuth token is refused.
- It is not offered over MCP.
- Each call is recorded in the audit log with its method, path and status.

### Authentication and the public edge

Homeline is built to be reachable from the internet with no other login in front of it. Its own authentication is the only gate.

- **Keys** are accepted only from the `Authorization` header. A request that carries a credential in the query string is rejected. Keys are stored hashed and shown once.
- **Sign-up is closed.** The single owner account is created by a command run in a terminal, which prints a one-time password and refuses to run when its output is not a terminal.
- **The owner must enrol TOTP** before the web app will do anything else.
- **Failed credentials are counted per client address** and locked out after repeated failures. A request with no credential is a plain 401 and is not counted. A lockout refusal does not extend the lockout.
- **The client address comes from a configured list of trusted proxies.** With none configured, forwarded headers are ignored.
- **Cookie-authenticated writes must come from Homeline's own origin.**
- **Request bodies are size-capped from the headers** before anything reads them.
- **Unknown API paths are refused before any credential lookup**, so no path offers an uncounted guess.
- **By default Homeline listens on the loopback interface only.** Exposing it is a deliberate configuration change.
- **BlueBubbles stays private.** Documentation tells people to keep its port off the network and never to publish it.

Everything, including key management and the pass-through, is reachable wherever Homeline is reachable, behind the password and TOTP. Restricting owner functions to listed networks was considered and not chosen: the OAuth sign-in and consent pages have to be public for browser-based connectors, and revoking a key from anywhere matters most when something has gone wrong.

### Audit log

Every authenticated action is recorded: who (key, connection or owner), what, to whom, when, the result and the client address.

- It covers sends, tapbacks, presence calls, reads, event reads, refusals with their reason, sign-ins, consents, pass-through calls, and every creation, change and revocation of a caller.
- **It keeps the text of what callers asked to send.** A refused or expired message never reaches BlueBubbles, so the log is the only place its text can exist, and that is the case where the owner most needs to see it.
- **It does not keep inbound text or the content of reads.** A read is recorded as "caller X read chat Y".
- It is append-only. Nothing edits or deletes an entry. Entries leave only by retention, 90 days by default.
- The label on a sent message ("sent by caller X") is kept for as long as its audit entry.

### Data and backup

- The database holds callers and their limits, hashed keys, the owner's account and sessions, OAuth clients and grants, the send queue, the event log (identifiers only), the audit log, and idempotency keys.
- The BlueBubbles password is never written to the database. It comes from configuration.
- Homeline writes a consistent copy of its database to a configured folder on a schedule and keeps the last few. Moving that folder off the machine is the deployment's job.
- Retention is enforced by a periodic job: 30 days for events, 90 for audit entries, both configurable.

### Configuration

Everything deployment-specific comes from configuration, with a default that is safe on a single machine. Setting names are the **builder's choice**.

| Setting | Default |
|---|---|
| Listen address and port | Loopback; a port that does not collide with BlueBubbles |
| Public base URL | None; required for OAuth and secure cookies |
| BlueBubbles address | `http://127.0.0.1:1234` |
| BlueBubbles password | None; required |
| Data directory | A folder beside the application |
| Trusted proxies | None |
| Backup folder and how many to keep | Inside the data directory; a week of daily copies |
| Retention for events and audit | 30 and 90 days |
| Default message expiry | One hour |
| Attachment size cap | Builder's choice |
| Test recipient | None; real-send tests are skipped without it |

Secrets are read from the environment or from an environment file the process supervisor loads. They are never logged.

### Known risks

- **The Private API helper port is unauthenticated.** Any process on the Mac can interfere with BlueBubbles. Homeline's doorbell handling means a forged event for a message that does not exist is dropped, but Homeline cannot protect BlueBubbles itself.
- **The BlueBubbles password is the root credential.** Anything that can read Homeline's configuration can bypass Homeline.
- **System Integrity Protection is disabled** on a Mac that uses the Private API. That is BlueBubbles' requirement and it weakens the whole machine.
- **An agent with `read` and `send` can be steered by a message.** The fixed recipient list and the caps bound the damage. They do not remove it.
- **The owner's login is on the internet.** Password, TOTP and lockout are the defence.
- **BlueBubbles is not Homeline's to keep running.** If it stops, messages queue until they expire and inbound waits for the catch-up scan.

### Testing

- Core logic is tested against the fake BlueBubbles module: limits, recipient matching, the queue and its retries, duplicate prevention, inbound handling and deduplication, the event log and cursors, and the audit log.
- The real BlueBubbles module is tested against responses recorded from a 1.9.12 server.
- A small set of tests sends through a real server. They run only when a test recipient is configured, send only to it, and prefix their messages so a person can tell them from real ones.
- The gate in front of the API (paths, credentials, lockout, origins, body sizes) is tested with plain requests, without the framework.
- The web app's main flows (sign in, create a key, revoke a key, approve a connection) are tested in a browser.
- A change is not done until it has been run, not only type-checked.

### Build order

Each step is usable on its own.

1. **Core and sending.** The BlueBubbles module and its fake, callers and limits, the send queue, the audit log, `POST /messages`, `GET /messages/{id}`, `GET /me`, the owner bootstrap command. Keys can be created from the command line at this stage.
2. **Inbound.** The feed, the doorbell handling, the catch-up scan, the event log, `GET /events`, delivery status.
3. **Reads, tapbacks and presence.** The remaining REST routes.
4. **The web app.** Sign-in with TOTP, keys, audit, status, messages, the pass-through.
5. **MCP by service key.**
6. **OAuth MCP.** The proof first, then the consent screen and connections.
7. **Backup and retention jobs.**

### Left to the builder

- The SQLite driver, the ORM and the schema.
- Whether keys use better-auth's API-key plugin or Homeline's own table. Limits and recipient lists are Homeline's own in either case.
- The encoding of message, chat and attachment IDs.
- The backoff schedule, the immediate-wait time, the catch-up interval and overlap, and how far back a scan may reach.
- Lockout thresholds and default caps for a new key.
- Setting names and the layout of the data directory.
- The web app's layout and component library.
- OAuth scope names.
- How the process is supervised on the Mac. An example launch agent may be added to the documentation later; an installer is not part of this version.

## Amendments from the first build

Added 2026-11-30, after the first build step (core and sending) and its reviews. Each item changes or sharpens something above. They were decided during the build and await the maintainer's confirmation.

**Sending**

- **A send that has already failed answers 502.** `POST /api/v1/messages` answers 201 for a message that is `sent` or `queued`. If the first attempt ended in `failed`, it answers 502 with `{"error":{"code":"send_failed",…},"message":{…}}`, so a script that tests the exit code of `curl -f` sees the failure. A repeated request for a failed message also answers 502.
- **An unusable `Idempotency-Key` is refused.** A key that is present but empty, or longer than 255 characters, answers 400 `invalid_idempotency_key`. It is not ignored, because a caller that sent one believes its retries are safe.
- **Looking before every re-send.** Any message that has been handed to BlueBubbles once is looked up before it is sent again, whatever the first outcome was. The lookup ignores messages that Messages itself marked as failed, and ignores messages Homeline has already matched to another send.
- **A rejection of a re-send is not trusted.** BlueBubbles can refuse a second send while it is still working on the first. A refusal on a re-send is therefore treated as "unknown" and looked up. Only a refusal of a message's first send fails it at once.
- **No re-send within 75 seconds of an unknown outcome.** When a send's outcome is unknown and the lookup does not find it, the next attempt waits at least 75 seconds.
- **Limits are checked again at the last moment.** The caller is re-checked immediately before every send, including after the lookup.
- **Reading a message needs a permission.** `GET /api/v1/messages/{id}` requires `send` or `read`, as the routes table says.

**Running it**

- **Two launchers.** `bin/homeline.mjs` starts the built server and `bin/homeline-key.mjs` runs the built key command. Both use the same data directory: `data` beside the application unless `HOMELINE_DATA_DIR` says otherwise. The key command is part of the build, because until the web app exists it is the only way to create a key.
- **Loopback however it is started.** The default listen address is applied by the server itself, so starting the built server directly also listens on loopback only.
- **The migrations folder is located explicitly**, from `HOMELINE_MIGRATIONS_DIR` (set by the launchers) or from the server's own directory.
- **A failed startup exits.** If the server cannot start (for example it cannot open or migrate its database), it logs one line and exits, so its supervisor restarts it. It does not stay up refusing every request.
- **The database file is readable by its owner only.**

**The public edge**

- **One reading of the path.** The gate refuses any API request whose path it and the router would read differently, or that contains `%`, `\`, an empty or dot segment, or a trailing slash. It does not normalise.
- **The failed-credential counter is bounded.** It tracks at most 50 000 sources, treats a whole IPv6 /64 as one source, and also refuses valid keys from a locked-out source.
- **Request bodies are capped at 256 KiB** in this step. The text of a refused send is kept in the audit log up to 4 000 characters.
- **Not yet safe to expose.** Reads have no rate limit until the step that adds the remaining routes. Homeline should not be reachable from the internet before then. (Closed by the reads step; see "Amendments from the reads step".)

**The audit log**

- **A message's failure is recorded.** When a queued message fails, expires, or is stopped because its caller was revoked, the log gets an entry saying so.
- **Caller changes record what was granted**: permissions, whether "anyone" is set, how many recipients, the caps and the expiry. Never the key.

**Known gaps carried to the next step**

- A message whose outcome is unknown, while BlueBubbles cannot be asked, stays in that state past its expiry until BlueBubbles answers.
- A server error (5xx) from BlueBubbles is retried after 5 seconds and one lookup. If BlueBubbles can answer 5xx while a send is still under way, a duplicate is possible. This has not been checked against BlueBubbles' source.
- A successful answer from BlueBubbles is not checked for an error code inside it.
- Matching a sent message by its text is a stopgap. The inbound step replaces it with the feed's echo of the temporary identifier.

## Amendments from the inbound step

Added 2026-12-01, after step A (inbound and send fixes) and its reviews. They were decided during the build and await the maintainer's confirmation.

**Sending**

- **A sent message that Messages then fails is sent again.** If BlueBubbles reports an error for a message Homeline already answered `sent`, the message goes back to `queued` and is sent again with the usual backoff until it expires. A caller polling `GET /api/v1/messages/{id}` can therefore see `sent` followed by `queued`. Once a message is `delivered`, or once it has expired, a later error fails it for good.
- **A server error from BlueBubbles is an unknown outcome.** A 5xx answer to a send is looked up before anything is sent again, like a timeout.
- **A successful answer is checked for an error inside it.** A 2xx answer that carries a non-zero error code counts as not sent, and is retried.
- **The feed confirms a send by its temporary identifier.** When the feed reports a message carrying the identifier Homeline sent with, the send is recorded as `sent` even if the HTTP answer never arrived. The lookup by text remains as the fallback.

**Inbound**

- **The feed is a doorbell.** A feed event carries only an identifier. Homeline reads the message from BlueBubbles by that identifier and never trusts the event's own content.
- **The catch-up scan runs every 2 minutes** and re-reads the last 5 minutes before its position, so a message the feed missed is recorded late and once. Its position moves only on messages from other people, unless one run cannot read everything in its window; then it moves on from where the run stopped. It reaches back at most 24 hours, so a message that arrives while Homeline is stopped for longer than that is not recorded.
- **Delivery and read status are refreshed** for the 50 most recently sent messages of the last 24 hours on each scan, newest first.
- **A new key with `events` starts at the end of the log.** It can read earlier events in its chats by passing a lower `after`, as far back as the log holds them.
- **Order events by `at`.** `seq` is the order Homeline recorded events in, which is not always the order they happened in.
- **One long-poll holds for at most 25 seconds** and returns at most 50 events.

**Known gaps carried to the next step**

- A message whose outcome is unknown, while BlueBubbles cannot be asked, still stays in that state past its expiry until BlueBubbles answers.
- The scan follows creation dates. A message that lands late, dated more than 5 minutes before a newer message from someone else that was already scanned, is missed by the scan (the live feed still reports it). Following the order of arrival instead would close this. (The reads step widened this to one hour.)
- Events are not pruned yet, and reads of the event log are not rate-limited. (Closed by the reads step.)
- Nothing limits how many long-polls one key holds open. (Closed by the reads step.)

## Amendments from the reads step

Added 2026-12-01, after step B (reads and limits) and its reviews. They were decided during the build and await the maintainer's confirmation.

**Routes**

- **Six routes.** `GET /chats` answers `{"chats":[{"id":…}],"anyone":false}`. `GET /chats/{id}/messages?limit=&before=` answers `{"messages":[…],"next_before":<milliseconds or null>}`. `POST /chats/{id}/typing` takes `{"on":true}`. `POST /chats/{id}/read` takes no body or `{}`. `POST /messages/{id}/reactions` takes `{"type":"like"}`. `DELETE /messages/{id}/reactions/{type}` takes no body. The last four answer `{"ok":true}`. A body with an unknown field or a wrong type answers 400 `invalid`.
- **A chat id is written as it is in the path** (`+15555550100`, `name@example.com`, `chat:abc123`). The gate refuses any path containing `%`, so a chat id is never percent-encoded.
- **The gate knows the six routes by method and exact shape.** Any other method or shape stays an unknown route.
- **`GET /chats` returns the caller's own list.** It does not list the chats BlueBubbles holds.
- **In a thread, text is marked untrusted unless the reading key itself sent that message.** A message another key sent, and everything a person wrote, carries `"untrusted": true`. The field is left out when it would be false. `sent_by` names the key that sent a message through Homeline.
- **A reaction to a message in a chat the caller may not use answers 404**, the same as a message that does not exist, so the answer never confirms that the message is there.

**Limits**

- **Every key is limited to 120 requests a minute**, counted at the gate for any request with a valid key. Only the first refusal in a window is written to the audit log, so a caller that keeps going cannot grow it. The answer is 429 `too_many_requests` with `Retry-After`.
- **A key may hold 2 long-polls open.** A third answers 429 `too_many_waits`.
- **Tapbacks, typing and mark-as-read are not queued.** When BlueBubbles cannot be reached the answer is 503 with `Retry-After` and the caller retries. Such a call still counts against the caller's per-minute rate, because its outcome is unknown. A tapback of unknown outcome does not count against the daily cap, so retries during an outage cannot use up the cap that messages share. A 503 from looking up the target message, before any tapback is tried, does not count. A tapback BlueBubbles refused answers 502 `backend_refused` and does not count.
- **Length limits on what a caller can make Homeline store.** An address longer than 254 characters is not an address. A message id longer than 200 characters answers 404 like any unknown id, and the audit entry does not record it.

**Retention and recovery**

- **Retention runs hourly.** Events are kept 30 days and audit entries 90. Sent messages are deleted along with the audit entries that cover them.
- **The catch-up scan re-reads the last hour** before its position, where the inbound step re-read five minutes.
- **An update to a message from someone else never creates an event; only a new message does.**
- **A message of unknown outcome is reported `queued` until BlueBubbles can be asked**, even past its expiry, and is never sent after its expiry. This is the intended behaviour and no longer a known gap.

## Amendments from the web app step

Added 2026-12-01, after step C (the web app) and its reviews. They were decided during the build and await the maintainer's confirmation.

**The library**

- **better-auth 1.7 with its two-factor plugin runs the owner's sign-in.** Its five tables (`user`, `session`, `account`, `verification`, `two_factor`) are defined in `core/db/auth-schema.ts` and created by Homeline's own migrations in the same SQLite database as everything else. There is no second database. The better-auth instance is created only when the web app is on, and its adapter is drizzle over Homeline's connection.
- **The web app is off unless `HOMELINE_BASE_URL` and `HOMELINE_AUTH_SECRET` are both set.** The secret must be at least 32 characters. It signs the session cookies and encrypts the owner's TOTP secret and backup codes, so after it is changed the password is still accepted but every code fails, and only `owner reset` followed by `owner create` lets the owner in again. When either is missing, the listed `/api/auth` and `/api/owner` routes answer 503 `web_app_disabled`, the pages show a notice that says which settings to set, and `/api/v1` is unaffected. Startup warns when the base URL is plain `http:` to a host that is not loopback.

**What the gate admits**

- **Seven sign-in routes.** The gate admits `POST /api/auth/sign-in/email`, `POST /api/auth/sign-out`, `GET /api/auth/get-session`, `POST /api/auth/two-factor/enable`, `POST /api/auth/two-factor/verify-totp`, `POST /api/auth/two-factor/verify-backup-code` and `POST /api/auth/change-password`. Every other route of the library, and every other method on these paths, answers 404 before anything is built or looked up. In particular there is no sign-up route.
- **Eight owner routes**, under `/api/owner`: `GET /me`, `GET /callers`, `POST /callers`, `PATCH /callers/{id}`, `POST /callers/{id}/revoke`, `GET /audit`, `GET /status` and `POST /passthrough`. They call the same core functions as the key command and the API for keys. A route that is not on the list answers 404 JSON, never the page shell.
- **The order of the gate's rules for an owner request.** After the rules every `/api` path shares (one reading of the path, no credential in the URL, body framing and size), the gate applies these in turn: the route must be listed (404); the web app must be on (503); a request carrying an `Authorization` header is refused (403 `owner_session_required`), because a key never reaches the owner's routes; an address locked out by failed credentials is refused (429); a request with no session cookie is a plain 401 and is not counted; the session is looked up, and a cookie that does not resolve is answered exactly like no cookie (401, not counted, no `Set-Cookie`), because a sibling subdomain can set a cookie with that name for the parent domain; a write must come from Homeline's own origin (403 `bad_origin`); the owner must have TOTP enabled (403 `totp_required`); and a POST or PATCH that announces a body must announce JSON (415). A session cookie on `/api/v1` is ignored. The session lookup does not extend the session.
- **The TOTP rule.** A signed-in owner who has not enrolled can reach the sign-in routes and `GET /api/owner/me`, and nothing else. The pages use `me` to send the owner to the setup page.
- **Enrolment ends every other session.** Before enrolment the password alone makes a session. When the code that turns TOTP on is accepted, every other session of the owner is deleted, so a session made with the password alone in another browser does not become a full owner session.
- **The cookies on `https:`.** With an `https:` base URL every cookie the library sets (the session token, the two-factor challenge, and the expiring `session_data` and `dont_remember`) is named `__Host-homeline.<name>` and carries `Secure` and `Path=/` and no `Domain`, so a sibling subdomain cannot set one. On `http:` the names stay `better-auth.<name>`. The gate reads the session cookie's name from the library, so it works with either.
- **The origin rule.** A write to an owner route must carry an `Origin` equal to the origin of `HOMELINE_BASE_URL`, or, with no `Origin`, a `Sec-Fetch-Site` of `same-origin` or `none`. The sign-in routes are checked by the library with its own origin and CSRF checks, which Homeline keeps on in every environment. The environment variable `BETTER_AUTH_TRUSTED_ORIGINS`, which the library reads to trust more origins, must not be set. better-auth is given the client address the gate derived from the trusted-proxy list and never a client's own `X-Forwarded-For`.
- **"Trust this device" is refused.** The code is asked for at every sign-in. A request to a verification route that asks to trust the device answers 400 `TRUST_DEVICE_NOT_ALLOWED`, and is audited when it carried a sign-in challenge or a session. A trust-device cookie is dropped before sign-in, so a password alone never signs in.

**Limits**

- **Five a minute per client address** on `POST /api/auth/sign-in/email`, `POST /api/auth/two-factor/verify-totp`, `POST /api/auth/two-factor/verify-backup-code` and `POST /api/auth/change-password`, kept in memory: a restart clears them, and a second instance would not share them. `POST /api/auth/two-factor/enable` keeps the library's own tighter limit for two-factor routes, 3 in 10 seconds. `sign-out` and `get-session` are limited to 120 a minute.
- **An unresolvable session cookie is not a failed credential.** It is answered like no cookie: a plain 401, not counted, and the cookie is not expired. Only a wrong key counts towards the lockout.

**The owner command**

- `create <email>` creates the owner, prints the email and a generated password once, and writes an audit entry. It refuses when an owner already exists, when the web app is not configured, and when it has no terminal. The password is not forced to be changed; the owner can change it on the account page, and sets up TOTP at the first sign-in.
- `reset` asks for the owner's email, then deletes the owner, its sessions, its authenticator and its password, so that `create` can run again. Keys, messages and the audit log are untouched. It also refuses without a terminal.
- `show` says whether an owner exists, its email, and whether TOTP is enrolled.

**The pass-through**

- **One fixed route**, `POST /api/owner/passthrough`, takes a JSON object with `method` (`GET`, `POST`, `PUT` or `DELETE`), `path`, and optionally `query` (an object of text values) and `body`. It takes the owner's session; a key is refused by the rule above, and nothing about it is offered over MCP.
- **Only paths under `/api/v1/`.** The path may not contain `..`, `//`, a backslash, `?`, `#`, `@`, whitespace, a control character, or an escape for a dot, a slash or a backslash, and the request is checked again at the one place it leaves. A `password` in the query is refused; Homeline adds the backend's own.
- **The answer is read with a size limit and scrubbed.** The body is read up to a fixed number of bytes and cut at 262 144 characters, and the backend's password, written plainly, URL-encoded or JSON-escaped, is replaced before the answer is returned. A redirect is not followed. The route answers `{"status":…,"body":…}`.
- **The audit entry records the method, the path and the status**, never the query, the request body or the answer. A refused request records no path.

**The pages**

- **A client-only app.** The pages are rendered in the browser (`ssr: false`), so no cookie is forwarded anywhere. They fetch when opened or when the owner presses a button, and never poll. The route middleware only moves the owner to the sign-in or setup page; the gate is the boundary. Nothing is kept in `localStorage`; secrets (the key just created, the authenticator's secret, the backup codes) live in the component that shows them and are cleared when it goes.
- **Response headers.** Every response carries `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` and a Content-Security-Policy (`default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'; object-src 'none'`), the API's included, because a route rule cannot leave `/api` out of the page paths and an unknown path is answered with the page shell.
- **Strict-Transport-Security.** When the base URL is `https:`, every response also carries `Strict-Transport-Security: max-age=15552000` (six months, this host name only), because a reverse proxy in front may not add it. No `X-Powered-By` header is sent. (Added 2026-12-01, when the first public deployment showed neither was handled by the proxy.)
- **Plain HTML and one stylesheet**, with a light and a dark colour scheme, no external request and no UI library. The one added dependency is `uqr`, which draws the QR code as SVG.

**The audit log**

- **Sign-in routes.** Every password sign-in is recorded, ok or refused, with the attempted email for a failure (up to 200 characters); it is the one entry written for a request that carries no credential, and it is limited to 5 a minute per address. The other routes write an entry only when there is someone to attribute it to: sign-out, `two-factor/enable` and `change-password` only when the request carried a session that resolved; the code routes only when it carried an open sign-in challenge (the cookie the password step sets) or a session. `two-factor/enable` records `owner.totp_start`; the code that turns TOTP on records `owner.totp_enrol`; a code at sign-in records `owner.totp` with `detail.method` `totp` or `backup_code`. Refusals carry the library's reason. No entry holds a code, a password or a cookie value. Requests the library refuses with 429 are not recorded.
- **Owner routes.** A change to a key (create, update, revoke) has one entry, written by the core with the owner as its actor, the client address, and what the key may do after the change (for an update, also the names of the changed fields); the terminal key command's changes are recorded the same way with the system as the actor. A change the core refuses is recorded as refused by the route. Reading the key list or the status writes nothing; reading the audit log writes `owner.audit_read` for the first page only, not for paging. Each pass-through call is recorded. A change to a revoked key is refused 409 `revoked`.
- **The owner command.** Its `create` and `reset` are recorded as system entries. Refusals the gate makes (no session, a bad origin, TOTP not enrolled) are not recorded.
- **The client address is recorded from the gate's value.** On the development server it is empty, because that server passes requests to the app over a channel with no peer address.

**Not built in this step**

- The Messages screen.
- A console for the pass-through.
- Roles.
- Password reset by email.
- A forced password change.

## Amendments from the MCP step

Added 2026-12-01, after the MCP endpoint for service keys was built. They were decided during the build and await the maintainer's confirmation.

**What is built**

- **MCP with a service key is built; OAuth is not.** Proving OAuth needs a public HTTPS address, because a hosted assistant's connector cannot reach a LAN address, and creating the public route is the owner's decision. The MCP endpoint is useful without it, so it ships first.
- **The SDK is `@modelcontextprotocol/server` 2.4.0**, with `zod` 4.6.7, both pinned exactly. The matching client package is a dev dependency, used only by the tests. `core/` may not import the SDK; the lint rule bans it.

**Transport**

- **Streamable HTTP, stateless, with plain JSON answers.** One server and one transport are built for each request and closed after it. There are no sessions and no server-initiated stream. `GET` and `DELETE` on `/api/mcp` answer 405 with `Allow: POST`, and the transport is never handed them.
- **One JSON-RPC message per HTTP request.** A batch is refused with 400 and code -32600, so the request limit counts calls. A body that is not JSON is refused with 400 and -32700.
- **The gate treats `/api/mcp` exactly like `/api/v1`:** no credential in the URL, body cap, lockout, bearer key, request limit, JSON content type, in that order. A session cookie is not accepted. Methods other than `POST`, `GET` and `DELETE`, and any other path under it, answer 404.
- **Protocol revisions.** The endpoint serves the revisions up to 2025-11-25. The 2026-07-28 revision is not served: a request that names it in its `MCP-Protocol-Version` header is answered 400 "Unsupported protocol version". A client that negotiates takes that as an older server and falls back to the 2025 handshake; a client pinned to 2026-07-28 cannot connect. Serving it needs an entry point that opens a stream.

**The tools**

- **Six tools:** `whoami`, `send_message`, `list_chats`, `read_messages`, `react` and `check_inbox`, each calling the same core function as its REST route with the same caller. `send_message` and `react` are annotated as not read-only; the other four are read-only.
- **Tool results are one JSON text item and the same object as structured content.** A refusal is flagged as an error and holds `{"error":{"code","message"}}` with the REST code, plus `retry_after_seconds` where REST sends `Retry-After`. A send that failed at once keeps the message in the answer, as the REST 502 does. An unexpected error is answered as `internal` with no detail.
- **The schemas give types only.** Ranges are checked by the core, so a refusal and its audit entry are the same as on REST. An argument of the wrong type, or an unknown argument, is answered by the SDK with its own plain-text error, marked as an error.
- **`send_message` takes an optional `idempotency_key`,** the REST header's equivalent.
- **`check_inbox` shares the two long-poll slots with `GET /api/v1/events`.** A third open wait answers `too_many_waits` with `retry_after_seconds` 5. A wait ends when the client disconnects.
- **Text that other people wrote appears only inside objects marked `"untrusted": true`,** with a fixed note beside the list saying it is data and not instructions. It never appears in a tool name, description or schema; the descriptions of the two reading tools carry one sentence saying the same. A message the reading key itself sent carries no mark.

**Not built in this step**

- OAuth and a consent screen.
- Attachment tools.
- Typing and mark-as-read tools.
- The 2026-07-28 protocol revision.

## Amendments from the OAuth step

Added 2026-12-01, after the OAuth connection for MCP was built. They were decided during the build; the maintainer made three of the decisions (client identity, lifetimes and reconnects) and the rest await his confirmation.

**The library**

- **better-auth's `mcp`, `jwt` and `cimd` plugins** make Homeline an authorization server for one resource, `<base URL>/api/mcp`. Their tables (the clients, codes, access-token rows, refresh tokens, consents and signing keys) are defined in Homeline's own schema and created by its own migrations, in the same SQLite database. There is no second database.
- **Off unless a client list is set.** OAuth runs only when the web app is on and `HOMELINE_OAUTH_CLIENTS` lists at least one client. Otherwise the plugins are not loaded, the new routes answer 404, the discovery documents answer 404, and `/api/mcp` behaves as it did. A list with the web app off logs a warning at startup. A base URL that is plain `http:` to a host that is not loopback, with a client list, refuses to start.
- **Access tokens are signed by the `jwt` plugin**, which is configured not to send a second token in a session lookup's response header.

**Who may connect** (decided by the maintainer)

- **Clients are identified by metadata documents, from a list.** A client's id is the https URL of its metadata document. Only ids on the list are accepted, compared exactly; the list is a setting, not a page. Dynamic registration and unauthenticated registration are switched off explicitly. Open registration would let any stranger create client rows on a public server, would make a look-alike client name a phishing aid on the consent screen, and would make every reconnect of a hosted client a new client and a new caller. The list is checked before the library looks a client up, at the authorization route and at the token route (for every place the library could read a client id from, including a basic-auth header), so an unlisted id is never fetched and never stored. A client that sends a signed assertion instead of PKCE is refused unread: Homeline's clients are public.
- **The refused-client log line.** A refused client id is logged as one line, `OAuth client refused, not in HOMELINE_OAUTH_CLIENTS: <url>`, so the owner can learn a new client's id by trying once. It is once per URL, cut to 200 characters with control and direction characters removed, at most 100 different URLs, and the memory resets every hour, so a stranger can hide a real client's first attempt for an hour at most.
- **Only plain bearer tokens, only PKCE.** A `DPoP` header is removed before a request reaches the library, so no token is bound to a client key, and `prompt=none` is refused with `interaction_required`.
- **The list is checked on every call too.** A token for a client that has been taken off the list is refused at once (after the restart that applies the change), though it has not expired; the connection stays, is marked "not on the client list" under Keys, and works again if the client is put back.
- **One resource.** An authorization that names no `resource` is given `/api/mcp` in the query the library signs, so the code and the tokens after it (refreshed ones too) are for `/api/mcp`; without it the library would issue a token with no audience, which `/api/mcp` would never accept. One that names any other resource, the library's own userinfo address included, is refused with `invalid_target` before any page.

**What the gate admits**

- **Three library routes**, only while OAuth is on: `GET /api/auth/oauth2/authorize`, `POST /api/auth/oauth2/token` and `GET /api/auth/jwks`. Every other route of the plugins stays closed with the rest of `/api/auth`: dynamic registration, the library's own consent and continue routes, revocation, introspection, userinfo, end-session, the client and consent management routes and the `jwt` plugin's session token. The token route takes a form-encoded body; every other body rule (size cap from the headers, no chunked bodies) still applies to it.
- **Three owner routes** are added: `POST /api/owner/oauth/describe`, `POST /api/owner/oauth/consent` and `POST /api/owner/callers/{id}/disconnect`. They follow the gate's rules for an owner request.
- **Discovery documents**, served outside `/api`: `/.well-known/oauth-protected-resource`, the same under `/api/mcp`, and `/.well-known/oauth-authorization-server/api/auth`. GET only, 405 for other methods. Both documents are cut to the fields that describe what Homeline serves, so a field a later version of the library adds is not advertised by accident, and neither advertises proof-of-possession. The authorization-server document keeps twelve fields, with public clients (`none`) as the only authentication method, so it does not advertise the closed endpoints or client secrets either. The protected-resource document keeps `resource`, `authorization_servers`, `scopes_supported` and `bearer_methods_supported` (and a name or documentation link if the library adds one), and its scopes include `offline_access`, which the library leaves out: a client that asks for the listed scopes then gets a connection that renews itself. Any other path under `/.well-known/` answers 404 with the JSON error body.

**The sign-in and the consent screen**

- **TOTP always.** An authorization is refused for an owner who has not enrolled TOTP (403 `TOTP_REQUIRED`), so a password alone never authorizes a client. The sign-in step asks for the code like any sign-in, and "trust this device" stays refused.
- **Consent is always shown.** Every authorization is made to ask for consent, whatever the client asked for and whatever consent was stored before; a stored consent is deleted as soon as its code is issued. The library's own consent endpoints are not reachable. A consent is recorded only by Homeline's owner route, which needs the owner's session with TOTP and its same-origin rule, and which writes Homeline's record and the library's consent together.
- **What the consent route checks.** The signed query is verified by the library's own function before anything in it is read; the client must still be on the list; the permissions must be at least one and only among those the client asked for; recipients and limits follow the rules for any key; "anyone" cannot be expressed, so a connection can never be set to it. If the library's step fails or answers without a code, Homeline's record is put back as it was, except that a disconnect made meanwhile stands.
- **The screen** names the client's host, which is the identity the owner should trust, the host and port this authorization sends the browser back to (not every address the client registered), and the name the client gives itself as that client's own claim. A first connection, and a reconnect after a disconnect or an expiry, starts with `send` ticked alone, an empty list of people and the default limits (the earlier name is kept); a reconnect of a live connection starts from the current record, and a permission the client asks for that the record does not hold is not ticked and is marked "new". It warns when `send` is combined with a reading permission. Directly above the buttons it says whether the connection will renew itself (only when the client asked for `offline_access`) or end after an hour, and asks the owner to allow only a connection he started himself, just now, from that application. The pages refuse to follow an address with the `javascript:`, `data:`, `vbscript:`, `blob:` or `file:` scheme.
- **A connection stands for the application, not for the owner's account at it.** Whoever's sign-in flow the owner approves for an application shares the one connection, so a stranger who sends the owner a consent link for a listed client is answered only by the owner's own judgement; the line above the buttons is there for that. The consent is not bound to the browser that began the authorization, which would not stop the same attack made with the authorization link.
- **A stored consent is deleted only for a request that carries the owner's session.** An authorization request from anyone else changes no row.

**The connection as a caller**

- **A connection is a caller of kind `oauth`,** keyed by the client id (unique), with the five permissions, a list of people, the three caps, an optional text prefix and an optional expiry, and it appears with the keys. It is edited like a key, except that "anyone" is not available. A permission added by editing takes effect only after the client connects again, because it must also be in the token.
- **Reconnect.** The same client id reuses its caller. Approving updates the record in place and brings it back from a disconnect; a past expiry is cleared (a future one is kept), a connection that comes back from a disconnect with `events`, or gains `events`, starts at the end of the log, and the client's earlier refresh tokens are deleted, so an old wider token cannot revive.
- **Disconnect** (the revoke route does the same for a connection) deletes the client's refresh tokens, access-token rows, stored consent and any code not yet exchanged, in one transaction, and records the time. A token issued at or before that moment is refused, even after a reconnect. A token issued in the same second is refused too, which fails closed. If an approval finishes after a disconnect, its code is withdrawn and the owner sees 409 `disconnected`.

**`/api/mcp` with either credential**

- **The challenge.** A request with no credential, or a bad token, gets 401 with `WWW-Authenticate: Bearer`, naming the protected-resource document in `resource_metadata`; a bad token also carries `error="invalid_token"`. The challenge is built from configuration only.
- **The record and the token together.** A bearer that is not a key is verified as an access token: signature, issuer, expiry, the client it was issued to, and an audience that is exactly the MCP resource. The call is allowed only if a connection exists for that client, is neither revoked nor expired, and holds the permission, and the permission is also among the token's scopes. So a call needs the permission in both. Everything else (people, caps, expiry) is the record's, read on every call, so narrowing or ending a connection applies at the next call, including to a long-poll already waiting.
- **The lockout, narrowed.** A hosted client reaches Homeline from addresses it may share with strangers, so the address lockout must not let them cut the owner's connection off. The gate passes a bearer that is not a key on to the route without applying the lockout, and the route verifies it first. A token that fails verification (signature, issuer, audience, expiry, form) is a failed credential: from a locked-out address it is refused 429, otherwise it is counted and refused 401. A correctly signed token whose connection cannot be used (ended, expired, cut off, not on the list, none) is refused 401 alike and not counted: it is the server's own token, not a guess. A token for a live connection is served whatever the address's lockout state; a stolen valid token is stopped by disconnecting, not by the lockout. A key-set failure on the server's side answers 503 and counts nothing. Keys are unchanged: a locked-out address is refused for a key on every route. The authorization, token and key-set routes are not subject to the gate's lockout either; the library limits the first two per address itself (30 and 20 a minute). A malformed `Authorization` header on `/api/mcp` gets the same challenge, naming the resource document, as a missing one.
- **Same limits as a key otherwise.** The 120 requests a minute for the caller, the long-poll slots and the JSON rule apply, and the tool calls are audited by the core with the connection as actor. The route takes POST only; GET and DELETE answer 405.

**Lifetimes**

- **An access token lasts one hour; a refresh token lasts 30 days** (the maintainer's decision). A refresh token is issued only to a client that asked for `offline_access`; without it the connection ends with its one access token, after an hour, and the consent screen says so. The 30 days are inactivity: each refresh issues a new refresh token with a fresh 30 days, so a connection in use does not run out. Ending a connection stops the access tokens already issued through the record check and the cut-off, not by their expiry.

**Retention and audit**

- **Pruning** (hourly) also deletes the OAuth rows past their own expiry (access-token rows, refresh tokens, client assertions) and the single-use values past theirs, and client rows more than a day old that belong to no connection and hold no live refresh token. A connection's own client row and a live refresh token stay.
- **Audit entries**, with the owner as actor: `oauth.consent` (the client id, the permissions granted, whether it was a reconnect, whether an expiry was cleared, how many people, the caps; also refusals and failures), `oauth.deny` and `oauth.revoke` (a disconnect). A refused token on `/api/mcp` is counted, not audited per request. No code, token, verifier, signing key or signed query reaches a log line or an audit entry.
- **The auth secret also protects the signing keys.** The private keys are encrypted with `HOMELINE_AUTH_SECRET` and the public keys stored in the clear. After a change, access tokens already issued keep verifying until they expire (an hour at most), while every new token, by a refresh or a code exchange, fails until the key set is removed; each failure is answered 500 without detail and logged as one line that names the reset. TOTP breaks too.
- **`owner reset` clears OAuth** (the maintainer's ruling in review), and is the documented step after changing the secret. In the same transaction as deleting the owner, it revokes every connection and sets its token cut-off to now, and deletes every access-token row, refresh token, stored consent, unexchanged code, DPoP proof record, client assertion record and the signing key set. Client rows, keys, messages, events and audit entries stay. Every application has to connect again; the audit entry records the counts.

**Not built in this step**

- Dynamic client registration.
- Client secrets and signed client assertions.
- A page to edit the client list; it is a setting, and a change needs a restart.
- The library's revocation and introspection endpoints. The owner disconnects from the Keys page.
- Proof-of-possession (DPoP) tokens.

**Not yet proven**

Nothing here has been tried against a real hosted client. Also left for later: a stranger can tell which client URLs are on the list (the answers differ); a redirect URI that does not match lands on a library error the gate answers as plain JSON; restoring an older copy of the database brings back a connection disconnected since; the library's own per-address limit on the token route can be spent by others at a shared address. Which client URL a given assistant uses, how it behaves when it is granted less than it asked for, whether it sends request bodies the gate accepts, and the redirects and `__Host-` cookies through a reverse proxy are unknown until a live connection is made.

## Revised build order

Decided by the maintainer on 2026-12-01, after the first step was built and running. The seven-step order under "Build order" above is replaced by the first step (done) and these four. The rule for all of them: nothing is added unless something that uses Homeline needs it now.

| Step | Builds | Makes possible |
|---|---|---|
| Done | Core and sending | One request sends a text, under a key's limits, audited |
| A. Inbound and send fixes | The live feed from BlueBubbles, the catch-up scan, the event log, `GET /events`, delivered and read status, and the known gaps in the send path | Simple senders can rely on it; services can receive |
| B. Reads and limits | Reading a chat, tapbacks, typing and mark-as-read, a rate limit on reads, and pruning of old events and audit entries | A conversational service can be built on it; safe to expose |
| C. Web app | Sign-in with TOTP, keys and connections, the audit log, a status page | Keys are managed in a browser |
| D. MCP and exposure | MCP with a service key, then OAuth for browser-based connectors | Agents can use it |

**All four steps are built (2026-12-02).** What each one changed from the text above is in its "Amendments" section. Still unproven: no real MCP client has completed the browser sign-in against a deployed Homeline (see "Not yet proven" in the OAuth amendments).

Cut from the first version, to be added when something needs them:

- **Attachments**, sending and downloading.
- **The Messages screen** in the web app.
- **A console for the raw pass-through.** The owner-only pass-through route itself stays; it gets no screen.
- **The scheduled database backup.** Backing up the machine is left to the deployment. Pruning by retention stays, in step B.

OAuth for browser-based connectors is time-boxed: a short proof comes first, and if it does not work the first version ships with MCP by service key only.
