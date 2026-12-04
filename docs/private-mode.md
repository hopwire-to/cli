---
title: Private mode
description: Reach a teammate's local service and watch and replay each other's traffic directly over P2P. What each command does, what others can see, and what happens when no direct connection is possible.
---

# Private mode

Private mode is the default. It connects two developer machines directly, without anything of ours in between.

> No account, no servers of ours, end-to-end encrypted between you and the teammates you choose.

It does two things:

- **Reach**: a teammate opens your local service on their own `127.0.0.1` (`hopwire connect`).
- **Watch and replay**: a teammate follows your traffic log live in their inspector and replays any request against their own local service (`hopwire watch`).

Both sides need the CLI. Private mode cannot receive webhooks from a third party; that is what [public mode](./public-mode.md) is for.

Private mode is built on [HyperDHT](https://github.com/holepunchto/hyperdht), [Hyperswarm](https://github.com/holepunchto/hyperswarm) and [Hypercore](https://github.com/holepunchto/hypercore), the open-source (MIT) peer-to-peer modules of Holepunch, used as published on npm. HyperDHT finds the other machine and punches through NAT, Hyperswarm keeps the connections, and the traffic log is a Hypercore that a teammate replicates. Hopwire adds the protocol on top: who may connect, to which service, and what a teammate may read. Hopwire is not affiliated with Holepunch.

## Three levels

| Command | What leaves your machine |
| --- | --- |
| `hopwire http 3000` | Nothing. The CLI opens no network connection beyond loopback. |
| `hopwire http 3000 --share` | Direct P2P connections to teammates. The public DHT is used to find each other. |
| `hopwire http 3000 --share --team --relay` | Team plan: as above, and a connection that cannot be made directly goes through the edge of your account, end-to-end encrypted. |
| `hopwire http 3000 --public` | Public mode. Requests pass through the edge. Not covered on this page. |

The first line every tunnel prints says which one you are running:

```text
Mode         private (local only, no network connection beyond loopback)
Mode         private (direct P2P: no account, no servers of ours, end-to-end encrypted between you and the teammates you choose)
```

Private mode never contacts the edge or the control plane. A login stored on the machine is not read.

There are two exceptions, both on the Team plan and only when you ask for them:

- [`--team`](#share-with-your-team-only---team) asks the control plane of your account for the keys of your team's machines. Your traffic still passes no server.
- [`--relay`](#through-the-relay-of-the-edge---relay) (turns on `--team`) lets a connection that cannot be made directly go through the edge of your account, end-to-end encrypted. Direct P2P is always tried first. A connection that goes through the relay says so on its first line:

```text
Mode         private, relayed (P2P with your team through the relay of the Hopwire edge: end-to-end encrypted, the edge passes on bytes it cannot read; the control plane of your account names the keys of the team)
```

## Share a service: `hopwire http <port> --share`

```sh
hopwire http 3000 --share
```

```text
Mode         private (direct P2P: no account, no servers of ours, end-to-end encrypted between you and the teammates you choose)
Forwarding   http://127.0.0.1:4041 -> http://127.0.0.1:3000
Traffic log  5d1f0c7a9b3e4d2f8a6c1b0e7f9d3a5c2e4b6d8f0a1c3e5b7d9f1a3c5e7b9d1f (0 exchanges)
Peer key     a3f9c2e17b4d6058c1e2f3a4b5c6d7e8f90123456789abcdef0123456789abcd.5b8e0c3f7a1d9e2b4c6f8a0d2e4b6c8f
Notice       The shared log contains headers and bodies as captured, including credentials. It is the whole log of this data directory, earlier runs included. Anyone with the log key can read it, and anyone with the whole peer key can reach the service (the part after the dot is its secret; the nodes of the DHT see only the part before it); restrict both with --allow <pubkey>.
Inspector    http://127.0.0.1:4040/<key>
```

`--share` does two things at once:

- It accepts `hopwire connect` from teammates. They need the **peer key**.
- It announces the traffic log so teammates can follow it with `hopwire watch`. They need the **log key** (the value on the `Traffic log` line).

The two keys are different and do different jobs. Give a teammate only the one they need.

| Key | What it is | What it lets a teammate do |
| --- | --- | --- |
| Peer key | The public key of your machine. `hopwire id` prints it. | Send requests to your shared service |
| Log key | The key of the traffic log in your data directory | Read everything in the log |

Both are 64 hexadecimal characters. Upper and lower case are both accepted. The inspector's status bar shows both with a copy button.

The other options of `hopwire http` work as usual with `--share`:

| Option | Default | Meaning |
| --- | --- | --- |
| `--listen <port>` | `4041` | Loopback port of the entry point; `0` picks a free one |
| `--inspect <port>` | `4040` | Loopback port of the inspector; `0` picks a free one |
| `--no-inspect` | | Run without the inspector |
| `--name <service>` | `default` | Service name written to the traffic log |
| `--data-dir <path>` | `$HOPWIRE_HOME` or `~/.hopwire` | Where identity and traffic log are stored |

Requests a teammate sends through `hopwire connect` go through the same interceptor as everything else. They show up in your terminal and your inspector with the source `peer`.

Your terminal does not list who is watching the log or who is connected. If that matters, use `--allow`.

### The shared-log notice

The `Notice` line is printed on every start with `--share`. It says three things that are easy to miss:

1. **The log holds headers and bodies as captured, including credentials.** Authorization headers, cookies, API keys and webhook signatures are stored as they arrived. Bodies are captured up to 2 MB each. Whoever reads the log reads all of it.
2. **It is the whole log of the data directory, earlier runs included.** There is one traffic log per data directory, and it has the same key every time. Sharing it today also shares what you captured last week without `--share`. The `Traffic log` line tells you how many exchanges are already in it.
3. **Without `--allow`, the keys are the only gate.** Anyone with the log key can read the log. The peer key is `<public-key>.<secret>`: the nodes of the DHT see the public key, never the secret after the dot, and anyone with the whole peer key can reach the service.

With `--allow` the last part of the notice changes to:

```text
Only the one allowed key can read it or reach the service.
Only the 3 allowed keys can read it or reach the service.
```

To share a log with no history, start the tunnel with a fresh data directory:

```sh
hopwire http 3000 --share --data-dir ~/.hopwire-demo
```

A new data directory also has a new identity, so its peer key is different from the one `hopwire id` prints for the default directory.

A teammate who watched your log has a copy of it on their machine. Stopping the tunnel stops new entries from reaching them. It does not take back what they already have.

## Restrict who gets in: `--allow <pubkey>`

```sh
hopwire http 3000 --share \
  --allow 7c0e5a1d93b2f4486a7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c4 \
  --allow 0b1c2d3e4f5061728394a5b6c7d8e9f00112233445566778899aabbccddeeff0
```

With `--allow`, only the listed public keys may connect or watch. Every other key is refused before any data is exchanged. The option can be given several times.

The key to list is the teammate's own peer key: what `hopwire id` prints on their machine, and what `hopwire connect` and `hopwire watch` print on their `Peer key` line. The same key covers both connecting and watching.

`--allow` needs `--share`. Without it:

```text
--allow only works together with --share
Run "hopwire --help" for usage.
```

Use `--allow` whenever you know in advance who should get in. Without it the peer key alone admits anyone who knows it.

### Let teammates' coding agents read it: `--allow-agents`

`hopwire http 3000 --share --allow-agents` marks every exchange captured from now on for agents. A teammate who watches the log with `hopwire watch --agent` lets their coding agent read and replay those exchanges; what the agent reads goes to its model provider. The start output says so in an `Agents` line. Exchanges captured before, or after a start without the flag, stay closed to agents; a marked one stays readable to a teammate who copied it. It works with `--allow` and `--team` alike and is available on every plan. In `hopwire.yaml` it is `p2p.allowAgents: true`.

### Share the log of your service too: `--share-logs`

`--log <path>` follows a log file of your service, for example `storage/logs/laravel.log`, and shows its new entries next to the request they were written during ([CLI reference](./cli-reference.md#log-files)). On its own it keeps them on your machine: they are stored apart from the shared log and never announced or replicated, even with `--share`.

```sh
hopwire http 8000 --share --log storage/logs/laravel.log --share-logs
```

```text
Logs         laravel  storage/logs/laravel.log
Notice       Teammates who watch this log see new entries of laravel.log. Logs often hold secrets and other people's data.
```

With `--share-logs` the entries go into the shared log, and teammates who run `hopwire watch <log-key>` see them live next to your traffic, with no option on their side. Each step is its own choice because a log holds more than traffic: stack traces with argument values, SQL with data, other users' email addresses, secrets an app logs by mistake.

- Only entries written while the tunnel runs are shared, never the file's earlier content.
- A teammate's coding agent reads them only when you also start with `--allow-agents`.
- A restart without `--share-logs` stops sharing new entries. Entries already shared stay with teammates who copied them, like traffic.
- The edge and the control plane never see log entries, also when the same tunnel has a public URL. With `--relay` shared entries cross the edge only as end-to-end encrypted bytes, like the traffic.
- In `hopwire.yaml` it is `p2p.shareLogs: true`, with the files under `logs:` of a service. It works on every plan, without an account.

## Share with your team only: `--team`

On the Team plan the list can be your team itself. Nobody collects keys by hand, and the list follows the team: a new member gets in, and someone who left does not.

```sh
hopwire http 3000 --share --team
```

```text
Mode         private (direct P2P with your team only: end-to-end encrypted, your traffic passes no server; the control plane of your account names the keys of the team)
Forwarding   http://127.0.0.1:4041 -> http://127.0.0.1:3000
Traffic log  5d1e0c4b7a69f3028e1d2c3b4a5968778695a4b3c2d1e0f9a8b7c6d5e4f3a2b1 (0 exchanges)
Peer key     a3f9c2e17b4d6058c1e2f3a4b5c6d7e8f90123456789abcdef0123456789abcd.5b8e0c3f7a1d9e2b4c6f8a0d2e4b6c8f
Notice       The shared log contains headers and bodies as captured, including credentials. It is the whole log of this data directory, earlier runs included. Only machines of the members of Acme can read it or reach the service (3 keys now; the list follows the team).
```

A teammate adds `--team` to their command:

```sh
hopwire connect a3f9c2e17b4d6058c1e2f3a4b5c6d7e8f90123456789abcdef0123456789abcd.5b8e0c3f7a1d9e2b4c6f8a0d2e4b6c8f --port 4141 --team
hopwire watch 5d1e0c4b7a69f3028e1d2c3b4a5968778695a4b3c2d1e0f9a8b7c6d5e4f3a2b1 --team
```

What it needs:

- An organisation on the **Team plan**.
- `hopwire login` on every machine, in that organisation. The machine of the sharer and the machine of each teammate.
- `--team` on both sides. On the sharer it sets who gets in. On a teammate's machine it registers that machine's key with the organisation, which is what lets it in.

How it works:

1. A command with `--team` sends the public key of the machine (what `hopwire id` prints) to the control plane of your account, with the API token of `hopwire login`. The control plane stores the key with that token.
2. The control plane answers with the keys of all machines the members of the organisation registered.
3. The sharer lets exactly these keys in. Every other key is refused before any data is exchanged, like with `--allow`.
4. While the tunnel runs, it asks for the list again about once a minute, and at once when a key knocks that it does not know yet. So a teammate who just ran their first command with `--team` gets in on the first try.

`hopwire connect ... --team` also checks the other direction: it only connects to a peer key that a member of your organisation registered. A key that is not one of your team's is refused with `No member of <organisation> has registered the key ...`.

Taking a machine out:

- **Revoke its API token** on the API tokens page of the control plane. That is also what to do with a lost laptop.
- **Remove the member** from the team. This revokes their API tokens.

Either way the key is off the list with the next fetch, within about a minute, and every connection that key has open is closed then. The sharer's terminal says so:

```text
Team         2 keys of Acme are let in now
```

What `--team` does not do:

- It does not send traffic, log content, the log key or anything about your service to the control plane. The control plane gets the API token and one public key, and answers with public keys. The connections stay direct between the machines and end-to-end encrypted. Only with [`--relay`](#through-the-relay-of-the-edge---relay) on top can a connection that cannot be made directly go through the edge, still end-to-end encrypted.
- It cannot be combined with `--allow`. With `--team` the team is the list.
- It does not take back a copy. A teammate who watched your log keeps what they already replicated, also after they left the team.

If the control plane cannot be reached while the tunnel runs, the last list stays in force and the terminal says so (`Team         ... The last list of keys stays in force.`). If it refuses the list for good, because the organisation left the Team plan or the API token was revoked, nobody is let in any more and the tunnel stops with that reason.

In `hopwire.yaml` the same is `p2p.team: true`, see [hopwire.yaml](./hopwire-yaml.md).

## Your key: `hopwire id`

```sh
hopwire id
```

```text
7c0e5a1d93b2f4486a7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c4
```

Prints the public key of this machine and exits. This is the key a teammate puts into `--allow`. Running the command opens no network connection.

The identity is a key pair in `identity.json` of the data directory, readable for your user only. It is created on first use by `hopwire id`, `--share`, `hopwire connect` or `hopwire watch`. A plain `hopwire http` creates none.

Each data directory has its own identity. `hopwire id --data-dir <path>` prints the key of that directory.

If the file is damaged, the CLI refuses it and never replaces it on its own:

```text
The identity file /home/you/.hopwire/identity.json is damaged; move it away and run the command again to create a new identity (the peer key of this machine changes).
```

## New keys: `hopwire rotate`

Neither key changes by itself: the peer key and the log key of a data directory are the same on every start. If one went to the wrong person, stop the tunnel and run:

```bash
hopwire rotate
```

```text
Rotated      the keys of /home/you/.hopwire; the old ones no longer lead anywhere
Peer key     <new peer key>
Traffic log  <new log key> (42 exchanges)
```

- The peer key and the log key are both new. The old ones no longer lead anywhere.
- The traffic history is kept: it is copied into the new log, shared log entries included. Log entries that stayed on this machine (a run without `--share-logs`) are dropped with the old store.
- A teammate who lists your peer key under `--allow` or `p2p.allow` needs the new one.
- What somebody already copied from the old log stays with them. Change any credentials it held.
- Your account, the API token and your public URLs are not affected.
- The command opens no network connection. While a tunnel runs on the data directory it changes nothing and asks you to stop the tunnel first.

## Reach a teammate's service: `hopwire connect <peer-key>`

```sh
hopwire connect a3f9c2e17b4d6058c1e2f3a4b5c6d7e8f90123456789abcdef0123456789abcd.5b8e0c3f7a1d9e2b4c6f8a0d2e4b6c8f --port 5000
```

```text
Mode         private (direct P2P: no account, no servers of ours, end-to-end encrypted between you and the teammates you choose)
Forwarding   http://127.0.0.1:5000 -> peer a3f9c2e17b4d6058c1e2f3a4b5c6d7e8f90123456789abcdef0123456789abcd
Peer key     7c0e5a1d93b2f4486a7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c4
```

Now `http://127.0.0.1:5000` on your machine is your teammate's service:

```sh
curl http://127.0.0.1:5000/health
```

| Option | Meaning |
| --- | --- |
| `--port <port>` | Required. Loopback port that reaches the teammate's service; `0` picks a free one. |
| `--service <name>` | The service to reach, when the teammate shares more than one |

How it behaves:

- The `Peer key` line shows **your** key, the one your teammate would put into `--allow`.
- Every TCP connection to the local port becomes one end-to-end encrypted stream to the teammate's machine. Bytes are passed both ways unchanged. WebSockets work.
- The request arrives at the teammate's interceptor, is forwarded to their service and recorded in **their** traffic log with the source `peer`. `hopwire connect` records nothing on your side and has no inspector.
- The connection is checked at start. A wrong key, a refusal or a failed hole punch is reported before the local port opens, and the command exits with code 1 instead of failing on your first request. A peer that accepts the stream but does not answer is given up after 30 seconds.
- If a later connection to the peer cannot be opened, your client sees a closed connection and the reason is printed in the terminal where `hopwire connect` runs.
- A stream that sits idle is closed by the sharing side when no complete request head arrives within 60 seconds, and a stream whose request body has not fully arrived after 5 minutes is closed as well. Your client simply opens a new connection. A request that is waiting for its answer is never cut off, and neither is a stream that became a WebSocket.

`--service` is only needed when the teammate runs several services with `hopwire up`. The name is the one in their `hopwire.yaml`, or the `--name` they started `hopwire http` with.

### Messages from `hopwire connect`

Keys in messages are shortened to the first 8 and last 4 characters.

| Message | What to do |
| --- | --- |
| `hopwire connect needs --port <port>, the loopback port that reaches the peer` | Add `--port`. |
| `The peer key must be a public key: 64 hexadecimal characters, as hopwire prints them` | Check that the key was copied in full. |
| `No peer with the key a3f9c2e1...abcd was found; check the key, your network connection and that your teammate's tunnel is running and shared (--share, or p2p.share in hopwire.yaml). If it is, their network may block the DHT: ask your teammate to run hopwire doctor --network on the sharing machine. On the Team plan both sides then use --team --relay.` | The key is not announced. Most often the tunnel is not running or runs without `--share`. If it does run shared, the teammate's network may block the DHT; `hopwire doctor --network` on the sharing machine says so. |
| `The peer a3f9c2e1...abcd was found but did not accept the connection; if your teammate uses --allow, it has to list this machine's key <your key>.` | Send your teammate the key from the message. A refusal by the allowlist cannot be told from a sharer that just stopped, so the message names both. |
| `The peer runs several services; choose one with --service <name>.` | Add `--service`. |
| `The peer has no service named "api"; ask your teammate for the name it was started with (--name, or the service name in hopwire.yaml).` | Fix the name. |
| `The peer a3f9c2e1...abcd did not answer in time; check your connection and try again.` | Try again. |
| `The peer did not understand this connect request; make sure both sides run the same version of Hopwire.` | Update both sides to the same version. |
| `No direct connection to the peer a3f9c2e1...abcd was possible (<code>); try again from another network, or, on the Team plan, connect through the relay of the edge with --team --relay (your teammate shares with --relay too).` | See [When hole punching fails](#when-hole-punching-fails). |
| `No direct connection to the peer a3f9c2e1...abcd came about, and the relay did not connect either: <problem>.` | With `--relay`. The problem says why, for example `the teammate is not reachable through the relay: its tunnel runs without --relay, is not running, or belongs to another organisation`. See [Through the relay of the edge](#through-the-relay-of-the-edge---relay). |
| `Port 5000 for the local end of the tunnel is already in use; choose another one with --port <port>.` | Pick another port. |

## Follow a teammate's log: `hopwire watch <log-key>`

```sh
hopwire watch 5d1f0c7a9b3e4d2f8a6c1b0e7f9d3a5c2e4b6d8f0a1c3e5b7d9f1a3c5e7b9d1f \
  --replay-target http://127.0.0.1:3000
```

```text
Mode         private (direct P2P: no account, no servers of ours, end-to-end encrypted between you and the teammates you choose)
Watching     5d1f0c7a9b3e4d2f8a6c1b0e7f9d3a5c2e4b6d8f0a1c3e5b7d9f1a3c5e7b9d1f (42 exchanges)
Peer key     7c0e5a1d93b2f4486a7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c4
Replay to    http://127.0.0.1:3000
Inspector    http://127.0.0.1:4040/<key>
```

| Option | Default | Meaning |
| --- | --- | --- |
| `--replay-target <url>` | none | Local service that replays are sent to. Without it Replay is off. |
| `--inspect <port>` | `4040` | Loopback port of the inspector; `0` picks a free one |
| `--agent` | off | A coding agent on your machine may read the exchanges the teammate allowed for agents (`--allow-agents`), through `hopwire mcp`. See [Coding agents](./coding-agents.md#a-teammates-log) |
| `--log <path>` | none | With `--replay-target` only: follow the log file of your own service, so the entries of your replays show next to them. They stay on your machine |

How it behaves:

- The whole log is copied to your machine, old entries included, and new exchanges arrive live. Each one is printed as a line in the terminal and appears in the inspector.
- The inspector shows a `Watching a shared log` badge. Entries from the teammate's log carry a `remote` tag.
- Your own traffic log is shown next to the remote one. That is the log of your data directory: your replays, plus anything that directory captured earlier.
- The teammate's log is read-only. Nothing you do is written to it.
- When the teammate shares with `--share-logs`, the new entries of their log files arrive live too, linked to their requests and tagged `watching` in the inspector. A watcher on Hopwire 0.1.9 or older skips them and sees the traffic as before.
- With `--log`, your own service's log is followed while you watch: a replay's entries are linked to the replay. They are written to your local data directory only.
- Without `--replay-target` the startup line reads `Replay       off; start hopwire watch with --replay-target <url> to replay to a local service` and the inspector disables both replay buttons.
- `--replay-target` must be an `http` URL on this machine without a path, for example `http://127.0.0.1:3000`.
- `hopwire watch` always runs with its inspector; `--no-inspect` is not an option here.
- If the teammate stops their tunnel, what you already copied stays readable. The CLI reconnects on its own when they are back.

### Messages from `hopwire watch`

| Message | What to do |
| --- | --- |
| `The log key must be a public key: 64 hexadecimal characters, as hopwire prints them` | Check that the key was copied in full. |
| `Nobody is sharing the log 5d1f0c7a...9d1f right now; check the key, your network connection and that your teammate's tunnel is running and shared (--share, or p2p.share in hopwire.yaml). If it is, their network may block the DHT: ask your teammate to run hopwire doctor --network on the sharing machine. On the Team plan both sides then use --team --relay.` | The tunnel is not running, or runs without `--share`, or the teammate's network blocks the DHT; `hopwire doctor --network` on the sharing machine says so. |
| `The sharer of the log 5d1f0c7a...9d1f was found but no connection came about: either no direct connection was possible (on the Team plan --team --relay goes through the relay of the edge then), or it runs with --allow, which then has to list this machine's key <your key>, or it shares with --team: then run this command with --team.` | Send your teammate the key from the message, or add `--team` when the sharer uses it. If you are already on the allowlist, see [When hole punching fails](#when-hole-punching-fails). With `--team` the middle part reads `(on the Team plan --relay goes through the relay of the edge then, when the sharer uses it too), or it shares with another team than the one this machine is logged in to`. |
| `Nobody shares the log 5d1f0c7a...9d1f on the DHT, and the relay did not connect either: <problem>.` | With `--relay`. Check the key and that your teammate's tunnel runs with `--share --team --relay`. |
| `The sharer of the log 5d1f0c7a...9d1f was found but no direct connection came about, and the relay did not connect either: <problem>.` | With `--relay`. The problem says why. See [Through the relay of the edge](#through-the-relay-of-the-edge---relay). |
| `That is the key of the traffic log on this machine; hopwire watch takes the log key a teammate shared.` | You passed your own log key. |
| `--replay-target must be an http URL on this machine without a path, for example http://127.0.0.1:3000` | Fix the URL. |
| `The data directory /home/you/.hopwire is in use by <the other tunnel> (process <id>, since <time>); stop that one, start with --force to stop it, or choose another directory with --data-dir <path>.` | See below. |

The lookup of the log and the first connection may take up to 30 seconds before one of the first two messages appears.

### One tunnel per data directory

`hopwire http`, `hopwire up` and `hopwire watch` each hold the data directory while they run. To watch a teammate's log while your own tunnel is running, give the watch its own directory:

```sh
hopwire watch <log-key> --replay-target http://127.0.0.1:3000 \
  --data-dir ~/.hopwire-watch --inspect 4050
```

That directory has its own identity. If your teammate uses `--allow`, send them the key from this command's `Peer key` line, or run `hopwire id --data-dir ~/.hopwire-watch`.

`hopwire connect` and `hopwire id` do not hold the data directory and can run next to anything.

## Walkthrough: multiplayer replay

Ana receives a webhook that crashes her handler. Ben wants to reproduce it against his own checkout, with the exact request Ana got. Both have the app running on port 3000.

**1. Ben prints his key and sends it to Ana.**

```sh
hopwire id
```

```text
7c0e5a1d93b2f4486a7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c4
```

**2. Ana shares her tunnel, for Ben only.**

```sh
hopwire http 3000 --share --allow 7c0e5a1d93b2f4486a7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c4
```

```text
Mode         private (direct P2P: no account, no servers of ours, end-to-end encrypted between you and the teammates you choose)
Forwarding   http://127.0.0.1:4041 -> http://127.0.0.1:3000
Traffic log  5d1f0c7a9b3e4d2f8a6c1b0e7f9d3a5c2e4b6d8f0a1c3e5b7d9f1a3c5e7b9d1f (0 exchanges)
Peer key     a3f9c2e17b4d6058c1e2f3a4b5c6d7e8f90123456789abcdef0123456789abcd.5b8e0c3f7a1d9e2b4c6f8a0d2e4b6c8f
Notice       The shared log contains headers and bodies as captured, including credentials. It is the whole log of this data directory, earlier runs included. Only the one allowed key can read it or reach the service.
Inspector    http://127.0.0.1:4040/<key>
```

She sends Ben the log key from the `Traffic log` line.

**3. Ben watches the log and points replays at his own service.**

```sh
hopwire watch 5d1f0c7a9b3e4d2f8a6c1b0e7f9d3a5c2e4b6d8f0a1c3e5b7d9f1a3c5e7b9d1f \
  --replay-target http://127.0.0.1:3000
```

He opens the address of his `Inspector` line. The list is empty and says "No requests yet".

**4. A request reaches Ana's entry point.**

```sh
curl -X POST http://127.0.0.1:4041/webhooks/orders \
  -H 'content-type: application/json' \
  -d '{"order":1042,"status":"paid"}'
```

Both terminals print the exchange:

```text
POST    /webhooks/orders  500  18ms
```

In Ben's inspector the request appears right away, tagged `remote`, with Ana's request and response headers and bodies.

**5. Ben replays it.**

He selects the request and clicks **Replay**. Next to the button the inspector says where it goes: `Goes to http://127.0.0.1:3000`. The stored request is sent to Ben's service, method, path, headers and body as captured.

The result is a new entry in Ben's own log, with the source `replay` and a `Replay of` link back to the original. His terminal prints its line too.

**6. Ben changes the request and sends it again.**

**Edit & Replay** opens the request for editing: method, path, headers and body. **Send replay** sends the changed request to the same target. The original entry stays as it was.

**What Ana sees:** nothing of Ben's replays. They run on Ben's machine and are written to Ben's log. If Ana should see them, Ben shares his own tunnel and Ana watches his log.

**Limits of a replay:**

- A body above the 2 MB capture limit is stored truncated. The Replay button then says `The stored body was truncated. Use Edit & Replay to supply the body.` A truncated binary body cannot be replayed at all.
- A WebSocket is replayed as a new connection to your target that sends the recorded client messages; a client message captured only in part has to be replaced or removed with Edit & Replay. A handshake from a teammate on a CLI before 0.1.7 has no messages.
- The stored headers are sent as captured. That includes any credentials in them, which now go to your local service.

## What others can see

Private mode is direct and encrypted, and it is still not invisible. Here is who sees what.

**The nodes of the DHT.** Machines find each other through the public HyperDHT, a network run by its participants and not by us. Its nodes see IP addresses, public keys and discovery keys. That includes your peer key once you share. They never see content: no requests, no responses, no log entries. The log is announced under a discovery key that does not reveal the log key.

**Teammates with the log key.** They see everything captured: every request and response in the log of that data directory, headers and bodies, credentials included, earlier runs included. They keep a copy. With `--share-logs`, teammates also see new entries of the log files you name.

**Anyone with the peer key.** Without `--allow`, they can send requests to your shared service through `hopwire connect`. Your service sees those requests like any others. The peer key is announced to the DHT, so do not treat it as a password.

**With `--allow`.** Only the listed keys can read the log or reach the service, whoever else has learned the keys.

**With `--team`.** Only machines that members of your organisation registered can read the log or reach the service.

**With `--relay`.** A connection that goes through the relay passes the edge of your account as end-to-end encrypted bytes. The edge sees the IP addresses of both machines, your organisation, the public keys and topics (the key of the sharing machine, or the discovery key of the log, never the log key), byte counts and timing. It never sees content and stores none of it; it logs only ids, byte counts and close codes.

**Us.** Nothing. Private mode never contacts the edge or the control plane, and the CLI sends no telemetry, analytics, update checks or crash reports in either mode. The exceptions are the two options of the Team plan. With `--team` the control plane gets the public key of each machine that uses the option and stores it with the API token of that machine, until the token is revoked. With `--relay` it also issues short-lived relay tokens for that key, and the edge pipes a connection that cannot be made directly, as described above. Neither ever gets readable traffic.

**The streams themselves.** Every connection between two machines is end-to-end encrypted. Whoever relays packets on the way sees that two IP addresses talk to each other, and nothing of what they say.

## When hole punching fails

Private mode needs a direct connection between the two machines. Both usually sit behind a router, so the CLI uses hole punching to open one. On some networks that does not work, for example behind strict corporate firewalls or some mobile and carrier-grade NATs.

Without `--relay` there is nothing to fall back to: a relay is a server of ours in the middle of your traffic, which plain private mode promises not to have. So the CLI says so and stops. On the Team plan you can opt in to the relay of the edge, see [below](#through-the-relay-of-the-edge---relay).

`hopwire connect` exits with code 1:

```text
No direct connection to the peer a3f9c2e1...abcd was possible (<code>); try again from another network, or, on the Team plan, connect through the relay of the edge with --team --relay (your teammate shares with --relay too).
```

`hopwire watch` exits with code 1. From the watching side this case cannot be told from a refusal by the allowlist, so the message names both:

```text
The sharer of the log 5d1f0c7a...9d1f was found but no connection came about: either no direct connection was possible (on the Team plan --team --relay goes through the relay of the edge then), or it runs with --allow, which then has to list this machine's key 7c0e5a1d93b2f4486a7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c4, or it shares with --team: then run this command with --team.
```

What to try:

- Check the allowlist first. If your teammate uses `--allow`, make sure it lists the key printed in the message.
- Change the network on one side: a phone hotspot, home instead of office, VPN off.
- `hopwire doctor --network` on both sides says which network is the strict one, whether two machines on the same network can connect directly (its `Same network` line), and whether the relay of your edge can be reached from it.
- On the Team plan, use `--team --relay` on both sides.
- If one of you only needs the other's service to be reachable and not private, use public mode for that service.

## Through the relay of the edge: `--relay`

On the Team plan a connection that cannot be made directly can go through the relay of your account's edge. That covers two networks behind strict NATs, and networks that block UDP altogether, where the DHT cannot be reached at all: the relay is a WebSocket on port 443, through `HTTPS_PROXY` when it is set, like public mode. It is opt-in and needs `--team` on both sides:

```sh
hopwire http 3000 --share --team --relay
hopwire connect a3f9c2e17b4d6058c1e2f3a4b5c6d7e8f90123456789abcdef0123456789abcd.5b8e0c3f7a1d9e2b4c6f8a0d2e4b6c8f --port 4141 --team --relay
hopwire watch 5d1e0c4b7a69f3028e1d2c3b4a5968778695a4b3c2d1e0f9a8b7c6d5e4f3a2b1 --team --relay
```

The sharer says at start that teammates can come in through the relay:

```text
Relay        on: teammates without a direct connection reach this machine through the edge at wss://edge.hwr.sh; the edge sees addresses, your organisation, keys and byte counts, never content
```

A sharer on a network that drops the DHT's UDP says so at start (`Network      no DHT node answered from this network (UDP blocked?), so teammates will not find this machine over P2P...`) and names `--team --relay`; that is the network `--relay` is for. If the edge cannot be reached yet, the line reads `Relay        not connected yet (<problem>); trying again, direct P2P works meanwhile`. When the first teammate comes in through the relay, the sharer prints the `Mode         private, relayed (...)` line once. Its next-steps guide shows the commands with `--team --relay`.

How it works:

1. Direct P2P is always tried first. Only when no direct connection comes about, or the DHT cannot be reached at all, do `hopwire watch` and `hopwire connect` go through the relay.
2. Both machines get a relay token from the control plane of your account (valid for 5 minutes, for the key the machine registered with `--team`) and open a WebSocket to the edge of the account.
3. The edge pairs the two sockets only when both tokens name the same organisation. Machines of another organisation are never paired.
4. Over that pipe the two CLIs run the same Noise handshake as on the direct path, so the content is end-to-end encrypted and the edge passes on bytes it cannot read. The sharer still decides who gets in on the teammate's public key (the team list), and `hopwire connect` checks that the machine that answered has the peer key it asked for.

A watch or connect that went through the relay says so:

```text
Mode         private, relayed (P2P with your team through the relay of the Hopwire edge: end-to-end encrypted, the edge passes on bytes it cannot read; the control plane of your account names the keys of the team)
Relay        through the edge at wss://edge.hwr.sh: no direct connection came about; the edge sees addresses, your organisation, keys and byte counts, never content
```

Once `hopwire connect` went through the relay, later connections of that run use it too; if the relay fails, it tries the direct path again.

Limits per organisation, counted apart from the data limit of the plan:

- at most 20 relayed connections open at once
- 20 GB relayed per UTC day (provisional)

Over a limit the connection is closed and the CLI prints a line that starts with `Limit`, for example `Limit        your organisation has used up the relayed data of the day; the relay works again from 00:00 UTC`. A relayed connection idle for 10 minutes is closed; the CLI keeps a watch alive on its own.

What it needs and what it does not do:

- `--relay` turns on `--team`, because the relay of the edge only pairs machines of one organisation: `--share --relay` is the same as `--share --team --relay`. `hopwire http --relay` without `--share`, and `--relay` together with `--allow`, are refused.
- Another plan gets the sentence of the control plane, ending in `(team_plan_required)`.
- What the edge sees of a relayed connection: the IP addresses, your organisation, the public keys and topics (the discovery key of the log, never the log key), byte counts and timing. It never sees content and stores none of it.
- Without `--relay` nothing changes: no relay socket is opened, and a connection that cannot be made directly fails as described above.

In `hopwire.yaml` the same is `p2p.relay: true` (which turns on `p2p.team`), see [hopwire.yaml](./hopwire-yaml.md).

## Sharing from `hopwire.yaml`

`hopwire up` shares every service of the file when `p2p.share` is on. `p2p.allow` is the allowlist.

```yaml
version: 1
p2p:
    share: true
    allow:
        - 7c0e5a1d93b2f4486a7d8e9f0a1b2c3d4e5f60718293a4b5c6d7e8f901a2b3c4
services:
    web:
        local: http://127.0.0.1:3000
    api:
        local: http://127.0.0.1:8080
```

All services write to the one traffic log of the data directory, so one log key covers them all. A teammate picks a service by name:

```sh
hopwire connect a3f9c2e17b4d6058c1e2f3a4b5c6d7e8f90123456789abcdef0123456789abcd.5b8e0c3f7a1d9e2b4c6f8a0d2e4b6c8f --port 5000 --service api
```

`p2p.allow` must list at least one key. To let in everyone who has the keys, remove `allow` from the file. The notice then points to `p2p.allow in hopwire.yaml` instead of `--allow <pubkey>`.

## Private mode and plans

Private mode needs no account and is not metered. `--share`, `--allow`, `hopwire connect` and `hopwire watch` are unlimited without an account and on every plan, for any use including commercial. The edge counts only the public tunnels that pass through it; direct P2P traffic never reaches it. Plans and limits apply to public mode only, with one exception: connections through the relay (`--relay`, Team plan) count against the relay limits of the organisation.

## Quick reference

```sh
hopwire id                                             # print this machine's public key
hopwire http 3000 --share                              # share service and log with anyone who has the keys
hopwire http 3000 --share --allow <pubkey>             # share with the listed keys only
hopwire connect <peer-key> --port 5000                 # teammate's service on http://127.0.0.1:5000
hopwire connect <peer-key> --port 5000 --service api   # one of several services
hopwire watch <log-key>                                # follow a log, Replay off
hopwire watch <log-key> --replay-target http://127.0.0.1:3000   # follow and replay locally
hopwire http 8000 --share --log storage/logs/laravel.log --share-logs   # share the service's log entries too
hopwire http 3000 --share --team --relay               # Team plan: your team only, relay when no direct connection
hopwire connect <peer-key> --port 5000 --team --relay  # through the relay when no direct connection comes about
```

Stop any of them with Ctrl+C. Everything is closed in order and the command exits with code 0.
