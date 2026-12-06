import { formatDrift } from '../shapes.js'
import type { WebhookSecret } from '../signature.js'
import type { SettingsAccess } from '../settings.js'
import type { BridgeEvent } from '../edge-bridge.js'
import type { HopwireError } from '../errors.js'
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
    formatLimitReached,
    formatLogNotice,
    logLines,
    formatMeteredUsage,
    formatRelayEvent,
    formatTeamEvent,
    formatUsage,
    shareNotice,
    tunnelGuide,
    mainPublicUrl,
    publicUrlText,
} from '../output.js'
import type { LogFileSpec } from '../log-follow.js'
import type { BootstrapNode } from '../p2p.js'
import { startServing, type PublicOptions } from '../serve.js'
import type { RelayOption } from '../relay.js'
import type { TeamKeySource } from '../team-keys.js'

export { INSPECTOR_FILES, type PublicOptions } from '../serve.js'

export interface HttpCommandOptions {
    /** --force: stop the tunnel that holds the data directory (as Ctrl+C does) and take it */
    force?: boolean
    /** Port of the local service */
    port: number
    /** Loopback port the tunnel listens on; 0 picks a free one */
    listenPort: number
    /** Loopback port of the inspector (0 picks a free one), or null to run without it */
    inspectPort: number | null
    dataDir: string
    serviceName: string
    /** Signing secrets of webhooks by service name, for test webhooks sent through the tunnel (hopwire_send_webhook) */
    webhookSecrets?: ReadonlyMap<string, readonly WebhookSecret[]>
    print: (line: string) => void
    /** Shows an exchange as a row of the terminal; undefined prints the plain line */
    exchange?: ExchangeSink
    /** --share: announce the traffic log and accept `hopwire connect` from teammates */
    share?: boolean
    /** --allow-agents (needs share): mark every exchange for teammates' coding agents (decision 140) */
    allowAgents?: boolean
    /** --allow: the only public keys (hex) that may connect and watch; empty allows every key */
    allow?: readonly string[]
    /** --team: only machines of the members of the user's organisation may connect and watch; needs --share */
    team?: TeamKeySource
    /** --relay (turns on --team): teammates without a direct connection come in through the relay of the edge */
    relay?: RelayOption
    /** Bootstrap nodes of the DHT to join with --share; undefined is the public DHT */
    bootstrap?: BootstrapNode[]
    /** --public: serve the service under a public URL through the edge */
    public?: PublicOptions
    /** Where the built inspector UI lies; defaults to the copy that ships with the CLI */
    inspectorFiles?: string
    /**
     * The agent socket for hopwire mcp (decision 139). true: --agent, a socket that cannot open is an error; false:
     * --no-agent; undefined: on by default, the tunnel runs without it when it cannot open
     */
    agent?: boolean
    /** False for --no-ws-capture: WebSocket handshakes are logged, their messages are not. Default true */
    captureWebSocket?: boolean
    /** --log: log files whose new entries are shown next to the traffic (phase 15) */
    logs?: readonly LogFileSpec[]
    /** --share-logs (needs share): teammates who watch the log see the entries too */
    shareLogs?: boolean
    /** --log-request-id: forwarded requests carry X-Hopwire-Exchange-Id, for exact links */
    logRequestId?: boolean
    /** The directory paths in the lines of the start are shown relative to */
    cwd?: string
    /** Stops a start that is still under way: what was begun is closed and the start rejects */
    signal?: AbortSignal
}

export interface RunningTunnel {
    kind: 'http'
    /** http://127.0.0.1:<port> of the local entry point */
    url: string
    /** http://127.0.0.1:<port> of the inspector, null with --no-inspect */
    inspectorUrl: string | null
    /** Path of the agent socket, null without one */
    agentSocket: string | null
    logKey: string
    /** Public key of this machine, null without --share */
    peerKey: string | null
    /** The URL the edge serves the service under, null without --public */
    publicUrl: string | null
    /** The custom hosts of the service as the edge named them; empty without any */
    customDomains?: string[]
    /**
     * Settles when the tunnel can no longer do what it was started for: the edge gave the subdomain to another
     * tunnel or no longer accepts the token. Never settles without --public, and never rejects.
     */
    ended: Promise<HopwireError>
    close(): Promise<void>
    /** Signing secrets of webhooks by service name, to check the signatures of rows on a terminal; set by the command line */
    webhookSecrets?: ReadonlyMap<string, readonly WebhookSecret[]>
    /** What the Settings tab of the full-screen view changes and saves; set by the command line */
    settings?: SettingsAccess
}

/**
 * `hopwire http <port>`: forwards a loopback listener to one local service, logs every exchange and shows it in the
 * inspector. With --share teammates can reach the service and replicate the log over Holepunch; with --public the
 * edge serves it under a public URL. Without either nothing but loopback is opened.
 */
export async function startHttpTunnel(options: HttpCommandOptions): Promise<RunningTunnel> {
    const target = new URL(`http://127.0.0.1:${options.port}`)
    const allow = options.allow ?? []

    // The line about a tunnel --force stopped follows the startup lines: the mode stays the first line
    const stopped: string[] = []
    const serving = await startServing({
        webhookSecrets: options.webhookSecrets,
        services: [
            {
                name: options.serviceName,
                target,
                listenPort: options.listenPort,
                public: options.public,
                logs: options.logs,
            },
        ],
        shareLogs: options.shareLogs ?? false,
        logRequestId: options.logRequestId ?? false,
        onLogNotice: (serviceName, line) => options.print(formatLogNotice(serviceName, line)),
        inspectPort: options.inspectPort,
        dataDir: options.dataDir,
        force: options.force ?? false,
        onHolderStopped: (line) => stopped.push(line),
        share: options.share ?? false,
        allowAgents: options.allowAgents ?? false,
        allow,
        team: options.team,
        onTeamEvent: (event, organisation) => options.print(formatTeamEvent(event, organisation)),
        relay: options.relay,
        onRelayEvent: (event) => options.print(formatRelayEvent(event)),
        onPeerEvent: (event) => options.print(formatPeerEvent(event)),
        onDrift: (drift) => options.print(formatDrift(drift)),
        bootstrap: options.bootstrap,
        inspectorFiles: options.inspectorFiles,
        agent: options.agent,
        captureWebSocketMessages: options.captureWebSocket ?? true,
        signal: options.signal,
        listenOption: '--listen <port>',
        inspectOption: '--inspect <port> or run with --no-inspect',
        onExchange: (exchange) => exchangeSink(options.print, options.exchange)(exchange),
        onLogError: () => options.print('Could not write to the traffic log; the request was still forwarded'),
        onBridgeEvent: (_service, event) => options.print(formatBridgeEvent(event)),
    })
    const { inspectorUrl, agentSocket, logKey, peerKey, ended, close } = serving
    const url = serving.services[0]?.url ?? ''
    const publicUrl = serving.services[0]?.publicUrl ?? null
    const customDomains = serving.services[0]?.customDomains ?? []
    const subdomain = serving.services[0]?.subdomain ?? ''
    const usage = serving.services[0]?.usage ?? null

    const access =
        serving.team === null
            ? allow.length > 0
                ? allow.length
                : null
            : { team: serving.team.organisation, keys: serving.team.keys }
    if (options.public === undefined) {
        options.print(peerKey === null ? MODE_LOCAL : serving.team === null ? MODE_P2P : MODE_P2P_TEAM)
    } else {
        options.print(peerKey === null ? MODE_PUBLIC : serving.team === null ? MODE_PUBLIC_P2P : MODE_PUBLIC_P2P_TEAM)
    }
    options.print(`Forwarding   ${url} -> ${target.origin}`)
    if (options.public !== undefined) {
        options.print(
            `Public URL   ${publicUrlText(publicUrl, customDomains) ?? `subdomain ${subdomain} (the edge did not report its URL)`}`
        )
        if (usage !== null) {
            options.print(formatUsage(usage))
        }
    }
    options.print(`Traffic log  ${logKey} (${serving.logLength} exchanges)`)
    if (peerKey !== null) {
        options.print(`Peer key     ${peerKey}`)
        options.print(shareNotice(access))
        if (serving.dhtReached === false) {
            options.print(dhtUnreachableLine({ team: serving.team !== null, relay: serving.relay !== null }))
        }
        if (serving.relay !== null) {
            options.print(relayLine(serving.relay.edgeUrl, serving.relay.problem))
        }
        if (options.allowAgents === true) {
            options.print(AGENTS_ALLOWED_LINE)
        }
    }
    for (const line of logLines(
        serving.logs,
        peerKey !== null && options.shareLogs === true,
        options.cwd ?? process.cwd()
    )) {
        options.print(line)
    }
    if (inspectorUrl !== null) {
        options.print(`Inspector    ${inspectorUrl}`)
    }
    if (agentSocket !== null) {
        options.print(agentLine(agentSocket, target.origin, '--no-agent'))
    } else if (serving.agentProblem !== null) {
        options.print(agentOffLine(serving.agentProblem))
    }
    for (const line of tunnelGuide({
        services: [
            {
                name: options.serviceName,
                url,
                target: target.origin,
                publicUrl: mainPublicUrl(publicUrl, customDomains),
                stableUrl: options.public?.connectTokens !== undefined,
            },
        ],
        share:
            peerKey === null
                ? null
                : {
                      peerKey,
                      logKey,
                      allowed: access,
                      restrictWith: '--allow <their key>',
                      relay: serving.relay !== null,
                  },
        inspector: inspectorUrl !== null,
        widenWith: { share: '--share', public: '--public' },
    })) {
        options.print(line)
    }
    for (const line of stopped) {
        options.print(line)
    }

    return { kind: 'http', url, inspectorUrl, agentSocket, logKey, peerKey, publicUrl, customDomains, ended, close }
}

/** One line for a change of the connection to the edge, or for a daily limit of the plan that was reached. */
export function formatBridgeEvent(event: BridgeEvent): string {
    switch (event.type) {
        case 'reconnected':
            return 'Edge         connected again; the public URL is served'
        case 'disconnected':
            return `Edge         connection lost; the public URL is offline, next attempt in ${(event.retryInMs / 1000).toFixed(1)} s`
        case 'limit_reached':
            return formatLimitReached(event.meter, event.credit === true)
        case 'metered_usage':
            return formatMeteredUsage(event.metered)
    }
}
