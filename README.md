# Hopwire CLI

Record, share and replay the HTTP traffic of your local services. This repository holds the code that runs on your
machine: the `hopwire` command line tool, the local inspector and the protocol they share.

- **Private mode** (no account): every request that reaches your local service is recorded in a local traffic log and
  shown in the inspector at `http://127.0.0.1:4040`. Share the log with teammates directly, peer to peer and end-to-end
  encrypted, so they can watch it live and replay requests against their own `localhost`.
- **Public mode** (free account): a public HTTPS URL for your local service, for webhooks and demos.
- **Coding agents**: `hopwire mcp` lets a coding agent on your machine find, read and replay captured requests.

Requires Node.js 20 or newer. With Homebrew: `brew install hopwire-to/tap/hopwire`.

```bash
npm install -g hopwire
hopwire http 3000            # record and inspect the traffic of the service on port 3000
hopwire http 3000 --share    # let teammates watch and replay it, peer to peer
hopwire login                # once, for public URLs
hopwire http 3000 --public   # a public HTTPS URL for the service
```

Documentation: [hopwire.to/docs](https://hopwire.to/docs), also in [`docs/`](docs/).

## What is in here

| Path                | What                                                                                                      |
| ------------------- | --------------------------------------------------------------------------------------------------------- |
| `apps/cli`          | The `hopwire` command: interceptor, traffic log, P2P engine, edge bridge, inspector server, `hopwire mcp` |
| `apps/inspector`    | The inspector in the browser (Vue 3, Tailwind CSS), served by the CLI on `127.0.0.1`                      |
| `packages/protocol` | Frames and schemas shared by the CLI and the edge                                                         |
| `docs`              | The user documentation of [hopwire.to/docs](https://hopwire.to/docs)                                      |

The hosted edge behind public URLs and the account service are not part of this repository.

## Build and test

```bash
npm ci
npm run build      # protocol, inspector, then the CLI (apps/cli/dist/bin.js)
npm run lint && npm run format:check && npm run typecheck && npm test
```

The tests that run the CLI against the hosted edge are not part of this repository.

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md). Report security issues to security@hopwire.to, not in public issues; see
[SECURITY.md](SECURITY.md).

## Licence

Apache License, Version 2.0: see [LICENSE](LICENSE) and [NOTICE](NOTICE). The inspector's build contains third-party
software and fonts (Vue, Tailwind CSS, JetBrains Mono, Space Grotesk); their licences are in
`apps/cli/dist/inspector/THIRD-PARTY-NOTICES.txt` after a build.

"Hopwire" and the Hopwire logo are not covered by the licence. A fork or a modified build needs a name of its own.
