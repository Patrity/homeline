---
name: browser-testing
description: Use when you need to check Homeline's owner pages (sign-in, TOTP setup, keys, audit, status, account, and the OAuth sign-in and consent pages) in a real browser, against the dev server or the built server, with the fake backend.
---

# Checking the owner pages in a browser

Everything here runs on one machine, against the fake backend. No message is sent and no BlueBubbles server is contacted. Do the work in a scratch directory, not in the repository: `playwright-cli` writes a `.playwright-cli/` folder into the directory it runs from (it is git-ignored, but keep the tree clean anyway).

## 1. Start a server

Use one set of variables for the server, the seed script and the owner command. A throwaway data directory means nothing real is touched.

```bash
export HOMELINE_BACKEND=fake
export HOMELINE_DATA_DIR=<scratch>/data
export HOMELINE_AUTH_SECRET=$(openssl rand -hex 24)     # 32+ characters; it also encrypts the TOTP secret: change it and every code fails until `owner reset` and `owner create`
```

**Dev server** (hot reload). It binds `127.0.0.1`, so the base URL must say `127.0.0.1`:

```bash
export HOMELINE_BASE_URL=http://127.0.0.1:4788
pnpm dev --port 4788          # the port comes from --port here; HOMELINE_PORT is read by the built server only
```

**Built server** (what operators run; use it for the final pass):

```bash
pnpm build
export HOMELINE_HOST=127.0.0.1 HOMELINE_PORT=4789 HOMELINE_BASE_URL=http://localhost:4789
node bin/homeline.mjs
```

**The origin must match the base URL exactly.** The web app is on only when `HOMELINE_BASE_URL` and `HOMELINE_AUTH_SECRET` are both set. A sign-in or a change from any other origin is refused (`bad_origin`), and a cookie set for `localhost` is not sent to `127.0.0.1`. Type the same address into the browser that you put in `HOMELINE_BASE_URL`, and stay on it.

## 2. Create the local test owner

In another shell with the same variables:

```bash
pnpm seed:dev owner           # owner@example.com, TOTP not enrolled
pnpm seed:dev totp <secret>   # the current six-digit code for a secret (or an otpauth:// URI)
```

The seed owner is `owner@example.com` with the fixed password `local-dev-password`. These are fixture values for the fake backend on a local machine only; `seed:dev` refuses to run unless `HOMELINE_BACKEND=fake` and the base URL is on `127.0.0.1` or `localhost`. Running `owner` again replaces the owner, which is how you get back to "not enrolled".

To exercise the real command instead, run `node bin/homeline-owner.mjs create owner@example.com` (or `pnpm owner create ...`) under a pseudo-terminal, because it refuses to run without one: `python3 -c 'import pty,sys; pty.spawn(sys.argv[1:])' node bin/homeline-owner.mjs create owner@example.com`. It prints the generated password once. A pseudo-terminal adds a carriage return to each line: strip it (`tr -d '\r'`) before using the password in a script.

## 3. Drive the pages with `playwright-cli`

Order that works:

```bash
playwright-cli open http://localhost:4789/        # same origin as HOMELINE_BASE_URL
playwright-cli snapshot                           # always before clicking: it lists refs like [ref=e12]
playwright-cli fill e12 owner@example.com
playwright-cli click e17
playwright-cli check e23                          # checkboxes; `select e18 <value>` for a dropdown
playwright-cli goto http://localhost:4789/keys
playwright-cli eval "document.querySelector('#secret').value" --raw   # --raw prints JSON, so strip the quotes: | tr -d '"'
playwright-cli eval "document.documentElement.scrollWidth" --raw      # 375 at 375 px means no sideways scroll
playwright-cli resize 375 812                     # phone width; resize 1280 900 to go back
playwright-cli run-code "async page => { await page.emulateMedia({ colorScheme: 'dark' }) }"   # and 'light'
playwright-cli console error                      # console messages since the page loaded
playwright-cli screenshot --filename=shots/keys.png
playwright-cli close
```

To find a ref by its label without reading the whole snapshot: `playwright-cli snapshot | grep -F 'textbox "Email"'` and take the `ref=eN`. Refs change after every render or navigation, so look them up again each time.

To see which origins a page contacted, `goto` it and run `playwright-cli eval "JSON.stringify([...new Set(performance.getEntriesByType('resource').map(r => new URL(r.name).origin))])" --raw`. The `requests` command covers only the current page load. Only the base URL should appear.

## 4. What to walk through

1. `/` with no session goes to the sign-in page.
2. Sign in as the seed owner: you land on the setup page, and `/keys` sends you back to it. The header shows only Sign out.
3. Setup: a wrong password is refused; the right one shows a QR code and the secret (`#secret`); a wrong code is refused; a code from `seed:dev totp <secret>` shows ten backup codes and Continue stays disabled until "I have stored these" is ticked.
4. Create a key with an expiry and a prefix. The key is shown once. With `curl -H "Authorization: Bearer <key>" <base>/api/v1/me`, `me` shows the prefix, the expiry and the limits. Back on the list the key is nowhere in the page.
5. Edit the key. "Remove the expiry" only empties the field: press Save changes, then `me` shows `"expires_at": null`. Revoke it (two clicks); the same `curl` answers 401.
6. Tick Anyone: the warning appears. With a sending and a reading permission as well, Create is disabled and a red explanation shows.
7. Sign out. Sign in with a backup code ("Use a backup code"). Use the same code again: it is refused.
8. Audit: your actions, newest first, with the client address filled in on the built server; the filters by key and by action (press Show); "Older" after 50 rows. A failed sign-in lists the attempted email as plain text.
9. Status: backend, feed, queue, events. The fake backend reports the feed as not connected.
10. Account: change the password, then confirm the old one no longer signs in (`curl -X POST <base>/api/auth/sign-in/email` with `Origin: <base>`).
11. Every page at 375 px (including the setup page) and in dark mode. No console errors. No request to any other origin.
12. With `curl`: the three headers on `/` (`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`); an owner route with the session cookie and `Origin: https://evil.example` answers 403 `bad_origin`; `POST /api/auth/sign-up/email` answers 404.

## 5. The OAuth sign-in and consent pages

`/oauth/login` and `/oauth/consent` are reached only from an authorization request, never from the header. To exercise them, run the **built server** as above with OAuth on for one local client, and supply that client's metadata document without the network (the fake backend only):

```bash
export HOMELINE_OAUTH_CLIENTS=https://client.example.com/metadata.json
export HOMELINE_TEST_CLIENT_METADATA='[{"client_id":"https://client.example.com/metadata.json","client_name":"Example client","redirect_uris":["http://127.0.0.1:47999/callback"],"grant_types":["authorization_code","refresh_token"],"response_types":["code"],"token_endpoint_auth_method":"none"}]'
```

The base URL may be plain `http:` only on a loopback host. Enrol TOTP for the seed owner first (section 4, step 3); an owner without it is stopped at the password step.

Play the client with a throwaway script in the scratch directory (not in the repository). It needs three things, the way `server/testing/oauth-connection.ts` does them:

1. **Print an authorize URL** with a fresh PKCE verifier and state (keep both in a file): `<base>/api/auth/oauth2/authorize?response_type=code&client_id=…&redirect_uri=…&scope=send read offline_access&state=…&resource=<base>/api/mcp&code_challenge=…&code_challenge_method=S256`. Open it with `playwright-cli goto`.
2. **Exchange a code**: `POST <base>/api/auth/oauth2/token`, form-encoded, `grant_type=authorization_code`, the code, the verifier, the same `redirect_uri`, `client_id` and `resource`.
3. **Call a tool**: `POST <base>/api/mcp` with `Authorization: Bearer <access token>`, `Accept: application/json, text/event-stream` and a JSON-RPC `tools/call` for `whoami`. A refresh is the token route with `grant_type=refresh_token`.

What to look at: no session → `/oauth/login`, password and code → `/oauth/consent`; a first connection has only `send` ticked and no recipients; Allow and Deny send the browser to the client's redirect (with `code` and `state`, or with `error=access_denied`); a second authorization while signed in goes straight to the consent page and says "already connected"; ticking `read` with `send` shows the warning; Disconnect on the connection's page makes the token 401 and the next consent page says "disconnected"; Audit filters by `oauth.consent`, `oauth.deny` and `oauth.revoke`.

Gotchas:

- **Nothing listens at the redirect, so the browser shows Chromium's error page, and `location.href` then reads `chrome-error://chromewebdata/`**, not the callback. Run a tiny loopback listener on the redirect's port that appends each request's URL to a file, and read the code from there. Chromium also asks it for `/favicon.ico`, and an error page left open reloads itself once the port answers, so take the last line that holds `/callback`.
- **A sign-in link to test "already signed in"**: `curl -s -o /dev/null -w '%{redirect_url}' -H 'accept: text/html' '<authorize URL>'` gives the `/oauth/login?…` address without a session. Opened in the signed-in browser, the page goes straight on to the consent page.
- **A second, signed-out browser** is `playwright-cli -s=anon open <url>`; use it to check that `/oauth/consent` without a session lands on `/oauth/login` with the same query.
- **An expired or tampered link**: change `state` in a sign-in URL (refused at the password step) or `exp` (the page says so at once); change `scope` in a consent URL (describe refuses it).
- **A reconnect in the same second as a disconnect** gets a token that is refused (it fails closed); wait a second between the two.
- **The `disconnected` answer** comes only from a disconnect during the approval itself. To see how the page shows it, answer the consent route with `page.route` in `run-code`: `async page => { await page.route('**/api/owner/oauth/consent', r => r.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: { code: 'disconnected', message: 'x' } }) })) }`.
- **The library limits sign-in attempts per address too**, so a page full of wrong passwords on `/oauth/login` shows "Too many attempts. Try again in N seconds."

## 6. Gotchas

- **Sign-in is limited to 5 attempts a minute** per address on each of the sign-in, code and change-password routes. After a few wrong tries, wait 60 seconds. Restarting the server clears it.
- **A TOTP code can be used more than once** within its 30-second step (and the step either side of it): the library does not remember used codes. A backup code works once.
- **The audit's client address is empty on the dev server.** Nuxt's dev server hands requests to the app over a channel with no peer address, so the gate has no address to record. The built server records it. Do the audit check on the built server.
- **Chromium logs every 4xx as a console error** ("Failed to load resource"). A 401 from `GET /api/owner/me` before sign-in, and the 400s from deliberate wrong passwords, are expected. Anything else is not.
- **The browser refuses a markup email** (`<b>x</b>@example.com`) before it is sent. To see markup in the audit's failed sign-ins, post it with `curl` (with `Origin: <base>`); the server refuses it as an invalid email and records the attempt.
- **Only the first page of Audit adds an audit row** (`owner.audit_read`); the keys list, a key's page, Status and paging the audit log add none. Paging needs more than 50 rows, so make more through `eval`, for example by changing a key's limit in a loop with `fetch('/api/owner/callers/<id>', { method: 'PATCH', ... })` (each change is one row).
- **The `requests` command forgets earlier pages**; check each page's origins with `eval`, as above.
- **Reading the clipboard is refused in the automated browser**, though writing works: read a copied key from its field instead.
- **A stale session cookie** (`playwright-cli cookie-set better-auth.session_token stale --domain=<host> --path=/`) should give one 401 and land on the sign-in page. The answer neither expires the cookie nor counts it against the address: a request with a session cookie that does not resolve is refused exactly like one with no cookie. Over `https:` the cookie is named `__Host-homeline.session_token`.
- **Stopping `pnpm dev` with `pkill -f "nuxt dev"` can leave a child `nuxt.mjs dev` listening.** Check `lsof -iTCP:<port> -sTCP:LISTEN` and kill what is left.
- **Keep the pseudo-terminal's carriage returns out** of passwords you capture from `owner create` (see above).

## 7. Clean up

Close the browser (`playwright-cli close`), stop the server (and check nothing still listens on the port), and delete the throwaway data directory, the scratch directory's `.playwright-cli/`, and any keys, secrets, backup codes and screenshots you saved there. Never add screenshots or the data directory to the repository.
