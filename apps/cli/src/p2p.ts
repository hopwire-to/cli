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
    type P2pErrorCode,
} from '@hopwire/protocol'
import { deriveKeyPair, type KeyPair } from './identity.js'
import type { Interceptor } from './interceptor.js'
import type { ExchangeLog } from './log.js'
import { LineError, readLine, toNodeDuplex } from './p2p-stream.js'
import { createProxyServer } from './proxy-server.js'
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
    /** A list that changes while the tunnel runs; a key then has to be on it, and on `allow` when there is one */
    admission?: Admission
    /** Limits of a teammate's stream; the defaults unless a test shortens them */
    timeouts?: Partial<StreamTimeouts>
    /** How many streams are held at once; the defaults unless a test lowers them */
    limits?: Partial<StreamLimits>
}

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
    /** The identity's public key as hex: what a teammate passes to `hopwire connect` */
    peerKey: string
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

        let requested: string | null
        try {
            requested = decodeP2pPreface(line).service
        } catch {
            refuse('bad_preface')
            return
        }

        const chosen = selectService([...servers.keys()], requested)
        if ('error' in chosen) {
            refuse(chosen.error)
            return
        }

        socket.write(encodeP2pPrefaceReply({ ok: true }))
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
    // The identity key answers `hopwire connect`, and one DHT node cannot listen twice on the same key
    const swarm = new Hyperswarm({ keyPair: deriveKeyPair(identity, 'replication'), dht, firewall: refuses })
    swarm.on('connection', (connection) => {
        connection.on('error', () => {})
        if (refuses(connection.remotePublicKey)) {
            connection.destroy()
            return
        }
        if (admission === null) {
            log.replicate(connection)
            return
        }
        const peer = connection.remotePublicKey.toString('hex')
        void admission.admits(peer).then((admitted) => {
            if (connection.destroyed) {
                return
            }
            if (!admitted) {
                connection.destroy()
                return
            }
            track(peer, connection)
            log.replicate(connection)
        })
    })

    const close = async (): Promise<void> => {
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
    } catch (error) {
        await close().catch(() => {})
        throw error
    }

    return { peerKey: identity.publicKey.toString('hex'), close }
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

/** A stream to the peer could not be opened or was not accepted. `code` is a HyperDHT error code, a preface error code or `timeout`. */
export class PeerConnectError extends Error {
    constructor(readonly code: string) {
        super(`No stream to the peer (${code})`)
    }
}

export interface PeerConnectorOptions extends P2pNetwork {
    identity: KeyPair
    /** Public key of the sharer as hex */
    peerKey: string
    /** null selects the sharer's only service */
    service: string | null
}

export interface PeerConnector {
    /** Opens one stream to the peer, sends the preface and resolves once the peer accepted it. Rejects with PeerConnectError. */
    open(): Promise<Duplex>
    close(): Promise<void>
}

/** How long `probeNetwork` waits for the DHT. */
const PROBE_TIMEOUT_MS = 15_000

/**
 * What the DHT says about the network of this machine, for `hopwire doctor --network`: `open` (reachable from
 * outside as it is), `consistent` (one outside port, so hole punching has something to aim at), `randomized` (a new
 * outside port for every destination, a symmetric NAT) or `unreachable` (no answer from the DHT in time). The node
 * announces nothing and is destroyed before this resolves.
 */
export async function probeNetwork(options: P2pNetwork): Promise<'open' | 'consistent' | 'randomized' | 'unreachable'> {
    options.signal?.throwIfAborted()
    const dht = new HyperDHT({ bootstrap: options.bootstrap })
    let timer: NodeJS.Timeout | undefined
    let stop: (() => void) | undefined
    try {
        const joined = await Promise.race([
            dht.fullyBootstrapped().then(() => true),
            new Promise<false>((resolve) => {
                timer = setTimeout(() => resolve(false), PROBE_TIMEOUT_MS)
            }),
            new Promise<never>((_, reject) => {
                stop = () => reject(options.signal?.reason as Error)
                options.signal?.addEventListener('abort', stop, { once: true })
            }),
        ])
        if (!joined) {
            return 'unreachable'
        }
        if (!dht.firewalled) {
            return 'open'
        }
        return dht.randomized ? 'randomized' : 'consistent'
    } finally {
        clearTimeout(timer)
        if (stop !== undefined) {
            options.signal?.removeEventListener('abort', stop)
        }
        await dht.destroy({ force: true }).catch(() => {})
    }
}

/** The connecting side of p2pConnect: every call of `open` is one HyperDHT stream to the peer key. */
export function createPeerConnector(options: PeerConnectorOptions): PeerConnector {
    const dht = new HyperDHT({ bootstrap: options.bootstrap })
    const peerKey = Buffer.from(options.peerKey, 'hex')
    const preface = encodeP2pPreface(options.service)
    const sockets = new Set<Duplex>()

    return {
        async open(): Promise<Duplex> {
            const socket = toNodeDuplex(dht.connect(peerKey, { keyPair: options.identity }))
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
        },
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

/** Nobody announces the log (`not_found`), or its sharer was found but no connection came about (`no_connection`). */
export class JoinError extends Error {
    constructor(readonly code: 'not_found' | 'no_connection') {
        super(`The log could not be joined (${code})`)
    }
}

export interface JoinOptions extends P2pNetwork {
    identity: KeyPair
    /** The teammate's log, opened by key; only this one core is replicated */
    log: ExchangeLog
}

export interface JoinedLog {
    /** Whether a connection to a sharer is open right now */
    connected(): boolean
    close(): Promise<void>
}

/**
 * The watching side of logReplication: looks the log up by its discovery key,
 * connects to whoever announces it and replicates it over every connection.
 * Resolves once a first connection is open; rejects with JoinError when there
 * is none after the lookup. Later the swarm reconnects by itself.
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

    if (swarm.connections.size === 0) {
        const found = swarm.stats.connects.client.attempted > 0
        await swarm.destroy()
        throw new JoinError(found ? 'no_connection' : 'not_found')
    }

    return { connected: () => swarm.connections.size > 0, close: () => swarm.destroy() }
}
