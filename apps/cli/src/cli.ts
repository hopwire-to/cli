import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'
import {
    INSPECTOR_DEFAULT_PORT,
    LOCAL_ENTRY_DEFAULT_PORT,
    RANDOM_SUBDOMAIN_BYTES,
    HOPWIRE_YAML_FILE,
    isPublicKeyHex,
    parseConnectKey,
    isReservableSubdomain,
    randomSubdomain,
} from '@hopwire/protocol'
import { bindEdge, boundEdge, isProfileName, readAccount, type AccountRef } from './account.js'
import { startConnect, type RunningConnect } from './commands/connect.js'
import { doctor } from './commands/doctor.js'
import { gitIgnores, init, type InitFlags } from './commands/init.js'
import { startHttpTunnel, type PublicOptions, type RunningTunnel } from './commands/http.js'
import { login, logout, profiles, use } from './commands/login.js'
import { startMcp, type RunningMcp } from './commands/mcp.js'
import { rotate } from './commands/rotate.js'
import { startUp, type RunningUp } from './commands/up.js'
import { startWatch, type RunningWatch } from './commands/watch.js'
import { chaos } from './commands/chaos.js'
import { startFix, type RunningFix } from './commands/fix.js'
import { snapshot } from './commands/snapshot.js'
import { verify } from './commands/verify.js'
import { checkSendArguments, parseSendTarget, sendWebhook } from './commands/send.js'
import { skill, skillTargets } from './commands/skill.js'
import { parseTarget } from './traffic.js'
import { ConfigError, isServiceName, loadConfig, type HopwireConfig } from './config.js'
import { HopwireError, TemporaryError, UsageError, errorCode } from './errors.js'
import { commandHelp, overview } from './help.js'
import {
    configWithSettings,
    createConfigFile,
    saveToConfigFile,
    settingsOfConfig,
    type SettingsAccess,
    type TunnelSettings,
} from './settings.js'
import { loadOrCreateIdentity } from './identity.js'
import { defaultLogName, isFollowablePath, type LogFileSpec } from './log-follow.js'
import { DOCS_URL, printable, type ExchangeSink } from './output.js'
import {
    SIGNED_PROVIDERS,
    isSignedProvider,
    isVariableName,
    type SignedProvider,
    type WebhookSecret,
} from './signature.js'
import { readVersion } from './version.js'
import type { ControlPlaneClient } from './control-plane-client.js'
import type { BootstrapNode } from './p2p.js'
import type { RelayOption } from './relay.js'
import type { ConnectTokenSource } from './serve.js'
import type { TeamKeySource } from './team-keys.js'
import { createUpdateNotice } from './update-notice.js'
import { parseControlPlaneUrl, parseEdgeUrl, parseLocalTarget } from './urls.js'

export { UsageError }

const USAGE = `Usage: hopwire <command>

Private mode: no account, no servers of ours, end-to-end encrypted between you and the teammates you choose.
  With --team (Team plan) your account's control plane names who gets in; the traffic stays direct.
  With --relay (turns on --team), a connection that cannot be made directly goes through our edge, end-to-end encrypted.
Public mode (--public): a public URL for the service through the edge; it needs an account (hopwire login).

Start here:
  hopwire http 3000            Put Hopwire in front of the service on port 3000: every request is recorded
                               and shown in the inspector in your browser
  hopwire http 3000 --public   The same, with a public HTTPS URL to give to a webhook provider or a client
                               (run hopwire login once before)
  hopwire http 3000 --share    The same, with keys to send to a teammate, who reaches the service
                               (hopwire connect) or follows the traffic (hopwire watch) directly over P2P
  Every command says after its start what to do next and what to send to whom. Guides: ${DOCS_URL}

Commands:
  hopwire http <port>         Forward a local entry point to http://127.0.0.1:<port>, log every exchange
                              and show the traffic in the inspector
  hopwire init                Write a commented hopwire.yaml for hopwire up by answering a few questions
                              (or from --service name=port ... --yes, without questions)
  hopwire up                  Start every service of hopwire.yaml: one traffic log and one inspector for all,
                              public URLs and P2P sharing as the file says
  hopwire id                  Print the public key of this machine (creates the identity on first use)
  hopwire rotate              New peer key and new log key for this machine, for when a key went to the wrong
                              person: the old keys no longer lead anywhere, the traffic history is kept
  hopwire connect <peer-key>  Reach a teammate's shared service on 127.0.0.1:<port>, with the whole
                              peer key their --share prints (<public-key>.<secret>)
  hopwire watch <log-key>     Follow a teammate's shared traffic log live in the inspector
  hopwire login               Sign in through the browser and store an API token of the control plane on this
                              machine, for public mode (--token pastes a token instead)
  hopwire logout              Remove the stored API token from this machine
  hopwire profiles            List the logins on this machine (one profile per organisation) and which one
                              is current; nothing is contacted
  hopwire use <profile>       Make another profile the current one, for example after hopwire login --profile acme
  hopwire doctor              Print a report about this installation (versions, data directory, account,
                              hopwire.yaml) to read or to paste into a bug report. It is sent nowhere
  hopwire mcp                 An MCP server for a coding agent on this machine (stdio): it reads and replays
                              the traffic of a tunnel running on the same data directory
  hopwire snapshot <file>     Write the requests a running tunnel recorded to a file, for verify and chaos
  hopwire verify <file>       Send the requests of a snapshot to your service and compare every answer with
                              the recorded one; exits 1 when one differs (for CI)
  hopwire chaos <file>        Deliver the webhooks of a snapshot the way providers do: twice, out of order,
                              with a wrong and with an old signature; says whether your handler held
  hopwire fix [<exchange-id>] Replay a failed request through the running tunnel after every file change until
                              it passes (default: the newest that failed)
  hopwire skill [install | remove]
                              Print the agent skill, which tells a coding agent when and how to use Hopwire,
                              or install it: into ~/.claude/skills/hopwire, ./.claude/skills/hopwire (--project)
                              or a marked block of ./AGENTS.md (--agents-md); remove takes out what it wrote
  hopwire send <provider> [<event>]
                              Send one webhook as the provider would, signed with your secret, to your service
                              or a tunnel's entry point: a sample event, or a body of your own (--body)

Options for http:
  --listen <port>        Loopback port of the entry point (default ${LOCAL_ENTRY_DEFAULT_PORT}, 0 picks a free one)
  --inspect <port>       Loopback port of the inspector (default ${INSPECTOR_DEFAULT_PORT}, 0 picks a free one)
  --no-inspect           Run without the inspector
  --name <service>       Service name written to the traffic log (default "default")
  --share                Let teammates reach the service (hopwire connect) and follow the traffic log
                         (hopwire watch) directly over P2P. The log holds headers and bodies as captured,
                         including credentials
  --allow <pubkey>       With --share: only this public key may connect or watch; can be given several times
  --team                 With --share: only machines of the members of your organisation may connect or watch
                         (Team plan). Needs an account: run hopwire login first. The control plane of the
                         account names the keys of the team and gets the public key of this machine; this is
                         the one thing private mode asks a server. Your traffic still passes none
  --relay                With --share, turns on --team: teammates whose network allows no direct P2P connection
                         (UDP blocked, or both sides behind a strict NAT) come in through the relay of your
                         account's edge on port 443. End-to-end encrypted: the edge passes on bytes it cannot
                         read, and sees addresses, your organisation, keys and byte counts. Direct P2P is
                         always tried first
  --public               Serve the service under a public URL through the edge. Needs an account: run
                         hopwire login first; the edge is the one its control plane names. HOPWIRE_EDGE_URL
                         sets another one. A local edge (ws://127.0.0.1:8787) can be used without an account,
                         with HOPWIRE_EDGE_URL and its dev token in HOPWIRE_DEV_TOKEN
  --subdomain <name>     With --public: a subdomain your organisation reserved in the control plane; without
                         it the fixed t-... URL of your organisation is used (a random one with a dev token)
  --force                When another tunnel holds the data directory, stop it (as Ctrl+C does) and start
                         this one in its place
  --no-agent             Do not let a coding agent on this machine read the traffic and replay it. By
                         default it can, through hopwire mcp and a socket only this user can open; what the
                         agent reads goes to its model provider. Nothing reaches an agent until you register
                         hopwire mcp with one
  --agent                Require that socket: fail when it cannot open (by default the tunnel then runs
                         without it)
  --allow-agents         With --share: the coding agents of teammates who watch the log (hopwire watch
                         --agent) may read the exchanges captured from now on. What an agent reads goes to its
                         model provider; exchanges captured without it stay closed to agents
  --no-ws-capture        Log the handshake of a WebSocket but not its messages (by default both directions
                         are recorded, up to 64 KiB per message and 2 MB or 10,000 messages per WebSocket)
  --log <path>           Follow a log file of the service (storage/logs/laravel.log) and show its new entries
                         next to the traffic, linked to the requests they were written during. Nothing written
                         before the start is read; a * in the file name follows the newest match. Can be given
                         several times. The entries stay on this machine unless --share-logs
  --share-logs           With --share and --log: teammates who watch the log also see the new entries of the
                         --log files (their coding agents only with --allow-agents). Logs often hold secrets and
                         other people's data. Neither the edge nor the control plane ever sees them
  --log-request-id       With --log: every request forwarded to the service carries X-Hopwire-Exchange-Id; a
                         service that writes it into its log gets exact links when requests overlap
  --webhook-secret <provider>=<VARIABLE>
                         Checks the signatures of a provider's webhooks with the signing secret in that
                         environment variable and shows the result next to each request; a coding agent's test
                         webhooks (hopwire_send_webhook) are signed with it. Repeatable. Providers:
                         ${SIGNED_PROVIDERS.join(', ')}
  --plain                Print lines, as a pipe gets them, instead of the full-screen view of a terminal

Options for init:
  --config <path>        The file to write (default ${HOPWIRE_YAML_FILE} in the working directory). An existing file
                         is never replaced. Nothing is contacted; a public service takes the edge and the
                         control plane of the account on this machine (hopwire login)
  --yes                  Ask nothing and write exactly what the flags below say; what is not given stays off
  --service <name>=<port|url>
                         With --yes: a service and its port (or an http URL on this machine); can be given
                         several times
  --public <name>        With --yes: serve this service under a public URL (needs hopwire login); can be
                         given several times
  --subdomain <name>=<sub>
                         With --yes: the subdomain of a public service, reserved by your organisation
  --share, --team, --allow-agents
                         With --yes: p2p.share, p2p.team and p2p.allowAgents, as for http

Options for up:
  --config <path>        The config file (default ${HOPWIRE_YAML_FILE} in the working directory). A public service
                         takes the URL of the edge from edge.url in the file. With controlPlane.url in the file
                         it uses your account (hopwire login), without it the dev token in HOPWIRE_DEV_TOKEN.
                         p2p.team in the file is --team of http, p2p.relay is --relay (and turns on p2p.team)
  --no-agent, --agent    As for http, for every service; agent: false in the file turns it off too
  --force                As for http: stop the tunnel that holds the data directory first
  --plain                As for http

Options for login:
  --api <url>            The URL of the control plane; default: the one of the last login on this data
                         directory, else https://hopwire.to
  --token                Paste an API token from the API tokens page instead of signing in through the
                         browser; it is asked for without showing it. HOPWIRE_TOKEN skips both
  --no-browser           Print the sign-in page without opening it, to open it on another device
                         Without --token the CLI prints a page of the control plane and a code, opens the
                         page, and waits until you sign in there and approve the code; the control plane
                         then creates an API token for this machine. The token is checked with the control
                         plane and stored in config.json of the data directory, readable for this user only
  --profile <name>       Store the login in this profile and make it the current one (default: the current
                         profile, else "default"). One profile per organisation: hopwire login --profile acme
                         with a token of Acme keeps the login of your own organisation next to it

Options for mcp:
  --read-only            Leave out the replay tool; the agent can only read the traffic

Options for doctor:
  --network              Also test whether this network allows direct P2P connections. For that the
                         command joins the public DHT for a moment; its nodes see your IP address

Options for connect:
  --port <port>          Loopback port that reaches the teammate's service (0 picks a free one)
  --service <name>       Service of the teammate, when it shares more than one
  --allow-host <host>    Also answer requests whose Host header is this name (a virtual host of the teammate's
                         service); without it only 127.0.0.1:<port> and localhost:<port>. Can be given several times
  --team                 For a teammate who shares with --team: registers the key of this machine with your
                         organisation (hopwire login first) and connects only to a machine of one of its members
  --relay                Turns on --team: when no direct connection comes about, go through the relay of your
                         account's edge (the teammate shares with --relay); end-to-end encrypted

Options for watch:
  --replay-target <url>  Local service that replays are sent to, for example http://127.0.0.1:3000;
                         without it Replay is off
  --inspect <port>       Loopback port of the inspector (default ${INSPECTOR_DEFAULT_PORT}, 0 picks a free one)
  --team                 For a teammate who shares with --team: registers the key of this machine with your
                         organisation (hopwire login first), so the sharer lets it in
  --relay                Turns on --team: when no direct connection comes about, go through the relay of your
                         account's edge (the teammate shares with --relay); end-to-end encrypted
  --agent                Let a coding agent on this machine read the exchanges your teammate allowed for
                         agents (they share with --allow-agents) through hopwire mcp; never on without it.
                         What the agent reads goes to its model provider
  --log <path>           As for http: follow a log file of your own service, so the entries of your replays
                         show next to them. They stay on this machine
  --force                As for http: stop the tunnel that holds the data directory first
  --plain                As for http

Options for snapshot:
  --since <time>         Only requests of the last 30s, 30m, 2h or 1d (default 30m)
  --last <n>             At most the newest n requests (default 200)
  --service <name>       Only requests of this service
  --path <text>          Only requests whose path contains this text

Options for verify and chaos:
  --target <url>         Where the requests go: an http origin such as http://127.0.0.1:3000 or a port
  --webhook-secret <provider>=<VARIABLE>
                         Sign the webhooks of that provider again with the secret in that environment variable,
                         since recorded signatures are too old for every provider; repeatable
  --strict               verify only: compare values too, not only the shape of JSON answers
  --ignore <field>       verify only: leave a field out, as a dotted path such as data.created; repeatable

Options for skill:
  --project              install or remove: the skill folder of this project, ./.claude/skills/hopwire
  --agents-md            install or remove: a marked block in ./AGENTS.md, for agents that read that file
  --force                install: replace a skill file at that place that Hopwire did not write

Options for send:
  --target <url>         Where the webhook goes, with its path: http://127.0.0.1:4041/webhooks/stripe or
                         4041/webhooks/stripe. The entry point of a running tunnel records it like any request
  --webhook-secret <provider>=<VARIABLE>
                         Sign it with the secret in that environment variable, as the provider would; without
                         it the webhook goes out unsigned
  --body <file>          Send this file instead of a sample, for any provider above; JSON goes as
                         application/json, anything else as a form. Samples: stripe (payment_intent.succeeded,
                         checkout.session.completed, invoice.paid), github (ping, push), shopify (orders/create)

Options for fix:
  --watch <dir>          A folder whose changes start a new attempt (default the working directory);
                         repeatable
  --webhook-secret <provider>=<VARIABLE>
                         Sign the webhook again for every attempt, as for verify

Global options:
  --data-dir <path>      Where identity, traffic log and the API token are stored (default $HOPWIRE_HOME or
                         ~/.hopwire)
  --profile <name>       Use the login of this profile for this command only, not the current one (default
                         $HOPWIRE_PROFILE); identity, traffic log and inspector are the same for every profile
  -h, --help             Show the help: of a command after its name (hopwire http --help), else the overview;
                         hopwire help --all prints this page
  --version              Show the version
`

/** What `hopwire mcp` says on standard error when a person starts it on a terminal. */
export const MCP_TERMINAL_HINT = [
    'hopwire mcp is an MCP server for coding agents. It is started by the agent, not by hand,',
    'and is now waiting for one on standard input.',
    '',
    '  1. Start a tunnel:              hopwire http 3000',
    '  2. Register it with your agent: claude mcp add hopwire -- hopwire mcp',
    '  3. Tell it when to use it:      hopwire skill install',
    '',
    `Cursor, Codex and other agents: ${DOCS_URL}/coding-agents`,
    'Press Ctrl+C to stop.',
].join('\n')

export interface CliIo {
    print: (line: string) => void
    /** Writes one line to standard error, for a hint that must stay out of standard output; undefined drops it */
    notice?: (line: string) => void
    env: NodeJS.ProcessEnv
    /** The directory relative paths are resolved against; the working directory of the process by default */
    cwd?: string
    /** Fires when the process is told to stop while the command is still starting; the start then closes what it began and rejects */
    signal?: AbortSignal
    /**
     * Asks a question on the terminal without showing the answer, until the signal fires; undefined when there is
     * no terminal to ask on
     */
    promptSecret?: (question: string, signal?: AbortSignal) => Promise<string>
    /**
     * Asks a question on the terminal and resolves with the line typed (hopwire init), until the signal fires;
     * undefined when there is no terminal to ask on
     */
    promptLine?: (question: string, signal?: AbortSignal) => Promise<string>
    /** Opens a page in the user's browser (hopwire login) and says whether it tried; undefined opens nothing */
    openBrowser?: (url: string) => boolean
    /** Standard input, for hopwire mcp; opened only when called */
    input?: () => NodeJS.ReadableStream
    /** Shows an exchange of a running tunnel as a row of the terminal; undefined prints the plain line */
    exchange?: ExchangeSink
    /**
     * The Settings tab of the full-screen view: the settings a restarted tunnel runs with in place of those of the
     * command line or the file, and the hopwire.yaml an earlier save of this view created. The same object for every
     * start of one process
     */
    view?: ViewSession
}

export interface ViewSession {
    settings?: TunnelSettings
    /** hopwire http: a save created hopwire.yaml; later saves edit it, from what it then held */
    created?: { before: TunnelSettings }
}

/** Whatever a command left running; `close` stops it. */
export type Running = RunningTunnel | RunningUp | RunningConnect | RunningWatch | RunningMcp | RunningFix

/** Options every command takes, and the ones of each command. Anything else is a usage error. */
const GLOBAL_OPTIONS = ['help', 'version', 'data-dir', 'profile']
const COMMAND_OPTIONS: Record<string, readonly string[]> = {
    http: [
        'listen',
        'inspect',
        'no-inspect',
        'name',
        'share',
        'allow',
        'team',
        'relay',
        'allow-agents',
        'no-ws-capture',
        'log',
        'share-logs',
        'log-request-id',
        'webhook-secret',
        'public',
        'subdomain',
        'agent',
        'no-agent',
        'force',
        'plain',
    ],
    up: ['config', 'agent', 'no-agent', 'force', 'plain'],
    id: [],
    rotate: [],
    connect: ['port', 'service', 'allow-host', 'team', 'relay'],
    watch: ['replay-target', 'inspect', 'team', 'relay', 'agent', 'log', 'force', 'plain'],
    login: ['api', 'token', 'no-browser'],
    logout: [],
    profiles: [],
    use: [],
    mcp: ['read-only'],
    snapshot: ['since', 'last', 'service', 'path'],
    verify: ['target', 'webhook-secret', 'strict', 'ignore'],
    chaos: ['target', 'webhook-secret'],
    send: ['target', 'webhook-secret', 'body'],
    skill: ['project', 'agents-md', 'force'],
    fix: ['watch', 'webhook-secret'],
    doctor: ['network'],
}

/** Parses the arguments and starts the command. Resolves with what keeps running, or null when the command is done. */
export async function run(argv: string[], io: CliIo): Promise<Running | null> {
    // hopwire init takes --public and --subdomain with other values than http, so it has a parser of its own
    if (commandOf(argv) === 'init') {
        await runInit(argv, io)
        return null
    }
    const { values, positionals } = parse(argv)
    const [command, ...rest] = positionals

    // hopwire help --all: the full reference; hopwire <command> --help and hopwire help <command>: one command
    if (values.all && (values.help || command === 'help')) {
        io.print(USAGE)
        return null
    }
    if (values.help || command === 'help') {
        const about = command === 'help' ? rest[0] : command
        io.print((about === undefined ? null : commandHelp(about)) ?? overview())
        return null
    }

    if (values.version) {
        io.print(readVersion())
        return null
    }

    if (command === undefined) {
        io.print(overview())
        return null
    }

    const allowed = COMMAND_OPTIONS[command]
    if (allowed === undefined) {
        throw new UsageError(`Unknown command "${command}"`)
    }
    for (const name of Object.keys(values)) {
        if (!GLOBAL_OPTIONS.includes(name) && !allowed.includes(name)) {
            throw new UsageError(`--${name} is not an option of hopwire ${command}`)
        }
    }

    if (values['data-dir'] === '') {
        throw new UsageError('--data-dir needs the path of a directory')
    }
    const dataDir = resolveDataDir(values['data-dir'], io.env)
    const profile = resolveProfile(values.profile, io.env)
    // The login a command uses: the profile it names, else the current one of the data directory
    const store: AccountRef = { dataDir, profile }

    if (command === 'snapshot') {
        noMoreArguments(rest, 1, 'hopwire snapshot <file>')
        const file = rest[0] ?? ''
        if (file === '') {
            throw new UsageError('hopwire snapshot needs the file to write, for example hooks.snapshot.json')
        }
        const last = values.last === undefined ? 200 : Number(values.last)
        if (!Number.isInteger(last) || last < 1 || last > 5000) {
            throw new UsageError('--last must be a number of requests between 1 and 5000')
        }
        if (values.service !== undefined && !isServiceName(values.service)) {
            throw new UsageError('--service must be the name of a service')
        }
        if (values.path === '') {
            throw new UsageError('--path needs the text to look for in the path')
        }
        await snapshot({
            dataDir,
            file: path.resolve(io.cwd ?? process.cwd(), file),
            shown: file,
            sinceMs: parseDuration(values.since ?? '30m'),
            last,
            service: values.service,
            pathContains: values.path,
            print: io.print,
            signal: io.signal,
        })
        return null
    }

    if (command === 'verify' || command === 'chaos') {
        noMoreArguments(rest, 1, `hopwire ${command} <file>`)
        const file = rest[0] ?? ''
        if (file === '') {
            throw new UsageError(`hopwire ${command} needs a snapshot file, written with hopwire snapshot <file>`)
        }
        const target = values.target === undefined ? null : parseTarget(values.target)
        if (target === null) {
            throw new UsageError(
                `hopwire ${command} needs --target <url>: an http origin without a path, such as http://127.0.0.1:3000, or a port`
            )
        }
        const secrets = parseWebhookSecrets(values['webhook-secret'], io.env)
        const where = path.resolve(io.cwd ?? process.cwd(), file)
        if (command === 'verify') {
            await verify({
                file: where,
                shown: file,
                target,
                secrets,
                strict: values.strict ?? false,
                ignore: values.ignore ?? [],
                print: io.print,
            })
        } else {
            await chaos({ file: where, shown: file, target, secrets, print: io.print })
        }
        return null
    }

    if (command === 'skill') {
        noMoreArguments(rest, 1, 'hopwire skill [install | remove]')
        const action = rest[0] ?? 'print'
        if (action !== 'print' && action !== 'install' && action !== 'remove') {
            throw new UsageError(
                `hopwire skill takes install or remove, or nothing to print the skill; "${action}" is neither`
            )
        }
        const project = values.project ?? false
        const agentsMd = values['agents-md'] ?? false
        if (action === 'print' && (project || agentsMd || values.force === true)) {
            throw new UsageError(
                '--project, --agents-md and --force go with hopwire skill install or hopwire skill remove'
            )
        }
        if (action === 'remove' && values.force === true) {
            throw new UsageError('--force goes with hopwire skill install')
        }
        await skill({
            action,
            targets: skillTargets(project, agentsMd),
            force: values.force ?? false,
            home: io.env.HOME !== undefined && io.env.HOME !== '' ? io.env.HOME : os.homedir(),
            cwd: io.cwd ?? process.cwd(),
            print: io.print,
        })
        return null
    }

    if (command === 'send') {
        noMoreArguments(rest, 2, 'hopwire send <provider> [<event>]')
        if (rest[0] === undefined) {
            throw new UsageError(
                'hopwire send needs a provider and an event, for example hopwire send stripe invoice.paid --target 4041/webhooks/stripe'
            )
        }
        const provider = checkSendArguments(rest[0], rest[1] ?? null, values.body !== undefined)
        const target = values.target === undefined ? null : parseSendTarget(values.target)
        if (target === null) {
            throw new UsageError(
                'hopwire send needs --target <url>: where the webhook goes, with its path, such as http://127.0.0.1:4041/webhooks/stripe or 4041/webhooks/stripe'
            )
        }
        const secrets = parseWebhookSecrets(values['webhook-secret'], io.env)
        const other = secrets.find((entry) => entry.provider !== provider)
        if (other !== undefined) {
            throw new UsageError(`--webhook-secret names ${other.provider}, but the webhook is from ${provider}`)
        }
        let body: Buffer | null = null
        if (values.body !== undefined) {
            try {
                body = await readFile(path.resolve(io.cwd ?? process.cwd(), values.body))
            } catch (error) {
                throw new HopwireError(`${values.body} cannot be read (${errorCode(error) ?? 'unknown error'})`)
            }
        }
        await sendWebhook({
            provider,
            event: rest[1] ?? null,
            target,
            body,
            secret: secrets[0],
            print: io.print,
        })
        return null
    }

    if (command === 'fix') {
        noMoreArguments(rest, 1, 'hopwire fix [<exchange-id>]')
        const cwd = io.cwd ?? process.cwd()
        return startFix({
            dataDir,
            id: rest[0] ?? null,
            watch: (values.watch ?? ['.']).map((folder) => path.resolve(cwd, folder)),
            secrets: parseWebhookSecrets(values['webhook-secret'], io.env),
            print: io.print,
            signal: io.signal,
        })
    }

    if (command === 'id') {
        noMoreArguments(rest, 0, 'hopwire id')
        io.print((await loadOrCreateIdentity(dataDir)).publicKey.toString('hex'))
        return null
    }

    if (command === 'rotate') {
        noMoreArguments(rest, 0, 'hopwire rotate')
        await rotate({ dataDir, print: io.print })
        return null
    }

    if (command === 'doctor') {
        noMoreArguments(rest, 0, 'hopwire doctor [--network]')
        await doctor({
            dataDir,
            profile,
            cwd: io.cwd ?? process.cwd(),
            version: readVersion(),
            network: values.network ?? false,
            // The DHT is only named when it is asked: without --network nothing leaves the machine
            bootstrap: values.network ? parseBootstrap(io.env.HOPWIRE_DHT_BOOTSTRAP) : undefined,
            print: io.print,
            signal: io.signal,
        })
        return null
    }

    if (command === 'login') {
        if (values.token && rest.length > 0) {
            // The value is not repeated: it may be a token, which belongs neither in an error nor in shell history
            throw new UsageError(
                '--token takes no value: hopwire login --token asks for the token without showing it, or set HOPWIRE_TOKEN'
            )
        }
        noMoreArguments(rest, 0, 'hopwire login [--api <url>] [--token] [--no-browser] [--profile <name>]')
        await login({
            dataDir,
            profile,
            apiUrl: values.api === undefined ? null : parseApiUrl(values.api),
            token: io.env.HOPWIRE_TOKEN,
            paste: values.token ?? false,
            noBrowser: values['no-browser'] ?? false,
            promptSecret: io.promptSecret,
            openBrowser: io.openBrowser,
            print: io.print,
            signal: io.signal,
        })
        return null
    }

    if (command === 'logout') {
        noMoreArguments(rest, 0, 'hopwire logout [--profile <name>]')
        await logout({ dataDir, profile, print: io.print })
        return null
    }

    if (command === 'profiles') {
        noMoreArguments(rest, 0, 'hopwire profiles')
        await profiles({ dataDir, print: io.print })
        return null
    }

    if (command === 'use') {
        noMoreArguments(rest, 1, 'hopwire use <profile>')
        await use({ dataDir, name: parseProfile(rest[0] ?? '', 'hopwire use'), print: io.print })
        return null
    }

    if (command === 'mcp') {
        noMoreArguments(rest, 0, 'hopwire mcp [--read-only]')
        const input = io.input?.()
        if (input === undefined) {
            throw new HopwireError('hopwire mcp needs standard input; it is started by a coding agent.')
        }
        // Started by hand it waits for JSON-RPC and says nothing, which looks stuck; standard output stays
        // JSON-RPC only, so the hint goes to standard error
        if ('isTTY' in input && input.isTTY === true) {
            io.notice?.(MCP_TERMINAL_HINT)
        }
        return startMcp({
            dataDir,
            readOnly: values['read-only'] ?? false,
            version: readVersion(),
            input,
            print: io.print,
        })
    }

    if (command === 'connect') {
        noMoreArguments(rest, 1, 'hopwire connect <peer-key>')
        if (values.port === undefined) {
            throw new UsageError('hopwire connect needs --port <port>, the loopback port that reaches the peer')
        }
        const peerKey = parseConnectKeyArgument(rest[0])
        const port = parsePort(values.port, '--port', 0)
        const service = parseService(values.service)
        const allowHosts = (values['allow-host'] ?? []).map(parseAllowedHost)
        relayImpliesTeam(values)
        return startConnect({
            peerKey,
            port,
            service,
            allowHosts,
            // The account is only read for --team: without it private mode never looks at it
            team: values.team ? await teamAccess(values.relay ? '--relay' : '--team', store) : undefined,
            relay: values.relay ? await relayAccess('--relay', store) : undefined,
            dataDir,
            print: io.print,
            bootstrap: parseBootstrap(io.env.HOPWIRE_DHT_BOOTSTRAP),
            signal: io.signal,
        })
    }

    if (command === 'watch') {
        noMoreArguments(rest, 1, 'hopwire watch <log-key>')
        const logKey = parseKey(rest[0], 'The log key')
        const replayTarget = values['replay-target'] === undefined ? null : parseReplayTarget(values['replay-target'])
        const inspectPort = parsePort(values.inspect ?? String(INSPECTOR_DEFAULT_PORT), '--inspect', 0)
        relayImpliesTeam(values)
        if (values.log !== undefined && replayTarget === null) {
            throw new UsageError(
                '--log of hopwire watch only works together with --replay-target: it shows the entries of your replays'
            )
        }
        return startWatch({
            force: values.force ?? false,
            logs: parseLogs(values.log, io.cwd ?? process.cwd()),
            cwd: io.cwd ?? process.cwd(),
            logKey,
            replayTarget,
            inspectPort,
            // The account is only read for --team: without it private mode never looks at it
            team: values.team ? await teamAccess(values.relay ? '--relay' : '--team', store) : undefined,
            relay: values.relay ? await relayAccess('--relay', store) : undefined,
            dataDir,
            print: io.print,
            exchange: io.exchange,
            bootstrap: parseBootstrap(io.env.HOPWIRE_DHT_BOOTSTRAP),
            agent: values.agent ?? false,
            signal: io.signal,
        })
    }

    if (command === 'up') {
        noMoreArguments(rest, 0, 'hopwire up [--config <path>]')
        const agent = agentChoice(values)
        if (values.config === '') {
            throw new UsageError('--config needs the path of a config file')
        }
        const cwd = io.cwd ?? process.cwd()
        const { file, shown } = configFile(cwd, values.config)
        const loaded = await loadConfig(file, values.config !== undefined, shown)
        // The Settings tab restarted the tunnel: its settings stand in for those of the file
        const config = io.view?.settings === undefined ? loaded : configWithSettings(loaded, io.view.settings)
        // Read before anything starts: a variable that is not set stops the start, like any other mistake in the file
        const webhookSecrets = new Map(
            config.services.map((service) => [
                service.name,
                service.webhooks.map(({ provider, variable }) =>
                    webhookSecret(provider, variable, io.env, `services.${service.name}.webhooks.${provider}`)
                ),
            ])
        )
        const update = createUpdateNotice(readVersion())
        const running = await startUp({
            webhookSecrets,
            force: values.force ?? false,
            config,
            configFile: file,
            dataDir,
            print: io.print,
            exchange: io.exchange,
            // Token and account are only read when a service is public: private mode never looks at them
            ...(config.services.some((service) => service.public)
                ? update.watch(await publicAccess(shown, config, io.env, store))
                : {}),
            // The account is only read for p2p.team: without it private mode never looks at it
            team: config.team ? await teamAccessOfFile(shown, config, store) : undefined,
            // The edge is only contacted for p2p.relay, and then only through the relay
            relay: config.relay ? await relayAccess('p2p.relay', store) : undefined,
            bootstrap: config.share ? parseBootstrap(io.env.HOPWIRE_DHT_BOOTSTRAP) : undefined,
            agent: io.view?.settings?.agent ?? agent ?? config.agent ?? undefined,
            signal: io.signal,
        })
        // After the lines of the start, so the mode stays the first line of every tunnel
        update.print(io.print)
        // What the file holds, for a save: only keys that differ from it are written
        let inFile = settingsOfConfig(loaded, undefined)
        const settings: SettingsAccess = {
            current: io.view?.settings ?? settingsOfConfig(loaded, agent),
            facts: {
                entries: running.services.map((service) => service.url),
                inspector: new URL(running.inspectorUrl).origin,
                customDomains: running.services.map((service) => service.customDomains),
            },
            file: { shown, exists: true },
            ignored: () => gitIgnores(file),
            save: async (next) => {
                await saveToConfigFile(file, shown, inFile, next)
                inFile = next
                return `Saved to ${shown}.`
            },
        }
        return Object.assign(running, { webhookSecrets, settings })
    }

    noMoreArguments(rest, 1, 'hopwire http <port>')
    // The Settings tab restarted the tunnel: its settings stand in for those of the command line
    const wanted = io.view?.settings
    const wantedService = wanted?.services[0]
    if (wanted !== undefined && wantedService !== undefined) {
        const logPaths = wantedService.logs.map((log) => log.path)
        Object.assign(values, {
            name: wantedService.name,
            share: wanted.share,
            team: wanted.team,
            relay: wanted.relay,
            allow: wanted.share && !wanted.team && wanted.allow.length > 0 ? wanted.allow : undefined,
            public: wantedService.public,
            subdomain: wantedService.public ? (wantedService.subdomain ?? undefined) : undefined,
            'no-ws-capture': !wanted.websocket,
            agent: wanted.agent ? values.agent : undefined,
            'no-agent': !wanted.agent,
            log: logPaths.length > 0 ? logPaths : undefined,
        })
        if (!wanted.share) {
            // What only works with sharing goes with it; a later change that shares again reads the command line anew
            Object.assign(values, { 'allow-agents': undefined, 'share-logs': undefined })
        }
        if (logPaths.length === 0) {
            Object.assign(values, { 'share-logs': undefined, 'log-request-id': undefined })
        }
    }
    if (values.inspect !== undefined && values['no-inspect']) {
        throw new UsageError('--inspect and --no-inspect cannot be combined')
    }
    const allow = (values.allow ?? []).map((key) => parseKey(key, '--allow').toLowerCase())
    if (allow.length > 0 && !values.share) {
        throw new UsageError('--allow only works together with --share')
    }
    if (values.relay && !values.share) {
        throw new UsageError('--relay only works together with --share')
    }
    if (values.relay && allow.length > 0) {
        throw new UsageError(
            '--relay and --allow cannot be combined: the relay of the edge (Team plan) only pairs machines of one organisation, so --relay shares with your team'
        )
    }
    relayImpliesTeam(values)
    if (values.team && !values.share) {
        throw new UsageError('--team only works together with --share')
    }
    if (values['allow-agents'] && !values.share) {
        throw new UsageError('--allow-agents only works together with --share')
    }
    if (values['share-logs'] && !values.share) {
        throw new UsageError('--share-logs only works together with --share')
    }
    if (values['share-logs'] && values.log === undefined) {
        throw new UsageError('--share-logs only works together with --log <path>')
    }
    if (values['log-request-id'] && values.log === undefined) {
        throw new UsageError('--log-request-id only works together with --log <path>')
    }
    const logs = parseLogs(values.log, io.cwd ?? process.cwd())
    if (values.team && allow.length > 0) {
        throw new UsageError('--team and --allow cannot be combined: with --team the team is the list')
    }
    if (values.subdomain !== undefined && !values.public) {
        throw new UsageError('--subdomain only works together with --public')
    }
    const port = parsePort(rest[0], 'port', 1)
    if (values.name !== undefined && !isServiceName(values.name)) {
        // The rule of a service name in hopwire.yaml: a teammate asks for a service by this name
        throw new UsageError('--name must be a service name of 1 to 255 bytes without control characters')
    }

    const webhookSecrets = new Map([[values.name ?? 'default', parseWebhookSecrets(values['webhook-secret'], io.env)]])
    const update = createUpdateNotice(readVersion())
    const running = await startHttpTunnel({
        webhookSecrets,
        force: values.force ?? false,
        port,
        listenPort: parsePort(values.listen ?? String(LOCAL_ENTRY_DEFAULT_PORT), '--listen', 0),
        inspectPort: values['no-inspect']
            ? null
            : parsePort(values.inspect ?? String(INSPECTOR_DEFAULT_PORT), '--inspect', 0),
        dataDir,
        serviceName: values.name ?? 'default',
        print: io.print,
        exchange: io.exchange,
        share: values.share ?? false,
        allowAgents: values['allow-agents'] ?? false,
        allow,
        // The account is only read for --team: without it private mode never looks at it
        team: values.team ? await teamAccess(values.relay ? '--relay' : '--team', store) : undefined,
        relay: values.relay ? await relayAccess('--relay', store) : undefined,
        bootstrap: values.share ? parseBootstrap(io.env.HOPWIRE_DHT_BOOTSTRAP) : undefined,
        // Edge URL, token and account are only read for --public: private mode never looks at them
        public: values.public
            ? update.watch({
                  ...(await parsePublic(values.subdomain, io.env, store)),
                  // Basic Auth has no flag: it comes from the Settings tab, for this run
                  ...(wantedService?.basicAuth != null ? { basicAuth: wantedService.basicAuth } : {}),
              })
            : undefined,
        agent: agentChoice(values),
        captureWebSocket: !(values['no-ws-capture'] ?? false),
        logs,
        shareLogs: values['share-logs'] ?? false,
        logRequestId: values['log-request-id'] ?? false,
        cwd: io.cwd ?? process.cwd(),
        signal: io.signal,
    })
    // After the lines of the start, so the mode stays the first line of every tunnel
    update.print(io.print)
    const serviceName = values.name ?? 'default'
    const target = configFile(io.cwd ?? process.cwd(), undefined)
    const view = io.view ?? {}
    const settings: SettingsAccess = {
        current: {
            share: values.share ?? false,
            team: values.team ?? false,
            relay: values.relay ?? false,
            allow,
            websocket: !(values['no-ws-capture'] ?? false),
            agent: agentChoice(values) !== false,
            services: [
                {
                    name: serviceName,
                    target: `http://127.0.0.1:${port}`,
                    public: values.public ?? false,
                    // What the Settings tab holds is kept while the public URL is off
                    subdomain: values.subdomain ?? wantedService?.subdomain ?? null,
                    basicAuth: wantedService?.basicAuth ?? null,
                    logs: (values.log ?? []).map((given, index) => ({ path: given, name: logs[index]?.name ?? given })),
                },
            ],
        },
        facts: {
            entries: [running.url],
            inspector: running.inspectorUrl === null ? null : new URL(running.inspectorUrl).origin,
            customDomains: [running.customDomains ?? []],
        },
        file: { shown: target.shown, exists: view.created !== undefined },
        ignored: () => gitIgnores(target.file),
        save: async (next) => {
            if (view.created !== undefined) {
                await saveToConfigFile(target.file, target.shown, view.created.before, next)
                view.created.before = next
                return `Saved to ${target.shown}.`
            }
            // The edge of the account goes into a file with a public service, as hopwire init writes it
            const isPublic = next.services[0]?.public ?? false
            const account = isPublic ? await readAccount(store) : null
            const edgeUrl = account === null ? null : await boundEdge(store)
            await createConfigFile(
                {
                    file: target.file,
                    shown: target.shown,
                    urls:
                        account === null || edgeUrl === null
                            ? null
                            : { edgeUrl, controlPlaneUrl: account.controlPlaneUrl },
                },
                next
            )
            view.created = { before: next }
            return `Created ${target.shown}; hopwire up starts this tunnel from now on.`
        },
    }
    return Object.assign(running, { webhookSecrets, settings })
}

/** 30s, 30m, 2h, 1d as milliseconds. */
function parseDuration(value: string): number {
    const match = /^(\d{1,6})(s|m|h|d)$/.exec(value)
    if (match === null) {
        throw new UsageError('--since must be a time such as 30s, 30m, 2h or 1d')
    }
    const unit = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[match[2] as 's' | 'm' | 'h' | 'd']
    return Number(match[1]) * unit
}

/** --webhook-secret <provider>=<VARIABLE>, repeatable: each provider once. */
function parseWebhookSecrets(values: string[] | undefined, env: NodeJS.ProcessEnv): WebhookSecret[] {
    const named: Array<{ provider: SignedProvider; variable: string }> = []
    for (const value of values ?? []) {
        const [provider = '', variable = ''] = value.split('=', 2)
        if (!isSignedProvider(provider) || !isVariableName(variable) || !value.includes('=')) {
            throw new UsageError(
                `--webhook-secret must be <provider>=<VARIABLE>, the name of an environment variable that holds the signing secret (never the secret itself); providers: ${SIGNED_PROVIDERS.join(', ')}`
            )
        }
        if (named.some((entry) => entry.provider === provider)) {
            throw new UsageError(`--webhook-secret names ${provider} twice`)
        }
        named.push({ provider, variable })
    }
    // Read once the command line is known to be right
    return named.map(({ provider, variable }) => webhookSecret(provider, variable, env, '--webhook-secret'))
}

/** The secret in an environment variable; one that is not set stops the start. The secret is never in the sentence. */
function webhookSecret(
    provider: SignedProvider,
    variable: string,
    env: NodeJS.ProcessEnv,
    named: string
): WebhookSecret {
    const secret = env[variable] ?? ''
    if (secret === '') {
        throw new HopwireError(
            `${named} names the environment variable ${variable}, which is not set or empty; set it to the signing secret of your ${provider} webhook endpoint.`
        )
    }
    return { provider, secret, variable }
}

/**
 * The files of --log, resolved against the working directory and named after themselves. Two files with the same name
 * would label their entries alike; hopwire.yaml can name them apart.
 */
function parseLogs(values: string[] | undefined, cwd: string): LogFileSpec[] {
    const logs: LogFileSpec[] = []
    for (const value of values ?? []) {
        if (value === '') {
            throw new UsageError('--log needs the path of a log file')
        }
        const file = path.resolve(cwd, value)
        if (!isFollowablePath(file)) {
            throw new UsageError('--log takes a * only in the file name, not in a directory of the path')
        }
        const name = defaultLogName(file)
        if (logs.some((log) => log.name === name)) {
            throw new UsageError(
                `Two --log files are both named ${name}; give them names of their own under logs: in hopwire.yaml`
            )
        }
        logs.push({ path: file, name })
    }
    return logs
}

/**
 * The profile a command names: --profile, else HOPWIRE_PROFILE; null leaves it to the current profile of the data
 * directory. A variable that is set but empty counts as not set.
 */
function resolveProfile(option: string | undefined, env: NodeJS.ProcessEnv): string | null {
    if (option !== undefined) {
        return parseProfile(option, '--profile')
    }
    const fromEnv = env.HOPWIRE_PROFILE === '' ? undefined : env.HOPWIRE_PROFILE
    return fromEnv === undefined ? null : parseProfile(fromEnv, 'HOPWIRE_PROFILE')
}

function parseProfile(value: string, label: string): string {
    if (!isProfileName(value)) {
        throw new UsageError(
            `${label} needs a profile name: a letter or digit, then up to 31 letters, digits, - or _ (for example acme)`
        )
    }
    return value
}

/** The data directory: --data-dir, else HOPWIRE_HOME, else ~/.hopwire. */
function resolveDataDir(option: string | undefined, env: NodeJS.ProcessEnv): string {
    // A variable that is set but empty counts as not set; as a path it would be the working directory
    const home = env.HOPWIRE_HOME === '' ? undefined : env.HOPWIRE_HOME
    return option ?? home ?? path.join(os.homedir(), '.hopwire')
}

/** The hopwire.yaml of up and init, and how sentences name it: relative to the working directory when it lies in it. */
function configFile(cwd: string, option: string | undefined): { file: string; shown: string } {
    const file = path.resolve(cwd, option ?? HOPWIRE_YAML_FILE)
    const relative = path.relative(cwd, file)
    return { file, shown: relative.startsWith('..') || path.isAbsolute(relative) ? file : relative }
}

/** The command of a command line: the first argument that is neither an option nor the value of --data-dir. */
function commandOf(argv: string[]): string | undefined {
    for (let index = 0; index < argv.length; index++) {
        const argument = argv[index] ?? ''
        if (argument === '--') {
            return argv[index + 1]
        }
        if (argument === '--data-dir' || argument === '--profile') {
            index++
        } else if (!argument.startsWith('-')) {
            return argument
        }
    }
    return undefined
}

/** hopwire init: its own options, then the questions or the flags of --yes. */
async function runInit(argv: string[], io: CliIo): Promise<void> {
    let parsed
    try {
        parsed = parseArgs({
            args: argv,
            allowPositionals: true,
            options: {
                help: { type: 'boolean', short: 'h' },
                version: { type: 'boolean' },
                'data-dir': { type: 'string' },
                profile: { type: 'string' },
                config: { type: 'string' },
                yes: { type: 'boolean' },
                service: { type: 'string', multiple: true },
                public: { type: 'string', multiple: true },
                subdomain: { type: 'string', multiple: true },
                share: { type: 'boolean' },
                team: { type: 'boolean' },
                'allow-agents': { type: 'boolean' },
            },
        })
    } catch (error) {
        const problem = argumentProblem(error)
        throw new UsageError(problem.endsWith(' is not an option of hopwire') ? `${problem} init` : problem)
    }
    const { values, positionals } = parsed
    if (values.help) {
        io.print(commandHelp('init') ?? overview())
        return
    }
    if (values.version) {
        io.print(readVersion())
        return
    }
    noMoreArguments(positionals, 1, 'hopwire init [--config <path>]')
    if (values['data-dir'] === '') {
        throw new UsageError('--data-dir needs the path of a directory')
    }
    if (values.config === '') {
        throw new UsageError('--config needs the path of the file to write')
    }

    const answered =
        values.service !== undefined ||
        values.public !== undefined ||
        values.subdomain !== undefined ||
        values.share === true ||
        values.team === true ||
        values['allow-agents'] === true
    if (answered && values.yes !== true) {
        throw new UsageError(
            '--service, --public, --subdomain, --share, --team and --allow-agents of hopwire init only work together with --yes'
        )
    }
    const flags: InitFlags | null =
        values.yes === true
            ? {
                  services: values.service ?? [],
                  public: values.public ?? [],
                  subdomains: values.subdomain ?? [],
                  share: values.share ?? false,
                  team: values.team ?? false,
                  allowAgents: values['allow-agents'] ?? false,
              }
            : null

    const cwd = io.cwd ?? process.cwd()
    const { file, shown } = configFile(cwd, values.config)
    const promptLine = io.promptLine
    await init({
        file,
        shown,
        named: values.config !== undefined,
        cwd,
        dataDir: resolveDataDir(values['data-dir'], io.env),
        profile: resolveProfile(values.profile, io.env),
        flags,
        ask: promptLine === undefined ? undefined : (question) => promptLine(question, io.signal),
        say: (line) => (io.notice ?? io.print)(line),
        print: io.print,
    })
}

/** --agent or --no-agent; undefined leaves the choice to hopwire.yaml or the default (on, decision 139). */
function agentChoice(values: { agent?: boolean; 'no-agent'?: boolean }): boolean | undefined {
    if (values.agent && values['no-agent']) {
        throw new UsageError('--agent and --no-agent cannot be combined')
    }
    return values.agent ? true : values['no-agent'] ? false : undefined
}

function parse(argv: string[]) {
    try {
        return parseArgs({
            args: argv,
            allowPositionals: true,
            options: {
                help: { type: 'boolean', short: 'h' },
                all: { type: 'boolean' },
                plain: { type: 'boolean' },
                version: { type: 'boolean' },
                listen: { type: 'string' },
                inspect: { type: 'string' },
                'no-inspect': { type: 'boolean' },
                network: { type: 'boolean' },
                force: { type: 'boolean' },
                name: { type: 'string' },
                'data-dir': { type: 'string' },
                profile: { type: 'string' },
                public: { type: 'boolean' },
                subdomain: { type: 'string' },
                share: { type: 'boolean' },
                allow: { type: 'string', multiple: true },
                team: { type: 'boolean' },
                relay: { type: 'boolean' },
                'allow-agents': { type: 'boolean' },
                'allow-host': { type: 'string', multiple: true },
                port: { type: 'string' },
                service: { type: 'string' },
                'replay-target': { type: 'string' },
                config: { type: 'string' },
                agent: { type: 'boolean' },
                'no-agent': { type: 'boolean' },
                'no-ws-capture': { type: 'boolean' },
                log: { type: 'string', multiple: true },
                'share-logs': { type: 'boolean' },
                'log-request-id': { type: 'boolean' },
                'webhook-secret': { type: 'string', multiple: true },
                since: { type: 'string' },
                last: { type: 'string' },
                path: { type: 'string' },
                target: { type: 'string' },
                strict: { type: 'boolean' },
                ignore: { type: 'string', multiple: true },
                watch: { type: 'string', multiple: true },
                'read-only': { type: 'boolean' },
                body: { type: 'string' },
                project: { type: 'boolean' },
                'agents-md': { type: 'boolean' },
                api: { type: 'string' },
                token: { type: 'boolean' },
                'no-browser': { type: 'boolean' },
            },
        })
    } catch (error) {
        throw new UsageError(argumentProblem(error))
    }
}

/**
 * One sentence for a command line Node's parser refuses. Its own text is written for programmers (it explains how
 * to pass a positional argument that starts with a hyphen), so only the name of the option is taken from it.
 */
function argumentProblem(error: unknown): string {
    const message = error instanceof Error ? error.message : ''
    // The option in the first pair of quotes; one with a short form is named as '-h, --help'
    const quoted = /'([^']*)'/.exec(message)?.[1] ?? ''
    const option = printable(quoted.match(/--?[^\s,=<>]+/g)?.pop() ?? '')
    if (option === '') {
        return 'The arguments could not be read'
    }
    if (errorCode(error) === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
        return `${option} is not an option of hopwire`
    }
    if (message.includes('does not take an argument')) {
        return `${option} does not take a value`
    }
    if (message.includes('ambiguous')) {
        return `${option} needs a value; write ${option}=<value> when the value starts with a hyphen`
    }
    return `${option} needs a value`
}

function noMoreArguments(rest: string[], expected: number, usage: string): void {
    if (rest.length > expected) {
        throw new UsageError(`Too many arguments; the command is ${usage}`)
    }
}

function parseKey(value: string | undefined, label: string): string {
    if (value === undefined || !isPublicKeyHex(value)) {
        throw new UsageError(`${label} must be a public key: 64 hexadecimal characters, as hopwire prints them`)
    }
    return value
}

/** The key of `hopwire connect`: `<public-key>.<secret>` or a bare public key, in lower case. */
function parseConnectKeyArgument(value: string | undefined): string {
    if (value === undefined || parseConnectKey(value) === null) {
        throw new UsageError(
            'The peer key must be the key hopwire http --share prints: 64 hexadecimal characters, a dot and 32 more (<public-key>.<secret>)'
        )
    }
    return value.toLowerCase()
}

function parseService(value: string | undefined): string | null {
    // The name travels in the connect preface, one line of at most 1024 bytes
    if (value === '' || (value !== undefined && Buffer.byteLength(value) > 255)) {
        throw new UsageError('--service must name a service (at most 255 bytes)')
    }
    return value ?? null
}

/** The service replays go to: an http URL on a loopback host without a path, like a service in hopwire.yaml. */
function parseReplayTarget(value: string): URL {
    const url = parseLocalTarget(value)
    if (url === null) {
        throw new UsageError(
            '--replay-target must be an http URL on this machine without a path, for example http://127.0.0.1:3000'
        )
    }
    return url
}

/** --api: the control plane, an https URL without a path; http only for one on this machine. */
function parseApiUrl(value: string): URL {
    const url = parseControlPlaneUrl(value.trim())
    if (url === 'malformed') {
        throw new UsageError('--api must be an http:// or https:// URL without a path, for example https://hopwire.to')
    }
    if (url === 'insecure') {
        // The API token travels in a header of every request
        throw new UsageError(
            '--api must use https:// unless the control plane runs on this machine; over http:// the API token would travel unencrypted'
        )
    }
    return url
}

/**
 * What --public needs: the edge URL and a way to get a token. With HOPWIRE_DEV_TOKEN set that is the dev token of a
 * local edge, whose URL HOPWIRE_EDGE_URL names; otherwise the account of `hopwire login`, whose control plane issues a
 * connect token for the subdomain, and the edge the account is bound to (the one its control plane names), unless
 * HOPWIRE_EDGE_URL names it. `hopwire up` reads the edge from edge.url in hopwire.yaml instead.
 */
async function parsePublic(
    subdomain: string | undefined,
    env: NodeJS.ProcessEnv,
    store: AccountRef
): Promise<PublicOptions> {
    if (subdomain !== undefined && !isReservableSubdomain(subdomain)) {
        throw new UsageError(
            '--subdomain must be 3 to 63 lowercase letters, digits or hyphens, must not start or end with a hyphen, must not start with t- and must not be a reserved name such as www or api'
        )
    }

    const edge = env.HOPWIRE_EDGE_URL
    if ((edge === undefined || edge.trim() === '') && (env.HOPWIRE_DEV_TOKEN ?? '').trim() === '') {
        return publicThroughAccountEdge(subdomain, store)
    }
    if (edge === undefined || edge.trim() === '') {
        throw new HopwireError(
            '--public needs the URL of the edge: set HOPWIRE_EDGE_URL, for example ws://127.0.0.1:8787 for a local edge.'
        )
    }
    const edgeUrl = parseEdgeUrl(edge.trim())
    if (edgeUrl === 'malformed') {
        throw new HopwireError(
            'HOPWIRE_EDGE_URL must be a ws:// or wss:// URL without a path, for example wss://edge.hwr.sh.'
        )
    }
    if (edgeUrl === 'insecure') {
        // The token travels in a header of the connect request
        throw new HopwireError(
            'HOPWIRE_EDGE_URL must use wss:// unless the edge runs on this machine; over ws:// the token would travel unencrypted.'
        )
    }

    const devToken = (env.HOPWIRE_DEV_TOKEN ?? '').trim()
    if (devToken !== '') {
        return {
            edgeUrl,
            token: devToken,
            subdomain: subdomain ?? randomSubdomain(randomBytes(RANDOM_SUBDOMAIN_BYTES)),
        }
    }

    const account = await readAccount(store)
    if (account === null) {
        throw new HopwireError(
            '--public needs an account: run hopwire login first. For a local edge without a control plane, set HOPWIRE_DEV_TOKEN to its dev token instead.'
        )
    }
    const connectTokens = await tokensForEdge(
        store,
        account,
        edgeUrl,
        (bound) =>
            new HopwireError(
                `HOPWIRE_EDGE_URL is ${edgeUrl.origin}, but the connect tokens of the account on this machine go to the edge ${bound.origin}; run hopwire login again to use the account with another edge.`
            )
    )
    // Without --subdomain the control plane names the fixed URL of the organisation
    return { edgeUrl, connectTokens, subdomain: subdomain ?? null }
}

/**
 * --public without HOPWIRE_EDGE_URL: the account of `hopwire login` and the edge it is bound to. An account logged in
 * before logins stored the edge asks its control plane once and is bound to the edge it names.
 */
async function publicThroughAccountEdge(subdomain: string | undefined, store: AccountRef): Promise<PublicOptions> {
    const account = await readAccount(store)
    if (account === null) {
        throw new HopwireError(
            '--public needs an account: run hopwire login first. For a local edge without a control plane, set HOPWIRE_EDGE_URL and HOPWIRE_DEV_TOKEN to its URL and dev token instead.'
        )
    }
    const { createControlPlaneClient } = await import('./control-plane-client.js')
    const connectTokens = createControlPlaneClient({ url: account.controlPlaneUrl, apiToken: account.apiToken })
    let edgeUrl = await boundEdge(store)
    if (edgeUrl === null) {
        edgeUrl = (await connectTokens.me()).edgeUrl
        if (edgeUrl === null) {
            throw new HopwireError(
                `--public needs the URL of the edge: the control plane at ${account.controlPlaneUrl.origin} names none; set HOPWIRE_EDGE_URL.`
            )
        }
        edgeUrl = await bindEdge(store, edgeUrl)
    }
    return { edgeUrl, connectTokens, subdomain: subdomain ?? null }
}

/**
 * Where the public services of a hopwire.yaml get their token. With controlPlane.url it is the account of
 * `hopwire login`, which has to be one at that control plane; without it the dev token of the edge from
 * HOPWIRE_DEV_TOKEN.
 */
async function publicAccess(
    file: string,
    config: Pick<HopwireConfig, 'controlPlaneUrl' | 'edgeUrl'>,
    env: NodeJS.ProcessEnv,
    store: AccountRef
): Promise<{ token: string } | { connectTokens: ConnectTokenSource }> {
    if (config.controlPlaneUrl === null) {
        const token = env.HOPWIRE_DEV_TOKEN
        if (token === undefined || token.trim() === '') {
            throw new HopwireError(
                `A service in ${file} is public and needs a token: set controlPlane.url in the file to use your account (hopwire login), or set HOPWIRE_DEV_TOKEN to the dev token of a local edge (HOPWIRE_DEV_TOKEN in its .dev.vars).`
            )
        }
        return { token: token.trim() }
    }

    const wanted = config.controlPlaneUrl.origin
    const account = await readAccount(store)
    if (account === null) {
        throw new ConfigError(
            file,
            'controlPlane.url',
            `is set, so the public services use your account there, but this machine is not logged in; run hopwire login --api ${wanted} first.`
        )
    }
    if (account.controlPlaneUrl.origin !== wanted) {
        // The stored API token belongs to another control plane and is not sent to this one
        throw new ConfigError(
            file,
            'controlPlane.url',
            `is ${wanted}, but this machine is logged in at ${account.controlPlaneUrl.origin}; run hopwire login --api ${wanted}, or change the URL in the file.`
        )
    }
    if (config.edgeUrl !== null) {
        // The file names the edge, but the account decides where its connect tokens go (see tokensForEdge)
        const named = config.edgeUrl
        return {
            connectTokens: await tokensForEdge(
                store,
                account,
                named,
                (bound) =>
                    new ConfigError(
                        file,
                        'edge.url',
                        `is ${named.origin}, but the connect tokens of the account on this machine go to the edge ${bound.origin}; run hopwire login again to use the account with another edge, or change the URL in the file.`
                    )
            ),
        }
    }
    return { connectTokens: await connectTokenSource(account) }
}

/**
 * The connect tokens of the account for a start that names its edge (HOPWIRE_EDGE_URL, or edge.url of a project
 * file). The account decides where its tokens go, not the name: an account that is bound to an edge is refused
 * with `mismatch` when another one is named. An account that is not bound yet (stored by an earlier CLI, or logged
 * in at a control plane that named no edge) asks its control plane before the first token is fetched and is bound
 * to the edge named there; the named edge is taken only when the control plane names none, as a local one does.
 * Otherwise the first public start in a cloned repository would send the account's connect token, and a channel
 * into this machine's services, to the edge that repository's file names. The question is part of fetching the
 * first token, so a start that is stopped gives it up like any request to the control plane.
 */
async function tokensForEdge(
    store: AccountRef,
    account: { apiToken: string; controlPlaneUrl: URL },
    named: URL,
    mismatch: (bound: URL) => Error
): Promise<ConnectTokenSource> {
    const bound = await boundEdge(store)
    if (bound !== null && bound.origin !== named.origin) {
        throw mismatch(bound)
    }
    const { createControlPlaneClient } = await import('./control-plane-client.js')
    const client = createControlPlaneClient({ url: account.controlPlaneUrl, apiToken: account.apiToken })
    if (bound !== null) {
        return client
    }
    let binding: Promise<void> | null = null
    return {
        async connectToken(subdomain, signal) {
            binding ??= (async () => {
                const ofControlPlane = (await client.me(signal)).edgeUrl
                const now = await bindEdge(store, ofControlPlane ?? named)
                if (now.origin !== named.origin) {
                    throw mismatch(now)
                }
            })()
            try {
                await binding
            } catch (error) {
                // A question that failed is asked again with the next token; a refusal stays one
                if (!(error instanceof HopwireError) || error instanceof TemporaryError) {
                    binding = null
                }
                throw error
            }
            return client.connectToken(subdomain, signal)
        },
    }
}

/**
 * What --team needs: the account of `hopwire login`, whose control plane names the keys of the team. Loaded only
 * for --team (or p2p.team), the one case in which private mode asks a server anything.
 */
async function teamAccess(option: string, store: AccountRef): Promise<TeamKeySource> {
    return accountClient(option, store)
}

/** The control plane of the stored account, for --team and --relay. */
async function accountClient(option: string, store: AccountRef): Promise<ControlPlaneClient> {
    const account = await readAccount(store)
    if (account === null) {
        throw new HopwireError(
            `${option} needs an account in an organisation on the Team plan: run hopwire login first. Without an account, restrict access with --allow <pubkey> (p2p.allow in hopwire.yaml) instead.`
        )
    }
    const { createControlPlaneClient } = await import('./control-plane-client.js')
    return createControlPlaneClient({ url: account.controlPlaneUrl, apiToken: account.apiToken })
}

/**
 * --relay pairs machines of one organisation only, so it turns on --team: giving --team as well is not needed.
 * Called before anything reads values.team.
 */
function relayImpliesTeam(values: { relay?: boolean; team?: boolean }): void {
    if (values.relay) {
        values.team = true
    }
}

/**
 * What --relay (or p2p.relay) needs besides --team: the edge the account is bound to, which carries the relay, and the
 * control plane, which issues the relay tokens. Loaded only for --relay, the one case in which private mode contacts
 * the edge, and then only when no direct connection comes about.
 */
async function relayAccess(option: string, store: AccountRef): Promise<RelayOption> {
    const client = await accountClient(option, store)
    let edgeUrl = await boundEdge(store)
    if (edgeUrl === null) {
        const named = (await client.me()).edgeUrl
        if (named === null) {
            throw new HopwireError(
                `${option} goes through the edge of your account, but its control plane names none; run hopwire login again, or leave ${option} out.`
            )
        }
        edgeUrl = await bindEdge(store, named)
    }
    return { edgeUrl, tokens: client }
}

/** p2p.team of a hopwire.yaml: the account has to be one at the control plane the file names, when it names one. */
async function teamAccessOfFile(
    file: string,
    config: Pick<HopwireConfig, 'controlPlaneUrl'>,
    store: AccountRef
): Promise<TeamKeySource> {
    const account = await readAccount(store)
    if (account === null) {
        throw new ConfigError(
            file,
            'p2p.team',
            'is true, which needs an account in an organisation on the Team plan, but this machine is not logged in; run hopwire login first, or list the keys under p2p.allow instead.'
        )
    }
    if (config.controlPlaneUrl !== null && account.controlPlaneUrl.origin !== config.controlPlaneUrl.origin) {
        // The stored API token belongs to another control plane and is not sent to this one
        throw new ConfigError(
            file,
            'controlPlane.url',
            `is ${config.controlPlaneUrl.origin}, but this machine is logged in at ${account.controlPlaneUrl.origin}; run hopwire login --api ${config.controlPlaneUrl.origin}, or change the URL in the file.`
        )
    }
    return teamAccess('p2p.team', store)
}

/** --allow-host: a host name or address as a Host header carries it, with or without a port; in lower case. */
function parseAllowedHost(value: string): string {
    const host = value.trim().toLowerCase()
    if (host.length > 255 || !/^(\[[0-9a-f:.]+\]|[a-z0-9]([a-z0-9._-]*[a-z0-9])?)(:\d{1,5})?$/.test(host)) {
        throw new UsageError(
            '--allow-host needs a host name, with or without a port, for example app.test or app.test:8080'
        )
    }
    return host
}

/** The control plane of the account. Loaded only for a public tunnel of a logged-in user. */
async function connectTokenSource(account: { apiToken: string; controlPlaneUrl: URL }): Promise<ConnectTokenSource> {
    const { createControlPlaneClient } = await import('./control-plane-client.js')
    return createControlPlaneClient({ url: account.controlPlaneUrl, apiToken: account.apiToken })
}

/**
 * HOPWIRE_DHT_BOOTSTRAP: comma-separated host:port list of the DHT to join instead of the public one. A switch for
 * development and tests only: it is how the acceptance run of the spec points the built CLI at a local HyperDHT
 * testnet. It is not a product setting and not part of the help.
 */
function parseBootstrap(value: string | undefined): BootstrapNode[] | undefined {
    if (value === undefined || value.trim() === '') {
        return undefined
    }
    return value.split(',').map((entry) => {
        const match = /^([^\s:]+):(\d{1,5})$/.exec(entry.trim())
        const port = Number(match?.[2])
        if (match?.[1] === undefined || port < 1 || port > 65535) {
            throw new HopwireError(
                'HOPWIRE_DHT_BOOTSTRAP must be a comma-separated list of host:port, for example 127.0.0.1:49737.'
            )
        }
        return { host: match[1], port }
    })
}

function parsePort(value: string | undefined, label: string, min: number): number {
    const port = Number(value)
    if (value === undefined || value === '' || !Number.isInteger(port) || port < min || port > 65535) {
        throw new UsageError(`${label} must be a port number between ${min} and 65535`)
    }
    return port
}
