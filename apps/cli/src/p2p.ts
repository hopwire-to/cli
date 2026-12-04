import { timingSafeEqual } from 'node:crypto'
import type http from 'node:http'
import type { Duplex } from 'node:stream'
import HyperDHT, { type BootstrapNode, type NoiseStream } from 'hyperdht'
import Hyperswarm from 'hyperswarm'
import {
    P2P_PREFACE_MAX_BYTES,
    decodeP2pPreface,
    decodeP2pPrefaceReply,
    encodeP2pPreface,
    encodeP2pPrefaceReply,
    formatConnectKey,
    type P2pErrorCode,
    type P2pPreface,
} from '@hopwire/protocol'
import { RECONNECT_BACKOFF_MS } from '@hopwire/protocol'
import { HopwireError } from './errors.js'
import { deriveKeyPair, type KeyPair } from './identity.js'
import type { Interceptor } from './interceptor.js'
import type { ExchangeLog } from './log.js'
import { LineError, readLine, toNodeDuplex } from './p2p-stream.js'
import { createProxyServer } from './proxy-server.js'
import type { RelayAccess, RelayListenerEvent, RelayTokens } from './relay.js'
import { unlessAborted } from './supervisor.js'

export type { BootstrapNode }

/**
 * Private mode on the wire. This is the only module that creates a HyperDHT
 * node or a Hyperswarm; the commands load it only for --share, `hopwire
 * connect` and `hopwire watch`, so a plain `hopwire http` never opens a network
 * connection beyond loopback.
 */

/** How long a teammate's stream may take to send its preface before the sharer drops it. */
const PREFACE_TIMEOUT_MS = 10_000
/** How long `hopwire connect` waits for a stream to the peer to open and be accepted. */
const CONNECT_TIMEOUT_MS = 30_000
/** How long a stream that was answered with an error may stay open. */
const REFUSED_LINGER_MS = 5_000
/** How long `hopwire watch` waits for the lookup of the log and the first connection. */
const JOIN_TIMEOUT_MS = 30_000
/**
 * Limits of an accepted stream once it is an HTTP connection. The in-process servers never listen, and Node only
 * watches the connections of a listening server, so the two limits Node applies there by default are kept here.
 */
const REQUEST_HEAD_TIMEOUT_MS = 60_000
const REQUEST_TIMEOUT_MS = 300_000
/**
 * Streams of teammates the sharer holds at once: in total, and from one public key. Each holds buffers and, while a
 * request is in flight, a connection to the local service; beyond these a stream is answered `busy` and ended. A
 * browser behind `hopwire connect` opens about six connections to one host, each one stream.
 */
const MAX_STREAMS = 64
const MAX_STREAMS_PER_PEER = 16

/**
 * --relay (spec phase 12, Team plan): what the relay of the edge is reached with. The relay module is loaded only
 * when this is given.
 */
export interface RelaySetup {
    access: RelayAccess
    /** The relay tokens of this run, shared by all its sockets */
    tokens: RelayTokens
}

/** Keeps a relayed replication from being taken for idle by the edge while the log has nothing new. */
const RELAY_KEEPALIVE_MS = 30_000

export interface P2pNetwork {
    /** Bootstrap nodes of the DHT to join; undefined is the public DHT. */
    bootstrap?: BootstrapNode[]
    /**
     * Stops a start that still waits for the DHT (the process was told to stop): node and swarm are destroyed and
     * the start rejects with the reason of the signal.
     */
    signal?: AbortSignal
}

/**
 * Who is let in when the list can change while the tunnel runs (--team: the machines of the members of an
 * organisation, as its control plane names them).
 */
export interface Admission {
    /** Whether the public key (hex, lower case) is on the list as it is now */
    has(key: string): boolean
    /** The same, but a key that is not on the list may make the list be fetched anew before the answer */
    admits(key: string): Promise<boolean>
    /** Calls the listener whenever the list changed: the connections of keys that left it are then closed */
    onChange(listener: () => void): void
}

export interface SharingOptions extends P2pNetwork {
    identity: KeyPair
    /** The traffic log teammates may replicate */
    log: ExchangeLog
    /** Every service a teammate can reach with `hopwire connect`, by name */
    services: ReadonlyMap<string, Interceptor>
    /** Public keys (hex) that may connect and watch; null allows every key */
    allow: readonly string[] | null
    /**
     * The secret of the connect key (hex, spec decision 158). Without --allow and --team a `hopwire connect` stream
     * is let in only with this secret in its preface; with them the list names the peers and the secret is not needed
     */
    secret: string
    /** A list that changes while the tunnel runs; a key then has to be on it, and on `allow` when there is one */
    admission?: Admission
    /** Limits of a teammate's stream; the defaults unless a test shortens them */
    timeouts?: Partial<StreamTimeouts>
    /** How many streams are held at once; the defaults unless a test lowers them */
    limits?: Partial<StreamLimits>
    /** --relay: teammates without a direct connection reach this machine through the relay of the edge */
    relay?: RelaySetup
    /** What happens to the relay: its listen socket, the first relayed connection, a relay that is off for good */
    onRelayEvent?: (event: RelayListenerEvent | { type: 'off'; problem: string }) => void
    /** A teammate starts or stops watching the log, or reaching a service; keys (hex) of let-in machines only */
    onPeerEvent?: (event: PeerEvent) => void
}

/** A teammate coming or going, by the public key (hex) of their machine. */
export interface PeerEvent {
    type: 'watching' | 'stopped_watching' | 'connected' | 'disconnected'
    key: string
}

/**
 * A teammate's `hopwire connect` opens and closes streams as its HTTP connections come and go; it counts as gone only
 * when it held none for this long.
 */
const PEER_GONE_MS = 15_000

export interface StreamLimits {
    /** Streams of all teammates together */
    total: number
    /** Streams from one public key */
    perPeer: number
}

export interface StreamTimeouts {
    /** A stream without a request in flight is closed when no complete request head arrived within this time */
    requestHeadMs: number
    /** A request whose body is not complete after this time ends its stream */
    requestMs: number
}

export interface Sharing {
    /** The identity's public key as hex */
    peerKey: string
    /** `<public-key>.<secret>`: what a teammate passes to `hopwire connect` */
    connectKey: string
    /** With --relay: why its first listen socket could not be opened, null when it is open (or without --relay) */
    relayProblem: string | null
    /**
     * Whether any DHT node answered while the keys were announced. False on a network that drops the DHT's UDP:
     * the announcement then reached nobody and teammates cannot find this machine except through the relay
     */
    dhtReached: boolean
    close(): Promise<void>
}

/**
 * `--share`: answers `hopwire connect` on the identity key (p2pConnect) and
 * announces the traffic log for `hopwire watch` (logReplication). With an
 * allowlist both refuse every other key, in the firewall of the DHT server
 * and of the swarm, and once more on the accepted connection.
 *
 * With an admission (--team) the list can change. The firewall of the DHT server waits for it, so a teammate whose
 * key was registered a moment ago is let in on the first try. The swarm cannot wait and bans whom its firewall
 * refused, so the watchers are asked about on the accepted connection instead, before anything is replicated. When
 * the list changes, every connection of a key that left it is closed.
 */
export async function startSharing(options: SharingOptions): Promise<Sharing> {
    const { identity, log } = options
    const secret = Buffer.from(options.secret, 'hex')
    const allowed = options.allow === null ? null : new Set(options.allow.map((key) => key.toLowerCase()))
    const refuses = (remotePublicKey: Buffer): boolean =>
        allowed !== null && !allowed.has(remotePublicKey.toString('hex'))
    const admission = options.admission ?? null
    /** Everything open per public key, to close it when the key leaves the list */
    const openPerPeer = new Map<string, Set<{ destroy(): void }>>()
    const track = (
        peer: string,
        connection: { destroy(): void; once(event: 'close', listener: () => void): unknown }
    ) => {
        const open = openPerPeer.get(peer) ?? new Set()
        openPerPeer.set(peer, open)
        open.add(connection)
        connection.once('close', () => {
            open.delete(connection)
            if (open.size === 0 && openPerPeer.get(peer) === open) {
                openPerPeer.delete(peer)
            }
        })
    }
    admission?.onChange(() => {
        for (const [peer, open] of openPerPeer) {
            if (!admission.has(peer)) {
                for (const connection of [...open]) {
                    connection.destroy()
                }
            }
        }
    })

    // One in-process HTTP server per service. They never listen: the streams of teammates are their connections
    const servers = new Map<string, http.Server>()
    const timeouts: StreamTimeouts = {
        requestHeadMs: REQUEST_HEAD_TIMEOUT_MS,
        requestMs: REQUEST_TIMEOUT_MS,
        ...options.timeouts,
    }
    /** What tells the watchdog of a stream that a request started on it */
    const watchdogs = new WeakMap<object, ConnectionWatchdog>()
    for (const [name, interceptor] of options.services) {
        const server = createProxyServer(interceptor, 'p2p_peer')
        server.on('request', (req, res) => watchdogs.get(req.socket)?.request(req, res))
        // A WebSocket: the stream is no HTTP connection any more, and it may stay silent for as long as it likes
        server.on('upgrade', (req) => watchdogs.get(req.socket)?.upgraded())
        servers.set(name, server)
    }
    const sockets = new Set<Duplex>()
    const limits: StreamLimits = { total: MAX_STREAMS, perPeer: MAX_STREAMS_PER_PEER, ...options.limits }
    /** Streams held, from their arrival to their close, refused ones not counted: in total and per public key */
    let held = 0
    const heldPerPeer = new Map<string, number>()

    const onPeerEvent = options.onPeerEvent ?? (() => {})
    /** Streams of `hopwire connect` per key, and the timers that say a key is gone */
    const connected = new Map<string, number>()
    const goneTimers = new Map<string, NodeJS.Timeout>()
    const connectedStream = (peer: string, socket: Duplex): void => {
        const timer = goneTimers.get(peer)
        if (timer !== undefined) {
            clearTimeout(timer)
            goneTimers.delete(peer)
        }
        const before = connected.get(peer) ?? 0
        connected.set(peer, before + 1)
        if (before === 0 && timer === undefined) {
            onPeerEvent({ type: 'connected', key: peer })
        }
        socket.once('close', () => {
            const left = (connected.get(peer) ?? 1) - 1
            connected.set(peer, left)
            if (left === 0) {
                const gone = setTimeout(() => {
                    goneTimers.delete(peer)
                    if ((connected.get(peer) ?? 0) === 0) {
                        connected.delete(peer)
                        onPeerEvent({ type: 'disconnected', key: peer })
                    }
                }, PEER_GONE_MS)
                gone.unref()
                goneTimers.set(peer, gone)
            }
        })
    }
    /** Replications per watching key */
    const watching = new Map<string, number>()
    const watchedBy = (peer: string, connection: NoiseStream): void => {
        const before = watching.get(peer) ?? 0
        watching.set(peer, before + 1)
        if (before === 0) {
            onPeerEvent({ type: 'watching', key: peer })
        }
        connection.once('close', () => {
            const left = (watching.get(peer) ?? 1) - 1
            if (left === 0) {
                watching.delete(peer)
                onPeerEvent({ type: 'stopped_watching', key: peer })
            } else {
                watching.set(peer, left)
            }
        })
    }

    const accept = async (stream: NoiseStream): Promise<void> => {
        const socket = toNodeDuplex(stream)
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))

        const peer = stream.remotePublicKey.toString('hex')
        if (refuses(stream.remotePublicKey) || (admission !== null && !admission.has(peer))) {
            socket.destroy()
            return
        }
        track(peer, socket)

        const refuse = (error: P2pErrorCode): void => {
            if (socket.destroyed) {
                return
            }
            socket.end(encodeP2pPrefaceReply({ error }))
            // Whatever the peer still sends is thrown away as it arrives: a refused stream lingers so the answer
            // gets through, and must not hold a window of data meanwhile. Refused as busy it is counted nowhere
            socket.on('data', () => {})
            const linger = setTimeout(() => socket.destroy(), REFUSED_LINGER_MS)
            socket.once('close', () => clearTimeout(linger))
        }

        const fromPeer = heldPerPeer.get(peer) ?? 0
        if (held >= limits.total || fromPeer >= limits.perPeer) {
            // Answered without reading the preface: the peer learns why, and what it sends on is discarded
            refuse('busy')
            return
        }
        held += 1
        heldPerPeer.set(peer, fromPeer + 1)
        socket.once('close', () => {
            held -= 1
            const left = (heldPerPeer.get(peer) ?? 1) - 1
            if (left === 0) {
                heldPerPeer.delete(peer)
            } else {
                heldPerPeer.set(peer, left)
            }
        })

        let line: string
        try {
            line = await readLine(socket, P2P_PREFACE_MAX_BYTES, PREFACE_TIMEOUT_MS)
        } catch {
            refuse('bad_preface')
            return
        }

        let preface: P2pPreface
        try {
            preface = decodeP2pPreface(line)
        } catch {
            refuse('bad_preface')
            return
        }
        // An allowlist or the team already names who gets in; otherwise the secret of the connect key is the gate
        if (allowed === null && admission === null && !sameSecret(preface.secret, secret)) {
            refuse('wrong_secret')
            return
        }
        const requested = preface.service

        const chosen = selectService([...servers.keys()], requested)
        if ('error' in chosen) {
            refuse(chosen.error)
            return
        }

        socket.write(encodeP2pPrefaceReply({ ok: true }))
        connectedStream(peer, socket)
        // From here on the stream is an HTTP/1.1 connection of the in-process server
        watchdogs.set(socket, watchHttpConnection(socket, timeouts))
        servers.get(chosen.name)?.emit('connection', socket)
    }

    const dht = new HyperDHT({ bootstrap: options.bootstrap })
    const server = dht.createServer(
        {
            firewall:
                admission === null
                    ? refuses
                    : async (remotePublicKey) =>
                          refuses(remotePublicKey) || !(await admission.admits(remotePublicKey.toString('hex'))),
        },
        (stream) => {
            void accept(stream)
        }
    )
    /** A watcher's connection, direct or relayed: replicated once its key is let in */
    const replicateTo = (connection: NoiseStream): void => {
        connection.on('error', () => {})
        if (refuses(connection.remotePublicKey)) {
            connection.destroy()
            return
        }
        const peer = connection.remotePublicKey.toString('hex')
        if (admission === null) {
            watchedBy(peer, connection)
            log.replicate(connection)
            return
        }
        void admission.admits(peer).then((admitted) => {
            if (connection.destroyed) {
                return
            }
            if (!admitted) {
                connection.destroy()
                return
            }
            track(peer, connection)
            watchedBy(peer, connection)
            log.replicate(connection)
        })
    }
    // The identity key answers `hopwire connect`, and one DHT node cannot listen twice on the same key
    const replicationKeyPair = deriveKeyPair(identity, 'replication')
    const swarm = new Hyperswarm({ keyPair: replicationKeyPair, dht, firewall: refuses })
    swarm.on('connection', replicateTo)

    let relay: { close(): Promise<void> } | null = null
    let relayProblem: string | null = null
    const close = async (): Promise<void> => {
        await relay?.close()
        for (const socket of sockets) {
            socket.destroy()
        }
        await server.close()
        // Destroys the DHT node as well
        await swarm.destroy()
    }

    try {
        await unlessAborted(server.listen(identity), options.signal)
        await unlessAborted(swarm.join(log.discoveryKey, { server: true, client: false }).flushed(), options.signal)
        if (options.relay !== undefined) {
            // Loaded only here: without --relay nothing opens a relay socket
            const { startRelayListener } = await import('./relay.js')
            const listener = await startRelayListener({
                ...options.relay,
                topics: new Map([
                    [
                        identity.publicKey.toString('hex'),
                        {
                            keyPair: identity,
                            // Who gets in is decided here, on the key of the Noise handshake, as on the DHT path
                            onStream: (stream: NoiseStream) => {
                                stream.on('error', () => {})
                                const peer = stream.remotePublicKey.toString('hex')
                                void (async () => {
                                    if (
                                        refuses(stream.remotePublicKey) ||
                                        (admission !== null && !(await admission.admits(peer)))
                                    ) {
                                        stream.destroy()
                                        return
                                    }
                                    await accept(stream)
                                })()
                            },
                        },
                    ],
                    [
                        log.discoveryKey.toString('hex'),
                        {
                            keyPair: replicationKeyPair,
                            onStream: (stream: NoiseStream) => {
                                keepAlive(stream)
                                replicateTo(stream)
                            },
                        },
                    ],
                ]),
                onEvent: options.onRelayEvent,
                signal: options.signal,
            })
            relay = listener
            relayProblem = listener.problem
            void listener.ended.then((error) => options.onRelayEvent?.({ type: 'off', problem: error.message }))
        }
    } catch (error) {
        await close().catch(() => {})
        throw error
    }

    const peerKey = identity.publicKey.toString('hex')
    return {
        peerKey,
        connectKey: formatConnectKey(peerKey, options.secret),
        relayProblem,
        dhtReached: dhtAnswered(dht),
        close,
    }
}

/**
 * Whether any DHT node ever answered this node. HyperDHT considers itself bootstrapped and its server listening even
 * when no node answered (a network that drops UDP), so this is the one sign that the DHT was reached.
 */
export function dhtAnswered(dht: HyperDHT): boolean {
    return dht.stats.requests.responses > 0
}

/** What the watchdog of a stream is told about it. */
interface ConnectionWatchdog {
    /** A request arrived on the stream */
    request(req: http.IncomingMessage, res: http.ServerResponse): void
    /** The stream was handed over as an upgrade: it is watched no longer */
    upgraded(): void
}

/**
 * Keeps a teammate's stream from staying open without doing anything: it is destroyed when it has no request in
 * flight and no complete request head arrives in time (a peer that sends nothing, half a head, or keeps an idle
 * connection), and when a request body does not complete in time. A request that waits for its answer is never cut
 * off, and neither is a stream that became a WebSocket. Returns what has to be told about the stream.
 */
function watchHttpConnection(socket: Duplex, timeouts: StreamTimeouts): ConnectionWatchdog {
    let inFlight = 0
    let upgraded = false
    let awaitingHead: NodeJS.Timeout | undefined
    const awaitHead = (): void => {
        awaitingHead = setTimeout(() => socket.destroy(), timeouts.requestHeadMs)
    }
    awaitHead()
    socket.once('close', () => clearTimeout(awaitingHead))

    return {
        request(req, res) {
            inFlight += 1
            clearTimeout(awaitingHead)
            const awaitingBody = setTimeout(() => {
                if (!req.complete) {
                    socket.destroy()
                }
            }, timeouts.requestMs)
            res.once('close', () => {
                clearTimeout(awaitingBody)
                inFlight -= 1
                if (inFlight === 0 && !socket.destroyed && !upgraded) {
                    awaitHead()
                }
            })
        },
        upgraded() {
            upgraded = true
            clearTimeout(awaitingHead)
        },
    }
}

/** Which service a preface selects: null stands for the only one. */
/** Whether the secret of a preface is the sharer's, compared in constant time; a missing one never is. */
function sameSecret(offered: string | undefined, secret: Buffer): boolean {
    if (offered === undefined) {
        return false
    }
    const given = Buffer.from(offered, 'hex')
    return given.length === secret.length && timingSafeEqual(given, secret)
}

export function selectService(
    names: readonly string[],
    requested: string | null
): { name: string } | { error: P2pErrorCode } {
    if (requested === null) {
        const [only, ...others] = names
        return only !== undefined && others.length === 0 ? { name: only } : { error: 'service_required' }
    }
    return names.includes(requested) ? { name: requested } : { error: 'unknown_service' }
}

/**
 * A stream to the peer could not be opened or was not accepted. `code` is a HyperDHT error code, a preface error
 * code, `timeout`, or `relay` when neither the direct path nor the relay worked (`problem` then says why the relay
 * did not).
 */
export class PeerConnectError extends Error {
    constructor(
        readonly code: string,
        readonly problem: string | null = null,
        /** The relay refused because of a limit of the organisation (relayed bytes of the day, open pipes) */
        readonly limit = false
    ) {
        super(`No stream to the peer (${code})`)
    }
}

/** Answers of the sharer itself: the stream reached it, so another path would get the same answer. */
const SHARER_ANSWERS: readonly string[] = ['unknown_service', 'service_required', 'bad_preface', 'busy', 'wrong_secret']

export interface PeerConnectorOptions extends P2pNetwork {
    identity: KeyPair
    /** Public key of the sharer as hex */
    peerKey: string
    /** The secret part of the connect key, hex; null for a bare public key (only a sharer with --allow or --team takes it) */
    secret?: string | null
    /** null selects the sharer's only service */
    service: string | null
    /** --relay: when no direct stream comes about, the relay of the edge is tried */
    relay?: RelaySetup
}

export interface PeerConnector {
    /** Opens one stream to the peer, sends the preface and resolves once the peer accepted it. Rejects with PeerConnectError. */
    open(): Promise<Duplex>
    /** Whether streams go through the relay: once a direct one failed and a relayed one worked */
    relayed(): boolean
    close(): Promise<void>
}

/** How long `probeNetwork` waits for the DHT. */
const PROBE_TIMEOUT_MS = 15_000

/** How long `probeNetwork` waits for the connection to this machine itself; a failed hole punch takes about 11 seconds. */
const SAME_NETWORK_TIMEOUT_MS = 20_000

/** What the DHT says about the NAT of this network (see `probeNetwork`). */
export type NatKind = 'open' | 'consistent' | 'randomized' | 'unreachable'

/**
 * Whether two machines on this network reach each other through its outside address: `works`, `fails` (the hole punch
 * to this machine itself failed: the network does not send traffic for its own outside address back inside), or
 * `unknown` (the test did not get as far as a hole punch, for example because the DHT could not be reached).
 */
export type SameNetwork = 'works' | 'fails' | 'unknown'

export interface NetworkProbe {
    nat: NatKind
    sameNetwork: SameNetwork
}

/**
 * What the DHT says about the network of this machine, for `hopwire doctor --network`.
 *
 * `nat`: `open` (reachable from outside as it is), `consistent` (one outside port, so hole punching has something to
 * aim at), `randomized` (a new outside port for every destination, a symmetric NAT) or `unreachable` (no answer from
 * the DHT in time).
 *
 * `sameNetwork`: a second node on this machine connects to the first one with the LAN shortcut off, so the
 * connection has to go out through the outside address of this network and come back in, as it does between two
 * machines on one network that cannot reach each other locally (guest and office Wi-Fi often keep devices apart).
 * The first node announces a throwaway key for that; both nodes are destroyed before this resolves.
 */
export async function probeNetwork(options: P2pNetwork): Promise<NetworkProbe> {
    options.signal?.throwIfAborted()
    const dht = new HyperDHT({ bootstrap: options.bootstrap })
    let client: HyperDHT | undefined
    let stop: (() => void) | undefined
    const aborted = new Promise<never>((_, reject) => {
        stop = () => reject(options.signal?.reason as Error)
        options.signal?.addEventListener('abort', stop, { once: true })
    })
    try {
        // Bootstrapped is not reached: HyperDHT also counts itself bootstrapped when no node ever answered (UDP dropped)
        if (!(await Promise.race([within(dht.fullyBootstrapped(), PROBE_TIMEOUT_MS), aborted])) || !dhtAnswered(dht)) {
            return { nat: 'unreachable', sameNetwork: 'unknown' }
        }
        const nat: NatKind = !dht.firewalled ? 'open' : dht.randomized ? 'randomized' : 'consistent'
        client = new HyperDHT({ bootstrap: options.bootstrap })
        const sameNetwork = await Promise.race([connectToSelf(dht, client), aborted])
        return { nat, sameNetwork }
    } finally {
        if (stop !== undefined) {
            options.signal?.removeEventListener('abort', stop)
        }
        await Promise.all([
            dht.destroy({ force: true }).catch(() => {}),
            client?.destroy({ force: true }).catch(() => {}),
        ])
    }
}

/** Resolves true once `work` resolves, false when `ms` passed first or it rejected. */
async function within(work: Promise<unknown>, ms: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined
    try {
        return await Promise.race([
            work.then(
                () => true,
                () => false
            ),
            new Promise<false>((resolve) => {
                timer = setTimeout(() => resolve(false), ms)
            }),
        ])
    } finally {
        clearTimeout(timer)
    }
}

/** HyperDHT errors that mean the hole punch itself did not come about, as opposed to a lookup that found nobody. */
const HOLEPUNCH_FAILURES = new Set([
    'HOLEPUNCH_ABORTED',
    'HOLEPUNCH_PROBE_TIMEOUT',
    'HOLEPUNCH_DOUBLE_RANDOMIZED_NATS',
    'CANNOT_HOLEPUNCH',
    'REMOTE_NOT_HOLEPUNCHING',
    'REMOTE_NOT_HOLEPUNCHABLE',
    'HANDSHAKE_UNFINISHED',
    'PEER_CONNECTION_FAILED',
])

/** `server` listens on a throwaway key, `client` connects to it without the LAN shortcut. */
async function connectToSelf(server: HyperDHT, client: HyperDHT): Promise<SameNetwork> {
    const listener = server.createServer({}, (stream) => {
        stream.on('error', () => {})
        stream.end()
    })
    const keyPair = HyperDHT.keyPair()
    let timer: NodeJS.Timeout | undefined
    let stream: NoiseStream | undefined
    try {
        const ready = await within(
            Promise.all([listener.listen(keyPair), client.fullyBootstrapped()]),
            PROBE_TIMEOUT_MS
        )
        if (!ready) {
            return 'unknown'
        }
        const connecting = client.connect(keyPair.publicKey, { localConnection: false })
        stream = connecting
        return await new Promise<SameNetwork>((resolve) => {
            connecting.once('open', () => resolve('works'))
            connecting.once('error', (error: unknown) => resolve(sameNetworkFailure(error)))
            // A hole punch that neither opens nor fails in time did not come about
            timer = setTimeout(() => resolve('fails'), SAME_NETWORK_TIMEOUT_MS)
        })
    } finally {
        clearTimeout(timer)
        stream?.on('error', () => {})
        stream?.destroy()
        await listener.close().catch(() => {})
    }
}

/** What a failed connection to this machine itself says about the network. */
export function sameNetworkFailure(error: unknown): SameNetwork {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
    return typeof code === 'string' && HOLEPUNCH_FAILURES.has(code) ? 'fails' : 'unknown'
}

/**
 * The connecting side of p2pConnect: every call of `open` is one stream to the peer key, end-to-end encrypted. Direct
 * over HyperDHT first; with --relay, once that fails, through the relay of the edge, and from then on through the
 * relay (each new direct attempt would cost seconds), back to direct only when the relay fails.
 */
export function createPeerConnector(options: PeerConnectorOptions): PeerConnector {
    const dht = new HyperDHT({ bootstrap: options.bootstrap })
    const peerKey = Buffer.from(options.peerKey, 'hex')
    const preface = encodeP2pPreface(options.service, options.secret ?? null)
    const sockets = new Set<Duplex>()
    let throughRelay = false

    /** Sends the preface on a stream and waits for the sharer's answer. */
    const offer = async (stream: NoiseStream): Promise<Duplex> => {
        const socket = toNodeDuplex(stream)
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
        try {
            socket.write(preface)
            const reply = decodeP2pPrefaceReply(await readLine(socket, P2P_PREFACE_MAX_BYTES, CONNECT_TIMEOUT_MS))
            if ('error' in reply) {
                throw new PeerConnectError(reply.error)
            }
            return socket
        } catch (error) {
            socket.destroy()
            throw error instanceof PeerConnectError ? error : new PeerConnectError(failureCode(error))
        }
    }

    const direct = (): Promise<Duplex> => offer(dht.connect(peerKey, { keyPair: options.identity }))

    const relayed = async (relay: RelaySetup): Promise<Duplex> => {
        const { dialRelay, isRelayLimit, relayProblem } = await import('./relay.js')
        let stream: NoiseStream
        try {
            stream = await dialRelay({
                ...relay,
                target: options.peerKey,
                keyPair: options.identity,
                // Anyone of the organisation could listen on the key; only the machine with it is taken
                remotePublicKey: peerKey,
            })
        } catch (error) {
            throw new PeerConnectError('relay', relayProblem(error), isRelayLimit(error))
        }
        return offer(stream)
    }

    return {
        async open(): Promise<Duplex> {
            const relay = options.relay
            if (relay !== undefined && throughRelay) {
                try {
                    return await relayed(relay)
                } catch (error) {
                    if (error instanceof PeerConnectError && SHARER_ANSWERS.includes(error.code)) {
                        throw error
                    }
                    // The relay failed: the direct path may work again. When it does not, the relay's reason is the one
                    // that tells the user something (a limit, a teammate who stopped sharing)
                    throughRelay = false
                    try {
                        return await direct()
                    } catch {
                        throw error
                    }
                }
            }
            try {
                return await direct()
            } catch (error) {
                if (
                    relay === undefined ||
                    !(error instanceof PeerConnectError) ||
                    SHARER_ANSWERS.includes(error.code)
                ) {
                    throw error
                }
                const socket = await relayed(relay)
                throughRelay = true
                return socket
            }
        },
        relayed: () => throughRelay,
        async close(): Promise<void> {
            for (const socket of sockets) {
                socket.destroy()
            }
            await dht.destroy()
        },
    }
}

function failureCode(error: unknown): string {
    if (error instanceof LineError) {
        return error.code === 'timeout' ? 'timeout' : 'bad_reply'
    }
    if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
        return error.code
    }
    // An answer that is not a preface reply
    return 'bad_reply'
}

/**
 * Nobody announces the log (`not_found`), or its sharer was found but no connection came about (`no_connection`).
 * With --relay, `relayProblem` says why the relay did not help either.
 */
export class JoinError extends Error {
    constructor(
        readonly code: 'not_found' | 'no_connection',
        readonly relayProblem: string | null = null,
        readonly relayLimit = false
    ) {
        super(`The log could not be joined (${code})`)
    }
}

export interface JoinOptions extends P2pNetwork {
    identity: KeyPair
    /** The teammate's log, opened by key; only this one core is replicated */
    log: ExchangeLog
    /** --relay: when no direct connection comes about, the relay of the edge is tried */
    relay?: RelaySetup
    /**
     * The relayed connection was lost and could not be opened again (`limit`: because of a limit of the organisation);
     * tried on with the backoff of the edge bridge
     */
    onRelayLost?: (problem: string, limit: boolean) => void
}

export interface JoinedLog {
    /** Whether a connection to a sharer is open right now */
    connected(): boolean
    /** Whether the log came through the relay when it was joined */
    relayed: boolean
    close(): Promise<void>
}

/**
 * The watching side of logReplication: looks the log up by its discovery key,
 * connects to whoever announces it and replicates it over every connection.
 * Resolves once a first connection is open; rejects with JoinError when there
 * is none after the lookup. Later the swarm reconnects by itself.
 *
 * With --relay a lookup without a connection is followed by a dial of the discovery key through the relay. The
 * relayed connection is kept: when it is lost and no direct one is open, it is dialled again with a backoff, while
 * the swarm goes on looking for a direct one.
 */
export async function joinLog(options: JoinOptions): Promise<JoinedLog> {
    const swarm = new Hyperswarm({ keyPair: options.identity, bootstrap: options.bootstrap })
    swarm.on('connection', (connection) => {
        connection.on('error', () => {})
        options.log.replicate(connection)
    })
    swarm.join(options.log.discoveryKey, { server: false, client: true })

    let timer: NodeJS.Timeout | undefined
    try {
        await unlessAborted(
            Promise.race([
                swarm.flush(),
                new Promise((resolve) => {
                    timer = setTimeout(resolve, JOIN_TIMEOUT_MS)
                }),
            ]),
            options.signal
        )
    } catch (error) {
        await swarm.destroy().catch(() => {})
        throw error
    } finally {
        clearTimeout(timer)
    }

    if (swarm.connections.size > 0) {
        return { connected: () => swarm.connections.size > 0, relayed: false, close: () => swarm.destroy() }
    }
    const found = swarm.stats.connects.client.attempted > 0
    const relay = options.relay
    if (relay === undefined) {
        await swarm.destroy()
        throw new JoinError(found ? 'no_connection' : 'not_found')
    }

    // Loaded only here: without --relay nothing opens a relay socket
    const { dialRelay, isRelayLimit, relayProblem } = await import('./relay.js')
    const target = options.log.discoveryKey.toString('hex')
    const dial = async (): Promise<NoiseStream> => {
        const stream = await dialRelay({
            ...relay,
            target,
            keyPair: options.identity,
            // Whoever answers on the discovery key: what it sends is checked against the log key by Hypercore, and
            // only a machine that knows the log key can take part in its replication
            remotePublicKey: null,
            signal: options.signal,
        })
        stream.on('error', () => {})
        keepAlive(stream)
        options.log.replicate(stream)
        return stream
    }

    let current: NoiseStream
    try {
        current = await dial()
    } catch (error) {
        await swarm.destroy()
        if (error instanceof HopwireError) {
            throw error
        }
        throw new JoinError(found ? 'no_connection' : 'not_found', relayProblem(error), isRelayLimit(error))
    }

    let closed = false
    let retry: NodeJS.Timeout | undefined
    let backoff: number = RECONNECT_BACKOFF_MS.initial
    /** The problem of the relay that was said last; null while it works */
    let said: string | null = null
    const keep = (stream: NoiseStream): void => {
        current = stream
        stream.once('close', () => {
            if (closed) {
                return
            }
            const again = (): void => {
                retry = setTimeout(
                    () => {
                        if (closed) {
                            return
                        }
                        if (swarm.connections.size > 0) {
                            // A direct connection came about meanwhile; the relay is tried again when it is lost
                            backoff = RECONNECT_BACKOFF_MS.initial
                            again()
                            return
                        }
                        dial().then(
                            (next) => {
                                backoff = RECONNECT_BACKOFF_MS.initial
                                said = null
                                keep(next)
                            },
                            (error: unknown) => {
                                // Said once per problem, not on every attempt of the backoff
                                const problem = relayProblem(error)
                                if (problem !== said) {
                                    said = problem
                                    options.onRelayLost?.(problem, isRelayLimit(error))
                                }
                                again()
                            }
                        )
                    },
                    backoff * (0.5 + Math.random() / 2)
                )
                backoff = Math.min(backoff * 2, RECONNECT_BACKOFF_MS.max)
            }
            again()
        })
    }
    keep(current)

    return {
        connected: () => swarm.connections.size > 0 || !current.destroyed,
        relayed: true,
        close: async () => {
            closed = true
            clearTimeout(retry)
            current.destroy()
            await swarm.destroy()
        },
    }
}

/** An empty message now and then, so the edge does not close a relayed replication while the log has nothing new. */
function keepAlive(stream: NoiseStream): void {
    const secret = stream as NoiseStream & { setKeepAlive?: (ms: number) => void }
    secret.setKeepAlive?.(RELAY_KEEPALIVE_MS)
}
