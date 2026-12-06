---
title: hopwire.yaml
description: Reference of the project config that hopwire up reads. Every field with its type, default, validation rule and error message, how entry ports are numbered, and what hopwire up does with the file.
---

# hopwire.yaml

`hopwire.yaml` describes every local service of a project in one file. `hopwire up` reads it and starts all of them at once: one traffic log and one inspector for all services, a loopback entry point per service, and public URLs and P2P sharing as the file says.

The file is strict. Unknown keys, a wrong type or a value outside the rules stop `hopwire up` with one sentence that names the offending field by its path, for example `services.api.local`. Nothing is guessed and nothing is started.

## Quick start

`hopwire init` writes the file for you: it asks for the name and port of each service, whether it should be public and whether to share it with teammates, and writes a commented `hopwire.yaml` that `hopwire up` starts as it is. It never overwrites a file, never writes a password and contacts nothing. With `--service web=3000 --yes` it asks nothing. See [hopwire init](./cli-reference.md#hopwire-init).

The smallest file that works:

```yaml
version: 1
services:
    web:
        local: http://127.0.0.1:3000
```

```console
$ hopwire up
Config       /home/you/project/hopwire.yaml (1 service)
Service      web
Mode         private (local only, no network connection beyond loopback)
Forwarding   http://127.0.0.1:4041 -> http://127.0.0.1:3000
Traffic log  <log-key> (0 exchanges)
Inspector    http://127.0.0.1:4040/<key>
```

Send requests to `http://127.0.0.1:4041` instead of `http://127.0.0.1:3000`. Each one is forwarded, written to the traffic log and shown in the inspector.

## Where the file is read from

```
hopwire up [--config <path>]
```

- Without `--config`, `hopwire up` reads `hopwire.yaml` in the working directory.
- `--config <path>` names another file. A relative path is resolved against the working directory.
- `hopwire up` takes no arguments and no other option of its own. The global options `--data-dir <path>`, `-h`, `--help` and `--version` work as with every command.

Error sentences name the file the way you would: relative to the working directory when it lies inside it, by its whole path otherwise.

| Situation | Message |
|---|---|
| No `hopwire.yaml` in the working directory | `There is no hopwire.yaml in this directory; create one with hopwire init, or name a file with --config <path>.` |
| The file given to `--config` does not exist | `The config file <path> does not exist; check the path given to --config.` |
| The file cannot be read (a directory, missing permission) | `The config file <path> cannot be read (<code>); check that it is a readable file.` `<code>` is the error code of the system, for example `EISDIR` or `EACCES`. |
| `--config` with an empty value | `--config needs the path of a config file` |
| An extra argument | `Too many arguments; the command is hopwire up [--config <path>]` |
| An option of another command, for example `--listen` | `--listen is not an option of hopwire up` |

The last three are usage errors: exit code 2, followed by the line `Run "hopwire --help" for usage.` Every other failure on this page, an invalid file included, exits with code 1. Every message goes to stderr as one sentence.

## Structure

```yaml
version: 1            # required
inspector:
    port: 4040        # optional
agent: true           # optional
capture:              # optional
  websocket: true     # optional
  logRequestId: false # optional
edge:
    url: ws://127.0.0.1:8787     # required as soon as a service is public
controlPlane:
    url: https://hopwire.to # optional
p2p:
    share: false      # optional
    allow:            # optional
        - <public key>
    team: false       # optional, instead of allow
    relay: false      # optional, turns on team
    allowAgents: false  # optional
    shareLogs: false  # optional, needs share and a service with logs
services:             # required, at least one
    <name>:
        local: http://127.0.0.1:3000   # required
        public: false                  # optional
        subdomain: <name>              # optional
        auth:
            basic: <user>:<password>   # optional
        logs:                          # optional
            - <path>
            - path: <path>
              name: <name>
        webhooks:                      # optional
            <provider>: <VARIABLE>
```

Top-level keys: `version`, `inspector`, `agent`, `capture`, `edge`, `controlPlane`, `p2p` and `services`. Nothing else is accepted, at any level.

## Fields

### `version`

| | |
|---|---|
| Type | number |
| Required | yes |
| Value | `1`, the only version of the format |

`"1"` in quotes is a string and is refused.

| Problem | Message |
|---|---|
| Missing | `hopwire.yaml: version is missing; add "version: 1" to the file.` |
| Anything but the number 1 | `hopwire.yaml: version must be 1, the only version of the format this tunnel reads.` |

### `inspector.port`

| | |
|---|---|
| Type | whole number, 0 to 65535 |
| Required | no |
| Default | `4040` |

The loopback port of the inspector, which shows the traffic of all services at `http://127.0.0.1:<port>`. `0` picks a free port; the `Inspector` line of the startup output says which one. `hopwire up` always runs with the inspector.

| Problem | Message |
|---|---|
| Not a whole number, or out of range | `hopwire.yaml: inspector.port must be a port number between 0 and 65535 (0 picks a free one).` |
| The port is taken when `hopwire up` starts | `Port 4040 for the inspector is already in use; choose another one with inspector.port in hopwire.yaml.` |
| The port needs privileges | `Port 80 for the inspector needs privileges this user does not have; choose a port above 1023 with inspector.port in hopwire.yaml.` |

The last two are found at start, not while the file is read. Nothing is left running after either.

### `agent`

| | |
|---|---|
| Type | `true` or `false` |
| Required | no |
| Default | the agent socket is on |

Whether a coding agent on this machine can read the traffic of every service and replay it through `hopwire mcp` ([Coding agents](./coding-agents.md)). By default it can, through a socket only your user can open, and nothing reads it until you register `hopwire mcp` with an agent; what the agent reads goes to its model provider. `false` turns the socket off, as `--no-agent` does. `true` makes a socket that cannot open an error, as `--agent` does; left out, `hopwire up` then runs without it and says why on the `Agent` line. `--agent` and `--no-agent` on the command line take precedence over the file.

| Problem | Message |
|---|---|
| Not `true` or `false` | `hopwire.yaml: agent must be true or false.` |

### `capture.websocket`

| | |
|---|---|
| Type | `true` or `false` |
| Required | no |
| Default | `true` |

Whether the messages of WebSockets are recorded, for every service. `false` records the handshake only, as `--no-ws-capture` does for `hopwire http`. CLIs before 0.1.7 do not know the key `capture` and refuse a file that has it.

| Problem | Message |
|---|---|
| Not `true` or `false` | `hopwire.yaml: capture.websocket must be true or false.` |

### `capture.logRequestId`

| | |
|---|---|
| Type | `true` or `false` |
| Required | no |
| Default | `false` |

`true` is `--log-request-id` of `hopwire http`, for every service: every request forwarded to a service carries the header `X-Hopwire-Exchange-Id: <id>`. The recorded request stays as the client sent it; a header of that name the client sent is replaced. A log entry whose text contains a known exchange id is linked to that exchange alone, so entries are linked exactly even when requests overlap. In Laravel, a middleware registered for local development only can add it to every entry:

```text
Log::withContext(['hopwire' => $request->header('X-Hopwire-Exchange-Id')]);
```

It is off by default because it changes what reaches the service. See [`services.<name>.logs`](#servicesnamelogs).

| Problem | Message |
|---|---|
| Not `true` or `false` | `hopwire.yaml: capture.logRequestId must be true or false.` |

### `edge.url`

| | |
|---|---|
| Type | string, a `ws://` or `wss://` URL without a path |
| Required | only when at least one service has `public: true` |
| Default | none |

The edge that serves the public URLs. The URL must be a bare origin: no path, query, fragment, user or password. `ws://` is only accepted for an edge on this machine (`localhost`, `127.x.x.x`, `[::1]`), because the token travels in a header of the connect request. Everything else must be `wss://`.

A local edge (`npm run dev --workspace @hopwire/edge`) listens on `ws://127.0.0.1:8787`.

Without a public service the key is validated when present and otherwise not used.

| Problem | Message |
|---|---|
| Not a string, not a `ws`/`wss` URL, or with a path | `hopwire.yaml: edge.url must be a ws:// or wss:// URL without a path, for example wss://edge.hwr.sh or ws://127.0.0.1:8787 for a local edge.` |
| `ws://` to another machine | `hopwire.yaml: edge.url must use wss:// unless the edge runs on this machine; over ws:// the token would travel unencrypted.` |
| Missing while a service is public | `hopwire.yaml: edge.url is missing, and a service is public; add the URL of the edge, for example ws://127.0.0.1:8787 for a local edge.` |

### `controlPlane.url`

| | |
|---|---|
| Type | string, an `http://` or `https://` URL without a path |
| Required | no |
| Default | none |

The control plane that issues connect tokens for the public services. The same rule as for the edge: a bare origin, and `http://` only for a control plane on this machine, because the API token travels in a header of every request.

The key decides where public services get their token:

- **With `controlPlane.url`:** the account of `hopwire login`. This machine has to be logged in at exactly that control plane. A `subdomain` in the file has to be reserved by the organisation the API token acts in; a public service without one is served under the fixed URL of that organisation. `HOPWIRE_DEV_TOKEN` is not used, whatever it holds.
- **Without it:** the dev token of a local edge, read from the environment variable `HOPWIRE_DEV_TOKEN`.

Token and account are only read when a service is public. A file without a public service never looks at them.

| Problem | Message |
|---|---|
| Not a string, not an `http`/`https` URL, or with a path | `hopwire.yaml: controlPlane.url must be an http:// or https:// URL without a path, for example https://hopwire.to.` |
| `http://` to another machine | `hopwire.yaml: controlPlane.url must use https:// unless the control plane runs on this machine; over http:// the API token would travel unencrypted.` |
| Set, a service is public, and this machine is not logged in | `hopwire.yaml: controlPlane.url is set, so the public services use your account there, but this machine is not logged in; run hopwire login --api <url> first.` |
| Set, a service is public, and this machine is logged in elsewhere | `hopwire.yaml: controlPlane.url is <url>, but this machine is logged in at <other url>; run hopwire login --api <url>, or change the URL in the file.` |
| Not set, a service is public, and `HOPWIRE_DEV_TOKEN` is empty or not set | `A service in hopwire.yaml is public and needs a token: set controlPlane.url in the file to use your account (hopwire login), or set HOPWIRE_DEV_TOKEN to the dev token of a local edge (HOPWIRE_DEV_TOKEN in its .dev.vars).` |

### `p2p.share`

| | |
|---|---|
| Type | boolean |
| Required | no |
| Default | `false` |

Private mode: No account, no servers of ours, end-to-end encrypted between you and the teammates you choose.

`true` announces the traffic log, so teammates can follow it with `hopwire watch <log-key>`, and lets them reach every service of the file with `hopwire connect <peer-key> --port <port> --service <name>`. Sharing is for the whole file: there is no per-service switch.

Read this before you turn it on:

- The shared log holds headers and bodies as captured, including credentials.
- It is the whole log of the data directory, earlier runs included, whether those were shared or not.
- The peer key is `<public-key>.<secret>`; the nodes of the DHT see only the public key. Without `p2p.allow`, anyone with the log key can read the log and anyone with the whole peer key can reach the services.

With `false`, no identity is created and nothing connects to the DHT.

| Problem | Message |
|---|---|
| Not `true` or `false` | `hopwire.yaml: p2p.share must be true or false.` |

The file is YAML 1.2: `yes`, `on` and `1` are not booleans and are refused.

### `p2p.allow`

| | |
|---|---|
| Type | list of strings, each a public key of 64 hexadecimal characters |
| Required | no |
| Default | no list: every key is let in |

The only public keys that may watch and connect. Each teammate prints theirs with `hopwire id`. Upper and lower case are both accepted and treated as the same key.

An empty list is refused. To let everyone with the keys in, remove the key from the file.

The list is validated whether or not `p2p.share` is `true`, and only has an effect when it is.

| Problem | Message |
|---|---|
| Not a list | `hopwire.yaml: p2p.allow must be a list of public keys, as "hopwire id" prints them.` |
| Empty list | `hopwire.yaml: p2p.allow must list at least one public key; remove the key to let every teammate with the keys in.` |
| An entry that is not a key (here the first) | `hopwire.yaml: p2p.allow[0] must be a public key: 64 hexadecimal characters, as "hopwire id" prints them.` |

### `p2p.team`

| | |
|---|---|
| Type | boolean |
| Required | no |
| Default | `false` |

`true` shares with your team only: the machines that members of your organisation registered may watch and connect, and nobody else. It is `--team` of `hopwire http`, see [Private mode](./private-mode.md#share-with-your-team-only---team).

- It needs `p2p.share: true`, an organisation on the Team plan and `hopwire login` on this machine. With `controlPlane.url` in the file, the login has to be one at that control plane.
- It is the one setting of private mode that contacts a server: `hopwire up` sends the public key of this machine to the control plane of your account and gets the keys of the team back, at the start and about once a minute while it runs. Your traffic passes no server.
- It cannot be combined with `p2p.allow`: the team is the list then.
- Teammates add `--team` to `hopwire connect` and `hopwire watch`.

| Problem | Message |
|---|---|
| Not `true` or `false` | `hopwire.yaml: p2p.team must be true or false.` |
| Without `p2p.share: true` | `hopwire.yaml: p2p.team only works together with p2p.share: true; it decides who the shared services and the shared log are for.` |
| Next to `p2p.allow` | `hopwire.yaml: p2p.allow cannot be combined with p2p.team: the team is the list then; remove one of the two.` |
| Not logged in | `hopwire.yaml: p2p.team is true, which needs an account in an organisation on the Team plan, but this machine is not logged in; run hopwire login first, or list the keys under p2p.allow instead.` |
| The organisation is on another plan | The sentence of the control plane, ending in `(team_plan_required)` |

### `p2p.relay`

| | |
|---|---|
| Type | boolean |
| Required | no |
| Default | `false` |

`true` lets teammates whose network allows no direct P2P connection (UDP blocked, or both sides behind a strict NAT) come in through the relay of your account's edge. It is `--relay` of `hopwire http`, see [Private mode](./private-mode.md#through-the-relay-of-the-edge---relay).

- It turns on `p2p.team`, so it needs the Team plan and `hopwire login`: the relay only pairs machines of one organisation. Writing `p2p.team: true` as well is not needed. It needs `p2p.share: true` and cannot be combined with `p2p.allow`.
- Direct P2P keeps working next to it. A connection that comes in through the relay is end-to-end encrypted between the two machines; the edge passes on bytes it cannot read and sees addresses, your organisation, keys and byte counts, never content.
- `hopwire up` gets short-lived relay tokens from the control plane of your account and keeps a WebSocket to the edge of the account open while it runs. The start output has a `Relay` line, and the first relayed connection prints the `Mode         private, relayed (...)` line once.
- Teammates add `--relay` to `hopwire connect` and `hopwire watch` (it turns on `--team` there too).

| Problem | Message |
|---|---|
| Not `true` or `false` | `hopwire.yaml: p2p.relay must be true or false.` |
| Without `p2p.share: true` | `hopwire.yaml: p2p.relay only works together with p2p.share: true; it lets teammates without a direct connection reach the shared services and the shared log.` |
| Together with `p2p.allow` | `hopwire.yaml: p2p.allow cannot be combined with p2p.relay: the relay of the edge (Team plan) only pairs machines of one organisation, so p2p.relay shares with your team; remove p2p.allow.` |

### `p2p.allowAgents`

| | |
|---|---|
| Type | boolean |
| Required | no |
| Default | `false` |

`true` is `--allow-agents` of `hopwire http`: every exchange captured from now on is marked, and a teammate who watches the log with `hopwire watch --agent` lets their coding agent read and replay those. Exchanges captured without it stay closed to agents. See [Coding agents](./coding-agents.md#a-teammates-log).

| Problem | Message |
|---|---|
| Not `true` or `false` | `hopwire.yaml: p2p.allowAgents must be true or false.` |
| Without `p2p.share: true` | `hopwire.yaml: p2p.allowAgents needs p2p.share: true; it lets the coding agents of teammates who watch the shared log read it.` |

### `p2p.shareLogs`

| | |
|---|---|
| Type | boolean |
| Required | no |
| Default | `false` |

`true` is `--share-logs` of `hopwire http`: the new entries of the log files under `services.<name>.logs` go into the shared log, so teammates who run `hopwire watch <log-key>` see them live next to the traffic. Their coding agents read them only with `p2p.allowAgents: true` as well. Without it the entries stay on this machine. Logs often hold secrets and other people's data; the start output says so in a `Notice` line that names the files. The edge and the control plane never see log entries (with `--relay` shared entries cross the edge only as end-to-end encrypted bytes).

A restart without it stops sharing new entries. Entries already shared stay with teammates who copied them, like traffic.

| Problem | Message |
|---|---|
| Not `true` or `false` | `hopwire.yaml: p2p.shareLogs must be true or false.` |
| Without `p2p.share: true` | `hopwire.yaml: p2p.shareLogs needs p2p.share: true; it lets teammates who watch the shared log see the entries of the log files.` |
| No service has `logs` | `hopwire.yaml: p2p.shareLogs needs a service with logs; name the log files to share under services.<name>.logs.` |

### `services`

| | |
|---|---|
| Type | mapping of service names to their settings |
| Required | yes, with at least one service |

One entry per local service. The name shows in the inspector and in the output of `hopwire up`, is written to the traffic log with every exchange, and is what a teammate passes to `--service`.

**Service names.** 1 to 255 bytes without control characters. A name is the text of its key, so `8080:` names a service "8080". A number and the same number in quotes (`1` and `"1"`) are one name and cannot both be used.

**Order.** Services are started, numbered and printed in the order of the file.

| Problem | Message |
|---|---|
| Missing | `hopwire.yaml: services is missing; add at least one service with its local URL.` |
| Not a mapping | `hopwire.yaml: services must be a mapping of service names to their settings.` |
| Empty mapping | `hopwire.yaml: services must name at least one service with its local URL.` |
| A key that is a list or a mapping | `hopwire.yaml: services has a key that is a list or a mapping; name each service with one plain word or number.` |
| Two keys that are one name | `hopwire.yaml: services.1 is given twice; a number and the same number in quotes are one service name, so give each service its own.` |
| The same key twice | `hopwire.yaml is not valid YAML: Map keys must be unique at line 6, column 5; correct the file and start again.` |
| Empty name, control characters or more than 255 bytes | `hopwire.yaml: services[""] is not a usable service name; use 1 to 255 bytes without control characters.` |
| A service without settings (`web:` and nothing below) | `hopwire.yaml: services.web must be a mapping with the keys local, public, subdomain, auth, logs and webhooks.` |

### `services.<name>.local`

| | |
|---|---|
| Type | string, an `http://` URL on this machine without a path |
| Required | yes |

Where the service listens. The host must be a loopback address: `localhost`, `127.x.x.x` or `[::1]`. Only `http://`, and only a bare origin: no path, query, fragment, user or password. Hopwire only forwards to loopback addresses.

| Problem | Message |
|---|---|
| Missing | `hopwire.yaml: services.web.local is missing; it must be an http URL on this machine without a path, for example http://127.0.0.1:3000; Hopwire only forwards to loopback addresses.` |
| Anything else that is not such a URL (`https://`, another host, a path, a number) | `hopwire.yaml: services.web.local must be an http URL on this machine without a path, for example http://127.0.0.1:3000; Hopwire only forwards to loopback addresses.` |

### `services.<name>.public`

| | |
|---|---|
| Type | boolean |
| Required | no |
| Default | `false` |

`true` serves the service under a public URL through the edge. Each public service gets its own subdomain and its own connection to the edge. It needs `edge.url` and a token (see [`controlPlane.url`](#controlplaneurl)).

A service with `false` is reachable through its entry point only, and by teammates when `p2p.share` is `true`.

| Problem | Message |
|---|---|
| Not `true` or `false` | `hopwire.yaml: services.web.public must be true or false.` |

### `services.<name>.subdomain`

| | |
|---|---|
| Type | string |
| Required | no |
| Default | none: the fixed `t-...` URL of your organisation (a random `t-...` name with the dev token) |

The subdomain a public service is served under.

Rules:

- 3 to 63 characters: lowercase letters, digits and hyphens.
- Does not start or end with a hyphen.
- Does not start with `t-` (the space of fixed URLs and random names).
- Not a reserved name: `www`, `api`, `app`, `edge`, `admin`, `mail`, `status`, `docs`, `hopwire`.
- Two public services cannot share one subdomain.

Without the key:

- With the dev token (no `controlPlane.url`), the CLI makes up `t-` followed by 12 characters, new on every start.
- With `controlPlane.url`, the service is served under the fixed URL of your organisation, the same on every start. Only one service can be online under it at a time.

With `controlPlane.url`, a subdomain in the file has to be one your organisation reserved.

On a service that is not public the key is checked against the format rules and otherwise not used. It does not count for the duplicate check either.

| Problem | Message |
|---|---|
| Not a string, or against a rule | `hopwire.yaml: services.api.subdomain must be 3 to 63 lowercase letters, digits or hyphens, must not start or end with a hyphen, must not start with t- and must not be a reserved name such as www or api.` |
| Used by two public services | `hopwire.yaml: services.hooks.subdomain is also the subdomain of the service api; a subdomain serves one service, so give each its own.` |

### `services.<name>.auth.basic`

| | |
|---|---|
| Type | string, `user:password` or `user:${NAME}` |
| Required | no |
| Default | none: the public URL is open to everyone who knows it |

HTTP Basic Auth in front of a public service. The edge asks every public request for these credentials before the request reaches this machine.

Rules:

- A user, a colon, a password. Neither part is empty.
- The user contains no colon. The password may.
- No control characters.
- At most 512 bytes in UTF-8.
- The password may instead be `${NAME}`: exactly one reference to an environment variable, `NAME` of capital letters, digits and underscores, not starting with a digit, and nothing before or after it. The variable is read when the file is loaded; the rules above then apply to the user and its value. A password that contains `${` in any other form is refused.

`auth` takes the one key `basic`. On a service that is not public the value is checked and otherwise not used.

| Problem | Message |
|---|---|
| Not a string, or against a rule | `hopwire.yaml: services.api.auth.basic must be user:password with a user that contains no colon, a password, no control characters and at most 512 bytes.` |
| `${` in the password, but not one whole reference | `hopwire.yaml: services.api.auth.basic takes a password from the environment only as user:${NAME}, one variable of capital letters, digits and underscores and nothing around it.` |
| The variable is not set or empty | `hopwire.yaml: services.api.auth.basic takes its password from the environment variable HOPWIRE_BASIC_AUTH_API, which is not set or empty; set it, then start again.` |
| The value of the variable has a control character or is too long | `hopwire.yaml: services.api.auth.basic takes its password from the environment variable HOPWIRE_BASIC_AUTH_API, whose value has a control character or makes user:password longer than 512 bytes.` |

No message repeats the value of the variable.

See [Basic Auth](#basic-auth) for how it behaves and what to watch out for.

### `services.<name>.logs`

| | |
|---|---|
| Type | list of paths, or of mappings with `path` and `name` |
| Required | no |
| Default | none: no log file is read |

Log files of the service whose new entries are shown next to the traffic, linked to the requests they were written during. It is `--log` of `hopwire http`; how files are followed, cut into entries and linked is described in the [CLI reference](./cli-reference.md#log-files).

```yaml
services:
    api:
        local: http://localhost:8000
        logs:
            - storage/logs/laravel.log
            - path: storage/logs/worker-*.log
              name: worker
p2p:
    share: true
    shareLogs: true
```

- A path is relative to the folder of `hopwire.yaml`, or absolute.
- Nothing written before the start is read, and Hopwire never writes to the file.
- A `*` in the file name follows the newest matching file (Laravel's daily channel: `storage/logs/laravel-*.log`). A `*` in a directory of the path is refused.
- The name labels the entries in the inspector and for agents. Without `name` it is the file name without its extension (`laravel`). Names must differ within a service.
- The entries stay on this machine unless [`p2p.shareLogs`](#p2psharelogs) is `true`.

| Problem | Message |
|---|---|
| Not a list | `hopwire.yaml: services.api.logs must be a list of log files, each a path or a mapping with path and name.` |
| An empty path, or a `*` in a directory | `hopwire.yaml: services.api.logs[0] must be the path of a log file, relative to the folder of this file or absolute, with a * at most in the file name.` |
| An empty `name`, or one with control characters or more than 255 characters | `hopwire.yaml: services.api.logs[1].name must be a name of 1 to 255 characters without control characters.` |
| Two files with the same name | `hopwire.yaml: services.api.logs[1] is named laravel like another log file of this service; give it a name of its own with name:.` |

### `services.<name>.webhooks`

| | |
|---|---|
| Type | mapping of a provider to the name of an environment variable |
| Required | no |
| Default | none: no signature is checked |

The signing secrets of the webhooks this service receives, each by the name of the environment variable that holds it. While `hopwire up` runs in a terminal, every request of that provider shows whether its signature is valid (✓), wrong (✗) or could not be checked (?), and Enter on the request says why. A coding agent's test webhooks to this service (`hopwire_send_webhook`) are signed with it; the secret stays in the tunnel. It is `--webhook-secret <provider>=<VARIABLE>` of `hopwire http`.

```yaml
services:
    api:
        local: http://localhost:8000
        webhooks:
            stripe: STRIPE_WEBHOOK_SECRET
            github: GITHUB_WEBHOOK_SECRET
```

- Providers: `stripe`, `github`, `gitlab`, `shopify`, `slack`, `svix` (Clerk, Resend and others send through Svix), `paddle`, `linear`. For `gitlab`, the variable holds either the webhook's signing token (`whsec_...`) or its secret token.
- The file names the variable, never the secret, so it can stay in Git. A variable that is not set, or is empty, stops the start.
- The check runs on your machine over what was captured. The secret is not printed, not written to the traffic log and not sent anywhere. Nothing is refused because of the result: the request reaches your service either way.
- A valid signature older than five minutes is marked in amber: the libraries of Stripe, Slack and Svix refuse those by default. A replay keeps the original signature, so this is what a replayed webhook shows.
- A body longer than the capture limit (2 MB) cannot be checked.

| Problem | Message |
|---|---|
| A secret instead of a variable name | `hopwire.yaml: services.api.webhooks.stripe must be the name of an environment variable that holds the signing secret, such as STRIPE_WEBHOOK_SECRET; the secret itself does not belong in this file.` |
| A provider that is not in the list | `hopwire.yaml: services.api.webhooks.mailchimp is not a key Hopwire knows; webhooks takes stripe, github, gitlab, shopify, slack, svix, paddle and linear.` |
| The variable is not set | `services.api.webhooks.stripe names the environment variable STRIPE_WEBHOOK_SECRET, which is not set or empty; set it to the signing secret of your stripe webhook endpoint.` |

## Messages for the file as a whole

| Problem | Message |
|---|---|
| Empty file | `hopwire.yaml is empty; it needs "version: 1" and at least one service.` |
| The file is a list or a plain value | `hopwire.yaml must be a mapping with the keys version, inspector, agent, capture, edge, controlPlane, p2p and services.` |
| YAML syntax error | `hopwire.yaml is not valid YAML: <what> at line <n>, column <n>; correct the file and start again.` |
| An alias without its anchor, or aliases nested too deep | `hopwire.yaml is not valid YAML: an alias (*name) has no anchor, or aliases are nested too deep; correct the file and start again.` |
| An unknown top-level key, for example `service` | `hopwire.yaml: service is not a key Hopwire knows; the file takes version, inspector, agent, edge, controlPlane, p2p and services.` |
| An unknown key in a section | `hopwire.yaml: inspector.host is not a key Hopwire knows; inspector takes port.` |
| An unknown key in a service | `hopwire.yaml: services.web.port is not a key Hopwire knows; a service takes local, public, subdomain and auth.` |
| A section that is not a mapping | `hopwire.yaml: inspector must be a mapping with the key port.` |

The same pattern holds for the other sections: `edge takes url`, `controlPlane takes url`, `p2p takes share, allow, team, allowAgents and relay`, `auth takes basic`.

How messages are built:

- With a field: `<file>: <path> <problem>`. Without one: `<file> <problem>`.
- A path reads like `services.api.local` or `p2p.allow[0]`. A service name that is not made of letters, digits, `_` and `-` only is quoted: `services["my app"].local`.
- One problem per run: the first one found stops the start.
- A syntax error gives the kind of problem and its position, and never quotes a line of the file. The value of `auth.basic` is never repeated, in no message.

YAML anchors and aliases work:

```yaml
version: 1
services:
    web: &service
        local: http://127.0.0.1:3000
    api: *service
```

## Entry ports

Every service gets a loopback entry point on `127.0.0.1`. The ports are not set in the file. They are counted:

1. The first service gets `4041`.
2. Each following service gets the next port, in the order of the file.
3. The port of `inspector.port` is left out. With `inspector.port: 4042`, three services get `4041`, `4043` and `4044`.
4. A port that another program holds is not an error: the service takes a free port instead.
5. A count that runs past `65535` takes a free port as well.

The `Forwarding` line of each service says where it really listens. Read the ports from there, not from the rule, when a port might be taken.

With the default inspector port:

| Position in the file | Entry point |
|---|---|
| 1st service | `http://127.0.0.1:4041` |
| 2nd service | `http://127.0.0.1:4042` |
| 3rd service | `http://127.0.0.1:4043` |

Moving a service up or down in the file changes its port. Adding one at the end does not change the others.

## What `hopwire up` does

In this order:

1. Reads and validates the file. An invalid file stops here.
2. If a service is public: reads the token (`HOPWIRE_DEV_TOKEN`) or the account, as described under [`controlPlane.url`](#controlplaneurl).
3. Opens the traffic log of the data directory. All services write to this one log.
4. Starts the entry point of every service, in the order of the file.
5. With `p2p.share: true`: loads or creates the identity of this machine and announces log and services to teammates.
6. Connects every public service to the edge, one connection and one subdomain each.
7. Starts the inspector.
8. Prints the startup lines, then one line per exchange.

If a step fails, everything started before it is closed again and the command exits with code 1.

The data directory is `--data-dir <path>`, else `$HOPWIRE_HOME`, else `~/.hopwire`. Only one tunnel can use a data directory at a time:

```
The data directory <path> is in use by <the other tunnel> (process <id>, since <time>); stop that one, start with --force to stop it, or choose another directory with --data-dir <path>.
```

`hopwire up --force` stops that tunnel as Ctrl+C does and starts in its place.

### Startup output

```
Config       <path of the file> (<n> services)
Service      <name>
Mode         <mode of this service>
Forwarding   <entry point> -> <local URL>
Public URL   <url>                         only for a public service
...                                        the four lines again for each service
Traffic log  <log-key> (<n> exchanges)
Peer key     <public key of this machine>.<secret>  only with p2p.share: true
Notice       ...                           only with p2p.share: true
Logs         <name>  <path>                one per log file under services.<name>.logs
Notice       ...                           only with p2p.shareLogs: true
Inspector    http://127.0.0.1:<port>/<key>
```

`Config` always shows the whole path of the file. With one service it reads `(1 service)`.

The `Mode` line of a service is one of:

| Service | `p2p.share` | Line |
|---|---|---|
| not public | `false` | `Mode         private (local only, no network connection beyond loopback)` |
| not public | `true` | `Mode         private (direct P2P: no account, no servers of ours, end-to-end encrypted between you and the teammates you choose)` |
| public | `false` | `Mode         public (public URL through the edge; needs a token, requests pass through the edge)` |
| public | `true` | `Mode         public and private P2P (public URL through the edge, plus direct P2P with the teammates you choose)` |

With `p2p.team: true` the two lines of a shared service read `Mode         private (direct P2P with your team only: end-to-end encrypted, your traffic passes no server; the control plane of your account names the keys of the team)` and `Mode         public and private P2P (public URL through the edge, plus direct P2P with your team only)`.

When no DHT node answers while the keys are announced, a `Network` line follows: `Network      no DHT node answered from this network (UDP blocked?), so teammates will not find this machine over P2P. On the Team plan set p2p.team: true and p2p.relay: true in hopwire.yaml; without it, make the service public (public: true). hopwire doctor --network says more`. With `p2p.relay: true` a `Relay` line follows (`Relay        on: teammates without a direct connection reach this machine through the edge at <edge>; ...`, or `Relay        not connected yet (<problem>); trying again, direct P2P works meanwhile`), and the first connection that comes in through the relay prints `Mode         private, relayed (P2P with your team through the relay of the Hopwire edge: end-to-end encrypted, the edge passes on bytes it cannot read; the control plane of your account names the keys of the team)` once.

A public service with `auth.basic` marks its URL: `Public URL   <url> (asks for the user and password of auth.basic)`. If the edge did not report a URL, the line reads `Public URL   subdomain <name> (the edge did not report its URL)`.

The `Notice` line with `p2p.share: true`:

- Without `p2p.allow`: `Notice       The shared log contains headers and bodies as captured, including credentials. It is the whole log of this data directory, earlier runs included. Anyone with the log key can read it, and anyone with the whole peer key can reach the service (the part after the dot is its secret; the nodes of the DHT see only the part before it); restrict both with p2p.allow in hopwire.yaml.`
- With `p2p.allow`: the same first two sentences, then `Only the 2 allowed keys can read it or reach the service.` (or `Only the one allowed key ...`).
- With `p2p.team`: the same first two sentences, then `Only machines of the members of <organisation> can read it or reach the service (3 keys now; the list follows the team).`

### While it runs

One line per exchange: method, path, status, duration. With several services each line starts with the service name, padded to the longest name:

```
web  GET     /a  200  3ms
api  POST    /b  200  12ms
```

With one service the name is left out:

```
GET     /a  200  3ms
```

Other lines you may see:

| Line | Meaning |
|---|---|
| `Edge         connection lost; the public URL is offline, next attempt in 1.0 s` | The connection of a public service to the edge dropped; it is tried again. |
| `Edge         connected again; the public URL is served` | It is back. |
| `Could not write to the traffic log; the request was still forwarded` | The exchange was not recorded. |

With several services the edge lines end in ` (service <name>)` and the log line starts with the service name.

### In the inspector

- All services show up in one inspector. Every exchange carries the name of its service.
- The entries of the services' log files are linked to the requests of their own service (Logs tab), and all of them are in the log pane.
- Replay sends an exchange to the local URL of its own service.

### Stopping

- Ctrl-C (or `SIGTERM`) closes everything in order and exits with code 0: entry points and inspector, connections to the edge, P2P, then the traffic log.
- A shutdown that takes longer than 4 seconds is cut short: `Shutdown took too long; exiting without waiting for the rest.`
- A second Ctrl-C exits at once, with code 130 (143 for `SIGTERM`).
- If a public service can no longer be served for good (the edge gave its subdomain to another tunnel, or no longer accepts the token), the reason is printed and the whole command stops with exit code 1, the other services included.

## Several services

```yaml
version: 1

p2p:
    share: true

services:
    web:
        local: http://127.0.0.1:3000
    api:
        local: http://127.0.0.1:8080
    worker:
        local: http://127.0.0.1:9000
```

```console
$ hopwire up
Config       /home/you/project/hopwire.yaml (3 services)
Service      web
Mode         private (direct P2P: no account, no servers of ours, end-to-end encrypted between you and the teammates you choose)
Forwarding   http://127.0.0.1:4041 -> http://127.0.0.1:3000
Service      api
Mode         private (direct P2P: no account, no servers of ours, end-to-end encrypted between you and the teammates you choose)
Forwarding   http://127.0.0.1:4042 -> http://127.0.0.1:8080
Service      worker
Mode         private (direct P2P: no account, no servers of ours, end-to-end encrypted between you and the teammates you choose)
Forwarding   http://127.0.0.1:4043 -> http://127.0.0.1:9000
Traffic log  <log-key> (0 exchanges)
Peer key     <peer-key>
Notice       The shared log contains headers and bodies as captured, including credentials. It is the whole log of this data directory, earlier runs included. Anyone with the log key can read it, and anyone with the whole peer key can reach the service (the part after the dot is its secret; the nodes of the DHT see only the part before it); restrict both with p2p.allow in hopwire.yaml.
Inspector    http://127.0.0.1:4040/<key>
```

A teammate reaches one of them by its name:

```console
$ hopwire connect <peer-key> --port 5000 --service api
```

When the file has more than one service, `--service` is needed:

```
The peer runs several services; choose one with --service <name>.
```

A name that is not in the file:

```
The peer has no service named "apii"; ask your teammate for the name it was started with (--name, or the service name in hopwire.yaml).
```

To follow all three in their own inspector, the teammate runs `hopwire watch <log-key>`.

## Basic Auth

```yaml
services:
    api:
        local: http://127.0.0.1:8080
        public: true
        auth:
            basic: demo:change-me
```

How it behaves:

- The edge checks every request to the public URL. Without the right credentials it answers `401` with the body `Authentication required` and the header `WWW-Authenticate: Basic realm="Hopwire"`. Such a request never reaches this machine.
- The edge removes the `Authorization` header from requests it checked. Your local service does not see the credentials.
- It protects the public URL only. Requests through the loopback entry point and from teammates over P2P are not asked for it.
- The CLI sends the credentials to the edge with every connect request. The edge keeps a SHA-256 hash of them, not the credentials.
- The credentials are never printed: not in the startup lines, not in an error.

**Keep the password out of the file.** Name an environment variable instead of writing the password:

```yaml
auth:
    basic: demo:${HOPWIRE_BASIC_AUTH_API}
```

```bash
export HOPWIRE_BASIC_AUTH_API='a long random password'
hopwire up
```

The variable is read when `hopwire up` loads the file; a missing or empty one stops it with a message that names the variable and the service. `hopwire init` and the Settings tab of the full-screen view write this form, with the variable `HOPWIRE_BASIC_AUTH_<SERVICE>` (the service name in capitals, every character other than a letter or digit as `_`).

A password written as text (`basic: demo:change-me`) still works. It then stands in the file in clear text, so:

- Keep `hopwire.yaml` out of version control. Add it to `.gitignore` and commit an example file with a placeholder instead.
- Do not reuse a password that protects anything else.
- Anyone who can read the file can read the password. Restrict its permissions (`chmod 600 hopwire.yaml`) on a shared machine.
- Replace the placeholder of the example file before the URL goes to anyone.

**Quoting.** `demo:change-me` needs no quotes. Quote the value when the password contains characters YAML reads as syntax, such as `#`, a colon followed by a space, or a leading `*`, `&`, `!` or `@`:

```yaml
auth:
    basic: 'demo:pa#ss: word'
```

## Example file

`hopwire.example.yaml` shows every field. Copy it to `hopwire.yaml` in the project directory and run `hopwire up`, or keep another name and run `hopwire up --config <path>`.

```yaml
# Project config of `hopwire up`: every local service of a project in one file.
#
# Copy it to hopwire.yaml in the project directory (git-ignored here, because auth.basic holds a password) and run
# `hopwire up`, or keep another name and run `hopwire up --config <path>`.
# Unknown keys, another version, a local URL that is not on this machine or a malformed subdomain stop `hopwire up`
# with the path of the offending field, for example "services.api.local".

# The one version of this format.
version: 1

# The inspector shows the traffic of all services: http://127.0.0.1:<port>. Default 4040; 0 picks a free port.
inspector:
    port: 4040

# The edge that serves the public URLs. Needed as soon as one service has `public: true`.
# Local development: `npm run dev --workspace @hopwire/edge` listens on ws://127.0.0.1:8787.
# Anything that is not on this machine has to be wss://.
edge:
    url: ws://127.0.0.1:8787

# The control plane that issues connect tokens for public services. It has to be the one this machine is logged in
# to (`hopwire login --api <url>`); a subdomain below then has to be reserved by the organisation the API token acts
# in, and a public service without one is served under the fixed URL of that organisation. Without this key, public
# services use the dev token of a local edge from the environment variable HOPWIRE_DEV_TOKEN.
# controlPlane:
#     url: http://localhost:8089

# Private mode: direct P2P with teammates, no account, no servers of ours.
p2p:
    # true announces the traffic log (`hopwire watch <log-key>`) and lets teammates reach every service below
    # (`hopwire connect <peer-key> --port <port> --service <name>`). The shared log holds headers and bodies as
    # captured, including credentials.
    share: false
    # Only these public keys may watch and connect (each teammate prints theirs with `hopwire id`).
    # Without the list everyone who has the keys gets in.
    # allow:
    #     - 0000000000000000000000000000000000000000000000000000000000000000
    # Instead of the list: only machines of the members of your organisation (Team plan, `hopwire login`).
    # The control plane of your account then names the keys of the team; your traffic still passes no server.
    # team: true
    # With share: teammates who watch the log also see the new entries of the services' log files (logs: below).
    # Logs often hold secrets and other people's data; teammates' coding agents read them only with allowAgents.
    # shareLogs: true

# One entry per local service; the name shows in the inspector and is what a teammate passes to --service.
# Every service gets a loopback entry point, counted up from 4041 in the order of this file (the port of the
# inspector is left out).
services:
    # Private: reachable through its entry point, and by teammates when p2p.share is true.
    web:
        # An http URL on this machine without a path.
        local: http://127.0.0.1:3000
        # Log files whose new entries are shown next to the traffic, linked to the requests they were written during.
        # Nothing written before the start is read; Hopwire never writes to them. Relative to this file. A * in the
        # file name follows the newest match (Laravel's daily channel); name labels the entries. The entries stay on
        # this machine unless p2p.shareLogs; the edge never sees them.
        # logs:
        #     - storage/logs/laravel.log
        #     - path: storage/logs/worker-*.log
        #       name: worker

    # Public under a subdomain of its own, and only for those who know user and password.
    api:
        local: http://127.0.0.1:8080
        public: true
        # 3 to 63 lowercase letters, digits or hyphens; not starting with t-, not a reserved name such as www.
        subdomain: demo-api
        auth:
            # user:password, asked for by the edge (HTTP Basic Auth) before a request reaches this machine.
            # Replace the placeholder before the URL goes to anyone.
            basic: demo:change-me

    # Public without a subdomain: a random t-... name is used, new on every start.
    hooks:
        local: http://127.0.0.1:4000
        public: true
```

Run as it is, the example starts three services: `web` on `http://127.0.0.1:4041`, `api` on `4042` and `hooks` on `4043`. Two are public, so it needs a local edge on `ws://127.0.0.1:8787` and its dev token:

```console
$ HOPWIRE_DEV_TOKEN=<dev token of the local edge> hopwire up --config hopwire.example.yaml
```

## Plans and limits

`hopwire.yaml` itself is not tied to a plan: the file, the inspector, the traffic log and private mode work without an account. Plans apply to the public services of a file that uses `controlPlane.url`, because those go through the edge under the plan of your organisation. With the dev token of a local edge there is no plan.

- **Tunnels online at once.** Every service with `public: true` is one tunnel. Free allows 1 online at a time, Pro 3, Team 15, counted across every machine of the organisation. A connect beyond the limit is refused with `429`, and `hopwire up` then stops with the edge's sentence (`Your organisation already has <n> of <limit> tunnels online, ...`) and exit code 1, like for any public service that cannot start.
- **Daily limits.** Requests, data and in-flight time are counted per organisation, across all public services of the file and every machine of the organisation. At a limit the edge answers `429` until 00:00 UTC. There is no overage charge unless the owner switched on metered usage ([Public mode, Metered usage](./public-mode.md#metered-usage-optional)). Each public service prints its own `Usage` line at the start.
- **Notice page.** Browsers that load an HTML page from a public URL see a notice page first, on every plan. Webhooks, API calls and curl do not. On Free it is always on; on Pro and Team an owner or admin can switch it off on the **Organisation** page of the control plane ([Public mode](./public-mode.md#limits-per-plan)).
- **Idle disconnect on Free.** The edge closes a public tunnel after 24 hours without a request, and `hopwire up` stops with exit code 1.
- **Names.** A public service without `subdomain` gets the organisation's one fixed `t-...` URL, the same on every start. Only one service can be online under it at a time. Reserved names (`subdomain`) are a Pro and Team feature (5 and 25 names).

Basic Auth at the edge is included on every plan. The full table of limits is in [Public mode](./public-mode.md#limits-per-plan).
