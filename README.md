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

Permissions are `send`, `react`, `presence`, `read` and `events`. Phone numbers must be in E.164 form, for example `+15555550100`; a group chat is `chat:<id>`. The command works on the database in `HOMELINE_DATA_DIR` and does not need BlueBubbles to be running.

Send a message with the key in the `Authorization` header. Never put a key in the URL; Homeline refuses it.

```sh
curl https://homeline.example.com/api/v1/messages \
  -H "Authorization: Bearer $HOMELINE_KEY" \
  -H "Content-Type: application/json" \
  -d '{"to":"+15555550100","text":"The backup finished."}'
```

Homeline is not affiliated with BlueBubbles or Apple.
