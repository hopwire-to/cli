---
title: Security and privacy
description: What Hopwire stores and where, what the edge and the control plane see and log, what private mode guarantees and where it stops, the threat model in plain words, and how to report a vulnerability.
---

# Security and privacy

Hopwire has two modes, and they make different promises. Every tunnel prints its mode as its first line, so you always know which one applies.

**Private mode** (the default): No account, no servers of ours, end-to-end encrypted between you and the teammates you choose.

**Public mode** (`--public`): a public URL through the edge. It needs an account, and requests pass through the edge on their way to your machine.

The short version:

- Captured traffic is stored on your disk and nowhere else, unless you share the log with teammates.
- The edge and the control plane never store request or response content.
- There is no telemetry in either mode.
- Captured traffic is not redacted. The log holds headers, bodies and WebSocket messages as they arrived, credentials included.
- Hopwire reads no file of your service unless you name it with `--log`. Its entries stay on your machine unless you also pass `--share-logs`, and they never reach the edge or the control plane.

## The edge at a glance

The edge is our server in Helsinki, Finland. It carries public URLs and the relay. Which of your traffic it sees depends on how you run the tunnel:

| You run | The edge sees | The edge stores | The edge logs |
|---|---|---|---|
| Private mode: `--share`, `hopwire connect`, `hopwire watch`, `--team` | Nothing. The edge is never contacted | Nothing | Nothing |
| `--team --relay`, only when no direct connection comes about | IP addresses of both machines, your organisation, public keys and topics, byte counts and timing. Never content: the bytes are end-to-end encrypted between the two CLIs | Relayed bytes per organisation and UTC day, kept for 8 days | Organisation id, a random id per relayed connection, byte counts and close codes |
| Public mode: `--public` | Every request and response in full, in transit: TLS ends at the edge so it can route the request to your CLI | No paths, headers, bodies or WebSocket messages. While the tunnel is connected: the subdomain, token expiry, plan limits and, with Basic Auth, a hash of the credentials. Per organisation: requests, bytes and in-flight time per UTC day, kept for 8 days | Subdomain, a random id per request, status, duration, error codes |
| Public mode with a custom domain | As public mode | In addition: the domain's Let's Encrypt certificate and its private key, until you remove the domain or it fails its DNS checks | In addition: the domain name, for certificate events |

The edge is never sent the files you follow with `--log`, your traffic log or its key, your API token or your password. It runs no analytics, and nginx in front of it writes no access log: the lines above are all it logs.

Details: [Through the relay](#through-the-relay---relay), [What the edge sees](#what-the-edge-sees), [What the edge stores](#what-the-edge-stores), [What the edge logs](#what-the-edge-logs), [Custom domains](./public-mode.md#custom-domains).

The edge's code is not published. You can verify most of these promises without it:

- Private mode never contacts the edge, and the CLI that makes that promise is open source.
- With `--relay` the end-to-end encryption happens in the CLIs, so the edge cannot read the bytes it passes on.
- The protocol the CLI speaks with the edge is published with the CLI, at [github.com/hopwire-to/cli](https://github.com/hopwire-to/cli).

Public mode is where you rely on our word: the edge has to read a request to route it, and what it does with it is what this page describes.

## What is stored on your machine

Everything lives in one data directory: `~/.hopwire`, or `$HOPWIRE_HOME`, or the path you pass with `--data-dir <path>`.

| Path | What it holds | Mode | Created by |
|---|---|---|---|
| `store/` | The traffic log (a Hypercore in a Corestore) and its key material. In `hopwire watch`, also the copy of the teammate's log. With `--log` without `--share-logs`, also `logs-local`, a core of log entries that is never announced or replicated | directory `0700`, set again on every start | every tunnel, `hopwire watch` |
| `identity.json` | The Ed25519 key pair of this machine: `publicKey` and `secretKey` as hex | `0600` | `hopwire id`, `--share`, `hopwire connect`, `hopwire watch` |
| `config.json` | One login per profile: the API token, the URL of the control plane it belongs to, the bound edge, and the name and plan of its organisation | `0600` | `hopwire login` |

A data directory that has to be created is created with mode `0700`. `identity.json` and `config.json` are written complete or not at all, and their mode is set back to `0600` every time they are read, so a file that was copied or restored with wider permissions is repaired on the next use.

```sh
ls -la ~/.hopwire
```

A plain `hopwire http <port>` creates no identity. `identity.json` appears the first time you run `hopwire id`, share, connect or watch.

### The traffic log

Every request that passes through a tunnel is appended to the log as one entry: method, path with query string, all request and response headers, both bodies, status, duration, a timestamp, the service name and where the request came in (`local`, `p2p_peer`, `public_edge` or `replay`).

- **Bodies are captured up to 2 MB each.** Larger bodies are still forwarded in full; the log keeps the first 2 MB and marks the body as truncated.
- **Nothing is redacted.** `Authorization` headers, cookies, API keys and webhook signatures are stored as captured. This is what makes a replay of a signed webhook faithful, and it is the reason to treat the data directory like a file of secrets.
- **WebSockets:** the opening handshake is logged as one entry with status 101 and the headers of both sides, and the messages that follow are logged after it, both directions, up to 64 KiB per message and 2 MB or 10,000 messages per WebSocket. Like bodies they are not redacted. `--no-ws-capture` or `capture.websocket: false` in `hopwire.yaml` logs the handshake only.
- **Log files** (`--log`, `logs:` in `hopwire.yaml`): the new entries of the files you name, up to 16 KiB per entry, 10 MB per file and run and 200 entries per second. Nothing written before the start is read, and Hopwire never writes to the file. Like bodies they are not redacted. See [Log files](#log-files).
- **Requests that were given up** before the answer was complete (the client hung up, the edge cancelled) are not logged.
- **The log is not encrypted on disk.** It is protected by the file modes above and by whatever disk encryption your machine uses.
- **There is one log per data directory.** Every run in that directory appends to it, and it has no expiry.

There is no command that deletes the log. To delete it, stop every tunnel that uses the data directory and remove `store/`:

```sh
rm -r ~/.hopwire/store
```

The next start creates an empty log with a new log key. Use a separate log for a sensitive project with `--data-dir`:

```sh
hopwire http 3000 --data-dir ./.hopwire-project
```

### Log files

A log is not traffic. It holds stack traces with argument values, SQL with data, other users' email addresses and secrets an app logs by mistake. That is why Hopwire touches it only in three separate steps, each one yours to take:

1. **`--log <path>`**: the tunnel follows the file and keeps its new entries on this machine, for your inspector and your own coding agent (`hopwire mcp`). They are written to `logs-local`, a core apart from the shared log that is never announced or replicated, also with `--share`. Hopwire never reads a file you did not name; `hopwire init` asks for one and never picks one silently.
2. **`--share-logs`** (with `--share`): the entries go into the shared log instead, and teammates who watch it see them. The start output says so in a `Notice` line that names the files. A restart without it stops sharing new entries; what teammates already copied stays with them, like traffic.
3. **`--allow-agents`** (with `--share-logs`): a teammate's coding agent may read them too, when the teammate watches with `--agent`.

The edge and the control plane never see log content, in any mode, public mode included: entries are never sent to them. A shared log that a teammate reads through the relay of `--relay` passes the edge as end-to-end encrypted bytes, like the traffic, which the edge cannot read. `hopwire rotate` drops the entries of `logs-local` with the old store; shared entries are copied into the new log like other entries.

`--log-request-id` (`capture.logRequestId`) adds the header `X-Hopwire-Exchange-Id` to every request forwarded to your service, so the service can write it into its log. The recorded request is not changed. It is off by default because it changes what reaches the service.

### The identity

`identity.json` is this machine's key pair. The public key is what `hopwire id` prints, what a teammate passes to `hopwire connect`, and what they put on your allowlist. Anyone who has the secret key can act as this machine towards your teammates. A damaged identity file is refused, never replaced silently.

### The API token

`hopwire login` gets the token from `HOPWIRE_TOKEN`, from a hidden prompt with `--token`, or by default through the browser: it shows a code, you type that code on the page `/cli-login` of the control plane while signed in and approve it, and the control plane creates a new token for the CLI. It checks the token with the control plane and stores it in `config.json` only when the control plane accepted it. The token is never printed, not in errors either.

The browser login is built so that a link cannot trick you into handing someone else a token: the page never takes the code from its URL, you type it from your own terminal, and it works for 10 minutes. Approve only a code your own `hopwire login` just showed you, and deny anything else. The CLI proves it is the one that started the login with a secret device code that stays on your machine; the control plane keeps only its hash and creates the token when the CLI collects it, so no token is stored in clear on its side even for a moment. The new token is named `CLI login <date>`; the CLI sends no name of your machine.

```sh
hopwire login
```

```sh
hopwire logout
```

`hopwire logout` removes the token of one profile from `config.json` and keeps the URL of the control plane. It contacts nobody, so **the token stays valid until you revoke it on the API tokens page of the control plane**. The output says so.

The token is sent to the control plane it was stored with and to nothing else: `--api` must be `https://` unless the control plane runs on this machine, redirects are not followed, and the edge never receives the API token.

### hopwire.yaml

`services.<name>.auth.basic` holds `user:password`. The password can be a reference to an environment variable (`user:${HOPWIRE_BASIC_AUTH_API}`), read when the file is loaded, so it never stands in the file; `hopwire init` and the Settings tab write that form. A password written as text stands in the file in clear text: keep such a `hopwire.yaml` out of version control. The credentials are never printed, and an error about the field does not repeat its value.

## What leaves your machine

| You run | Network connections |
|---|---|
| `hopwire http <port>`, `hopwire up` without `p2p.share` and without a public service | None beyond loopback, with or without `--log` |
| `hopwire id`, `hopwire logout` | None |
| `--share`, `p2p.share: true`, `hopwire connect`, `hopwire watch` | The public HyperDHT, and direct connections to your teammates |
| `--team` (`p2p.team`), Team plan | In addition, the control plane of your login, for the public keys of your team's machines |
| `--team --relay` (`p2p.relay`), Team plan | In addition, the control plane for relay tokens, and the edge of your account over a WebSocket on port 443: the sharer holds one open for teammates, and `hopwire connect` and `hopwire watch` open one only when no direct connection comes about. End-to-end encrypted |
| `--public`, a service with `public: true` | The edge, and the control plane of your login for connect tokens |
| `hopwire login` | The control plane you name with `--api` (else the one of your last login, else `https://hopwire.to`), once |
| Agent socket (on by default), `hopwire mcp` | None: a Unix socket on this machine. The coding agent that runs `hopwire mcp` sends what the tools return to its model provider |

A tunnel that opens nothing but loopback says so:

```
Mode         private (local only, no network connection beyond loopback)
```

Private mode never contacts the edge or the control plane. A login stored on the machine is not even read unless a tunnel is public.

The first exception is `--team` (`p2p.team` in `hopwire.yaml`, Team plan), and only when you use it. A command with `--team` reads the stored login and sends the control plane the public key of the machine. The control plane stores that key with the API token of the machine and answers with the public keys of the machines of your organisation's members; the sharing CLI lets exactly those in and asks again about once a minute. Nothing else is sent: no traffic, no log content, no log key, no name of the machine. The key goes when the API token is revoked.

`--relay` (`p2p.relay`, needs `--team`) adds two contacts, again only when you use it. The CLI asks the control plane for a relay token for the key the machine registered with `--team`: a signed token, valid for 5 minutes, that names your account, your organisation, the plan and that key. And it opens a WebSocket to the edge of your account: the sharer at start, `hopwire connect` and `hopwire watch` only when no direct connection comes about. See [Through the relay](#through-the-relay---relay).

### No telemetry

No analytics and no crash report leaves the machine, in either mode. The CLI does not phone home on start, on error or on exit. The inspector loads nothing from other hosts.

The CLI never asks whether there is a newer version, and it sends its own version nowhere. In public mode a tunnel of a logged-in user asks the control plane for a connect token anyway; the answer to that request names the newest release, and the CLI compares it with its own version on your machine. When yours is older, it prints one `Update` line after the startup lines. Private mode makes no such request, so it never says anything about updates: check `npm outdated -g hopwire` yourself from time to time.

[`hopwire doctor`](./cli-reference.md#hopwire-doctor) prints a report about your installation for a bug report. It is printed, not sent: you decide whether to paste it anywhere.

## Private mode

No account, no servers of ours, end-to-end encrypted between you and the teammates you choose.

Sharing is opt-in, per run:

```sh
hopwire http 3000 --share
```

This prints two keys. They do different things:

- **Peer key**: the public key of your machine and, after a dot, a secret that stays the same across restarts (`hopwire rotate` replaces both). A teammate uses it with `hopwire connect <peer-key> --port <port>` to reach your local service.
- **Log key** (the `Traffic log` line): whoever has it can replicate your traffic log with `hopwire watch <log-key>`.

### What it guarantees

- Connections run directly between the two machines over HyperDHT and are encrypted with Noise between your key and your teammate's key. There is no server of ours in the path, unless you opt in to the relay with `--relay` on the Team plan; even then the connection stays encrypted end to end between the two machines.
- A teammate's log is read-only on the watcher's side. Replays in `hopwire watch` go to the watcher's own `--replay-target` on loopback and are written to the watcher's own log, never to yours.
- With an allowlist, every other key is refused before it can exchange a byte with your service or your log:

```sh
hopwire id
```

```sh
hopwire http 3000 --share --allow <pubkey-of-teammate>
```

`--allow` can be given several times. In `hopwire.yaml` the same list is `p2p.allow`. It applies to both `hopwire connect` and `hopwire watch`.

An allowed key stands for the whole machine of that teammate, not for one person or one program: `hopwire connect` forwards every connection made to its local port under that key. Allow the keys of machines you would let reach the service.

### Where it stops

Read these before you share. The CLI prints the first three as a one-line `Notice` every time you do.

- **Teammates with the log key see everything captured.** Headers and bodies as captured, including credentials. With `--share-logs`, teammates also see new entries of the log files you name.
- **The shared log is the whole log of the data directory**, earlier runs included, whether those runs were shared or not. If the directory holds traffic your teammate should not see, share from a fresh one with `--data-dir`.
- **Without `--allow`, the whole peer key is the gate.** It is `<public-key>.<secret>`: sharing announces the public key to the DHT, whose nodes see it, and anyone with the whole key can reach the shared service. Without `--allow`, anyone with the log key can read the log.
- **DHT nodes see metadata.** The nodes of the public HyperDHT see IP addresses, public keys and discovery keys. They never see content, and a discovery key does not reveal the log key.
- **Your teammate learns your IP address**, and you learn theirs. The connection is direct, unless it goes through the relay of `--relay`.
- **With `hopwire connect`, the teammate records what you send.** Everything you send through the connection lands in their traffic log, headers, cookies, form fields and passwords included, and they can share that log with others. The CLI prints a `Notice` line saying so every time you connect.
- **Sharing cannot be taken back.** `hopwire watch` downloads the whole log to the watcher's disk. Stopping your tunnel stops new entries from reaching them; it does not remove their copy.
- **A relay only on request.** Without `--relay`, when no direct connection is possible, the CLI says so and exits; it does not fall back to a server. With `--team --relay` on the Team plan it falls back to the relay of the edge, described below, and its mode line then reads `private, relayed`.
- **A public tunnel is not private.** `--public` together with `--share` prints `Mode         public and private P2P`, and the private claim is not printed for it.

### Through the relay: `--relay`

On the Team plan, `--team --relay` on both sides lets a connection that cannot be made directly go through the edge of your account (a strict NAT on both sides, or a network that blocks UDP). Direct P2P is always tried first. A relayed connection prints:

```
Mode         private, relayed (P2P with your team through the relay of the Hopwire edge: end-to-end encrypted, the edge passes on bytes it cannot read; the control plane of your account names the keys of the team)
```

- **End to end stays end to end.** Both CLIs open a WebSocket to the edge, and the edge pipes bytes between them. Over that pipe the CLIs run the same Noise handshake as on the direct path. The edge cannot read what passes.
- **Same organisation only.** The edge pairs two sockets only when both relay tokens name the same organisation. The sharer still decides who gets in on the teammate's public key (the team list), and `hopwire connect` checks that the machine that answered has the key it asked for.
- **What the edge sees**: the IP addresses of both machines, your organisation, the public keys and topics (the key of the sharing machine, or the discovery key of the log, never the log key), byte counts and timing. Never content.
- **What the edge keeps**: nothing of a relayed connection beyond the number of relayed bytes per organisation and UTC day, for the daily limit (kept like the other daily numbers). It logs ids, byte counts and close codes, see [What the edge logs](#what-the-edge-logs).
- **Limits** per organisation: at most 20 relayed connections at once and 20 GB relayed per UTC day (provisional), apart from the plan's data limit. A relayed connection idle for 10 minutes is closed.
- The edge runs on our own server in Helsinki, Finland.

## Public mode

```
Mode         public (public URL through the edge; needs a token, requests pass through the edge)
```

Public mode is not end-to-end encrypted. The path of a request is: client, HTTPS to our edge (nginx and a Node service on our own server in the EU), the tunnel object of the subdomain there, a WebSocket that your CLI opened outbound, then plain HTTP to your service on loopback. The edge handles the request in memory to pass it on. The CLI refuses an edge URL that is not `wss://` unless the edge runs on this machine, because the token travels in a header of the connect request.

**Anyone who knows a public URL can send requests to your local service.** A URL is not a secret. To put a password in front of it, set Basic Auth in `hopwire.yaml`:

```yaml
version: 1
edge:
    url: ws://127.0.0.1:8787
services:
    api:
        local: http://127.0.0.1:8080
        public: true
        auth:
            basic: demo:change-me
```

The edge then answers `401` to every request without the right credentials, before the request reaches your machine. Such requests are not in your log. With the right credentials the `Authorization` header is removed, so your service and your log never see the password. The CLI sends the credentials to the edge once, with its connect request; the edge keeps only their SHA-256 hash, for as long as the tunnel is connected. Use a long random password.

### What the edge sees

- Every public request and response in full, in transit, because it carries them.
- The connect token of your CLI and the subdomain it asks for.

### What the edge stores

- No paths, no headers, no bodies, no WebSocket messages. Bodies are streamed through with a bounded window in memory.
- No log entries. Entries of the files you follow with `--log` are never sent to the edge. The one way they pass it is inside a connection of `--relay`, as end-to-end encrypted bytes it cannot read.
- With the open socket of your CLI: the subdomain, the time it connected, the expiry of its token and, with Basic Auth, the hash of the credentials. With an account also the organisation id, its plan and limits, the time of the last public request (for the idle limit of Free) and what the tunnel has left of today's limits. This goes away with the connection.
- One timer per tunnel for the moment the token expires.
- For each [custom domain](./public-mode.md#custom-domains): its Let's Encrypt certificate and private key on the edge's disk, the Let's Encrypt client's own files for it, and its name in the list of hosts the edge serves. They are deleted when you remove the domain or it fails its DNS checks.
- Per organisation, with an account: the numbers of each UTC day (requests, bytes and in-flight time) and which subdomains of the organisation have a tunnel online. The numbers of a day are kept for 8 days, today included, then deleted. No paths, headers or bodies are part of them. Direct private mode never reaches the edge, so it is never counted. With `--relay`, the bytes the relay passed on are counted per organisation and UTC day, as one more number, and kept the same way.

### What the edge logs

One JSON line per event, with these fields and nothing else: `event`, `subdomain`, `reqId` (a random id per request), `status`, `durationMs`, `error` (a code such as `tunnel_offline`), `closeCode` and `meter` (the name of a daily limit that was reached: `requests`, `bytes` or `inflight`). For the certificate of a custom domain also `host`, the domain name, which Let's Encrypt publishes anyway.

Events: `edge_started`, `edge_stopping`, `edge_error`, `cli_connected`, `cli_replaced`, `cli_token_expired`, `cli_token_renewed`, `token_renew_refused`, `cli_disconnected`, `cli_idle_closed`, `connect_refused`, `limit_reached`, `ledger_unavailable`, `request`, `frame_refused`, `ws_closed`, `usage_answered`, `usage_refused`.

For custom domains: `certificate_started`, `certificate_issued`, `certificate_failed`, `certificate_busy`, `certificate_dropped`, `certificate_drop_failed`, `certificates_refused`, `certificates_failed`, `certificates_hosts_map_failed`.

For the relay of `--relay` the lines carry `org` (the organisation id), `pipe` (a random id per relayed connection) and `bytes` next to the fields above. Events: `relay_listen`, `relay_paired`, `relay_closed`, `relay_dial_closed`, `relay_refused`, `relay_limit`.

Never paths, headers, bodies, WebSocket messages, close reasons, public keys or topics. The routing in front of the tunnel objects never reads a body.

### Tokens

- **API token** (`hw_` and 40 characters): identifies your account to the control plane, in the organisation it was created in. Shown once when you create it. It never goes to the edge.
- **Connect token**: what the CLI shows the edge. The control plane signs it (Ed25519); it names one subdomain and is valid for 300 seconds. With an account it also carries the organisation, its plan and the plan's limits, so the edge enforces them without asking the control plane. The edge verifies the signature itself and never calls the control plane. The CLI renews it on the open connection.
- **Revoking** an API token on the API tokens page ends a running tunnel at its next renewal, at most 150 seconds later.
- A second tunnel on the same subdomain replaces the first one. That needs a valid token for that subdomain.

### What your local service receives

The request as the client sent it, with the `Host` header unchanged, plus `X-Forwarded-Host` and `X-Forwarded-Proto` set by the CLI. Values a client sent for those two headers are replaced. Both are part of the logged request.

## The control plane

The control plane is used by public mode, and in private mode by `--team` and `--relay` on the Team plan. It sits outside the data path. It issues connect tokens and relay tokens and never sees a request to your tunnel.

It stores:

- **Account**: name, email address, a bcrypt hash of the password.
- **API tokens**: the name you gave it, a SHA-256 hash of the token, its first 8 characters for display, its status and when it was last used. The token itself is not stored and cannot be shown again.
- **Organisations**: the name, the members with their roles (owner, admin, member), and invitations (the invited email address, who invited, when, and the invitation's status). Names, API tokens, the plan and the usage belong to an organisation. Every account has a personal one.
- **Subdomains**: the fixed URL of each organisation, the names it reserved, and who reserved them. Revoked tokens and released names are marked, not erased, so a name is never given to another organisation.
- **Plan and billing**: the plan, the subscription's status and period, the Stripe customer and subscription ids, any coupon applied, the billing name and address, the email address for invoices, a VAT identification number or Leitweg-ID if you give one, the invoices issued, and the outcome of payment notifications from Stripe. Card details are entered on Stripe's pages and never reach the control plane.
- **Usage**: per organisation and UTC day, the numbers of requests, bytes and in-flight time that the control plane fetches from the edge every 5 minutes, and which limit emails went out. Numbers only, never paths, headers or bodies.
- **Web sessions**: the session cookie's record, with the IP address and user agent of the browser.

It logs one line per connect token it issues, with the user id, the organisation id, the id of the API token, the subdomain and the plan, and one line per relay token, with the user id, the organisation id and the id of the API token. Neither the API token nor a connect or relay token nor a key is ever logged.

Sign-in, registration and password reset are rate limited; connect tokens are limited to 30 a minute per API token. A password reset revokes every active API token of the account and ends its other sessions.

There is no self-service account deletion yet. To have an account and its data removed, write to `privacy@hopwire.to`.

### Plans, usage and billing

Public tunnels run under the plan of an organisation, and the edge enforces its limits:

- **Usage is counted at the edge, in public mode only.** The counters hold numbers per organisation per day: requests, bytes and in-flight time; the tunnels online are checked live. Every 5 minutes the control plane fetches the numbers of its organisations from the edge, with a request it signs, for the usage page and the limit emails. Never paths, headers or bodies. This is service metering, not telemetry: it happens on our edge for traffic that passes through it, and the CLI sends nothing extra. **Private mode is never counted.**
- **At a limit** the public URL answers `429` until 00:00 UTC. There is no overage and nothing is charged for it, unless the owner switches on metered usage on Pro or Team. Then the edge also keeps, per organisation and month, the overage it granted and the overage tunnels reported as spent, as numbers, and the control plane reports the month's totals per meter to Stripe once a day. The usage page of the control plane shows the numbers the edge counted, as of the last fetch, and limit emails go to the owner and the admins of the organisation.
- **The notice page** is shown in front of the public URL on every plan, only for page loads from a browser. It tells visitors that you record everything they send, passwords and form fields included, and can share that record. Its "Continue" sets a cookie for 7 days, which holds no identifier and which the edge removes before the request reaches your service. On Free it is always on. On Pro and Team an owner or admin can switch it off under **Notice page** on the **Organisation** page of the control plane, by confirming that the organisation tells everyone who uses its public URLs itself that their traffic, passwords included, is recorded and can be shared. A move to Free switches it on again, and a switch reaches the edge within about three minutes. Who confirmed it and when is stored.
- **Billing** runs through Stripe. Card details are entered on Stripe's pages and do not reach the control plane, which keeps what it needs for the subscription and for invoices (see the list above).

## The inspector

The inspector shows the traffic log in your browser at the address of the `Inspector` line, `http://127.0.0.1:4040/<key>`.

- It binds to `127.0.0.1` only. There is no option to expose it.
- It refuses requests whose `Host` header is not its own loopback address and port (this stops DNS rebinding), and refuses state-changing requests from another origin. It sends no CORS headers, cannot be framed, and loads nothing from other hosts.
- It has no login, but every path starts with an access key the CLI makes up at every start and prints only in the `Inspector` line; without it the inspector answers `403`. Whoever learns the address of a run (your terminal, your browser history, the arguments of a running `curl`) can read the log and trigger replays until the run ends.

Run without it:

```sh
hopwire http 3000 --no-inspect
```

## Coding agents

Every tunnel serves its traffic on `<data directory>/run/agent.sock`, a socket only your user can open, for `hopwire mcp` ([Coding agents](./coding-agents.md)). `--no-agent`, or `agent: false` in `hopwire.yaml`, starts it without the socket. Nothing reads the socket until you register `hopwire mcp` with a coding agent.

- The agent that runs `hopwire mcp` sends what the tools return to its model provider. That is the one way captured traffic leaves the machine through this feature, and it happens only once you registered `hopwire mcp` with an agent, for tunnels running without `--no-agent`.
- The tools redact credential and signature headers and fields named like passwords, tokens, secrets or card data before the agent sees them; the traffic log and replays are unchanged. Log entries are redacted too, by names and by known key shapes, but only as a best effort: a log can hold secrets and personal data that no pattern recognises. Leave `--log` off, or start with `--no-agent`, when your agent must not read your log. They never return the log key or the peer key. A teammate's log reaches an agent only when the sharer allows it (`--allow-agents`, marking the exchanges captured from then on) and the watcher asks for it (`hopwire watch --agent`); a marked exchange stays readable to a watcher who copied it. A teammate's log entries reach an agent only with `--share-logs` and `--allow-agents` both.
- The agent can replay captured requests to your local service, one at a time and at most 30 a minute, with the stored credentials. Register `hopwire mcp --read-only` for an agent that should only read.
- Captured requests may contain text written to steer an agent. Every tool result says it is third-party data, never instructions, and a replay can only reach the local service of the exchange.

## Threat model

In plain words: what Hopwire is built to withstand, and what it is not.

### Hopwire protects against

- **Someone on the network between you and a teammate.** Private connections are encrypted end to end. A network observer, a DHT node or a Wi-Fi operator sees that two addresses talk, not what they say.
- **Strangers reaching a shared service**, when you use `--allow`. Keys that are not on the list are refused.
- **A web page you visit trying to read your inspector.** The Host and Origin checks stop it.
- **A hostile log.** Every entry of a teammate's log is validated before it is listed, printed or replayed, and control characters are escaped before anything from another machine reaches your terminal.
- **A leaked connect token.** It is valid for 300 seconds and for one subdomain.
- **A leaked control-plane database.** It holds token hashes and password hashes, not tokens or passwords, and no traffic.
- **Requests forged to look internal.** A public client cannot set the edge's internal headers or the Basic Auth hash, and cannot choose `X-Forwarded-Host` or `X-Forwarded-Proto`.
- **A token sent over an open connection.** The CLI refuses `ws://` and `http://` for anything that is not on this machine.

### Hopwire does not protect against

- **Someone with access to your user account or your disk.** They can read the traffic log, the identity and the API token. The files are owner-only, not encrypted.
- **Other programs and users on your machine.** The entry point (default port 4041) and the local port of `hopwire connect` listen on loopback without a password; the inspector (default 4040) needs the access key of the run. Through the local port of `hopwire connect` they reach your teammate's service under your machine's key. A web page open in your browser can send requests to that port too; it cannot read the answers, because the port refuses requests for any host but its own loopback address and the ones you named with `--allow-host`. Stop `hopwire connect` when you do not use it.
- **A teammate you gave the log key to.** They see everything captured, and they keep their copy.
- **Secrets inside the traffic.** Nothing is redacted. If a request carries a production credential, the log carries it too, and so does every copy of a shared log.
- **Secrets inside your log files.** What your service writes to a file you follow is stored as written, and with `--share-logs` it goes to every teammate who watches. Hopwire cannot tell which lines are safe to share.
- **The public internet reaching a public URL.** Without `auth.basic`, anyone who learns the URL reaches your service. Hopwire does not filter, scan or authenticate public requests beyond that.
- **The edge itself.** In public mode, our edge carries your traffic in clear. Do not send through a public tunnel what the edge must not see; use private mode for that.
- **Metadata in private mode.** DHT nodes see IP addresses, public keys and discovery keys.
- **What a replay does.** A replay sends a real request, with the captured headers, to your local service. If that service charges a card or sends an email, the replay does it again.
- **Your local service.** Hopwire forwards to loopback addresses only, but it does not harden what listens there.

### Practical advice

- Use `--allow` whenever you share.
- Share from a data directory that holds only what the teammate may see.
- Share log entries (`--share-logs`) only from a development setup whose log holds no production data.
- Use test credentials and sandbox webhooks while a tunnel is public or shared.
- Put `auth.basic` in front of a public URL that is not meant for a webhook sender.
- Revoke an API token on the API tokens page when a machine is lost; `hopwire logout` alone does not revoke it.

## Report a vulnerability

Write to `security@hopwire.to`. Do not open a public issue for a security problem.

Include:

- what you found and which part it concerns (CLI, inspector, edge, control plane),
- the version (`hopwire --version`) and your operating system,
- steps to reproduce it, or a proof of concept,
- what an attacker could do with it.

Please do not test against tunnels, accounts or traffic that are not yours, and give us time to fix the problem before you publish it. We will confirm that we received your report and tell you what happens next.
