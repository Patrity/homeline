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

Homeline is not affiliated with BlueBubbles or Apple.
