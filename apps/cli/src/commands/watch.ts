import type { InspectorStatus } from '@hopwire/protocol'
import { openOwnLog } from '../data-dir-holder.js'
import { startAgentSocket } from '../agent-socket.js'
import { HopwireError, listenError } from '../errors.js'
import { loadOrCreateIdentity } from '../identity.js'
import { agentsOnly, createInspectorApi, withLocalLogs } from '../inspector-api.js'
import { startInspectorServer } from '../inspector-server.js'
import { createInterceptor, type Interceptor } from '../interceptor.js'
import { InFlightExchanges, followLogFile, type LogFileSpec } from '../log-follow.js'
import { REMOTE_LOG_BUDGET_BYTES, type ExchangeLog } from '../log.js'
import {
    MODE_P2P,
    MODE_P2P_RELAYED,
    MODE_P2P_TEAM,
    TEAMMATE_NETWORK_HINT,
    exchangeSink,
    type ExchangeSink,
    formatLogNotice,
    logLines,
    printable,
    relayedLine,
    shortKey,
    watchAgentLine,
    watchGuide,
} from '../output.js'
import type { BootstrapNode, RelaySetup } from '../p2p.js'
import type { RelayOption } from '../relay.js'
import { INSPECTOR_FILES } from '../serve.js'
import { Supervisor, unlessAborted } from '../supervisor.js'
import type { TeamKeySource } from '../team-keys.js'

export interface WatchCommandOptions {
    /** --force: stop the tunnel that holds the data directory and take it */
    force?: boolean
    /** Key of the teammate's traffic log as hex */
    logKey: string
    /** Where replays go: the watcher's own service. null turns Replay off */
    replayTarget: URL | null
    /** Loopback port of the inspector; 0 picks a free one */
    inspectPort: number
    /**
     * --team: registers the key of this machine with the user's organisation, so a teammate who shares with --team
     * lets it in
     */
    team?: TeamKeySource
    /**
     * --relay (turns on --team): when no direct connection to the sharer comes about, go through the relay of the edge
     * of the account, end-to-end encrypted
     */
    relay?: RelayOption
    dataDir: string
    print: (line: string) => void
    /** Shows an exchange as a row of the terminal; undefined prints the plain line */
    exchange?: ExchangeSink
    /** Bootstrap nodes of the DHT to join; undefined is the public DHT */
    bootstrap?: BootstrapNode[]
    /** Where the built inspector UI lies; defaults to the copy that ships with the CLI */
    inspectorFiles?: string
    /**
     * --agent: the agent socket for hopwire mcp, with this machine's own log and only the exchanges of the teammate's
     * log the sharer marked for agents (spec decision 140). Never on by default: the log was shared with people
     */
    agent?: boolean
    /**
     * --log (with a replay target): log files of the watcher's own service, followed like those of hopwire http so
     * the entries of a replay show next to it (phase 15). They stay on this machine
     */
    logs?: readonly LogFileSpec[]
    /** The directory paths in the lines of the start are shown relative to */
    cwd?: string
    /** Stops a start that is still under way: what was begun is closed and the start rejects */
    signal?: AbortSignal
}

export interface RunningWatch {
    kind: 'watch'
    inspectorUrl: string
    /** Path of the agent socket, null without --agent */
    agentSocket: string | null
    /** Key of the log that is watched */
    logKey: string
    /** Public key of this machine */
    peerKey: string
    /** Origin replays go to on this machine (--replay-target); null without one */
    replayTarget: string | null
    close(): Promise<void>
}

/**
 * `hopwire watch <log-key>`: replicates a teammate's traffic log live into this machine's Corestore and shows it in
 * the inspector next to the watcher's own log. Replays run through an interceptor of the watcher against
 * --replay-target and land in the watcher's own log; the teammate's log is never written to.
 */
export async function startWatch(options: WatchCommandOptions): Promise<RunningWatch> {
    const logKey = options.logKey.toLowerCase()

    /** What was started so far; closed in the order inspector, swarm and DHT, remote log, own log */
    const supervisor = new Supervisor()
    const close = supervisor.close
    /** Before every step that takes time: a start that was stopped goes no further */
    const proceed = (): void => options.signal?.throwIfAborted()
    /** The line about a tunnel --force stopped */
    const stopped: string[] = []

    try {
        proceed()
        const identity = await loadOrCreateIdentity(options.dataDir)
        const peerKey = identity.publicKey.toString('hex')

        const { log: own, release } = await openOwnLog({
            dataDir: options.dataDir,
            force: options.force ?? false,
            // after the startup lines: the mode stays the first line
            print: (line) => stopped.push(line),
            signal: options.signal,
        })
        supervisor.add('store', async () => {
            await release()
            await own.close()
        })

        if (logKey === own.key) {
            throw new HopwireError(
                'That is the key of the traffic log on this machine; hopwire watch takes the log key a teammate shared.'
            )
        }
        const remote = await own.openRemote(logKey)
        supervisor.add('store', () => remote.close())
        proceed()

        // Before the log is looked up: the sharer asks for the list when a key knocks that it does not know
        const organisation =
            options.team === undefined
                ? null
                : printable((await options.team.teamKeys(peerKey, options.signal)).organisation.name)
        proceed()

        let relay: RelaySetup | undefined
        if (options.relay !== undefined) {
            // Loaded only here: without --relay nothing opens a relay socket
            const { relaySetup } = await import('../relay.js')
            relay = relaySetup(options.relay, peerKey)
        }
        const { JoinError, joinLog } = await import('../p2p.js')
        const joined = await joinLog({
            identity,
            log: remote,
            bootstrap: options.bootstrap,
            signal: options.signal,
            relay,
            onRelayLost: (problem, limit) =>
                options.print(limit ? `Limit        ${problem}` : `Relay        ${problem}; trying again`),
        }).catch((error: unknown) => {
            throw error instanceof JoinError
                ? joinError(error.code, logKey, peerKey, options.team !== undefined, error.relayProblem)
                : error
        })
        supervisor.add('p2p', () => joined.close())
        // Up to 10 s for the sharer to say how long its log is; a start that is stopped does not wait for it
        await unlessAborted(remote.follow(), options.signal)
        if (remote.length === 0 && !joined.connected()) {
            // A sharer with --team takes the connection and closes it when the key is not one of its team: said
            // here, instead of an inspector that stays empty
            throw joinError('no_connection', logKey, peerKey, options.team !== undefined)
        }

        // The watcher's own log files: never shared, so into the local-only core
        const logs = options.replayTarget === null ? [] : (options.logs ?? [])
        let localLogs: ExchangeLog | null = null
        const inFlight = logs.length > 0 ? new InFlightExchanges() : undefined
        const followed: Array<{ serviceName: string; name: string; path: string; waiting: boolean }> = []
        if (inFlight !== undefined && options.replayTarget !== null) {
            const local = await own.openLocalLogs()
            localLogs = local
            supervisor.add('store', () => local.close())
            const serviceName = options.replayTarget.host
            for (const file of logs) {
                proceed()
                const follower = await followLogFile({
                    ...file,
                    serviceName,
                    inFlight,
                    append: (block) => local.append(block),
                    onNotice: (line) => options.print(formatLogNotice(serviceName, line)),
                })
                supervisor.add('servers', () => follower.stop())
                followed.push({ serviceName, name: file.name, path: file.path, waiting: follower.waiting })
            }
        }
        const ownSource = withLocalLogs(own, localLogs)

        // Replays keep the service name of the exchange they repeat
        const interceptors = new Map<string, Interceptor>()
        const replayThrough = (serviceName: string): Interceptor | null => {
            if (options.replayTarget === null) {
                return null
            }
            let interceptor = interceptors.get(serviceName)
            if (interceptor === undefined) {
                interceptor = createInterceptor({
                    target: options.replayTarget,
                    serviceName,
                    log: own,
                    inFlight,
                    onExchange: (exchange) => exchangeSink(options.print, options.exchange)(exchange),
                    onLogError: () => options.print('Could not write to the traffic log; the replay was still sent'),
                })
                interceptors.set(serviceName, interceptor)
            }
            return interceptor
        }

        const status: InspectorStatus = {
            mode: 'private',
            services: [],
            replayTarget: options.replayTarget?.origin ?? null,
            logKey,
            peerKey,
            publicUrls: [],
            watching: true,
        }
        const inspector = await startInspectorServer({
            port: options.inspectPort,
            staticDir: options.inspectorFiles ?? INSPECTOR_FILES,
            sources: [
                { origin: 'remote', log: remote },
                { origin: 'own', log: ownSource },
            ],
            status: () => status,
            replayThrough: (exchange) => replayThrough(exchange.serviceName),
        }).catch((error: unknown) => {
            throw listenError(error, options.inspectPort, 'inspector', '--inspect <port>')
        })
        supervisor.add('servers', () => inspector.close())

        let agentSocket: string | null = null
        if (options.agent === true) {
            proceed()
            // Its own API: the browser inspector above shows the whole log, the agent only what the sharer allowed
            const api = createInspectorApi({
                sources: [
                    { origin: 'remote', log: agentsOnly(remote) },
                    { origin: 'own', log: ownSource },
                ],
                status: () => status,
                replayThrough: (exchange) => replayThrough(exchange.serviceName),
            })
            supervisor.add('servers', async () => api.close())
            const socket = await startAgentSocket(api, options.dataDir)
            supervisor.add('servers', () => socket.close())
            agentSocket = socket.path
        }
        // Stopped at the last step: nothing is reported as running
        proceed()

        const stopPrinting = remote.subscribe((_index, exchange) =>
            exchangeSink(options.print, options.exchange)(exchange)
        )
        supervisor.add('servers', async () => stopPrinting())
        void remote.exhausted.then(() =>
            options.print(
                `Watching     stopped: this run has downloaded ${REMOTE_LOG_BUDGET_BYTES / (1024 * 1024)} MB of the log; new exchanges are no longer fetched until hopwire watch is started again`
            )
        )

        options.print(joined.relayed ? MODE_P2P_RELAYED : organisation === null ? MODE_P2P : MODE_P2P_TEAM)
        options.print(`Watching     ${logKey} (${remote.length} exchanges)`)
        options.print(`Peer key     ${peerKey}`)
        if (organisation !== null) {
            options.print(`Team         ${organisation}: this machine's key is registered there`)
        }
        if (joined.relayed && options.relay !== undefined) {
            options.print(relayedLine(options.relay.edgeUrl))
        }
        options.print(
            options.replayTarget === null
                ? 'Replay       off; start hopwire watch with --replay-target <url> to replay to a local service'
                : `Replay to    ${options.replayTarget.origin}`
        )
        for (const line of logLines(followed, false, options.cwd ?? process.cwd())) {
            options.print(line)
        }
        options.print(`Inspector    ${inspector.url}`)
        if (agentSocket !== null) {
            options.print(watchAgentLine(agentSocket, options.replayTarget?.origin ?? null))
        }
        for (const line of watchGuide(options.replayTarget?.origin ?? null)) {
            options.print(line)
        }
        for (const line of stopped) {
            options.print(line)
        }

        return {
            kind: 'watch',
            inspectorUrl: inspector.url,
            agentSocket,
            logKey,
            peerKey,
            replayTarget: options.replayTarget?.origin ?? null,
            close,
        }
    } catch (error) {
        await close().catch(() => {})
        throw error
    }
}

/** One sentence for a log that could not be joined: what happened and what to do. */
function joinError(
    code: 'not_found' | 'no_connection',
    logKey: string,
    ownKey: string,
    team: boolean,
    relayProblem: string | null = null
): HopwireError {
    if (relayProblem !== null) {
        return new HopwireError(
            code === 'not_found'
                ? `Nobody shares the log ${shortKey(logKey)} on the DHT, and the relay did not connect either: ${relayProblem}.`
                : `The sharer of the log ${shortKey(logKey)} was found but no direct connection came about, and the relay did not connect either: ${relayProblem}.`
        )
    }
    if (code === 'not_found') {
        return new HopwireError(
            `Nobody is sharing the log ${shortKey(logKey)} right now; check the key, your network connection and that your teammate's tunnel is running and shared (--share, or p2p.share in hopwire.yaml). ${TEAMMATE_NETWORK_HINT}`
        )
    }
    return new HopwireError(
        team
            ? `The sharer of the log ${shortKey(logKey)} was found but no connection came about: either no direct connection was possible (on the Team plan --relay goes through the relay of the edge then, when the sharer uses it too), or it shares with another team than the one this machine is logged in to, or it runs with --allow, which then has to list this machine's key ${ownKey}.`
            : `The sharer of the log ${shortKey(logKey)} was found but no connection came about: either no direct connection was possible (on the Team plan --team --relay goes through the relay of the edge then), or it runs with --allow, which then has to list this machine's key ${ownKey}, or it shares with --team: then run this command with --team.`
    )
}
