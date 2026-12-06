import { once } from 'node:events'
import type http from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import type { CapturedExchange, InspectorStatus, UsageSnapshot } from '@hopwire/protocol'
import type { ControlPlaneClient } from './control-plane-client.js'
import type { BridgeEvent, EdgeBridge } from './edge-bridge.js'
import { HopwireError, errorCode, listenError } from './errors.js'
import { loadOrCreateConnectSecret, loadOrCreateIdentity } from './identity.js'
import { startAgentSocket } from './agent-socket.js'
import { createInspectorApi, withLocalLogs } from './inspector-api.js'
import type { WebhookSecret } from './signature.js'
import { startInspectorServer } from './inspector-server.js'
import { createInterceptor, type Interceptor } from './interceptor.js'
import { openOwnLog } from './data-dir-holder.js'
import { InFlightExchanges, followLogFile, type LogFileSpec } from './log-follow.js'
import type { ExchangeLog } from './log.js'
import type { Admission, BootstrapNode } from './p2p.js'
import { createProxyServer } from './proxy-server.js'
import { ShapeBook, type Drift } from './shapes.js'
import { Supervisor } from './supervisor.js'
import type { RelayListenerEvent, RelayOption } from './relay.js'
import type { TeamEvent, TeamKeySource } from './team-keys.js'

/**
 * What `hopwire http` (one service) and `hopwire up` (the services of hopwire.yaml) have in common: one traffic log,
 * and per service an interceptor with its loopback entry point; with sharing the P2P side for all of them, per
 * public service a connection to the edge, and the inspector over everything. Every request, whichever way it
 * comes in, goes through the interceptor of its service.
 */

/** The built inspector UI; the CLI build copies it next to the compiled sources. */
export const INSPECTOR_FILES = fileURLToPath(new URL('./inspector', import.meta.url))

/** Where the connect tokens of a logged-in user come from: the control plane, asked with the stored API token. */
export type ConnectTokenSource = Pick<ControlPlaneClient, 'connectToken'>

/**
 * What a public service needs. Its token is either one that is sent to the edge as it is (the dev token of a local
 * edge), or it comes from the control plane: a connect token per subdomain, fetched when the tunnel starts and
 * again whenever the edge no longer takes the last one.
 */
export type PublicOptions = {
    /** Origin of the edge, ws:// or wss:// */
    edgeUrl: URL
    /** `user:password` the edge asks of every public request; never printed */
    basicAuth?: string
} & (
    | {
          /** Sent to the edge with the connect request; never printed */
          token: string
          subdomain: string
          connectTokens?: undefined
      }
    | {
          connectTokens: ConnectTokenSource
          /** A subdomain the organisation has reserved, or null for its fixed URL */
          subdomain: string | null
          token?: undefined
      }
)

export interface ServiceOptions {
    name: string
    /** Origin of the local service */
    target: URL
    /** Loopback port of the entry point; 0 picks a free one */
    listenPort: number
    /** Take a free port when `listenPort` is in use, instead of failing */
    listenFallback?: boolean
    /** Serve the service under a public URL through the edge */
    public?: PublicOptions
    /** --log, services.<name>.logs: log files whose new entries are shown next to the traffic (phase 15) */
    logs?: readonly LogFileSpec[]
}

export interface ServeOptions {
    services: readonly ServiceOptions[]
    /** Signing secrets of webhooks by service name: a test webhook sent through POST /api/send is signed with them */
    webhookSecrets?: ReadonlyMap<string, readonly WebhookSecret[]>
    /** Loopback port of the inspector (0 picks a free one), or null to run without it */
    inspectPort: number | null
    dataDir: string
    /** Announce the traffic log and accept `hopwire connect` from teammates, for every service */
    share: boolean
    /** The only public keys (hex) that may connect and watch; empty allows every key */
    allow: readonly string[]
    /** --allow-agents (with share): mark every exchange for teammates' coding agents (decision 140) */
    allowAgents?: boolean
    /**
     * --team: only machines of the members of the user's organisation may connect and watch. The control plane of
     * the account names their keys; it is asked before the tunnel shares and while it runs
     */
    team?: TeamKeySource
    /** A change of the list of the team */
    onTeamEvent?: (event: TeamEvent, organisation: string) => void
    /**
     * --relay (turns on --team): teammates without a direct connection reach the shared services and the log through
     * the relay of the edge of the account, end-to-end encrypted
     */
    relay?: RelayOption
    /** A change of the relay after the start */
    onRelayEvent?: (event: RelayListenerEvent | { type: 'off'; problem: string }) => void
    /** A teammate starts or stops watching the log, or reaching a service */
    onPeerEvent?: (event: import('./p2p.js').PeerEvent) => void
    /** Bootstrap nodes of the DHT to join when sharing; undefined is the public DHT */
    bootstrap?: BootstrapNode[]
    /** --force: stop the tunnel that holds the data directory (SIGINT, as Ctrl+C does) and take it */
    force?: boolean
    /** One line about the tunnel --force stopped */
    onHolderStopped?: (line: string) => void
    /** Where the built inspector UI lies; defaults to the copy that ships with the CLI */
    inspectorFiles?: string
    /**
     * The inspector API on the owner-only socket <dataDir>/run/agent.sock for hopwire mcp (decision 139). true: asked
     * for (--agent, agent: true), a socket that cannot open is an error; false: --no-agent or agent: false; undefined:
     * the default, on where a Unix socket can open, otherwise the tunnel runs without it and says why
     */
    agent?: boolean
    /**
     * Stops a start that is still under way (the process was told to stop): what the start waits for is given up,
     * everything already started is closed in the order of every shutdown, and the start rejects
     */
    signal?: AbortSignal
    /** How the user changes a port, for the sentence about one that is in use */
    listenOption: string
    inspectOption: string
    /** False for --no-ws-capture or capture.websocket false: WebSocket messages are not recorded. Default true */
    captureWebSocketMessages?: boolean
    /** --share-logs (needs share): log entries go into the shared log; without it into the local-only core */
    shareLogs?: boolean
    /** capture.logRequestId: forwarded requests carry X-Hopwire-Exchange-Id (decision 144) */
    logRequestId?: boolean
    /** A line about a followed log file: gone, unreadable, a limit reached */
    onLogNotice?: (serviceName: string, line: string) => void
    onExchange: (exchange: CapturedExchange) => void
    /** A webhook whose JSON body differs from what this machine saw of the same event before (payload drift) */
    onDrift?: (drift: Drift) => void
    onLogError: (serviceName: string) => void
    /** A change of the connection to the edge of one public service */
    onBridgeEvent: (serviceName: string, event: BridgeEvent) => void
}

export interface ServedService {
    name: string
    /** Origin of the local service */
    target: string
    /** http://127.0.0.1:<port> of the loopback entry point */
    url: string
    /** The subdomain served at the edge (the one asked for, or the fixed URL the control plane named), null for a service that is not public */
    subdomain: string | null
    /** The URL the edge serves the service under; null when it is not public or the edge did not report one */
    publicUrl: string | null
    /** The custom hosts the first connect token named (phase 14); empty without any. Not updated on a renewal */
    customDomains: string[]
    /** The plan and today's usage of the organisation as the edge reported them; null without a plan */
    usage: UsageSnapshot | null
}

/** A followed log file, for the lines of the start. */
export interface FollowedLog {
    serviceName: string
    name: string
    path: string
    /** The file does not exist yet; following starts when it appears */
    waiting: boolean
}

export interface Serving {
    services: ServedService[]
    /** The log files that are followed, in the order of the services */
    logs: FollowedLog[]
    /** http://127.0.0.1:<port> of the inspector, null without it */
    inspectorUrl: string | null
    /** Path of the agent socket, null without one */
    agentSocket: string | null
    /** Why the agent socket of the default is off, null when it is on or was turned off */
    agentProblem: string | null
    logKey: string
    /** Exchanges in the log at the start */
    logLength: number
    /** The connect key teammates pass to `hopwire connect`: `<public-key>.<secret>` (spec decision 158); null without sharing */
    peerKey: string | null
    /** With --team: the organisation whose members are let in and how many keys that were at the start */
    team: { organisation: string; keys: number } | null
    /** With --relay: the edge it goes through, and why its listen socket is not open yet (null when it is) */
    relay: { edgeUrl: URL; problem: string | null } | null
    /** With sharing: whether a DHT node answered when the keys were announced; null without sharing */
    dhtReached: boolean | null
    /**
     * Settles when the tunnel can no longer do what it was started for: the edge gave the subdomain of a public
     * service to another tunnel or no longer accepts the token, or the control plane no longer names the keys of
     * the team (--team). Never settles without a public service or a team, and never rejects.
     */
    ended: Promise<HopwireError>
    close(): Promise<void>
}

export async function startServing(options: ServeOptions): Promise<Serving> {
    const supervisor = new Supervisor()
    /** Before every step that takes time: a start that was stopped goes no further */
    const proceed = (): void => options.signal?.throwIfAborted()

    try {
        proceed()
        const { log, release } = await openOwnLog({
            dataDir: options.dataDir,
            force: options.force ?? false,
            print: options.onHolderStopped ?? (() => {}),
            signal: options.signal,
        })
        // What a shutdown cut off is not reported as a log that cannot be written
        let storeClosing = false
        supervisor.add('store', async () => {
            storeClosing = true
            await release()
            // Waits for the exchanges that were answered and are still being appended
            return log.close()
        })

        // Log entries that are not shared go into a core of their own, opened only when a file is followed
        let localLogs: ExchangeLog | null = null
        if (options.services.some((service) => (service.logs?.length ?? 0) > 0)) {
            const local = await log.openLocalLogs()
            localLogs = local
            supervisor.add('store', () => local.close())
        }
        const shareLogs = options.share && options.shareLogs === true

        // Payload drift: the shapes of earlier webhooks, kept in the data directory; saved a moment after a change
        const shapes = await ShapeBook.open(options.dataDir)
        let saving: NodeJS.Timeout | null = null
        const saveShapes = (): void => {
            saving = null
            void shapes.save().catch(() => {})
        }
        supervisor.add('servers', async () => {
            if (saving !== null) {
                clearTimeout(saving)
                await shapes.save().catch(() => {})
            }
        })
        const onExchange = (exchange: CapturedExchange): void => {
            options.onExchange(exchange)
            const drift = shapes.observe(exchange)
            if (drift !== null) {
                options.onDrift?.(drift)
            }
            if (exchange.source !== 'replay' && saving === null) {
                saving = setTimeout(saveShapes, 2000)
                saving.unref()
            }
        }

        const interceptors = new Map<string, Interceptor>()
        const inFlight = new Map<string, InFlightExchanges>()
        const services: ServedService[] = []
        for (const service of options.services) {
            proceed()
            const tracked = (service.logs?.length ?? 0) > 0 ? new InFlightExchanges() : undefined
            if (tracked !== undefined) {
                inFlight.set(service.name, tracked)
            }
            const interceptor = createInterceptor({
                target: service.target,
                serviceName: service.name,
                log,
                inFlight: tracked,
                logRequestId: options.logRequestId === true && tracked !== undefined,
                allowAgents: options.share && options.allowAgents === true,
                captureWebSocketMessages: options.captureWebSocketMessages ?? true,
                onExchange,
                onLogError: () => {
                    if (!storeClosing) {
                        options.onLogError(service.name)
                    }
                },
            })
            interceptors.set(service.name, interceptor)

            const server = await listen(
                createProxyServer(interceptor, 'local'),
                service,
                options.services.length === 1 ? 'entry point' : `entry point of the service ${service.name}`,
                options.listenOption
            )
            supervisor.add('servers', async () => {
                server.close()
                server.closeAllConnections()
                await once(server, 'close')
            })
            const { port } = server.address() as AddressInfo
            services.push({
                name: service.name,
                target: service.target.origin,
                url: `http://127.0.0.1:${port}`,
                subdomain: service.public?.subdomain ?? null,
                publicUrl: null,
                customDomains: [],
                usage: null,
            })
        }

        const logs: FollowedLog[] = []
        for (const service of options.services) {
            const tracked = inFlight.get(service.name)
            const target = shareLogs ? log : localLogs
            if (tracked === undefined || target === null) {
                continue
            }
            for (const file of service.logs ?? []) {
                proceed()
                const follower = await followLogFile({
                    ...file,
                    serviceName: service.name,
                    inFlight: tracked,
                    append: (block) => target.append(block),
                    agents: shareLogs && options.allowAgents === true,
                    onNotice: (line) => options.onLogNotice?.(service.name, line),
                    onLogError: () => {
                        if (!storeClosing) {
                            options.onLogError(service.name)
                        }
                    },
                })
                // Stopped with the servers: its last batch is written before the store closes
                supervisor.add('servers', () => follower.stop())
                logs.push({ serviceName: service.name, name: file.name, path: file.path, waiting: follower.waiting })
            }
        }

        const endings: Array<Promise<HopwireError>> = []
        let peerKey: string | null = null
        let team: Serving['team'] = null
        let relay: Serving['relay'] = null
        let dhtReached: boolean | null = null
        if (options.share) {
            proceed()
            const identity = await loadOrCreateIdentity(options.dataDir)
            const secret = await loadOrCreateConnectSecret(options.dataDir)
            let admission: Admission | undefined
            if (options.team !== undefined) {
                // Loaded only here: without --team private mode asks no server anything
                const { startTeamKeys } = await import('./team-keys.js')
                const keys = await startTeamKeys({
                    source: options.team,
                    peerKey: identity.publicKey.toString('hex'),
                    onEvent: (event) => options.onTeamEvent?.(event, keys.organisation),
                    signal: options.signal,
                })
                supervisor.add('p2p', async () => keys.close())
                proceed()
                admission = keys
                team = { organisation: keys.organisation, keys: keys.size }
                endings.push(keys.ended)
            }
            let relaySetup: import('./p2p.js').RelaySetup | undefined
            if (options.relay !== undefined) {
                // Loaded only here: without --relay nothing opens a relay socket
                const relayModule = await import('./relay.js')
                relaySetup = relayModule.relaySetup(options.relay, identity.publicKey.toString('hex'))
            }
            // Loaded only here: without sharing no DHT node and no swarm exist
            const { startSharing } = await import('./p2p.js')
            const sharing = await startSharing({
                identity,
                log,
                services: interceptors,
                allow: options.allow.length > 0 ? options.allow : null,
                secret,
                admission,
                bootstrap: options.bootstrap,
                signal: options.signal,
                relay: relaySetup,
                onRelayEvent: options.onRelayEvent,
                onPeerEvent: options.onPeerEvent,
            })
            supervisor.add('p2p', () => sharing.close())
            peerKey = sharing.connectKey
            dhtReached = sharing.dhtReached
            if (options.relay !== undefined) {
                relay = { edgeUrl: options.relay.edgeUrl, problem: sharing.relayProblem }
            }
        }

        // The connections to the edge are closed side by side: each waits for the edge to confirm, and an edge that
        // no longer answers must not cost that wait once per service
        const bridges: EdgeBridge[] = []
        supervisor.add('sockets', async () => {
            const closed = await Promise.allSettled(bridges.map((bridge) => bridge.close()))
            const failed = closed.find((result) => result.status === 'rejected')
            if (failed !== undefined) {
                throw failed.reason
            }
        })
        for (const [index, service] of options.services.entries()) {
            const interceptor = interceptors.get(service.name)
            const served = services[index]
            if (service.public === undefined || interceptor === undefined || served === undefined) {
                continue
            }
            proceed()
            const { edgeUrl, basicAuth, connectTokens } = service.public
            let { token, subdomain } = service.public
            let renewToken: (() => Promise<string>) | undefined
            if (connectTokens !== undefined) {
                // A logged-in user: the control plane says which subdomain the tunnel gets and signs a short-lived
                // token for it. The name it answered is the one asked for from then on, so a renewal keeps the URL
                const issued = await connectTokens.connectToken(subdomain ?? null, options.signal)
                proceed()
                token = issued.token
                subdomain = issued.subdomain
                // Named once, at the start: a renewal that changes the set does not reprint the line
                served.customDomains = issued.domains
                renewToken = async () => (await connectTokens.connectToken(issued.subdomain)).token
            }
            if (token === undefined || subdomain === null) {
                // The types rule it out: a service without a control plane brings both
                throw new Error(`The public service ${service.name} has no token or no subdomain`)
            }
            served.subdomain = subdomain
            // Loaded only here: without a public service nothing ever connects to the edge
            const { startEdgeBridge } = await import('./edge-bridge.js')
            const bridge = await startEdgeBridge({
                edgeUrl,
                token,
                subdomain,
                renewToken,
                ...(basicAuth === undefined ? {} : { basicAuth }),
                interceptor,
                onEvent: (event) => options.onBridgeEvent(service.name, event),
                signal: options.signal,
            })
            bridges.push(bridge)
            served.publicUrl = bridge.publicUrl
            served.usage = bridge.usage
            endings.push(bridge.ended)
        }

        const [only, ...others] = services
        const status: InspectorStatus = {
            mode: options.services.some((service) => service.public !== undefined) ? 'public' : 'private',
            services: services.map(({ name, target, url }) => ({ name, target, entryUrl: url })),
            // With several services every exchange is replayed to the target of its own service
            replayTarget: only !== undefined && others.length === 0 ? only.target : null,
            logKey: log.key,
            peerKey,
            publicUrls: services.flatMap((service) => (service.publicUrl === null ? [] : [service.publicUrl])),
            watching: false,
        }
        let inspectorUrl: string | null = null
        let agentSocket: string | null = null
        let agentProblem: string | null = null
        // Windows has no Unix socket: by default its tunnels simply run without one
        const agent = options.agent ?? (process.platform === 'win32' ? false : 'default')
        if (options.inspectPort !== null || agent !== false) {
            proceed()
            // One API for both listeners: the same streams, the same replays
            const api = createInspectorApi({
                sources: [{ origin: 'own', log: withLocalLogs(log, localLogs) }],
                status: () => status,
                // A replay goes to the local target of the exchange's service
                replayThrough: (exchange) => interceptors.get(exchange.serviceName) ?? null,
                // A test webhook too, signed with the secrets the service was started with; they stay in this process
                send: {
                    services: () => services.map((service) => service.name),
                    through: (name) => interceptors.get(name) ?? null,
                    secrets: (name) => options.webhookSecrets?.get(name) ?? [],
                },
            })
            // Registered before the listeners, so it is closed after them
            supervisor.add('servers', async () => api.close())

            if (options.inspectPort !== null) {
                const inspector = await startInspectorServer({
                    port: options.inspectPort,
                    staticDir: options.inspectorFiles ?? INSPECTOR_FILES,
                    api,
                }).catch((error: unknown) => {
                    throw listenError(error, options.inspectPort ?? 0, 'inspector', options.inspectOption)
                })
                supervisor.add('servers', () => inspector.close())
                inspectorUrl = inspector.url
            }
            if (agent !== false) {
                proceed()
                try {
                    const socket = await startAgentSocket(api, options.dataDir)
                    supervisor.add('servers', () => socket.close())
                    agentSocket = socket.path
                } catch (error) {
                    // Asked for, a socket that cannot open stops the start; by default the tunnel runs without it
                    if (agent === true || !(error instanceof HopwireError)) {
                        throw error
                    }
                    agentProblem = error.message
                }
            }
        }
        // Stopped at the last step: nothing is reported as running
        proceed()

        return {
            services,
            logs,
            inspectorUrl,
            agentSocket,
            agentProblem,
            logKey: log.key,
            logLength: log.length,
            peerKey,
            team,
            relay,
            dhtReached,
            ended: endings.length > 0 ? Promise.race(endings) : new Promise<HopwireError>(() => {}),
            close: supervisor.close,
        }
    } catch (error) {
        await supervisor.close().catch(() => {})
        throw error
    }
}

/** Binds the entry point of a service to the loopback interface. */
async function listen(
    server: http.Server,
    service: ServiceOptions,
    what: string,
    option: string
): Promise<http.Server> {
    server.listen(service.listenPort, '127.0.0.1')
    try {
        await once(server, 'listening')
    } catch (error) {
        if (!service.listenFallback || errorCode(error) !== 'EADDRINUSE') {
            throw listenError(error, service.listenPort, what, option)
        }
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
    }
    return server
}
