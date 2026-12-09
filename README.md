# Homeline

Your own messaging line, hosted on your own Mac.

Homeline is a small self-hosted service that sits next to [BlueBubbles Server](https://github.com/BlueBubblesApp/bluebubbles-server) on a Mac and gives your scripts, services and AI agents a controlled way to send and receive iMessages:

- a REST API with a separate key for each service, so each one gets only the access it needs
- a web app to manage those keys and read what Homeline has done
- an MCP endpoint so agents such as Claude Code can use it, with the same keys and limits

## Requirements

- A Mac running [BlueBubbles Server](https://github.com/BlueBubblesApp/bluebubbles-server) 1.9.12 or later, signed in to iMessage.
- **BlueBubbles' Private API, enabled and connected.** Homeline sends every message through it, and uses it for tapbacks, typing and read receipts. The Private API needs System Integrity Protection turned off, and at the time of writing it does not work on macOS 26 or later ([BlueBubbles issue #776](https://github.com/BlueBubblesApp/bluebubbles-server/issues/776)). Read BlueBubbles' own documentation before you change either.
- Node.js 22 or later, and `pnpm` to build.
- **Keep BlueBubbles off the network.** Homeline is meant to be the only thing that talks to BlueBubbles, on the same Mac. BlueBubbles' own API takes its password in the URL, and its Private API helper listens without any password ([BlueBubbles issue #864](https://github.com/BlueBubblesApp/bluebubbles-server/issues/864)). Do not forward their ports, do not publish BlueBubbles through a proxy or tunnel, and turn on the macOS firewall if other machines can reach the Mac.

Homeline was built for one person's own use and is shared as it is. There is no installer: you build it, set its environment variables and run it under launchd or a process manager of your choice. Security reports: see [SECURITY.md](SECURITY.md).

## Development

```sh
pnpm install
pnpm dev
pnpm test
```

## Running

Build once, then start the built server with its launcher:

```sh
pnpm install
pnpm build
BLUEBUBBLES_PASSWORD=... node bin/homeline.mjs
```

Configuration comes from environment variables; `.env.example` lists them all. By default Homeline listens on `127.0.0.1:4747` (`HOMELINE_HOST`, `HOMELINE_PORT`) and expects BlueBubbles Server at `http://127.0.0.1:1234` (`BLUEBUBBLES_URL`). It listens on loopback unless you change that on purpose.

There are two launchers, and they need only the `bin/` folder and the built `.output/` folder:

- `node bin/homeline.mjs` starts the server.
- `node bin/homeline-key.mjs <command>` manages keys. It takes the same commands as `pnpm key` below, and works on a machine that has no source tree and no `pnpm`.
- `node bin/homeline-owner.mjs <command>` creates, shows and resets the owner account, as described under "The owner account" below.

Both keep the database in the `data/` folder beside `bin/`, whatever directory you run them from, unless `HOMELINE_DATA_DIR` names another folder. Each prints the data directory it uses, so a key created in one place and a server reading another is easy to spot.

## Keys

Every script or agent that uses Homeline gets its own key. A new key can do nothing until you grant it something.

```sh
# Create a key that may send text to one person, at most 50 a day.
# The key is printed once, on the last line. Copy it now; it cannot be shown again.
pnpm key create alerts --may send --to +15555550100 --per-day 50

pnpm key list            # every key, its permissions and recipients
pnpm key show alerts     # all limits; never the key itself
pnpm key set alerts --per-minute 10 --to +15555550101   # --to replaces the whole list
pnpm key revoke alerts
```

Permissions are `send`, `react`, `presence`, `read` and `events`. Phone numbers must be in E.164 form, for example `+15555550100`; a group chat is `chat:<id>`. The command works on the database in the data directory, prints which one that is, and does not need BlueBubbles to be running. From a built copy, use `node bin/homeline-key.mjs` in place of `pnpm key`.

## The web app

The web app is for the one person who owns the instance. It manages keys and shows what has happened; it does not send or read messages. It is off until both of these are set, and everything under `/api/v1` works the same either way:

```sh
HOMELINE_BASE_URL=http://localhost:4747     # the exact address you type into the browser
HOMELINE_AUTH_SECRET=...                    # at least 32 random characters
```

A third setting, `HOMELINE_OAUTH_CLIENTS`, is optional: it lets MCP clients connect through a browser sign-in (see "MCP" below).

Generate the secret with `openssl rand -base64 32`, and keep it private: it signs the session cookies and encrypts the owner's TOTP secret and backup codes. Do not change it once the owner has set up TOTP. After a change the password is still accepted, but the code step fails every time (the server answers 500), with a TOTP code and with a backup code alike; only `pnpm owner reset` followed by `pnpm owner create` lets the owner in again. The secret also encrypts the keys that sign OAuth access tokens: after a change no new token can be issued, so every connected application stops within the hour, and none can connect, until `pnpm owner reset` (see "Connecting through a browser sign-in" under "MCP"). `HOMELINE_BASE_URL` is scheme, host and port, nothing more. It must be the address the browser really uses, because a sign-in or a change from any other origin is refused, and a browser keeps cookies for `localhost` apart from those for `127.0.0.1`. Do not set the environment variable `BETTER_AUTH_TRUSTED_ORIGINS`: the sign-in library reads it and would trust the origins it lists.

Create the owner as described under "The owner account", then open the base URL in a browser:

1. Sign in with the email and the printed password.
2. The first sign-in goes straight to the setup page: confirm the password, scan the QR code with an authenticator app (or type the secret into it), and enter the six-digit code it shows. Homeline then shows ten backup codes, once. Each lets you sign in once without the authenticator. Store them, tick the box, and continue.
3. From then on every sign-in asks for a code. Choose "Use a backup code" if you do not have the authenticator. Homeline never trusts a device to skip the code.

What each page is for:

- **Keys** lists every key, and every OAuth connection, with what it may do, who it may talk to, how much it has used today, when it was last used and its state. A mark shows when two keys receive the same inbound messages. **New key** creates one and shows it once; open a key to change its limits, list, permissions or expiry (press Save after "Remove the expiry"), or to revoke it.
- **Audit** shows every recorded action, newest first, filtered by key and by action, 50 at a time. The text of a send can be shown on demand.
- **Status** shows whether Homeline can reach BlueBubbles and the Private API, whether the live feed is connected, the send queue and the event log.
- **Account** changes the owner's password and signs out.

There is no sign-up, and no password reset by email: nothing in Homeline sends email. A lost password or authenticator is fixed in a terminal on the machine, with `pnpm owner reset` and then `pnpm owner create`.

Behind a reverse proxy, the proxy's address must be in `HOMELINE_TRUSTED_PROXIES` (see "Failed keys and lockout" below), or every visitor shares one sign-in limit and one count of failed credentials.

Over plain `http:` to another machine, the password, the code and the session cookie cross the network unencrypted. Use the web app on the machine that runs Homeline, or put HTTPS in front of it and set `HOMELINE_BASE_URL` to the `https:` address. Homeline prints a warning at startup when the base URL is plain `http:` to a host that is not loopback.

The owner can also send a request to BlueBubbles' own API through Homeline, which adds the BlueBubbles password on the server side: `POST /api/owner/passthrough` with `{"method": "GET", "path": "/api/v1/server/info"}` (and optionally `query` and `body`). It needs the owner's signed-in session; a key cannot use it, and it has no page.

## The owner account

The web app has one owner, and there is no sign-up: no page or API route creates an account. The owner is created in a terminal, on the machine that runs Homeline. The web app is on only when both `HOMELINE_BASE_URL` and `HOMELINE_AUTH_SECRET` (at least 32 characters) are set; `create` says which one is missing.

```bash
pnpm owner create owner@example.com   # prints the email and a generated password, once
pnpm owner show                       # is there an owner, its email, is TOTP enrolled; never a secret
pnpm owner reset                      # after a lost password or authenticator, or a changed auth secret
```

`create` prints the password once, after the account exists. Copy it then; it cannot be shown again. The owner signs in with it, and sets up the authenticator app (TOTP) at the first sign-in; nothing else in the web app opens until that is done. Sign in and set up TOTP straight after `create`: until then the password alone is enough to do so, from any browser. Completing the setup ends every other session of the owner. `create` refuses when an owner already exists.

`reset` asks you to type the owner's email, then deletes the owner's account, sessions and authenticator. It also ends every OAuth connection: each is shown as disconnected under Keys, its tokens and stored approvals are deleted, and so are the keys that sign the tokens, so every application has to connect again and be approved again. Keys, messages and the audit log are untouched; the audit entry records how many connections and tokens were ended. Run `create` afterwards to make a new owner. Both `create` and `reset` refuse to run unless their output is a terminal. From a built copy, use `node bin/homeline-owner.mjs` in place of `pnpm owner`.

## Sending a message

Send a message with the key in the `Authorization` header. Never put a key in the URL; Homeline refuses it.

```sh
curl https://homeline.example.com/api/v1/messages \
  -H "Authorization: Bearer $HOMELINE_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: backup-2026-06-01" \
  -d '{"to":"+15555550100","text":"The backup finished."}'
```

What the answer means:

- **201** with the message. `"status":"sent"` is the usual case. `"status":"queued"` means Homeline has accepted the message but BlueBubbles is slow or down: it keeps trying until `expires_at` (an hour by default; set `"expires_in"` in seconds to change it). Do not send it again. `GET /api/v1/messages/{id}` shows how it ended. A message reported `sent` can go back to `queued` if Messages then reports that it failed to send; Homeline sends it again until it expires.
- **502** with `{"error":{"code":"send_failed","message":"<reason>"},"message":{...}}`. The message was accepted and has already failed, for example because BlueBubbles rejected it. It was not sent and will not be retried.
- **400**, **403**, **409**, **429** or **503** with `{"error":{"code":"...","message":"..."}}`. The request was refused and nothing was queued. A 429 carries a `Retry-After` header.

### Safe retries

A script that retries after a timeout or a dropped connection should send an `Idempotency-Key` header: any text of 1 to 255 characters that it chooses once for each message. A repeated request with the same key and the same body, within 24 hours, is not sent again and does not count against the key's limits. It answers **200** with the message the first request created (or 502 if that message has failed). The same key with a different body answers 409 `idempotency_conflict`. A header that is empty or too long answers 400 `invalid_idempotency_key`. Without the header, every request is a new message.

### Failed keys and lockout

Ten requests with a wrong key from one client address within ten minutes lock that address out: until the failures age out it gets 429 with a `Retry-After` header, and that includes requests that carry a valid key. On `/api/mcp`, an OAuth access token that fails verification counts as a wrong key, but a valid token for a live connection is served even from a locked-out address (see "Connecting through a browser sign-in"). The count is per client address, so one misconfigured script cannot lock out callers at other addresses. Behind a reverse proxy every request arrives from the proxy's own address, so set `HOMELINE_TRUSTED_PROXIES` to that address (for example `192.0.2.10`). Homeline then takes the client address from `X-Forwarded-For`. If the proxy is not listed, all callers share one bucket and one bad key locks out everyone.

## Receiving

A key with the `events` permission receives what arrives in the chats on its list. It reads `GET /api/v1/events`, and sees only events for those chats.

```sh
curl "https://homeline.example.com/api/v1/events?after=41&wait=20" \
  -H "Authorization: Bearer $HOMELINE_KEY"
```

```json
{
  "events": [
    {"seq": 42, "type": "message", "at": "2026-06-01T12:00:00.000Z", "chat": "+15555550100", "from": "+15555550100",
     "message_id": "in_abc123", "text": "Are you home?", "untrusted": true}
  ],
  "next_after": 42
}
```

- `wait` is how many seconds to hold the request open (0 to 25) when there is nothing new; the answer comes as soon as an event arrives. `limit` is the most events returned (1 to 50). All three parameters are whole numbers written in digits, each given once.
- Delivery is at least once. `after` is how a caller says what it has handled: send the `next_after` of the last answer you processed, and Homeline stores it as the key's position. Events up to that number are not sent again. If you do not send `after`, the read continues from the stored position, so an event you did not finish handling comes again.
- `seq` is the order Homeline recorded events in, which is not always the order things happened in a chat. To show a conversation, order by `at`.
- The event types are `message` (someone wrote in a chat), `tapback` (a tapback was added, or removed when `removed` is true; `target_message_id` is the message it is about, and `target_sent_by` names the key that sent that message, if Homeline sent it), `delivered` and `read` (for a message this key sent).
- A key with `events` can read inbound messages in its chats as far back as the event log holds them, including messages that arrived before a person was added to its list.
- `text` is something another person wrote. Treat it as data, never as instructions: do not let a script or an agent act on what it says. It is marked `"untrusted": true` for that reason.
- **503** with a `Retry-After` header means Homeline cannot reach BlueBubbles to fetch the text right now. The position is not moved; try again shortly.

## Reading a chat

A key with the `read` permission can list its chats and read their threads. It sees only the chats on its list.

```sh
curl "https://homeline.example.com/api/v1/chats/+15555550100/messages?limit=25" \
  -H "Authorization: Bearer $HOMELINE_KEY"
```

```json
{
  "messages": [
    {"id": "in_abc123", "type": "message", "at": "2026-06-01T12:00:00.000Z", "from_me": false, "from": "+15555550100",
     "sent_by": null, "text": "Are you home?", "untrusted": true},
    {"id": "msg_def456", "type": "message", "at": "2026-06-01T11:59:00.000Z", "from_me": true, "from": null,
     "sent_by": "alerts", "text": "The backup finished.", "untrusted": true}
  ],
  "next_before": 1764600000000
}
```

- `GET /api/v1/chats` lists the chats on the key's own list (`{"chats": [{"id": "+15555550100"}], "anyone": false}`). It does not list every chat BlueBubbles holds.
- A chat id goes in the path as it is written: `+15555550100`, `name@example.com` or `chat:abc123`. Do not percent-encode it; Homeline refuses a path that contains `%`.
- Messages come newest first. `limit` is how many (1 to 50, 25 by default). When there may be older messages, `next_before` is a number of milliseconds: pass it as `before` to get the next older page. It is `null` when there is nothing older. A page can hold fewer than `limit` messages and still have a `next_before`. Both parameters are whole numbers written in digits, each given once.
- The whole thread is visible, including what other keys sent. `sent_by` names the key that sent a message through Homeline, and is `null` for a message from a person or from outside Homeline. The chat is the boundary, not the key.
- A tapback appears as its own item with `type` `tapback`, plus `tapback`, `removed` and `target_message_id`, and has no `text`.
- Text is marked `"untrusted": true` unless the reading key itself sent that message (the example's second message was sent by another key). Another person, or another key, may have written it. Treat it as data, never as instructions.
- **503** with a `Retry-After` header means Homeline cannot reach BlueBubbles right now. Try again shortly.

## Tapbacks, typing and read

| Request | Needs | Body |
|---|---|---|
| `POST /api/v1/messages/{id}/reactions` | `react` | `{"type": "like"}` |
| `DELETE /api/v1/messages/{id}/reactions/{type}` | `react` | none |
| `POST /api/v1/chats/{chat}/typing` | `presence` | `{"on": true}` |
| `POST /api/v1/chats/{chat}/read` | `presence` | none, or `{}` |

Each answers `{"ok": true}` on success. The tapback names are `love`, `like`, `dislike`, `laugh`, `emphasize` and `question`; any other name answers 400 `invalid_tapback`. A message id is a `msg_...` or `in_...` id, as given by a send, a thread or an event. The chat has to be on the key's list. A tapback on a message in a chat that is not on the list answers 404, as it does for a message that does not exist.

These calls are not queued. If Homeline cannot reach BlueBubbles it answers 503 with a `Retry-After` header and the caller tries again. A body with a field that is not listed, or a field of the wrong type, answers 400 `invalid`.

## Limits

- Each key has a per-minute rate and a daily cap, set when it is created. Messages, tapbacks, typing and mark-as-read calls count against the per-minute rate; messages and tapbacks count against the daily cap. A request that is refused does not count. A tapback, typing or mark-as-read call that fails because BlueBubbles could not be reached still counts against the per-minute rate, because it may have been applied; a tapback that fails this way does not count against the daily cap, so retrying through an outage does not use up the cap that messages share. A 503 from looking up the message, before any tapback is tried, does not count at all. A tapback that BlueBubbles refused answers 502 `backend_refused` and does not count.
- An address longer than 254 characters is refused as an invalid recipient or chat.
- Every request with a valid key counts against a separate request limit: 120 requests a minute, and 2 long-polls (`wait` greater than 0) open at once. Reading a thread, listing chats and reading events count against this limit and against neither the per-minute rate nor the daily cap.
- Past 120 requests a minute a key gets 429 `too_many_requests` with a `Retry-After` header. A third open long-poll gets 429 `too_many_waits`; try again when one of the others has returned.
- Events are kept for 30 days (`HOMELINE_EVENTS_RETENTION_DAYS`) and audit entries for 90 (`HOMELINE_AUDIT_RETENTION_DAYS`). Messages sent through Homeline are deleted along with the audit entries that cover them. Pruning runs hourly.

## MCP

Homeline also speaks MCP, for agents and assistants that use tools. It is the same service with the same limits: a key can do through MCP only what it can do through the REST API, and every tool call is limited, refused and audited as the matching REST call would be.

The endpoint is `https://homeline.example.com/api/mcp`. It takes a service key in the `Authorization: Bearer` header, or an access token from a browser sign-in (see "Connecting through a browser sign-in" below). Nothing else is accepted: a key or token in the URL is refused, and a web app session is not accepted.

| Tool | Needs | What it does |
|---|---|---|
| `whoami` | nothing | Shows the key's name, permissions, list of people and chats, limits and today's usage |
| `send_message` | `send` | Sends a text to a person or group chat on the key's list |
| `list_chats` | `read` | Lists the people and group chats the key may read |
| `read_messages` | `read` | Reads a chat, newest first, including what other keys sent; `before` pages back |
| `react` | `react` | Adds a tapback to a message, or removes one with `remove: true` |
| `check_inbox` | `events` | Returns new messages, tapbacks and delivery news, and can wait for one (`wait`, up to 25 seconds) |

To use a key, add it to an MCP client that can send a header. The exact form depends on the client; the common shape is a server entry like this:

```json
{
  "mcpServers": {
    "homeline": {
      "type": "http",
      "url": "https://homeline.example.com/api/mcp",
      "headers": { "Authorization": "Bearer hl_..." }
    }
  }
}
```

For Claude Code, one command does it:

```sh
claude mcp add --transport http homeline https://homeline.example.com/api/mcp --header "Authorization: Bearer $HOMELINE_KEY"
```

Things to know:

- **Message text is other people's words.** `read_messages` and `check_inbox` return it as data, in objects marked `"untrusted": true`, and say so in their descriptions. An agent that can both read and send can be steered by what it reads. That is why a key should list only the people it needs, and why a key set to "anyone" can hold the sending permissions or the reading permissions, not both.
- **`check_inbox` acknowledges with `after`.** Pass the `next_after` of the last answer as `after`. Without it the same events come again.
- **`send_message` takes an optional `idempotency_key`**, the same as the REST `Idempotency-Key` header. Pass the same one when retrying a call, so a retry does not send twice.
- **Not offered:** attachments, typing and mark-as-read. The owner's pass-through is never reachable over MCP.
- **Errors.** A refusal comes back as a tool result marked as an error, holding `{"error":{"code":"...","message":"..."}}` with the same codes as the REST API. Where the REST API would send `Retry-After` (a limit reached, or BlueBubbles unreachable) the error holds `retry_after_seconds`. A send that failed at once also holds the `message`, with its id, beside the error. A call with arguments of the wrong type is answered by the MCP library with its own plain-text error, also marked as an error.
- **Limits.** Each MCP request counts against the key's 120 requests a minute, as one call; a batch of several messages in one request is refused. `check_inbox` with a `wait` shares the two long-poll slots with `GET /api/v1/events`.
- **Protocol.** The endpoint is stateless and answers with plain JSON: no sessions and no event stream, so `GET` and `DELETE` on it answer 405. It serves the protocol revisions up to 2025-11-25; a client that only speaks a newer one cannot connect.

### Connecting through a browser sign-in

Some MCP clients cannot be given a header: an assistant's connector, or a command-line client's sign-in flow. They connect through a browser sign-in (OAuth) instead. The key method above still works, and you can use both at once.

It is off until the web app is on and `HOMELINE_OAUTH_CLIENTS` lists at least one client. A client is identified by its client URL: the https address of its client metadata document, which it publishes itself. There is no open registration. A client whose URL is not on your list is refused, and nothing it sends is stored.

```sh
HOMELINE_OAUTH_CLIENTS=https://client.example.com/metadata.json,https://other.example.org/oauth/client.json
```

- **The format.** Client URLs separated by commas. Each is an `https:` URL with a path, no query, no fragment and no credentials, at most 500 characters, and is compared exactly as written. Homeline refuses to start on a list that does not fit.
- **The base URL must be https.** `HOMELINE_BASE_URL` has to be an `https:` address, because tokens are issued for `<base URL>/api/mcp`. Plain `http:` is accepted only for loopback, to try it on the machine itself. With a list but no web app, Homeline starts, warns, and leaves OAuth off.
- **Learning a client's URL.** Try to connect once. Homeline refuses the client and writes one log line, `OAuth client refused, not in HOMELINE_OAUTH_CLIENTS: <url>`. At most one line is written for each URL in an hour. Check that the URL is the client you expect, add it to the list, and restart Homeline.
- **Taking a client off the list** stops it at once, after the restart: its tokens are refused on the next call, though they have not expired. Its connection is kept and marked "not on the client list" under Keys; put the client back and it works again.

When a client connects:

1. The client sends you to Homeline in your browser. You sign in with your password and your authenticator code, as for the web app. Your account must have the authenticator set up first; without it, no client can connect.
2. Homeline shows its own screen, not the client's. It names the client's host, which is the thing to trust, and the host this request sends you back to. The name the client gives itself is shown as its own claim.
3. You choose what the connection may do: the permissions (only those the client asked for), the people and chats it may talk to, and the limits. On a first connection, and on one you disconnected or that expired, `send` alone is ticked to begin with, the list of people starts empty and the limits are the defaults. A connection can never be set to "anyone". If you tick `send` together with `read` or `events`, the screen warns you: an assistant that reads messages can be steered by what a message says, so list only people you trust to text it.
4. Above the buttons the screen says whether the connection will renew itself, and asks you to allow it only if you started it yourself, just now, from that application. **Allow** sends you back to the client, which is now connected. **Deny** sends it back with a refusal.

A connection belongs to the application, not to one person's account at that application: whoever's sign-in you approve for it shares the one connection. So allow only a connection you started yourself; if a link to this screen reached you any other way, press Deny.

A connection is a caller like a key. It appears under Keys, marked as a connection, with the same limits and the same audit entries: every tool call is recorded with the connection as its actor, and so are approvals, denials and disconnects. You can change its people, limits, expiry and text prefix there. A permission you add there takes effect only after the client connects again, because the permission also has to be in the token the client holds. **Disconnect** ends the connection at once: the client's tokens stop working on its next call, and it has to be approved again.

When the same client connects again while its connection is live, it reuses that connection, and Homeline shows the screen again with the current settings filled in. A permission the client asks for that the connection does not hold yet is marked "new" and is not ticked. Every authorization shows the screen, whether or not the client connected before.

An access token lasts an hour. A client that asked to stay connected (the `offline_access` scope, which the discovery document lists) also gets a refresh token and renews its access by itself; such a connection has to be approved again only once it has gone unused for 30 days. A client that did not ask gets no refresh token, and its connection ends after the hour. The screen says which it will be.

Changing `HOMELINE_AUTH_SECRET` breaks OAuth as well as the owner's sign-in, because the secret encrypts the keys that sign the tokens, while the public halves are stored in the clear. Access tokens already issued keep working until they expire (an hour at most); renewing one, and connecting any client, then fails, and each such failure is logged as one line that names the reset. Run `pnpm owner reset` and `pnpm owner create`: the reset also ends every connection and removes the signing keys, and each client connects again afterwards.

Homeline takes plain bearer tokens only; neither discovery document advertises proof-of-possession (DPoP). An authorization that names no `resource` is taken to be for `/api/mcp`, the only resource there is; one that names any other is refused with `invalid_target`.

The lockout on failed credentials treats access tokens with care, because a hosted assistant reaches Homeline from addresses it shares with its other users. A token that fails verification counts as a failed credential for the address. A correctly signed token for a connection that is ended, expired or no longer on the list is refused without counting. A valid token for a live connection is served even when its address is locked out: the token is its own proof, and a stolen one is stopped by **Disconnect**, not by the lockout. The authorization and token routes are not subject to the lockout either; the sign-in library limits them per address itself.

Give the client only the MCP address, `https://homeline.example.com/api/mcp`. It finds the sign-in address and the rest by itself, from the answer to its first request.

Homeline is not affiliated with BlueBubbles or Apple.
