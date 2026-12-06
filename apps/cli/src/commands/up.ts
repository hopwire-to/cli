import { formatDrift } from '../shapes.js'
import type { WebhookSecret } from '../signature.js'
import type { SettingsAccess } from '../settings.js'
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import { LOCAL_ENTRY_DEFAULT_PORT, RANDOM_SUBDOMAIN_BYTES, randomSubdomain } from '@hopwire/protocol'
import type { ServiceConfig, HopwireConfig } from '../config.js'
import { HopwireError } from '../errors.js'
import {
    MODE_LOCAL,
    MODE_P2P,
    MODE_P2P_TEAM,
    dhtUnreachableLine,
    relayLine,
    MODE_PUBLIC,
    MODE_PUBLIC_P2P,
    MODE_PUBLIC_P2P_TEAM,
    AGENTS_ALLOWED_LINE,
    agentLine,
    agentOffLine,
    exchangeSink,
    formatPeerEvent,
    type ExchangeSink,
    formatLogNotice,
    logLines,
    formatRelayEvent,
    formatTeamEvent,
    formatUsage,
    shareNotice,
    tunnelGuide,
    mainPublicUrl,
    publicUrlText,
} from '../output.js'
import type { BootstrapNode } from '../p2p.js'
import { startServing, type ConnectTokenSource, type ServedService, type ServiceOptions } from '../serve.js'
import type { RelayOption } from '../relay.js'
import type { TeamKeySource } from '../team-keys.js'
import { formatBridgeEvent } from './http.js'

export interface UpCommandOptions {
    /** Signing secrets of webhooks by service name, for test webhooks sent through the tunnel (hopwire_send_webhook) */
    webhookSecrets?: ReadonlyMap<string, readonly WebhookSecret[]>
    /** --force: stop the tunnel that holds the data directory (as Ctrl+C does) and take it */
    force?: boolean
    /** The validated hopwire.yaml */
    config: HopwireConfig
    /** Path of the file, for the first line of the output */
    configFile: string
    dataDir: string
    print: (line: string) => void
    /** Shows an exchange as a row of the terminal; undefined prints the plain line */
    exchange?: ExchangeSink
    /**
     * The dev token of the edge, sent for every public service; never printed. A public service needs it or
     * `connectTokens`
     */
    token?: string
    /** With controlPlane.url: the control plane, which issues a connect token per public service */
    connectTokens?: ConnectTokenSource
    /** With p2p.team: the control plane of the account, which names the keys of the team */
    team?: TeamKeySource
    /** With p2p.relay (turns on p2p.team): teammates without a direct connection come in through the relay of the edge */
    relay?: RelayOption
    /** Bootstrap nodes of the DHT to join with p2p.share; undefined is the public DHT */
    bootstrap?: BootstrapNode[]
    /** Where the built inspector UI lies; defaults to the copy that ships with the CLI */
    inspectorFiles?: string
    /**
     * The agent socket for hopwire mcp (decision 139). true: --agent, a socket that cannot open is an error; false:
     * --no-agent; undefined: on by default, the tunnel runs without it when it cannot open
     */
    agent?: boolean
    /**
     * Loopback port of the first service's entry point; the others count up from it. 0 gives every service a free
     * port. Defaults to the entry port of `hopwire http`.
     */
    entryPort?: number
    /** Stops a start that is still under way: what was begun is closed and the start rejects */
    signal?: AbortSignal
}

export interface RunningUp {
    kind: 'up'
    /** In the order of the file */
    services: ServedService[]
    /** http://127.0.0.1:<port> of the inspector */
    inspectorUrl: string
    /** Path of the agent socket, null without one */
    agentSocket: string | null
    logKey: string
    /** Public key of this machine, null without p2p.share */
    peerKey: string | null
    /** Settles when a public service can no longer be served; never settles without one, and never rejects */
    ended: Promise<HopwireError>
    close(): Promise<void>
    /** Signing secrets of webhooks by service name, to check the signatures of rows on a terminal; set by the command line */
    webhookSecrets?: ReadonlyMap<string, readonly WebhookSecret[]>
    /** What the Settings tab of the full-screen view changes and saves; set by the command line */
    settings?: SettingsAccess
}

/**
 * `hopwire up`: every service of hopwire.yaml at once. All of them write to the one traffic log of the data
 * directory and show up in one inspector; each has its own loopback entry point, a public one its own subdomain and
 * connection to the edge, and with p2p.share teammates reach each by its name.
 */
export async function startUp(options: UpCommandOptions): Promise<RunningUp> {
    const { config } = options
    const entryPort = options.entryPort ?? LOCAL_ENTRY_DEFAULT_PORT
    const several = config.services.length > 1
    const width = Math.max(...config.services.map((service) => service.name.length))
    const label = (name: string): string => (several ? `${name.padEnd(width)}  ` : '')

    // Entry ports count up in the order of the file and leave out the port the file gives the inspector, which is
    // bound last and would otherwise find its port taken by a service of the same file
    let next = entryPort
    const services = config.services.map((service): ServiceOptions => {
        if (next === config.inspectorPort) {
            next++
        }
        const port = entryPort === 0 ? 0 : next++
        return {
            name: service.name,
            target: service.local,
            // A port another program holds is no reason to fail: the startup lines say where each service listens
            listenPort: port > 65535 ? 0 : port,
            listenFallback: true,
            public: publicOptions(service, config, options),
            // Relative to the folder of hopwire.yaml
            logs: service.logs.map((log) => ({
                name: log.name,
                path: path.resolve(path.dirname(path.resolve(options.configFile)), log.path),
            })),
        }
    })

    // The line about a tunnel --force stopped follows the startup lines: the mode stays the first line
    const stopped: string[] = []
    const serving = await startServing({
        services,
        webhookSecrets: options.webhookSecrets,
        inspectPort: config.inspectorPort,
        dataDir: options.dataDir,
        force: options.force ?? false,
        onHolderStopped: (line) => stopped.push(line),
        share: config.share,
        allowAgents: config.allowAgents,
        allow: config.allow ?? [],
        team: options.team,
        onTeamEvent: (event, organisation) => options.print(formatTeamEvent(event, organisation)),
        relay: options.relay,
        onRelayEvent: (event) => options.print(formatRelayEvent(event)),
        onPeerEvent: (event) => options.print(formatPeerEvent(event)),
        onDrift: (drift) => options.print(formatDrift(drift)),
        bootstrap: options.bootstrap,
        inspectorFiles: options.inspectorFiles,
        agent: options.agent,
        captureWebSocketMessages: config.captureWebSocket,
        shareLogs: config.shareLogs,
        logRequestId: config.logRequestId,
        onLogNotice: (name, line) => options.print(formatLogNotice(name, line, config.services.length)),
        signal: options.signal,
        listenOption: 'a free port',
        inspectOption: 'inspector.port in hopwire.yaml',
        onExchange: (exchange) => exchangeSink(options.print, options.exchange)(exchange, label(exchange.serviceName)),
        onLogError: (name) =>
            options.print(`${label(name)}Could not write to the traffic log; the request was still forwarded`),
        onBridgeEvent: (name, event) =>
            options.print(several ? `${formatBridgeEvent(event)} (service ${name})` : formatBridgeEvent(event)),
    })

    const access =
        serving.team === null
            ? config.allow === null
                ? null
                : config.allow.length
            : { team: serving.team.organisation, keys: serving.team.keys }
    const [privateMode, bothModes] =
        serving.team === null ? [MODE_P2P, MODE_PUBLIC_P2P] : [MODE_P2P_TEAM, MODE_PUBLIC_P2P_TEAM]
    options.print(
        `Config       ${options.configFile} (${config.services.length === 1 ? '1 service' : `${config.services.length} services`})`
    )
    for (const [index, service] of serving.services.entries()) {
        const settings = config.services[index]
        options.print(`Service      ${service.name}`)
        if (service.subdomain === null) {
            options.print(serving.peerKey === null ? MODE_LOCAL : privateMode)
        } else {
            options.print(serving.peerKey === null ? MODE_PUBLIC : bothModes)
        }
        options.print(`Forwarding   ${service.url} -> ${service.target}`)
        if (service.subdomain !== null) {
            const url =
                publicUrlText(service.publicUrl, service.customDomains) ??
                `subdomain ${service.subdomain} (the edge did not report its URL)`
            options.print(
                `Public URL   ${url}${settings?.basicAuth == null ? '' : ' (asks for the user and password of auth.basic)'}`
            )
            if (service.usage !== null) {
                options.print(formatUsage(service.usage))
            }
        }
    }
    options.print(`Traffic log  ${serving.logKey} (${serving.logLength} exchanges)`)
    if (serving.peerKey !== null) {
        options.print(`Peer key     ${serving.peerKey}`)
        options.print(shareNotice(access, 'p2p.allow in hopwire.yaml'))
        if (serving.dhtReached === false) {
            options.print(
                dhtUnreachableLine({ team: serving.team !== null, relay: serving.relay !== null, yaml: true })
            )
        }
        if (serving.relay !== null) {
            options.print(relayLine(serving.relay.edgeUrl, serving.relay.problem))
        }
        if (config.allowAgents) {
            options.print(AGENTS_ALLOWED_LINE)
        }
    }
    for (const line of logLines(
        serving.logs,
        serving.peerKey !== null && config.shareLogs,
        path.dirname(path.resolve(options.configFile)),
        config.services.length
    )) {
        options.print(line)
    }
    options.print(`Inspector    ${serving.inspectorUrl ?? ''}`)
    if (serving.agentSocket !== null) {
        const [first, ...rest] = serving.services
        options.print(
            agentLine(
                serving.agentSocket,
                first !== undefined && rest.length === 0 ? first.target : 'the local service of each exchange',
                '--no-agent or agent: false in hopwire.yaml'
            )
        )
    } else if (serving.agentProblem !== null) {
        options.print(agentOffLine(serving.agentProblem))
    }
    for (const line of tunnelGuide({
        services: serving.services.map((service, index) => ({
            name: service.name,
            url: service.url,
            target: service.target,
            publicUrl: mainPublicUrl(service.publicUrl, service.customDomains),
            basicAuth: config.services[index]?.basicAuth != null,
            stableUrl: options.connectTokens !== undefined,
        })),
        share:
            serving.peerKey === null
                ? null
                : {
                      peerKey: serving.peerKey,
                      logKey: serving.logKey,
                      allowed: access,
                      restrictWith: 'p2p.allow in hopwire.yaml',
                      relay: serving.relay !== null,
                  },
        inspector: serving.inspectorUrl !== null,
        widenWith: { share: 'p2p.share: true in hopwire.yaml', public: 'public: true on a service' },
    })) {
        options.print(line)
    }
    for (const line of stopped) {
        options.print(line)
    }

    return {
        kind: 'up',
        services: serving.services,
        inspectorUrl: serving.inspectorUrl ?? '',
        agentSocket: serving.agentSocket,
        logKey: serving.logKey,
        peerKey: serving.peerKey,
        ended: serving.ended,
        close: serving.close,
    }
}

/** What the edge bridge of a public service needs; undefined for a service that is not public. */
function publicOptions(
    service: ServiceConfig,
    config: HopwireConfig,
    access: Pick<UpCommandOptions, 'token' | 'connectTokens'>
): ServiceOptions['public'] {
    if (!service.public) {
        return undefined
    }
    const { edgeUrl } = config
    const basicAuth = service.basicAuth === null ? {} : { basicAuth: service.basicAuth }
    if (edgeUrl !== null && access.connectTokens !== undefined) {
        // Without a subdomain in the file the tunnel gets the fixed URL of the organisation
        return { edgeUrl, connectTokens: access.connectTokens, subdomain: service.subdomain, ...basicAuth }
    }
    if (edgeUrl === null || access.token === undefined) {
        // The config module and the command line refuse both before anything is started
        throw new HopwireError(`The service ${service.name} is public, which needs edge.url and a token.`)
    }
    return {
        edgeUrl,
        token: access.token,
        subdomain: service.subdomain ?? randomSubdomain(randomBytes(RANDOM_SUBDOMAIN_BYTES)),
        ...basicAuth,
    }
}
