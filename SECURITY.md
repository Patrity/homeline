# Security

Homeline holds the password to a BlueBubbles server and can send iMessages from the account behind it. Please report anything that lets a caller do more than its key or connection allows, read what it should not, or get past the owner's sign-in.

## Reporting a vulnerability

Use GitHub's private reporting: the **Security** tab of this repository, then **Report a vulnerability**. Please do not open a public issue for it.

Say what you found, how to reproduce it, and which commit you tested. You will get an answer when the report has been read; there is no fixed response time, since this is a one-person project.

## Supported versions

Only the latest commit on `main` gets fixes. There are no release branches.

## Out of scope

- Problems in BlueBubbles Server itself, including its unauthenticated Private API helper port ([BlueBubbles issue #864](https://github.com/BlueBubblesApp/bluebubbles-server/issues/864)). Report those upstream. Homeline's README, under "Requirements", says how to keep BlueBubbles off the network.
- A deployment that exposes Homeline without a reverse proxy that terminates TLS, or that lists a reverse proxy it does not control in `HOMELINE_TRUSTED_PROXIES`.
