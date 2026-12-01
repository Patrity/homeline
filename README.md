# Homeline

Your own messaging line, hosted on your own Mac.

Homeline is a small self-hosted service that sits next to [BlueBubbles Server](https://github.com/BlueBubblesApp/bluebubbles-server) on a Mac and gives your scripts, services and AI agents a controlled way to send and receive iMessages:

- a REST API with a separate key for each service, so each one gets only the access it needs
- a web app to read and send messages and to manage those keys
- an MCP endpoint so agents such as Claude Code can use it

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

- **201** with the message. `"status":"sent"` is the usual case. `"status":"queued"` means Homeline has accepted the message but BlueBubbles is slow or down: it keeps trying until `expires_at` (an hour by default; set `"expires_in"` in seconds to change it). Do not send it again. `GET /api/v1/messages/{id}` shows how it ended.
- **502** with `{"error":{"code":"send_failed","message":"<reason>"},"message":{...}}`. The message was accepted and has already failed, for example because BlueBubbles rejected it. It was not sent and will not be retried.
- **400**, **403**, **409**, **429** or **503** with `{"error":{"code":"...","message":"..."}}`. The request was refused and nothing was queued. A 429 carries a `Retry-After` header.

### Safe retries

A script that retries after a timeout or a dropped connection should send an `Idempotency-Key` header: any text of 1 to 255 characters that it chooses once for each message. A repeated request with the same key and the same body, within 24 hours, is not sent again and does not count against the key's limits. It answers **200** with the message the first request created (or 502 if that message has failed). The same key with a different body answers 409 `idempotency_conflict`. A header that is empty or too long answers 400 `invalid_idempotency_key`. Without the header, every request is a new message.

### Failed keys and lockout

Ten requests with a wrong key from one client address within ten minutes lock that address out: until the failures age out it gets 429 with a `Retry-After` header, and that includes requests that carry a valid key. The count is per client address, so one misconfigured script cannot lock out callers at other addresses. Behind a reverse proxy every request arrives from the proxy's own address, so set `HOMELINE_TRUSTED_PROXIES` to that address (for example `192.0.2.10`). Homeline then takes the client address from `X-Forwarded-For`. If the proxy is not listed, all callers share one bucket and one bad key locks out everyone.

Homeline is not affiliated with BlueBubbles or Apple.
