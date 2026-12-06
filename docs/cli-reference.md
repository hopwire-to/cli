---
title: CLI reference
description: Every hopwire command, argument, option and environment variable, with defaults, output, examples and exit codes.
---

# CLI reference

The binary is `hopwire`. It needs Node.js 20 or newer. This page describes version `0.1.0`.

```text
hopwire <command> [options]
```

| Command | What it does |
| --- | --- |
| [`hopwire http <port>`](#hopwire-http) | Forward a local entry point to `http://127.0.0.1:<port>`, log every exchange and show the traffic in the inspector |
| [`hopwire init`](#hopwire-init) | Write a commented `hopwire.yaml` for `hopwire up` by answering a few questions, or from flags with `--yes` |
| [`hopwire up`](#hopwire-up) | Start every service of `hopwire.yaml`: one traffic log and one inspector for all |
| [`hopwire id`](#hopwire-id) | Print the public key of this machine |
| [`hopwire rotate`](./private-mode.md#new-keys-hopwire-rotate) | New peer key and new log key for this machine, for when a key went to the wrong person; the traffic history is kept |
| [`hopwire connect <peer-key>`](#hopwire-connect) | Reach a teammate's shared service on `127.0.0.1:<port>` |
| [`hopwire watch <log-key>`](#hopwire-watch) | Follow a teammate's shared traffic log live in the inspector |
| [`hopwire login`](#hopwire-login) | Sign in through the browser (or paste a token) and store an API token of the control plane on this machine, for public mode |
| [`hopwire logout`](#hopwire-logout) | Remove the stored API token from this machine |
| [`hopwire profiles`](#hopwire-profiles) | List the logins on this machine, one profile per organisation, and which one is current |
| [`hopwire use <profile>`](#hopwire-use) | Make another profile the current one |
| [`hopwire doctor`](#hopwire-doctor) | Print a report about this installation, to read or to paste into a bug report. It is sent nowhere |
| [`hopwire mcp`](#hopwire-mcp) | An MCP server for a coding agent on this machine: it reads and replays the traffic of a tunnel on the same data directory |

Running `hopwire` without a command prints the help.

## Modes

**Private mode** is the default. No account, no servers of ours, end-to-end encrypted between you and the teammates you choose. Without `--share` nothing leaves the machine at all: only loopback ports are opened. With `--share`, the nodes of the DHT see IP addresses and keys, and teammates who hold the log key see everything the log captured.

**Public mode** (`--public`, or `public: true` in `hopwire.yaml`) serves the service under a public URL through the edge. It needs an account (`hopwire login`). Requests pass through the edge.

Private mode never reads the edge URL, the token or the stored account. The exceptions are `--team` and `--relay` (Team plan). `--team` reads the stored account and asks its control plane for the keys of your team's machines; your traffic still passes no server. `--relay` (turns on `--team`) also gets short-lived relay tokens from the control plane, and a connection that cannot be made directly goes through the edge of the account as end-to-end encrypted bytes the edge cannot read. Direct P2P is always tried first.

## Global options

These work with every command.

| Option | Default | Description |
| --- | --- | --- |
| `--data-dir <path>` | `$HOPWIRE_HOME`, or `~/.hopwire` | Where identity, traffic log and the API token are stored |
| `--profile <name>` | `$HOPWIRE_PROFILE`, or the current profile | Use the login of this profile for this command only. See [Profiles](#profiles) |
| `-h`, `--help` | | Show the help and exit: after a command (`hopwire http --help`) its options in a line each with examples, otherwise every command on one screen. `hopwire help <command>` is the same, and `hopwire help --all` prints every option with its full text on one page |
| `--version` | | Print the version and exit |

Options can stand before or after the command and its argument. A value that starts with a hyphen has to be written as `--option=<value>`.

An option that belongs to another command is refused: `hopwire id --share` fails with `--share is not an option of hopwire id`.

## Environment variables

| Variable | Read by | Description |
| --- | --- | --- |
| `HOPWIRE_HOME` | every command | The data directory, when `--data-dir` is not given. Set but empty counts as not set |
| `HOPWIRE_EDGE_URL` | `hopwire http --public` | The URL of the edge, instead of the one the control plane named at `hopwire login` (required with `HOPWIRE_DEV_TOKEN`): `ws://` or `wss://` without a path. `ws://` is only accepted for an edge on this machine (`127.x.x.x`, `localhost`, `[::1]`), because the token travels in a header of the connect request. `hopwire up` does not read it; it takes `edge.url` from the file |
| `HOPWIRE_DEV_TOKEN` | `hopwire http --public`, `hopwire up` | The dev token of a local edge (the `HOPWIRE_DEV_TOKEN` in its `.dev.vars`). With it a local edge can be used without an account |
| `HOPWIRE_PROFILE` | every command that reads the account | The profile to use when `--profile` is not given. Set but empty counts as not set |
| `HOPWIRE_TOKEN` | `hopwire login` | The API token to store (in the profile `hopwire login` stores into), instead of the browser login or the prompt. No other command reads it |
| `HOPWIRE_DHT_BOOTSTRAP` | `http --share`, `up` with `p2p.share`, `connect`, `watch` | Comma-separated `host:port` list of a DHT to join instead of the public one, for example `127.0.0.1:49737`. A switch for development and tests. It is not a product setting and is not part of `--help` |

How the token of a public tunnel is chosen:

- `hopwire http --public`: when `HOPWIRE_DEV_TOKEN` is set and not empty, it is used and the stored account is not read. Otherwise the account of `hopwire login` is used.
- `hopwire up`: with `controlPlane.url` in the file the account of `hopwire login` is used and `HOPWIRE_DEV_TOKEN` is ignored. Without it `HOPWIRE_DEV_TOKEN` is required.

## The data directory

`~/.hopwire` by default. It is created on first use, readable for its owner only (mode `0700`).

| Entry | Content |
| --- | --- |
| `identity.json` | The key pair of this machine (mode `0600`). Created on first use by `hopwire id`, `connect`, `watch`, and by `http` and `up` when they share |
| `store/` | The traffic log. One log per data directory, shared by all runs and all services |
| `config.json` | The logins of `hopwire login`, one per profile (API token, URL of the control plane, edge, the organisation's name and plan), and which profile is current (mode `0600`) |
| `holder.json` | While a tunnel or watcher runs: its process id and when it took the directory (mode `0600`), removed when it stops. The next start uses it to name the tunnel that holds the directory, and `--force` to stop it |

One data directory serves one running tunnel or watcher at a time. A second one fails with a sentence that names the one that holds it:

```text
The data directory /home/you/.hopwire is in use by node /usr/local/bin/hopwire http 3000 --share (process 48211, since 28/11/2026, 14:59:40); stop that one, start with --force to stop it, or choose another directory with --data-dir <path>.
```

`--force` (on `hopwire http`, `up` and `watch`) stops that tunnel the way Ctrl+C does, waits up to 15 seconds for it to close its log, and starts in its place:

```text
Stopped      node /usr/local/bin/hopwire http 3000 --share (process 48211, since 28/11/2026, 14:59:40), which held /home/you/.hopwire
```

It stops only a tunnel it can be sure of: one that recorded itself in `holder.json` and that `ps` still shows as that hopwire process, started before the record. A tunnel of a version before `--force`, a process id that now belongs to another program, and Windows are refused with a sentence instead. To run two at once, give one of them its own directory with `--data-dir`. A separate directory has a separate identity and a separate log.

---

## hopwire http

```text
hopwire http <port> [--listen <port>] [--inspect <port> | --no-inspect] [--name <service>]
                    [--share [--allow <pubkey>]... | --share --team [--relay]] [--public [--subdomain <name>]]
                    [--log <path>]... [--share-logs] [--log-request-id]
```

Opens an entry point on `127.0.0.1` and forwards every request to `http://127.0.0.1:<port>`. Each exchange is written to the traffic log, printed as one line and shown in the inspector. Request and response bodies are captured up to 2 MB each; larger bodies are still forwarded in full. With `--log`, new entries of the service's own log file are shown next to the traffic (see [Log files](#log-files)).

Without `--share` and `--public`, nothing but loopback is opened.

### Argument

| Argument | Description |
| --- | --- |
| `<port>` | Port of the local service, 1 to 65535. Required |

### Options

| Option | Default | Description |
| --- | --- | --- |
| `--listen <port>` | `4041` | Loopback port of the entry point. `0` picks a free one |
| `--inspect <port>` | `4040` | Loopback port of the inspector. `0` picks a free one |
| `--no-inspect` | off | Run without the inspector. Cannot be combined with `--inspect` |
| `--name <service>` | `default` | Service name written to the traffic log. 1 to 255 bytes without control characters. A teammate asks for the service by this name |
| `--share` | off | Let teammates reach the service (`hopwire connect`) and follow the traffic log (`hopwire watch`) directly over P2P. The log holds headers and bodies as captured, including credentials |
| `--allow <pubkey>` | every key | With `--share` only: only this public key may connect or watch. Can be given several times. 64 hexadecimal characters, as `hopwire id` prints them |
| `--team` | off | With `--share` only: only machines of the members of your organisation may connect or watch. Needs the Team plan and `hopwire login`. The control plane of the account gets the public key of this machine and names the keys of the team; the list is fetched again about once a minute. Cannot be combined with `--allow`. See [Private mode](./private-mode.md#share-with-your-team-only---team) |
| `--relay` | off | With `--share` only, turns on `--team` (Team plan): teammates whose network allows no direct P2P connection (UDP blocked, or both sides behind a strict NAT) come in through the relay of your account's edge, end-to-end encrypted; the edge sees addresses, your organisation, keys and byte counts, never content. Direct P2P keeps working next to it. Giving `--team` as well is not needed; `--relay` without `--share` or together with `--allow` is refused. See [Private mode](./private-mode.md#through-the-relay-of-the-edge---relay) |
| `--public` | off | Serve the service under a public URL through the edge. Needs an account (`hopwire login`; the edge is the one its control plane named) or, for a local edge, `HOPWIRE_EDGE_URL` and `HOPWIRE_DEV_TOKEN` |
| `--force` | off | When another tunnel holds the data directory, stop it as Ctrl+C does and start in its place (see [The data directory](#the-data-directory)) |
| `--no-agent` | the socket is on | Do not let a coding agent on this machine read the traffic. By default it can, through `hopwire mcp` and a socket only your user can open (`<data directory>/run/agent.sock`); nothing reads it until you register `hopwire mcp` with an agent, and what the agent reads goes to its model provider. See [Coding agents](./coding-agents.md) |
| `--no-ws-capture` | messages are recorded | Log the handshake of a WebSocket but not its messages. By default both directions are recorded, up to 64 KiB per message and 2 MB or 10,000 messages per WebSocket |
| `--allow-agents` | off | With `--share` only: mark every exchange captured from now on, so teammates who watch with `hopwire watch --agent` let their coding agents read and replay them. Exchanges captured without it stay closed to agents. With `--share-logs` it marks the log entries too. See [Coding agents](./coding-agents.md#a-teammates-log) |
| `--agent` | off | Require the agent socket: stop when it cannot open. Without it a tunnel whose socket cannot open runs without one and prints `Agent        off: ...` |
| `--subdomain <name>` | the fixed `t-...` URL of your organisation | With `--public` only: a subdomain your organisation reserved in the control plane. 3 to 63 lowercase letters, digits or hyphens; must not start or end with a hyphen, must not start with `t-`, and must not be a reserved name (`www`, `api`, `app`, `edge`, `admin`, `mail`, `status`, `docs`, `hopwire`) |
| `--log <path>` | none | Follow a log file of the service, for example `storage/logs/laravel.log`, and show its new entries next to the traffic, linked to the requests they were written during. Nothing written before the start is read, and Hopwire never writes to the file. A `*` in the file name (not in a directory of the path) follows the newest matching file, for example `storage/logs/laravel-*.log`. Can be given several times. The entries stay on this machine unless `--share-logs`. See [Log files](#log-files) |
| `--share-logs` | off | With `--share` and `--log` only: teammates who watch the log also see the new entries of the `--log` files (their coding agents only with `--allow-agents`). Logs often hold secrets and other people's data. Neither the edge nor the control plane ever sees them |
| `--log-request-id` | off | With `--log` only: every request forwarded to the service carries the header `X-Hopwire-Exchange-Id`. A service that writes it into its log gets exact links when requests overlap. It changes what reaches the service, so it is off by default |
| `--webhook-secret <provider>=<VARIABLE>` | none | Check the signatures of a provider's webhooks with the signing secret held in that environment variable, and show the result next to each request (see [Output](#output)); a coding agent's test webhooks (`hopwire_send_webhook`) are signed with it too. Providers: `stripe`, `github`, `gitlab`, `shopify`, `slack`, `svix`, `paddle`, `linear`. Can be given several times. The secret is never read from the command line and stays on this machine |

Without `--subdomain`, a logged-in tunnel is served under the fixed URL of its organisation, the same on every start. With `HOPWIRE_DEV_TOKEN` the CLI makes up a random name instead, new on every start: `t-` followed by 12 characters.

### Output

Startup lines, in this order. Lines that do not apply are left out.

```text
Mode         private (local only, no network connection beyond loopback)
Forwarding   http://127.0.0.1:4041 -> http://127.0.0.1:3000
Traffic log  <log-key> (0 exchanges)
Inspector    http://127.0.0.1:4040/<key>
```

The `Mode` line is one of:

| Started with | Line |
| --- | --- |
| neither | `Mode         private (local only, no network connection beyond loopback)` |
| `--share` | `Mode         private (direct P2P: no account, no servers of ours, end-to-end encrypted between you and the teammates you choose)` |
| `--share --team` | `Mode         private (direct P2P with your team only: end-to-end encrypted, your traffic passes no server; the control plane of your account names the keys of the team)` |
| `--public` | `Mode         public (public URL through the edge; needs a token, requests pass through the edge)` |
| both | `Mode         public and private P2P (public URL through the edge, plus direct P2P with the teammates you choose)` |
| `--public --share --team` | `Mode         public and private P2P (public URL through the edge, plus direct P2P with your team only)` |

When no DHT node answers while the keys are announced (a network that drops UDP), a line follows that teammates will not find this machine over P2P: `Network      no DHT node answered from this network (UDP blocked?), so teammates will not find this machine over P2P. On the Team plan restart with --team --relay; without it, use public mode (--public). hopwire doctor --network says more` (with `--team`: `restart with --relay`; with `--relay`: `; they reach it through the relay`). See [Troubleshooting](./troubleshooting.md#when-sharing-starts).

With `--relay` a `Relay` line follows: `Relay        on: teammates without a direct connection reach this machine through the edge at <edge>; the edge sees addresses, your organisation, keys and byte counts, never content`, or `Relay        not connected yet (<problem>); trying again, direct P2P works meanwhile`. When the first teammate comes in through the relay, the tunnel prints once:

```text
Mode         private, relayed (P2P with your team through the relay of the Hopwire edge: end-to-end encrypted, the edge passes on bytes it cannot read; the control plane of your account names the keys of the team)
```

With `--public` a `Public URL` line follows `Forwarding`. When the subdomain has custom domains (Pro and Team plans), the line names them first and the hwr.sh URL after "also", for example `Public URL   https://api.example.com (also https://myapp.hwr.sh)`; it is printed once, at the start. A logged-in tunnel adds a `Usage` line after it (see [Plans, limits and usage](#plans-limits-and-usage)). With `--share` a `Peer key` line and a `Notice` line follow `Traffic log`:

```text
Peer key     <public key of this machine>.<secret>
Notice       The shared log contains headers and bodies as captured, including credentials. It is the whole log of this data directory, earlier runs included. Anyone with the log key can read it, and anyone with the whole peer key can reach the service (the part after the dot is its secret; the nodes of the DHT see only the part before it); restrict both with --allow <pubkey>.
```

With `--allow` the notice ends with `Only the one allowed key can read it or reach the service.` (or `Only the 2 allowed keys ...`). With `--team` it ends with `Only machines of the members of <organisation> can read it or reach the service (3 keys now; the list follows the team).`

The number in `Traffic log` is what the log already held at the start. The log of a data directory keeps the exchanges of earlier runs.

With `--log` one `Logs` line per file follows, before `Inspector`: the name of the file and its path. A file that does not exist yet ends with `(waiting for the file)`. With `--share-logs` a second `Notice` line names the files whose entries teammates see:

```text
Logs         laravel  storage/logs/laravel.log
Notice       Teammates who watch this log see new entries of laravel.log. Logs often hold secrets and other people's data.
```

Piped, written to a file, or with `--plain`, Hopwire prints its startup lines and then a short `Next steps` block: where to send requests, what to send to whom (the public URL, or the `hopwire connect` and `hopwire watch` commands for a teammate with your keys filled in) and a link to the guide for that mode. `hopwire up`, `hopwire connect`, `hopwire watch` and `hopwire login` end with such a block too. That output is always plain text. Where Hopwire prints coloured lines on a terminal (`connect`, `login`, a start that fails), links are only sent to terminals known to support them (iTerm, VS Code, WezTerm, kitty, Ghostty, Windows Terminal, GNOME Terminal); elsewhere the URL is plain text, which most terminals open with Cmd+click or Ctrl+click, and `FORCE_HYPERLINK=1` or `0` overrides the guess.

### The full-screen view

In a terminal `hopwire http`, `hopwire up` and `hopwire watch` take the whole window once the tunnel runs, and give it back when they stop. `--plain`, `NO_COLOR`, a pipe or a file get the plain lines instead.

The first line says what runs: the entry point and where it leads, the public URL, and a dot each for the edge connection (public tunnels), the teammates who are watching or connected (shared tunnels) and the agent socket. The second line is the navigation:

| Tab | Key | What it holds |
|-----|-----|---------------|
| Requests | `1` | The requests as they arrive, the newest at the bottom: time, method, path, status, duration, response size and where each came from (`local`, `p2p`, `public`, `replay`; `ws` for a WebSocket). `hopwire up` puts the service in front |
| Share | `2` | What to send to whom: the public URL, and the `hopwire connect` and `hopwire watch` commands for a teammate with your keys filled in. Enter copies the picked one |
| Tools | `3` | `hopwire fix`, `snapshot`, `verify` and `chaos` and the setup command for a coding agent, each with a line about what it does. Enter copies the command, filled in for this tunnel, to run in a second terminal |
| Status | `4` | The facts of the start (mode, forwarding, keys, agent socket, log files, notices) for a shared tunnel who is connected right now (the start and end of each teammate's key, and whether they watch the log, are connected to the service, or both), and what happened since: the edge connection lost and back, teammates coming and going, limits. A dot marks the tab while a problem has not been looked at |
| Settings | `5` | Who reaches the service and what is recorded, a row each (`hopwire http` and `hopwire up`). See below |
| Help | `?` | The keys |

The last two lines show what came in and what just happened, and the keys of the view that is open.

A request a webhook provider sent (Stripe, GitHub, GitLab, Shopify, Slack, Linear, Paddle, PayPal, Twilio, Svix) shows the provider and the event next to its path, read from its headers and body on your machine. With `--webhook-secret <provider>=<VARIABLE>` (or `services.<name>.webhooks` in `hopwire.yaml`), each webhook of that provider also shows whether its signature is valid (✓), wrong (✗) or could not be checked (?); the opened request says why. The secret is read from that environment variable, never from the command line, and stays on your machine. For GitLab, name either the webhook's signing token (`whsec_...`, GitLab 19.0 and later, checked against `webhook-signature`) or its secret token (compared with `X-Gitlab-Token`); a webhook that carries both is checked against the one you named. After a replay one line says what changed against the original: status, body and duration. When a request that failed passes on replay, the line says `Fixed`, with the try it took, and the row of the failed request gets a ✓. The first webhook of a provider in a run is announced once (`First Stripe webhook of this run: invoice.paid`).

Keys in the Requests tab:

| Key | What it does |
|-----|--------------|
| ↑ and ↓ | Pick a request. While one is picked the list stands still, and the footer counts the requests that came in below. Page up, Page down and Home move further |
| End, `g` or Esc | Follow the newest request again. Esc a second time clears the filter |
| `n` | Picks the next failed request (status 400 and above), from the top again after the last one. In an opened request it opens the next failed one |
| Enter | Opens the picked request (or the newest): Request and Response with all headers and the whole body, Messages for a WebSocket, Logs with `--log`. Tab moves between them, ↑ and ↓ scroll, Esc goes back to the same row. Values of `Authorization`, `Cookie` and similar headers are shortened. In a window of 140 columns or more the request opens beside the list |
| Space | The actions for the request, in words: Replay, Fix until it passes, Copy as curl, Open in the inspector |
| `r` | Replays the request, as the inspector's Replay button does |
| `f` | Copies `hopwire fix <id>` for the request, to run in a second terminal |
| `y` | Copies the request as a `curl` command to the entry point on this machine (the replay target with `hopwire watch`). The footer names any `Authorization` or `Cookie` header it carries, and says so when the body had to be left out |
| `i` | Opens the request in the inspector |
| `/` | Filters the list by text: path, method, status, provider, event, service |
| `e` | Shows failed requests only (status 400 and above), and all again |
| `o` | Opens the inspector in your browser |
| `c` | Copies the public URL (a tunnel with a public URL only) |
| ← and → | The tab before and after |
| `q` or Ctrl+C | Stops, as Ctrl+C always does. The terminal then shows a few lines about the run: how many requests and how long it ran, the endpoint that was called most, the slowest request, and how many failed requests passed on replay |

The Settings tab shows every setting of a running tunnel and changes it, a row each:

| Row | What it is | How it is changed |
|-----|------------|-------------------|
| Name | The label of the service in the log and the inspector, and what a teammate passes to `--service` | A typed name |
| Public URL | A public HTTPS address through the edge; per service with `hopwire up` | On or off |
| Subdomain | The name the public URL is served under; `fixed URL` is the URL of your organisation | A typed name your organisation reserved; empty takes the fixed URL |
| Basic Auth | Whether the edge asks public requests for a user and a password; shows `on (user <name>)`, never the password | A user and a password; the password is shown as dots while you type and nowhere afterwards. Can be turned off |
| Log files | The log files of the service that are followed (`--log`) | Add a path, remove one |
| Share with teammates, Team only, Relay | Who reaches the service over P2P | On or off |
| Allowed keys | The only keys that may connect and watch (`--allow`); `everyone` without a list | Add a key (what `hopwire id` prints on the teammate's machine), remove one |
| WebSocket messages, Coding agents | What is recorded, and whether a coding agent on this machine reads it | On or off |

Between the rows the tab shows what is set when the tunnel is started and is not changed here: the entry point and the local service it forwards to, the custom domains of the service (managed in your account on the website), and the inspector's address.

A row that needs another setting says so (`needs sharing`, `needs the public URL`). Enter on a row opens a box that says what the change does, and for a change that opens the service, to whom; it takes what has to be typed and checks it before anything happens. Then it asks:

| Choice | What happens |
|--------|--------------|
| For this run | The tunnel restarts with the new setting. The next start is as before |
| Save to `hopwire.yaml` | The same, and the setting is written to the file. With `hopwire up` that is the file it started from: only the keys that changed are written, and everything else in the file, comments included, stays as it is. With `hopwire http` there is no file: saving creates `hopwire.yaml` in the working directory, with the text `hopwire init` writes and the settings of this run, to start with `hopwire up` from then on. An existing file is never replaced |
| Cancel | Nothing |

A saved Basic Auth password never goes into `hopwire.yaml`: the file gets `user:${HOPWIRE_BASIC_AUTH_<SERVICE>}` (the service name in capitals, other characters as `_`), and the box names the variable to set before the next start. The running tunnel keeps the password you typed. "For this run" keeps it in memory only. Webhook signing secrets are not set here: the file names the environment variable that holds them.

The view stays open while the tunnel restarts, with its list, and the traffic log is the same; a request that arrives in that second or two fails, and the inspector gets a new address (its key is new on every start; `o` opens it). A change the tunnel cannot start with (no login for a public URL, a plan without Team) is not made: the tunnel runs on as it was and the tab says why. `s` saves the settings that run now, `u` undoes the last change. Ports, the target of a service and the inspector are not changed here: they are set when the tunnel is started.

The mouse works too: click a tab, a request (a second click opens it), a key in the last line, an entry of the actions menu, or the public URL in the first line, which opens in the browser; the wheel scrolls. While the view runs, selecting text with the mouse needs the modifier key of the terminal: Option in iTerm and Apple Terminal, Shift in most others.

A shared tunnel also prints a `Peer` line when a teammate starts or stops watching the log, or connects with `hopwire connect`, with the start and end of the key of their machine (what `hopwire id` prints there).

After startup, one line per exchange: method, path, status, duration.

```text
GET     /health  200  3ms
POST    /webhooks/stripe  500  41ms
```

While a public tunnel runs, changes of the connection to the edge are reported:

```text
Edge         connection lost; the public URL is offline, next attempt in 0.5 s
Edge         connected again; the public URL is served
```

The CLI reconnects by itself. The wait doubles from 0.5 s up to 30 s.

A public tunnel of a logged-in user can end its startup lines with one more:

```text
Update       hopwire 0.2.0 is out (this is 0.1.0); install it with: npm install -g hopwire
```

The CLI did not ask for this and sent its version nowhere: the control plane names the newest release in its answer to the connect token request the tunnel makes anyway, and the CLI compares on your machine. The line appears once per start, and never in private mode or with a dev token. See [No telemetry](./security-and-privacy.md#no-telemetry).

When the local service cannot be reached, the client gets `502` with the body `Hopwire: the local service did not answer (<code>)`, for example `(ECONNREFUSED)`. That exchange is written to the traffic log like any other. The body `Hopwire: the request could not be forwarded` is reserved for a request the CLI could not carry through at all.

### Log files

`--log <path>` follows a log file of the service while the tunnel runs and shows its new entries in the inspector, next to the request they belong to. A path is resolved against the working directory.

- **New entries only.** Following starts at the end of the file. Nothing written before the tunnel started is read, and Hopwire never writes to the file.
- **Entries, not lines.** A line that starts with a timestamp (`[2026-11-30 12:00:00]`, `2026-11-30T12:00:00`, `[30-Nov-2026 ...`) or with `{` starts an entry; the lines after it, such as a stack trace, belong to it. In a file where no line starts like that, every line is an entry. An entry ends at the next start, or after 250 ms without new bytes. Bytes that are not UTF-8 are shown as `U+FFFD`.
- **Names.** The name of a file is its file name without the extension: `laravel` for `storage/logs/laravel.log`. Two `--log` files with the same name are refused; name them under `logs:` in `hopwire.yaml`.
- **A `*` in the file name** follows the newest matching file by modification time, for example `storage/logs/laravel-*.log` for Laravel's daily channel. A `*` in a directory of the path is refused.
- **Rotation.** Following survives a file that is emptied, renamed and created again, or deleted (it waits for it to come back). A file that does not exist at the start is read from its start once it appears. The file is looked at every 100 ms, which also works over Docker bind mounts on macOS.
- **Limits.** An entry is captured up to 16 KiB (the rest is cut and the entry marked as truncated), a file up to 10 MB per run and 200 entries per second. What the limits leave out is counted, and the terminal says so once per file.
- **Links.** Each entry is linked to the requests of its service that were in flight when it was read; when none was, to one that ended within the last 250 ms (handlers that log after the response). An entry read while several requests were in flight is linked to all of them and marked as ambiguous. Entries written between requests (queue workers, the scheduler) are linked to nothing and show only in the inspector's log pane.
- **Exact links.** With `--log-request-id`, every request forwarded to the service carries `X-Hopwire-Exchange-Id: <id>`; the recorded request stays as the client sent it, and a header of that name the client sent is replaced. An entry whose text contains a known exchange id is linked to that exchange alone. In Laravel, a middleware that you register for local development only can add it to every entry: `Log::withContext(['hopwire' => $request->header('X-Hopwire-Exchange-Id')]);`.
- **Who sees them.** Without `--share-logs` the entries stay on this machine: your inspector, and a coding agent on this machine through `hopwire mcp`. They are kept apart from the shared log and are never announced or replicated. With `--share --share-logs` they go into the shared log, so teammates who run `hopwire watch <log-key>` see them live; their coding agents read them only when you also start with `--allow-agents`. A restart without `--share-logs` stops sharing new entries; entries already shared stay with teammates who copied them, like traffic. The edge and the control plane never see log entries, in public mode too (with `--relay` shared entries cross the edge only as end-to-end encrypted bytes).

While the tunnel runs, one line about a followed file says what keeps it from being read:

```text
Logs         laravel: the file is gone; waiting for it to come back
Logs         laravel: cannot be read (EACCES); it is not followed until it is replaced
Logs         laravel: more than 200 entries in one second; the rest of such a second is counted, not captured
Logs         laravel: 10 MB captured in this run; further entries are counted, not captured
```

| Message | Cause |
| --- | --- |
| `--share-logs only works together with --share` | `--share-logs` without `--share` |
| `--share-logs only works together with --log <path>` | `--share-logs` without a file to share |
| `--log-request-id only works together with --log <path>` | `--log-request-id` without `--log` |
| `--log takes a * only in the file name, not in a directory of the path` | A `*` in a directory, such as `storage/*/laravel.log` |
| `Two --log files are both named laravel; give them names of their own under logs: in hopwire.yaml` | Two files with the same file name in different directories |

### Examples

Forward to a service on port 3000 and open the inspector on `http://127.0.0.1:4040`:

```bash
hopwire http 3000
curl http://127.0.0.1:4041/health
```

Other ports, a service name, no inspector:

```bash
hopwire http 8080 --listen 4051 --inspect 4050 --name api
hopwire http 8080 --listen 0 --no-inspect
```

Share with every teammate who has the keys, or with one key only:

```bash
hopwire http 3000 --share
hopwire http 3000 --share --allow 7c0e5a1d93b2f4486a7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c4
```

Public URL with your account, the fixed URL of your organisation or a reserved name:

```bash
hopwire login                                     # binds the account to the edge of its control plane
hopwire http 3000 --public
hopwire http 3000 --public --subdomain my-api
```

Show the new entries of Laravel's log next to the traffic, on this machine only, or also to teammates who watch:

```bash
hopwire http 8000 --log storage/logs/laravel.log
hopwire http 8000 --log 'storage/logs/laravel-*.log' --log-request-id
hopwire http 8000 --share --log storage/logs/laravel.log --share-logs
```

Public URL through a local edge (`npm run dev --workspace @hopwire/edge`) without an account:

```bash
HOPWIRE_EDGE_URL=ws://127.0.0.1:8787 HOPWIRE_DEV_TOKEN=<dev token of the edge> hopwire http 3000 --public
```

---

## hopwire init

```text
hopwire init [--config <path>]
hopwire init --service <name>=<port|url> [--service ...] [--public <name>] [--subdomain <name>=<sub>]
             [--share] [--team] [--allow-agents] --yes [--config <path>]
```

Writes a commented `hopwire.yaml` that `hopwire up` starts as it is. The text is checked with the same rules as `hopwire up` before it is written, so `init` cannot write a file that `up` refuses. Every field that was not asked is in the file as a comment with its default and one line about it.

- **Never overwrites.** An existing file is refused and stays as it is: `hopwire.yaml already exists; edit it, or remove it and run hopwire init again.`
- **Never writes a password.** `auth.basic` is only a commented placeholder under each public service, with the password as a reference to an environment variable: `# basic: user:${HOPWIRE_BASIC_AUTH_<SERVICE>}`.
- **Contacts nothing.** A public service gets `edge.url` and `controlPlane.url` of the account on this machine (`hopwire login`). The API token never goes into the file.
- **Leaves `.gitignore` alone.** One line says when git does not ignore the file.

### Questions

Asked on the terminal (stderr). The default is in brackets; Enter takes it. Ctrl-C or Ctrl-D writes nothing.

| Question | Default | Notes |
| --- | --- | --- |
| `Name of the service` | `web` | Names have to differ |
| `Port or URL of the service on this machine` | `PORT` of `.env`, else an explicit port in the `dev` or `start` script of `package.json` | A port (`3000` becomes `http://127.0.0.1:3000`) or an `http` URL on this machine without a path. No port is probed |
| `Serve it under a public URL?` | no | Only asked when this machine is logged in; otherwise one line names `hopwire login` |
| `Subdomain (empty: the fixed URL of your organisation)` | empty | Whether your organisation reserved it is checked by `hopwire up` |
| `Log file to show next to the traffic (empty for none)` | `storage/logs/laravel.log` for the first service when that file exists, else empty | Asked per service, after the public URL. `services.<name>.logs`; a `*` only in the file name |
| `Another service?` | no | Yes asks the questions above again |
| `Share with teammates over P2P (hopwire watch, hopwire connect)?` | no | `p2p.share` |
| `Only machines of your organisation's members (Team plan)?` | no | `p2p.team`; only asked when logged in |
| `Show the log entries to teammates who watch too?` | no | `p2p.shareLogs`; only asked with sharing and a log file. Logs often hold secrets and other people's data |
| `Let teammates' coding agents read what is captured?` | no | `p2p.allowAgents`; what an agent reads goes to its model provider |

`p2p.relay` is not asked; the file has it as a comment under `p2p.team`.

### Options

| Option | Default | Description |
| --- | --- | --- |
| `--config <path>` | `hopwire.yaml` in the working directory | The file to write. Its directory has to exist |
| `--yes` | off | Ask nothing and write exactly what the flags below say. What is not given stays off; `.env` and `package.json` are not read |
| `--service <name>=<port\|url>` | | With `--yes`: a service and its port or local URL. Can be given several times; at least one is needed |
| `--public <name>` | | With `--yes`: serve this service under a public URL. Needs `hopwire login` |
| `--subdomain <name>=<sub>` | | With `--yes`: the subdomain of a public service |
| `--share`, `--team`, `--allow-agents` | off | With `--yes`: `p2p.share`, `p2p.team` (needs `--share` and `hopwire login`) and `p2p.allowAgents` (needs `--share`) |

A flag that does not fit (`--public` without a login, `--team` without `--share`, a name in `--public` that no `--service` gives) is refused with one sentence before anything is written. Without a terminal and without `--yes`, `init` refuses with `There is no terminal to ask on; pass the services with --service name=port and --yes, ...` and exit code 2.

### Output

```text
Wrote        hopwire.yaml (2 services: web, api)
Git          hopwire.yaml is not ignored by git; add it to .gitignore before you put a password in auth.basic.
Next         hopwire up
Agent        claude mcp add hopwire -- hopwire mcp lets your coding agent read and replay the traffic, hopwire skill install tells it when; other agents: https://hopwire.to/docs/coding-agents
```

The `Git` line only appears in a git work tree that does not ignore the file. The `Agent` line names the command that registers `hopwire mcp` with Claude Code; [Coding agents](./coding-agents.md) has the same step for Cursor, Codex and other agents. `hopwire init` registers nothing itself.

### Examples

```bash
hopwire init
hopwire init --service web=3000 --service api=8080 --yes
hopwire init --service api=8080 --public api --subdomain api=demo-api --yes
```

---

## hopwire up

```text
hopwire up [--config <path>]
```

Starts every service of `hopwire.yaml` at once. All of them write to the one traffic log of the data directory and show up in one inspector. Each service has its own loopback entry point. A public service has its own subdomain and its own connection to the edge. With `p2p.share: true` teammates reach each service by its name.

`hopwire up` takes no argument. Ports, sharing and public URLs come from the file, not from options. `hopwire init` writes a first file. Without a file, `hopwire up` says: `There is no hopwire.yaml in this directory; create one with hopwire init, or name a file with --config <path>.`

### Options

| Option | Default | Description |
| --- | --- | --- |
| `--config <path>` | `hopwire.yaml` in the working directory | The config file. A relative path is resolved against the working directory |
| `--no-agent`, `--agent` | the socket is on | As for `hopwire http`, for every service. They take precedence over `agent` in the file |
| `--force` | off | As for `hopwire http`: stop the tunnel that holds the data directory first |

### What the file sets

The file format has its own page. In short:

| Key | Default | Description |
| --- | --- | --- |
| `version` | required | Must be `1` |
| `inspector.port` | `4040` | Loopback port of the inspector. `0` picks a free one. `hopwire up` always runs the inspector |
| `edge.url` | | URL of the edge. Required as soon as one service is public |
| `controlPlane.url` | | The control plane that issues the tokens of public services. Has to be the one this machine is logged in to. Without it, public services use `HOPWIRE_DEV_TOKEN` |
| `p2p.share` | `false` | Same as `--share`, for every service |
| `p2p.allow` | every key | List of public keys, same as `--allow` |
| `agent` | `true` | `false` is `--no-agent` for every service: no coding agent can read the traffic. `true` is `--agent` |
| `p2p.allowAgents` | `false` | Same as `--allow-agents`. Needs `p2p.share: true` |
| `p2p.team` | `false` | Same as `--team`: only machines of the members of your organisation. Needs `p2p.share: true`, the Team plan and `hopwire login`; not together with `p2p.allow` |
| `p2p.relay` | `false` | Same as `--relay`: teammates without a direct connection come in through the relay of the edge. Turns on `p2p.team`; needs `p2p.share: true` |
| `services.<name>.local` | required | The local service: an `http` URL on this machine without a path, for example `http://127.0.0.1:3000` |
| `services.<name>.public` | `false` | Serve it under a public URL |
| `services.<name>.subdomain` | the fixed `t-...` URL of your organisation | Same rule as `--subdomain` |
| `services.<name>.auth.basic` | | `user:password` the edge asks of every public request (HTTP Basic Auth); the password may be `${NAME}`, read from the environment |
| `services.<name>.logs` | none | Log files of the service, as `--log`: a list of paths (relative to the folder of the file) or of `{path, name}` |
| `p2p.shareLogs` | `false` | Same as `--share-logs`. Needs `p2p.share: true` and a service with `logs` |
| `capture.logRequestId` | `false` | Same as `--log-request-id`, for every service |

Unknown keys are refused. A file that is not exactly what the format allows stops `hopwire up` with one sentence that names the field, and nothing is started:

```text
hopwire.yaml: services.api.local must be an http URL on this machine without a path, for example http://127.0.0.1:3000; Hopwire only forwards to loopback addresses.
```

### Entry ports

Entry points count up from `4041` in the order of the file. The port of the inspector is left out. When a port is taken by another program, that service gets a free port instead; the `Forwarding` line says where each service listens.

### Output

```text
Config       /home/you/project/hopwire.yaml (2 services)
Service      web
Mode         private (local only, no network connection beyond loopback)
Forwarding   http://127.0.0.1:4041 -> http://127.0.0.1:3000
Service      api
Mode         private (local only, no network connection beyond loopback)
Forwarding   http://127.0.0.1:4042 -> http://127.0.0.1:8080
Traffic log  <log-key> (0 exchanges)
Inspector    http://127.0.0.1:4040/<key>
```

A public service adds a `Public URL` line after its `Forwarding` line. With `auth.basic` the line ends with `(asks for the user and password of auth.basic)`. With `p2p.share` the `Peer key` and `Notice` lines follow `Traffic log`, as for `hopwire http`. Services with `logs` add a `Logs` line per file before `Inspector`, its name prefixed with the service when the file has more than one (`Logs         api/laravel  storage/logs/laravel.log`), and with `p2p.shareLogs` the second `Notice` line.

With more than one service, each exchange line starts with the service name, and edge lines end with `(service <name>)`:

```text
web  GET     /  200  12ms
api  POST    /orders  201  35ms
```

### Examples

A minimal `hopwire.yaml`:

```yaml
version: 1
services:
    web:
        local: http://127.0.0.1:3000
    api:
        local: http://127.0.0.1:8080
```

```bash
hopwire up
hopwire up --config ./config/hopwire.staging.yaml
```

Public services through a local edge, with the dev token:

```yaml
version: 1
edge:
    url: ws://127.0.0.1:8787
services:
    hooks:
        local: http://127.0.0.1:4000
        public: true
```

```bash
HOPWIRE_DEV_TOKEN=<dev token of the edge> hopwire up
```

---

## hopwire id

```text
hopwire id
```

Prints the public key of this machine: 64 hexadecimal characters on one line. The identity is created on first use and stored in `identity.json` of the data directory. No network connection is opened.

Give this key to a teammate who restricts sharing with `--allow` or `p2p.allow`.

No options besides the global ones.

### Examples

```bash
hopwire id
hopwire id --data-dir ./second-identity
```

---

## hopwire connect

```text
hopwire connect <peer-key> --port <port> [--service <name>] [--allow-host <host>]... [--team [--relay]]
```

Opens a listener on `127.0.0.1:<port>`. Every TCP connection to it becomes one end-to-end encrypted stream to the teammate's machine and reaches the service they share. Requests that arrive this way are recorded in the teammate's traffic log.

The listener answers requests made to `127.0.0.1:<port>` or `localhost:<port>`. A request whose `Host` header names anything else is answered `403` and does not reach the teammate: that is what a web page in your browser would send if it pointed a name of its own at your machine to read the service's answers. If you send another `Host` on purpose, for a virtual host of the teammate's service, name it with `--allow-host`.

The peer is contacted once before the listener opens, so a wrong key, a refusal or a failed connection is reported at once and not on the first request.

Without `--relay`, the command fails if no direct connection is possible between the two networks. With `--team --relay` (Team plan) it goes through the relay of your account's edge then, end-to-end encrypted, when the teammate shares with `--relay` too. Once a connection went through the relay, later connections of that run use it too; if the relay fails, the direct path is tried again.

### Argument

| Argument | Description |
| --- | --- |
| `<peer-key>` | The teammate's `Peer key`: 64 hexadecimal characters. Required |

### Options

| Option | Default | Description |
| --- | --- | --- |
| `--port <port>` | required | Loopback port that reaches the teammate's service. `0` picks a free one |
| `--service <name>` | the peer's only service | Service of the teammate, when it shares more than one. At most 255 bytes |
| `--allow-host <host>` | none | Also answer requests whose `Host` header is this name, with or without a port (`app.test`, `app.test:8080`). Can be given several times |
| `--team` | off | For a teammate who shares with `--team`: registers the key of this machine with your organisation (`hopwire login` first) and connects only to a machine of one of its members |
| `--relay` | off | Turns on `--team`: when no direct connection comes about, go through the relay of your account's edge (the teammate shares with `--relay`); end-to-end encrypted, and the machine that answers must have the peer key you asked for |

### Output

```text
Mode         private (direct P2P: no account, no servers of ours, end-to-end encrypted between you and the teammates you choose)
Forwarding   http://127.0.0.1:5000 -> peer <peer-key>
Peer key     <public key of this machine>
Notice       The peer records everything you send through this connection in its traffic log, headers, cookies, form fields and passwords included, and can share that log with others.
```

With `--service` the `Forwarding` line ends with `(service <name>)`. The `Notice` line is printed on every start, before anything is sent.

When the connection went through the relay, the first two lines are:

```text
Mode         private, relayed (P2P with your team through the relay of the Hopwire edge: end-to-end encrypted, the edge passes on bytes it cannot read; the control plane of your account names the keys of the team)
Relay        through the edge at <edge>: no direct connection came about; the edge sees addresses, your organisation, keys and byte counts, never content
```

A connection that fails later closes the client's connection and prints the reason as one line. A request that was refused for its `Host` prints a `Refused` line naming the host, once per host.

### Errors

| Message starts with | Meaning |
| --- | --- |
| `No peer with the key ... was found` | Wrong key, no network, the teammate's tunnel is not running or not shared, or the teammate's network blocks the DHT (their `hopwire doctor --network` says so; on the Team plan both sides then use `--team --relay`) |
| `The peer ... was found but did not accept the connection` | The teammate uses `--allow` and this machine's key is not on the list (the message prints the key to hand over), or shares with `--team`: then add `--team` |
| `No member of <organisation> has registered the key ...` | With `--team`: the peer key is not one of your team's machines. Check the key, and that the teammate shares with `--team` from an account in the same organisation |
| `The peer runs several services; choose one with --service <name>.` | The teammate runs `hopwire up` with more than one service |
| `The peer has no service named "..."` | Wrong `--service` |
| `The peer ... did not answer in time` | No answer within 30 seconds |
| `No direct connection to the peer ... was possible` | Hole punching failed. Try from another network, or on the Team plan use `--team --relay` on both sides |
| `No direct connection to the peer ... came about, and the relay did not connect either` | With `--relay`: the relay failed too; the message says why, for example that the teammate's tunnel runs without `--relay` |
| `Limit        ...` | With `--relay`: the organisation reached a relay limit (20 relayed connections at once, or 20 GB relayed per UTC day, provisional); the relayed connection is closed |
| `--relay needs an account in an organisation on the Team plan: run hopwire login first. ...` | `--relay` turns on `--team`, which needs a login on the Team plan. Run `hopwire login`, or leave `--relay` out |
| `The peer did not understand this connect request` | The two sides run different versions |

### Examples

```bash
hopwire connect a3f9c2e17b4d6058c1e2f3a4b5c6d7e8f90123456789abcdef0123456789abcd.5b8e0c3f7a1d9e2b4c6f8a0d2e4b6c8f --port 5000
curl http://127.0.0.1:5000/health
```

```bash
hopwire connect a3f9c2e17b4d6058c1e2f3a4b5c6d7e8f90123456789abcdef0123456789abcd.5b8e0c3f7a1d9e2b4c6f8a0d2e4b6c8f --port 0 --service api
```

---

## hopwire watch

```text
hopwire watch <log-key> [--replay-target <url> [--log <path>]...] [--inspect <port>] [--team [--relay]]
```

Replicates a teammate's traffic log live to this machine and shows it in the inspector, next to this machine's own log. Each exchange of the teammate's log is also printed as one line.

Replays from the inspector go to `--replay-target`, a service on your own machine, and land in your own log. The teammate's log is never written to. Without `--replay-target`, Replay is off.

When the teammate shares with `--share-logs`, the new entries of their log files show next to their traffic, with no option on your side.

`hopwire watch` always runs the inspector. It uses the traffic log of the data directory, so it cannot run next to `hopwire http` or `hopwire up` on the same data directory; use `--data-dir` for one of them.

### Argument

| Argument | Description |
| --- | --- |
| `<log-key>` | The key from the teammate's `Traffic log` line: 64 hexadecimal characters. Required. The key of the log on this machine is refused |

### Options

| Option | Default | Description |
| --- | --- | --- |
| `--replay-target <url>` | Replay off | Local service that replays are sent to: an `http` URL on this machine without a path, for example `http://127.0.0.1:3000` |
| `--inspect <port>` | `4040` | Loopback port of the inspector. `0` picks a free one |
| `--team` | off | For a teammate who shares with `--team`: registers the key of this machine with your organisation (`hopwire login` first), so the sharer lets it in |
| `--relay` | off | Turns on `--team`: when no direct connection comes about, or the DHT cannot be reached at all, go through the relay of your account's edge (the teammate shares with `--relay`); end-to-end encrypted |
| `--agent` | off | A coding agent on this machine may read the exchanges the teammate allowed for agents (`--allow-agents`) and replay them to `--replay-target`, through `hopwire mcp`; never on without it. See [Coding agents](./coding-agents.md#a-teammates-log) |
| `--log <path>` | none | With `--replay-target` only: as for `hopwire http`, follow a log file of your own service, so the entries of your replays show next to them. They stay on this machine. Can be given several times |
| `--force` | off | As for `hopwire http`: stop the tunnel that holds the data directory first |

### Output

```text
Mode         private (direct P2P: no account, no servers of ours, end-to-end encrypted between you and the teammates you choose)
Watching     <log-key> (128 exchanges)
Peer key     <public key of this machine>
Replay to    http://127.0.0.1:3000
Inspector    http://127.0.0.1:4040/<key>
```

When the log came through the relay, the `Mode` line is `Mode         private, relayed (P2P with your team through the relay of the Hopwire edge: end-to-end encrypted, the edge passes on bytes it cannot read; the control plane of your account names the keys of the team)` and a `Relay        through the edge at <edge>: ...` line follows it.

With `--log` the `Logs` lines of [hopwire http](#output) follow `Replay to`.

Without `--replay-target` the fourth line is:

```text
Replay       off; start hopwire watch with --replay-target <url> to replay to a local service
```

### Errors

| Message starts with | Meaning |
| --- | --- |
| `Nobody is sharing the log ... right now` | Wrong key, no network, the teammate's tunnel is not running or not shared, or the teammate's network blocks the DHT (their `hopwire doctor --network` says so; on the Team plan both sides then use `--team --relay`). |
| `The sharer of the log ... was found but no connection came about` | No direct connection was possible (on the Team plan `--team --relay` goes through the relay of the edge then), or the sharer uses `--allow` and this machine's key is not on the list (the message prints the key to hand over), or the sharer uses `--team`: then add `--team` |
| `Nobody shares the log ... on the DHT, and the relay did not connect either` | With `--relay`: no sharer on the DHT and none through the relay; the message says why |
| `The sharer of the log ... was found but no direct connection came about, and the relay did not connect either` | With `--relay`: hole punching and the relay both failed; the message says why |
| `That is the key of the traffic log on this machine` | `watch` takes the log key a teammate shared |
| `--log of hopwire watch only works together with --replay-target: it shows the entries of your replays` | `--log` without `--replay-target` |

### Examples

```bash
hopwire watch 5d1f0c7a9b3e4d2f8a6c1b0e7f9d3a5c2e4b6d8f0a1c3e5b7d9f1a3c5e7b9d1f
hopwire watch 5d1f0c7a9b3e4d2f8a6c1b0e7f9d3a5c2e4b6d8f0a1c3e5b7d9f1a3c5e7b9d1f --replay-target http://127.0.0.1:3000
hopwire watch 5d1f0c7a9b3e4d2f8a6c1b0e7f9d3a5c2e4b6d8f0a1c3e5b7d9f1a3c5e7b9d1f --replay-target http://127.0.0.1:8000 --log storage/logs/laravel.log
```

Watch while your own tunnel runs on the default data directory:

```bash
hopwire watch 5d1f0c7a9b3e4d2f8a6c1b0e7f9d3a5c2e4b6d8f0a1c3e5b7d9f1a3c5e7b9d1f --data-dir ~/.hopwire-watch --inspect 4050
```

---

## hopwire skill

```text
hopwire skill [install | remove] [--project] [--agents-md] [--force]
```

The agent skill: a short text that tells a coding agent when to use the tools of `hopwire mcp`, in which order, and where it must stop and ask. See [Coding agents](./coding-agents.md#the-agent-skill).

- `hopwire skill` prints it.
- `hopwire skill install` writes it to `~/.claude/skills/hopwire/SKILL.md`, where Claude Code reads it in every project. With `--project`: `./.claude/skills/hopwire/SKILL.md`, for Claude Code in this project. With `--agents-md`: a block between two marks in `./AGENTS.md`, for agents that read that file; the rest of the file stays as it is. `--project --agents-md` does both.
- A skill file of an earlier version of Hopwire is replaced. One that Hopwire did not write is refused, unless `--force`.
- `hopwire skill remove` takes out what `install` wrote, with the same options: the file and its empty folder, or the block (and `AGENTS.md` itself when nothing else is in it). A skill file Hopwire did not write stays.

```console
$ hopwire skill install --agents-md
Skill        added the block to /Users/ada/shop-api/AGENTS.md
```

## hopwire send

```text
hopwire send <provider> [<event>] --target <url> [--webhook-secret <provider>=<VARIABLE>] [--body <file>]
```

Sends one webhook the way the provider would: its headers, a delivery id where the provider sends one, and with `--webhook-secret` its signature, made with your secret. It is for the first minutes of a webhook handler, before a provider has sent anything you could replay. Nothing goes to the provider or to our servers.

- **`--target`** is where it goes, with the path of your handler: `4041/webhooks/stripe` (a port on `127.0.0.1`), or an http URL such as `http://127.0.0.1:4041/webhooks/stripe` or `http://app:3000/hooks` in CI. Point it at the entry point of a running tunnel (the `Forwarding` address of `hopwire http`) and the tunnel records the webhook like any other request: it is in the inspector, an agent can read it, and `hopwire fix` and replay work with it. Pointed at your service directly, nothing records it.
- **`--webhook-secret <provider>=<VARIABLE>`** signs it with the secret in that environment variable, as for `verify`. Without it the webhook goes out unsigned, and the command says that a handler that checks signatures refuses it.
- **Samples.** For these events Hopwire has a sample body: Stripe `payment_intent.succeeded`, `checkout.session.completed` and `invoice.paid`; GitHub `ping` and `push`; Shopify `orders/create`. A sample carries the fields a handler usually reads, not every field the provider sends, with new ids on every call (so a handler that drops duplicates takes each as new) and names that are plainly examples (`example.com`, `example-org`). The Stripe objects follow the current shape, where an invoice names its subscription under `parent.subscription_details`.
- **`--body <file>`** sends the file instead, for any provider Hopwire signs: `stripe`, `github`, `gitlab`, `shopify`, `slack`, `svix`, `paddle`, `linear`. JSON goes as `application/json`, anything else as `application/x-www-form-urlencoded`, as Slack sends its commands. GitHub, GitLab and Shopify send the event in a header, so name it there too: `hopwire send github push --body push.json --target 4041/hooks`.

```console
$ hopwire send stripe invoice.paid --target 4041/webhooks/stripe --webhook-secret stripe=STRIPE_WEBHOOK_SECRET
Sent         stripe invoice.paid to http://127.0.0.1:4041/webhooks/stripe, signed with the secret in STRIPE_WEBHOOK_SECRET
Answer       200 in 18 ms
```

A coding agent sends the same webhooks with the tool `hopwire_send_webhook` of `hopwire mcp`, through the running tunnel, which signs them with the secret it was started with; see [Coding agents](./coding-agents.md#test-webhooks).

An answer that is not 2xx is shown with the start of its body, and the command exits with code 1, so a script sees it:

```text
Answer       400 in 3 ms: { "error": "No signatures found matching the expected signature" }
```

## Traffic tools: snapshot, verify, chaos, fix

They work with the requests a tunnel recorded. `snapshot` and `fix` talk to a tunnel running on the same data directory, through its agent socket as `hopwire mcp` does, so start one with `hopwire http` or `hopwire up` first (not with `--no-agent`). `verify` and `chaos` only need the snapshot file and the address of your service, so they also run in CI. Nothing goes to our servers.

### hopwire snapshot

```text
hopwire snapshot <file> [--since 30m] [--last 200] [--service <name>] [--path <text>]
```

Writes the requests of the running tunnel, oldest first, to a new file (it never overwrites one). Replays and WebSocket handshakes are left out. `--since` takes `30s`, `30m`, `2h` or `1d` (default `30m`), `--last` at most that many of the newest (default 200), `--service` and `--path` narrow it down. The file holds headers and bodies as captured, credentials and customer data included, and is readable for your user only: read it before you commit or share it.

### hopwire verify

```text
hopwire verify <file> --target <url> [--webhook-secret <provider>=<VARIABLE> ...] [--strict] [--ignore <field> ...]
```

Sends every request of the snapshot, in order, to `--target` (an http origin such as `http://127.0.0.1:3000` or `http://app:3000`, or just a port) and compares each answer with the recorded one: the status must be the same, and a JSON body must have the same keys and value types, so ids and timestamps may differ. `--strict` compares values too; `--ignore data.created` leaves a field out (repeatable). One `pass` or `FAIL` line per request; the exit code is 1 when one did not match, so it can run in CI.

Recorded webhook signatures are too old for any handler that checks them. With `--webhook-secret stripe=STRIPE_WEBHOOK_SECRET` the Stripe webhooks are signed again with the current time and the secret from that environment variable (Stripe, GitHub, GitLab, Shopify, Slack, Svix, Paddle, Linear). Without it, `verify` says so when signed webhooks failed.

### hopwire chaos

```text
hopwire chaos <file> --target <url> [--webhook-secret <provider>=<VARIABLE> ...]
```

Delivers the webhooks of the snapshot the way providers really do, in four rounds, and says per round whether your handler held:

| Round | What is sent | Passes when |
|---|---|---|
| duplicate delivery | every webhook twice in a row | both are answered 2xx |
| out of order | all webhooks in reverse order | every one is answered 2xx |
| wrong signature | every signed webhook, signed with another key | every one is refused with 4xx |
| stale signature | every webhook whose signature carries a time (Stripe, Slack, Svix, Paddle, GitLab with a signing token), signed 10 minutes ago | every one is refused with 4xx |

- Only webhooks that were answered 2xx when they were recorded take part.
- Every round sends copies with ids of their own (`evt_1QfX` becomes `evt_1QfXhw1...`, the same in every webhook, so an `invoice.paid` still names its `invoice`), so your handler sees new events each round and not the ones it already took. A handler that looks those ids up at the provider fails on them.
- A copy is a new body, so signed webhooks need `--webhook-secret` for their provider; without it they are skipped, and said so.
- The exit code is 1 when a round failed. Chaos sees answers only: check in your own data that a duplicate did not charge, mail or ship twice.

### hopwire fix

```text
hopwire fix [<exchange-id>] [--watch <dir> ...] [--webhook-secret <provider>=<VARIABLE> ...]
```

Takes a request that failed (default: the newest one of the running tunnel that ended in 4xx or 5xx) and sends it again through the tunnel at once and after every change to the files under `--watch` (default: the working directory; `.git`, `node_modules`, `vendor`, `storage`, `tmp` and log files are not watched), a second after the last change. It ends with exit code 0 at the first 2xx or 3xx: `Fixed        after 3 attempts: 500 → 200`. A 502 right after a change is taken for a service that is restarting and tried again.

Its first lines name the exchange and a task to give your coding agent, if it has the Hopwire MCP server: read the request with `hopwire_get_exchange`, its log lines with `hopwire_get_logs`, change the code, check with `hopwire_replay`. With `--webhook-secret` the webhook is signed again for every attempt.

### Payload drift

`hopwire http` and `hopwire up` learn the shape of the JSON bodies of every provider's events (the paths of their fields and the types of their values, never the values, in `shapes.json` of the data directory). When a new body of an event differs from what this machine saw before, a line says how:

```text
Drift        stripe invoice.paid: new data.object.parent; missing data.object.subscription (against 12 earlier requests since 2026-11-20)
```

A field counts as new after 3 earlier requests of the event, and as missing when it was in every one of at least 5.

## Profiles

An API token acts in one organisation. If you belong to several (your own and a team you were invited to, say), keep one login per organisation in a named profile and switch between them:

```bash
hopwire login                    # your own organisation, stored in the profile "default"
hopwire login --profile acme     # approve it for Acme on the sign-in page
hopwire profiles                 # list them; * marks the current one
hopwire use default              # switch back
hopwire http 3000 --public --profile acme   # use Acme for this command only
```

- `hopwire login` stores into the profile `--profile` (or `HOPWIRE_PROFILE`) names, else into the current one, else into `default`, and makes it the current one. A new profile takes the control plane of the current one, so it needs no `--api`.
- Every command that reads the account (`http --public`, `up`, `--team`, `--relay`, `init`, `doctor`, `logout`) uses the profile `--profile` or `HOPWIRE_PROFILE` names, else the current one. A named profile that does not exist is refused; it is not taken for a missing login.
- Each profile has its own control plane and its own edge binding. Identity, traffic log and inspector belong to the data directory and are the same for every profile, so the same machine key can be registered with the teams of two organisations (`--team`).
- A profile name is a letter or digit, then up to 31 letters, digits, `-` or `_`.
- A `config.json` written before profiles is read as the profile `default` and written in the new shape by the next login, logout or switch.
- `hopwire.yaml` does not name a profile.

---

## hopwire login

```text
hopwire login [--api <url>] [--token] [--no-browser] [--profile <name>]
```

Stores an API token of the control plane on this machine. Only public mode needs it. The control plane is the one of `--api`, else the one of the last login of the profile (or, for a new profile, of the current one), else the hosted one, `https://hopwire.to`. The login goes into the profile `--profile` names, else the current one, else `default`, and that profile becomes the current one (see [Profiles](#profiles)).

The token comes from one of three places:

- **The browser** (the default). The CLI prints the page `/cli-login` of the control plane and a code such as `BCDF-GHJK`, and opens the page in your browser. Sign in there, type the code and approve it. The control plane then creates an API token named `CLI login <date>` in your current organisation and hands it to the CLI, which asks for it every 5 seconds. The code works for 10 minutes. Deny on the page, and the CLI stops without a token. Ctrl-C stops waiting.
- **`--token`**: a prompt that does not show what is typed (`API token (input is hidden): `), for a token you created on the API tokens page. Enter ends the input; Ctrl-C and Ctrl-D cancel.
- **`HOPWIRE_TOKEN`**: when it is set, nothing is asked and no browser is opened.

The token is checked with the control plane and only stored when the control plane accepted it. It is written with the URL of the control plane to `config.json` in the data directory, readable for this user only. The token is never printed.

An API token starts with `hw_` and has 43 characters.

Without a terminal (CI, a pipe) neither the browser login nor the prompt is started, so a script never waits: set `HOPWIRE_TOKEN`.

### Options

| Option | Default | Description |
| --- | --- | --- |
| `--api <url>` | the URL of the last login on this data directory, else `https://hopwire.to` | The URL of the control plane: `https://` without a path. `http://` is only accepted for a control plane on this machine. Needed only for another control plane than the hosted one, such as one on this machine |
| `--token` | off | Paste an API token from the API tokens page instead of signing in through the browser. It takes no value: the token is asked for, so it stays out of your shell history |
| `--no-browser` | off | Print the sign-in page without opening it, to open it on another device. Over SSH without a display, and on Linux without `DISPLAY` or `WAYLAND_DISPLAY`, nothing is opened anyway |
| `--profile <name>` | `$HOPWIRE_PROFILE`, else the current profile, else `default` | The profile to store the login in; it becomes the current one |

### Output

```text
Sign in      https://<control plane host>/cli-login
Code         BCDF-GHJK (type it on that page; it works for 10 minutes)
Browser      opened; sign in if asked, type the code and approve
Waiting      for the approval (Ctrl+C stops; hopwire login --token pastes a token instead)
Logged in    you@example.com at https://<control plane host>
Organisation Your Name's organisation (free plan); the token acts in this organisation
Token        stored in /home/you/.hopwire/config.json (readable for this user only)
Profile      default (current; hopwire profiles lists them, hopwire login --profile <name> adds one)
```

With `--token` or `HOPWIRE_TOKEN` the first four lines are left out.

### Errors

| Message starts with | Meaning |
| --- | --- |
| `That is not an API token` | Not `hw_` plus 40 letters and digits |
| `The control plane at ... does not accept the API token (401)` | Unknown or revoked token |
| `The control plane at ... cannot be reached` | Wrong URL, no connection, or no answer within 15 seconds |
| `hopwire login has no terminal to ask for the API token on` | No terminal and no `HOPWIRE_TOKEN` |
| `Cancelled; nothing was stored.` | Ctrl-C or Ctrl-D at the prompt |
| `The login was denied in the browser; nothing was stored.` | Deny was pressed on the sign-in page |
| `The code expired before it was approved` | Nobody approved the code within 10 minutes |
| `The code expired before the CLI got its token, or was already used` | The approved login was not collected in time, or its token was already handed out |
| `The control plane at ... offers no browser login (404)` | An older control plane: use `--token` |
| `--token takes no value` | A token was passed on the command line; the value is not repeated in the message |

### Examples

The hosted control plane (`https://hopwire.to`):

```bash
hopwire login
```

Another control plane:

```bash
hopwire login --api https://<control plane host>
```

Log in again later; the URL of the last login is remembered:

```bash
hopwire login
```

Paste a token from the API tokens page instead of using the browser:

```bash
hopwire login --token
```

On a machine without a browser (open the printed page on your laptop):

```bash
hopwire login --no-browser
```

Without a prompt:

```bash
HOPWIRE_TOKEN=hw_EXAMPLE0000000000000000000000000000000000 hopwire login --api https://<control plane host>
```

A control plane on this machine:

```bash
hopwire login --api http://localhost:8089
```

---

## hopwire logout

```text
hopwire logout [--profile <name>]
```

Removes the stored API token of the profile (`--profile`, else the current one) from `config.json`. The URL of the control plane stays in the file, so the next `hopwire login` of that profile needs no `--api`. The other profiles keep their logins.

The control plane is not contacted. The token stays valid there until you revoke it on the API tokens page.

### Output

```text
Logged out   the token of profile default was removed from /home/you/.hopwire/config.json; it stays valid until you revoke it on the API tokens page of the control plane
```

When no token was stored:

```text
Logged out   no token of profile default was stored in /home/you/.hopwire/config.json
```

---

## hopwire profiles

```text
hopwire profiles
```

Lists the profiles of the data directory with the organisation and plan the control plane named at their login, and the control plane. Nothing is contacted, so a plan changed since shows after the next login of that profile. The token is never printed.

### Output

```text
* acme     Acme GmbH (team plan) at https://hopwire.to
  default  Your Name's organisation (free plan) at https://hopwire.to, logged out

* is the current profile; hopwire use <name> switches, --profile <name> picks one for one command
```

---

## hopwire use

```text
hopwire use <profile>
```

Makes the profile the current one, for every later command that does not name one. Nothing is contacted. A profile that does not exist is refused with `There is no profile "<name>" on this machine`; `hopwire login --profile <name>` creates it.

```text
Profile      acme is now the current one
```

---

## hopwire doctor

```text
hopwire doctor [--network]
```

Prints a report about this installation: versions, whether the files of the data directory are there and who can read them, where the machine is logged in, and whether the `hopwire.yaml` of the working directory can be used. It is for you to read, and to paste into a bug report when you choose to. Hopwire sends it nowhere.

The report holds no keys, no tokens and no traffic. It does name paths, which can contain your user name, so read it before you paste it.

Without `--network` the command opens no network connection at all and changes nothing on disk.

### Options

| Option | What it does |
| --- | --- |
| `--network` | Also test whether this network allows direct P2P connections, which is what `--share`, `hopwire connect` and `hopwire watch` need. For that the command joins the public HyperDHT for up to about half a minute; its nodes see your IP address, as they do with `--share`. To test whether a teammate on this same network can connect, it connects this machine to itself through the outside address of the network, under a throwaway key it announces for that and drops afterwards. On a logged-in machine it also asks the edge of the account whether its relay (`--team --relay`) answers, with a listen request without a token: the edge sees the IP address of this machine, nothing else. Without a login it contacts no server of ours |

### Output

```text
Hopwire      0.1.0
Node.js      v24.1.0
System       linux x64 (6.8.0)
Data dir     /home/you/.hopwire (present, mode 0700)
Identity     present, mode 0600
Traffic log  present, mode 0700
Account      logged in at https://hopwire.to, edge wss://edge.hwr.sh; config.json present, mode 0600
Config       hopwire.yaml can be used: 2 services, 1 public, P2P sharing off
Network      not checked. hopwire doctor --network tests whether this network allows direct P2P connections; for that it joins the public DHT, whose nodes see your IP address
Same network not checked. hopwire doctor --network also tests whether two machines on this network can connect directly when the network keeps them apart locally
Relay        not checked. hopwire doctor --network also tests whether the relay of your edge (--team --relay, Team plan) can be reached from here, when this machine is logged in
```

A file that others on the machine can get at is named with the mode it should have. A `hopwire.yaml` that cannot be used is reported with the same sentence `hopwire up` would give.

With `--network` the `Network` line is one of:

| Line | What it means |
| --- | --- |
| `direct P2P works: ...` | This machine can be reached from outside as it is. |
| `direct P2P with teammates on other networks should work: ...` | The network keeps one outside port per connection, so hole punching has something to aim at. |
| `direct P2P will often fail from here: ...` | The network picks a new outside port for every destination (a symmetric NAT). A teammate on a network that keeps its port can still connect; two networks of this kind cannot connect directly. On the Team plan both sides add `--team --relay` to go through the relay of the edge; without it, public mode works. |
| `no DHT node answered from this network within 15 seconds (UDP blocked?); ...` | No answer from the DHT, for example behind a firewall that blocks UDP. Direct P2P with teammates will not work from this network. On the Team plan both sides add `--team --relay` to go through the relay of the edge; without it, public mode works. |

the `Same network` line one of:

| Line | What it means |
| --- | --- |
| `a teammate on this same network can connect directly: ...` | A connection from this machine to itself through the outside address of the network came about, so two machines on this network connect directly even when the network keeps them apart locally. |
| `direct P2P with a teammate on this same network will fail unless the network lets the two machines reach each other locally; ...` | The connection to itself did not come about: this network does not send a connection to its own outside address back in. Two machines on it connect directly only over the local network, which guest and office Wi-Fi often block. If `hopwire connect` or `hopwire watch` with a teammate on the same network fails, on the Team plan both sides add `--team --relay`; without it, use public mode for the service. A teammate on another network is not affected. |
| `not tested: ...` | The DHT could not be reached, or the test did not get as far as a hole punch; run the command again. |

and the `Relay` line one of:

| Line | What it means |
| --- | --- |
| `the relay of <edge> can be reached from here: --team --relay works on this network when direct P2P does not` | The edge of your account answered on its relay path. |
| `the relay of <edge> cannot be reached from here (<problem>)` | The edge did not answer on its relay path, for example because a firewall blocks it. |
| `not checked: this machine is not logged in, or its account has no edge yet (the relay is for --team --relay on the Team plan)` | There is no edge to ask. |

---

## hopwire mcp

```text
hopwire mcp [--read-only] [--data-dir <path>]
```

An MCP server over standard input and output, started by a coding agent (Claude Code, Cursor, Codex), not by you. It reaches a tunnel on the same data directory (every tunnel has the agent socket unless started with `--no-agent`) and offers the tools `hopwire_status`, `hopwire_list_exchanges`, `hopwire_get_exchange`, `hopwire_wait_for_exchange`, `hopwire_get_ws_messages`, `hopwire_get_logs`, `hopwire_replay` and `hopwire_send_webhook` (eight; six with `--read-only`). It opens no network connection, never opens the traffic log itself and writes no file; its standard output carries MCP messages only. It ends when its input ends. Setup, the tools, the redaction and the error codes: [Coding agents](./coding-agents.md).

### Options

| Option | Default | Description |
| --- | --- | --- |
| `--read-only` | off | Leave out `hopwire_replay`; the agent can only read |

### Output

Every tunnel with the agent socket has one more line in its start output:

```text
Agent        <data directory>/run/agent.sock (a coding agent on this machine can read this traffic and replay it to http://127.0.0.1:3000; --no-agent turns it off)
```

With several services in `hopwire.yaml` it says "to the local service of each exchange", and `hopwire up` names `--no-agent or agent: false in hopwire.yaml`. When the socket of the default cannot open, the line says why and the tunnel runs without it:

```text
Agent        off: The agent socket <path> is longer than the 103 bytes a Unix socket path may have; choose a shorter data directory with --data-dir <path>.
```

### Errors

These stop a tunnel started with `--agent`. Without it they are shown on the `Agent        off:` line and the tunnel runs.

| Message | Cause |
| --- | --- |
| `The agent socket <path> is longer than the 103 bytes a Unix socket path may have; choose a shorter data directory with --data-dir <path>.` | The data directory's path is too long for a Unix socket |
| `<data directory>/run must be a directory, not a link or a file; remove it and start again.` | Something else lies where the socket's directory belongs |
| `<data directory>/run belongs to another user; use a data directory of your own with --data-dir <path>.` | The directory is not yours |
| `<data directory>/run/agent.sock is not a socket; remove it and start again.` | A file lies where the socket belongs |
| `The agent socket needs a Unix socket and is not available on Windows; start without --agent.` | `--agent` on Windows. Without it, tunnels on Windows run without the socket and print no line |

## Public mode errors

These end `hopwire http --public` and `hopwire up` with exit code 1, at the start or while the tunnel runs.

| Message starts with | Meaning |
| --- | --- |
| `--public needs the URL of the edge: set HOPWIRE_EDGE_URL` | A dev token without `HOPWIRE_EDGE_URL` |
| `--public needs the URL of the edge: the control plane at <url> names none; set HOPWIRE_EDGE_URL.` | The control plane named no edge at login |
| `HOPWIRE_EDGE_URL must be a ws:// or wss:// URL without a path` | Malformed edge URL |
| `HOPWIRE_EDGE_URL must use wss:// unless the edge runs on this machine` | `ws://` to another machine |
| `--public needs an account` | Not logged in and no `HOPWIRE_DEV_TOKEN` |
| `Your organisation at ... has not reserved the subdomain ... (403)` | Reserve it on the Subdomains page, or leave the subdomain out to use the fixed URL of your organisation |
| `This name is still your organisation's, but its current plan has no room for it` | The name is beyond what the plan allows (`name_not_in_plan`): use the fixed URL, release a name or move to a plan with more names |
| `Your organisation is suspended, so it cannot open public tunnels` | The organisation gets no connect tokens while it is suspended (`organisation_suspended`) |
| `Your organisation already has ... tunnels online, the most its plan allows at once` | The edge refused the tunnel (`429`): all tunnels of the plan are online. Not retried |
| `The edge at ... cannot be reached` | Wrong edge URL, or the edge is not running, at the start |
| `The edge at ... refused the token (401)` | Wrong token, or the edge does not belong to the control plane you are logged in to |
| `The token does not allow the subdomain ... (403)` | The token was issued for another subdomain |
| `Another tunnel connected for the subdomain ... and replaced this one` | A subdomain serves one tunnel. The later one wins; this one stops |
| `The edge at ... closed the tunnel because its token expired or was revoked` | Start the tunnel again with a valid token |
| `The control plane at ... does not accept the API token (401)` | While the tunnel runs: the API token was revoked, so the connect token could not be renewed |
| `The control plane at ... no longer issues connect tokens for ... (403)` | While the tunnel runs: the name is no longer the fixed URL of your organisation; start the tunnel again |
| `The edge closed the tunnel for ... after 24 hours without a request` | Free plan: the edge closes a tunnel that had no public request for 24 hours. Start it again; the URL stays the same |
| `No new token could be fetched for the subdomain ...` | The renewal failed for good with a failure the control plane gave no sentence for |

A logged-in tunnel renews its connect token with the control plane by itself, when half of the token's 300 seconds have passed. When the control plane refuses a renewal for good, the tunnel ends with the control plane's own sentence (the rows above, or `Your organisation at ... has not reserved the subdomain ... (403)` for a name that was released). A control plane that cannot be reached for a moment is asked again while the current token still counts. A connection that is merely lost is not an error: the CLI reports it with the `Edge` lines and reconnects.

---

## Stopping

Ctrl-C (`SIGINT`) or `SIGTERM` stops a running command in order: entry points and inspector, connections to the edge, P2P, then the traffic log. Exchanges that were already answered are still written to the log. This also works while the command is still starting.

A shutdown that takes longer than 4 seconds is cut short with `Shutdown took too long; exiting without waiting for the rest.` A second signal exits at once.

## Exit codes

| Code | When |
| --- | --- |
| `0` | The command finished (`id`, `login`, `logout`, `--help`, `--version`), or a running command was stopped with one `SIGINT` or `SIGTERM` |
| `1` | A failure: a port in use, a data directory in use, an unusable `hopwire.yaml`, a peer or log that could not be reached, a refused token, a missing `HOPWIRE_EDGE_URL`. Also when a public tunnel ended by itself (subdomain taken over, token no longer accepted, all tunnels of the plan online, closed after 24 hours without a request on Free), or when the shutdown itself failed. Also when `verify`, `chaos` or `send` found a failure: an answer that differs, a round that failed, a webhook answered other than 2xx |
| `2` | A wrong command line: unknown command or option, missing or malformed argument, options that cannot be combined. The message ends with `Run "hopwire --help" for usage.` |
| `130` | A second `SIGINT` during shutdown |
| `143` | A second `SIGTERM` during shutdown |

Every failure is one sentence on stderr that says what happened and what to do. Startup lines and exchange lines go to stdout.

Common failures with exit code 1:

```text
Port 4041 for the entry point is already in use; choose another one with --listen <port>.
Port 4040 for the inspector is already in use; choose another one with --inspect <port> or run with --no-inspect.
Port 80 for the entry point needs privileges this user does not have; choose a port above 1023 with --listen <port>.
There is no hopwire.yaml in this directory; create one with hopwire init, or name a file with --config <path>.
```

Common failures with exit code 2:

```text
Unknown command "serve"
port must be a port number between 1 and 65535
--allow only works together with --share
--subdomain only works together with --public
--inspect and --no-inspect cannot be combined
hopwire connect needs --port <port>, the loopback port that reaches the peer
Too many arguments; the command is hopwire http <port>
```

---

## Plans, limits and usage

A public tunnel of a logged-in CLI runs under the plan (Free, Pro or Team) of the organisation its API token acts in, and the edge enforces the plan's daily limits. Private mode has no limits and needs no account; the one exception is the relay of `--relay` (Team plan), which allows each organisation at most 20 relayed connections at once and 20 GB relayed per UTC day (provisional), counted apart from the plan's data limit. A tunnel with `HOPWIRE_DEV_TOKEN` on a local edge has no plan.

- At a daily limit the public URL answers `429` until 00:00 UTC. There is no overage and nobody is charged for it, unless the owner switched on metered usage on Pro or Team: then requests and data beyond the daily limits are served and billed, up to a monthly cap ([Public mode, Metered usage](./public-mode.md#metered-usage-optional)).
- The limits cover requests per day, data per day, in-flight time and the number of tunnels online at once, plus the longest single response and, on Free, an idle disconnect after 24 hours without a request.
- A notice page is shown to browsers that load an HTML page through the public URL, on every plan; webhooks, API calls and `curl` never see it. On Free it is always on. On Pro and Team an owner or admin can switch it off under **Notice page** on the **Organisation** page of the control plane, after confirming that the organisation tells its users itself that their traffic, passwords included, is recorded and can be shared.
- The usage page of the control plane shows where the organisation stands, and limit emails go to its owner and admins at 80% and 100% of a limit.
- Limits are counted per organisation (your personal one, or a team's), not per machine.

What the CLI shows:

```text
Public URL   https://t-k3v9qzr2m7xa.hwr.sh
Usage        free plan, today (UTC): 12 of 2,000 requests, 1.2 MB of 200 MB, 3 s of 20 min in flight, 1 of 1 tunnel online; resets at 00:00 UTC
```

- The `Usage` line follows `Public URL` when a logged-in public tunnel connects: the plan and what the organisation used today, as the edge counted it at that moment. The edge counts what tunnels hold in reserve as used, so the numbers can be a little high. With `hopwire up` each public service has its own line.
- When the edge reports that a daily limit was reached, the CLI prints one line, once per limit and day:

  ```text
  Limit        Daily request limit of the plan reached; public requests are answered 429 until 00:00 UTC
  ```

- With metered usage on, the `Usage` line ends with the month's metered usage (`; metered usage this month EUR 2.34 of EUR 10.00 cap`). The CLI prints a `Metered` line each time another tenth of the cap is used, and a `Limit` line once per month when the cap is reached:

  ```text
  Metered      EUR 8.00 of the EUR 10.00 cap used this month (80 %, VAT included)
  Limit        Metered usage cap for this month reached; beyond the daily limits public requests are answered 429, and the daily limits come back at 00:00 UTC
  ```

  The other two read `Daily data limit` and `Daily in-flight time`. With several services, `hopwire up` adds `(service <name>)`. The tunnel keeps running.
- With a signup credit and metered usage off, the `Usage` line ends with what is left of it (`; signup credit EUR 4.97 left for usage beyond the daily limits`). The CLI prints a `Credit` line each time another tenth of it is used, and a `Limit` line when it is used up:

  ```text
  Credit       EUR 0.50 of your signup credit paid for usage beyond the daily limits; EUR 4.50 left, nothing is charged
  Limit        Signup credit used up; beyond the daily limits public requests are answered 429, and the daily limits come back at 00:00 UTC. Nothing is charged
  ```

  With metered usage on as well, the lines are those of metered usage, and the cap they show is the owner's cap plus the credit, which pays first.

- A connect refused with `429` because all tunnels the plan allows are online ends the command with the edge's sentence and exit code 1. It is not retried.
- On Free, the edge closes a tunnel after 24 hours without a public request; the command ends with exit code 1. Starting it again reconnects under the same URL.

There is no `hopwire usage` command. The commands, options, environment variables and exit codes above are complete for version `0.1.0`.
