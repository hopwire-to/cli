# Hopwire documentation

Hopwire is a Layer 7 HTTP and webhook gateway for developers. It records every request and response that reaches a local service, lets teammates watch and replay that traffic over P2P, and can give the service a public HTTPS address.

Private mode: No account, no servers of ours, end-to-end encrypted between you and the teammates you choose.

With `--log <path>` Hopwire also shows the new entries of the service's own log file (for example `storage/logs/laravel.log`) next to the request they were written during. They stay on your machine, and the edge never sees them. With `--share-logs`, teammates also see new entries of the log files you name.

## Pages

| Page | What it covers |
| --- | --- |
| [Getting started](./getting-started.md) | Install, start a first tunnel, send a request, open the inspector |
| [CLI reference](./cli-reference.md) | Every command, option, environment variable, output line and exit code |
| [hopwire.yaml](./hopwire-yaml.md) | The project config of `hopwire up`: every field, its rule and its error message |
| [Inspector](./inspector.md) | The local web UI and its API: list, filters, Replay, Edit & Replay, watch mode, application logs |
| [Coding agents](./coding-agents.md) | `hopwire mcp`: let Claude Code, Cursor or Codex find, read and replay captured requests |
| [For AI assistants](./ai-setup.md) | A factsheet to hand to an AI assistant: what Hopwire is, which command fits which goal, setup, and the rules to follow |
| [Private mode](./private-mode.md) | `--share`, `--allow`, `--share-logs`, `hopwire id`, `hopwire connect`, `hopwire watch`, what others can see |
| [Public mode](./public-mode.md) | Login, `--public`, subdomains, Basic Auth, the edge, headers, timeouts, WebSockets, error answers |
| [Security and privacy](./security-and-privacy.md) | What is stored where, what the edge and the control plane see and log, threat model |
| [Troubleshooting](./troubleshooting.md) | Every message of the CLI, the edge and the inspector, with cause and fix |

## Conventions

- Defaults used in examples: entry point `http://127.0.0.1:4041`, inspector `http://127.0.0.1:4040`, local service on port 3000. Second instances use `--listen 4051 --inspect 4050`; `hopwire connect` examples use `--port 5000`.
- `<log-key>` and `<peer-key>` stand for 64 hexadecimal characters. Example keys are the same on every page: peer key `a3f9c2e1...abcd`, log key `5d1f0c7a...9d1f`, the teammate's own key `7c0e5a1d...b3c4`.
- Domains: `hopwire.to` for the website, these docs and the control plane, all on one host (`https://hopwire.to`, the account pages behind sign-in), and mail; `hwr.sh` for public tunnels (`https://<name>.hwr.sh`) and the edge (`wss://edge.hwr.sh`). The website, these docs and the account pages are live on `hopwire.to`, the edge on `hwr.sh`, and the CLI is on npm as `hopwire` (open source under Apache-2.0, together with the inspector and the protocol, at [github.com/hopwire-to/cli](https://github.com/hopwire-to/cli)).
- Plans, limits, organisations and billing are built and described as they work. Public tunnels of a logged-in CLI run under the plan of their organisation; private mode is never counted and has no limits.

## Licence

These docs are licensed under the Apache License, Version 2.0, like the CLI, the inspector and the protocol they describe. The name "Hopwire" and the logo are not covered by it.

## Verification

Verified against commit `7f8ae20` (CLI version `0.1.0`): commands, options, defaults, messages, paths, ports, headers and behaviour were checked against `apps/cli`, `apps/edge`, `apps/inspector`, `packages/protocol`, `app/`, `routes/` and `config/` at that commit. The passages on plans, limits, organisations, the fixed URL and billing were rewritten against `apps/cli`, `apps/edge`, `app/` and `config/hopwire.php` at commit `442371b`.
