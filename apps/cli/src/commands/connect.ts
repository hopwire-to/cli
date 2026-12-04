import { once } from 'node:events'
import net, { type AddressInfo } from 'node:net'
import { parseConnectKey } from '@hopwire/protocol'
import { HopwireError, listenError } from '../errors.js'
import { loadOrCreateIdentity } from '../identity.js'
import {
    MODE_P2P,
    MODE_P2P_RELAYED,
    MODE_P2P_TEAM,
    TEAMMATE_NETWORK_HINT,
    connectGuide,
    printable,
    relayedLine,
    shortKey,
} from '../output.js'
import type { BootstrapNode, PeerConnector, RelaySetup } from '../p2p.js'
import type { RelayOption } from '../relay.js'
import { Supervisor, unlessAborted } from '../supervisor.js'
import type { TeamKeySource } from '../team-keys.js'

export interface ConnectCommandOptions {
    /**
     * The peer key as the teammate's --share prints it, `<public-key>.<secret>` (spec decision 158), or the bare public
     * key, which only a sharer with --allow or --team lets in
     */
    peerKey: string
    /** Loopback port that reaches the teammate's service; 0 picks a free one */
    port: number
    /** Service of the teammate to reach; null for its only one */
    service: string | null
    /**
     * Host names (lower case, with or without a port) the listener answers besides its own loopback address, for a
     * request sent on purpose to a virtual host of the teammate's service (--allow-host)
     */
    allowHosts?: string[]
    /**
     * --team: registers the key of this machine with the user's organisation, so a teammate who shares with --team
     * lets it in, and connects only to a key a member of that organisation registered
     */
    team?: TeamKeySource
    /**
     * --relay (turns on --team): when no direct connection to the peer comes about, go through the relay of the edge of
     * the account, end-to-end encrypted
     */
    relay?: RelayOption
    dataDir: string
    print: (line: string) => void
    /** Bootstrap nodes of the DHT to join; undefined is the public DHT */
    bootstrap?: BootstrapNode[]
    /** Stops a start that is still under way: what was begun is closed and the start rejects */
    signal?: AbortSignal
}

export interface RunningConnect {
    kind: 'connect'
    /** http://127.0.0.1:<port> that reaches the teammate's service */
    url: string
    /** Public key of this machine */
    peerKey: string
    close(): Promise<void>
}

/**
 * `hopwire connect <peer-key> --port <p>`: a loopback listener whose every TCP connection becomes one end-to-end
 * encrypted HyperDHT stream into the teammate's interceptor. A first stream is opened before the listener, so a
 * wrong key, a refusal or a failed hole punch is reported at once instead of on the first request.
 */
export async function startConnect(given: ConnectCommandOptions): Promise<RunningConnect> {
    given.signal?.throwIfAborted()
    const key = parseConnectKey(given.peerKey)
    if (key === null) {
        throw new HopwireError(
            'The peer key must be the key hopwire http --share prints: 64 hexadecimal characters, a dot and 32 more (<public-key>.<secret>)'
        )
    }
    // From here on the peer key is the public key of the teammate's machine; the secret only travels in the preface
    const options: ConnectCommandOptions = { ...given, peerKey: key.publicKey }
    const identity = await loadOrCreateIdentity(options.dataDir)
    const ownKey = identity.publicKey.toString('hex')

    let organisation: string | null = null
    if (options.team !== undefined) {
        // Before any connection to the peer: the sharer asks for the list when a key knocks that it does not know
        const team = await options.team.teamKeys(ownKey, options.signal)
        organisation = printable(team.organisation.name)
        if (!team.keys.includes(options.peerKey)) {
            throw new HopwireError(
                `No member of ${organisation} has registered the key ${shortKey(options.peerKey)}; check the key, and that your teammate shares with --team (or p2p.team in hopwire.yaml) from an account in that organisation. Without --team this command connects to any key.`
            )
        }
    }

    let relay: RelaySetup | undefined
    if (options.relay !== undefined) {
        // Loaded only here: without --relay nothing opens a relay socket
        const { relaySetup } = await import('../relay.js')
        relay = relaySetup(options.relay, ownKey)
    }
    const { PeerConnectError, createPeerConnector } = await import('../p2p.js')
    options.signal?.throwIfAborted()
    const connector = createPeerConnector({
        identity,
        peerKey: options.peerKey,
        secret: key.secret,
        service: options.service,
        bootstrap: options.bootstrap,
        relay,
    })
    // Closed in the order of every command: the listener and its connections, then the DHT node
    const supervisor = new Supervisor()
    supervisor.add('p2p', () => connector.close())

    try {
        try {
            // A start that is stopped does not wait for the peer: closing the connector ends the stream
            const probe = await unlessAborted(connector.open(), options.signal)
            probe.destroy()
        } catch (error) {
            throw error instanceof PeerConnectError ? connectError(error.code, options, ownKey, error.problem) : error
        }

        const clients = new Set<net.Socket>()
        /** Hosts whose refusal was said already: one line each, and no more than a few */
        const refused = new Set<string>()
        const server = net.createServer({ allowHalfOpen: true }, (client) => {
            clients.add(client)
            client.once('close', () => clients.delete(client))
            const port = (server.address() as AddressInfo).port
            admit(
                client,
                answeredHosts(port, options.allowHosts ?? []),
                () =>
                    bridge(client, connector, (error) => {
                        // The client only sees a closed connection; the reason is said here
                        const code = error instanceof PeerConnectError ? error.code : 'UNKNOWN'
                        const problem = error instanceof PeerConnectError ? error.problem : null
                        options.print(
                            error instanceof PeerConnectError && error.limit
                                ? `Limit        ${problem ?? 'a limit of the relay'}`
                                : connectError(code, options, ownKey, problem).message
                        )
                    }),
                (host) => {
                    const shown = printableHost(host)
                    if (!refused.has(shown) && refused.size < REFUSALS_SAID) {
                        refused.add(shown)
                        options.print(
                            `Refused      a request for the host ${shown}: this port only answers 127.0.0.1:${port} and localhost:${port}. If you sent it yourself, start hopwire connect with --allow-host ${shown}.`
                        )
                    }
                }
            )
        })
        server.listen(options.port, '127.0.0.1')
        try {
            await once(server, 'listening')
        } catch (error) {
            throw listenError(error, options.port, 'local end of the tunnel', '--port <port>')
        }
        supervisor.add('servers', async () => {
            server.close()
            for (const client of clients) {
                client.destroy()
            }
            await once(server, 'close')
        })
        // Stopped at the last step: nothing is reported as running
        options.signal?.throwIfAborted()
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

        const relayed = connector.relayed() && options.relay !== undefined
        options.print(relayed ? MODE_P2P_RELAYED : organisation === null ? MODE_P2P : MODE_P2P_TEAM)
        options.print(
            `Forwarding   ${url} -> peer ${options.peerKey}${options.service === null ? '' : ` (service ${options.service})`}`
        )
        options.print(`Peer key     ${ownKey}`)
        if (organisation !== null) {
            options.print(
                `Team         ${organisation}: the peer is a machine of a member, and this machine's key is registered there`
            )
        }
        if (relayed && options.relay !== undefined) {
            options.print(relayedLine(options.relay.edgeUrl))
        }
        // What reaches the peer is recorded there (spec decision 112): said before anything is sent
        options.print(CONNECT_RECORDING_NOTICE)
        for (const line of connectGuide(url)) {
            options.print(line)
        }

        return { kind: 'connect', url, peerKey: ownKey, close: supervisor.close }
    } catch (error) {
        await supervisor.close().catch(() => {})
        throw error
    }
}

/** The line `hopwire connect` prints: the peer records what is sent to its service (spec decision 112). */
export const CONNECT_RECORDING_NOTICE =
    'Notice       The peer records everything you send through this connection in its traffic log, headers, cookies, form fields and passwords included, and can share that log with others.'

/** The head of a request is read up to this size to find its Host; the teammate's side takes no larger one */
const REQUEST_HEAD_MAX_BYTES = 64 * 1024
/** Refused hosts that get a line of their own per run */
const REFUSALS_SAID = 5

/** The Host values the listener on `port` answers: its loopback names, and what --allow-host named. */
function answeredHosts(port: number, allowHosts: readonly string[]): Set<string> {
    const hosts = new Set<string>()
    for (const name of ['127.0.0.1', 'localhost', '[::1]', ...allowHosts]) {
        hosts.add(name)
        if (!/:\d+$/.test(name)) {
            hosts.add(`${name}:${port}`)
        }
    }
    if (port !== 80) {
        // Without a port a Host means port 80
        for (const name of ['127.0.0.1', 'localhost', '[::1]']) {
            hosts.delete(name)
        }
    }
    return hosts
}

/**
 * Reads the head of the first request of a connection and lets the connection through when its Host is one the
 * listener answers. Everything that reaches this port goes to the teammate's service under this machine's key, and
 * a web page can reach the port from the browser: with a name of its own that it points at 127.0.0.1 (DNS
 * rebinding) the browser would hand it the answers as well. Such a request names that host, never the loopback
 * address, and is answered 403 here. A browser opens a connection per host, so the first request speaks for the
 * connection. A request without a Host is not a browser's and passes.
 */
function admit(
    client: net.Socket,
    answered: ReadonlySet<string>,
    proceed: () => void,
    refuse: (host: string) => void
): void {
    client.on('error', () => {})
    let head = Buffer.alloc(0)
    const onData = (chunk: Buffer): void => {
        head = Buffer.concat([head, chunk])
        const end = head.indexOf('\r\n\r\n')
        if (end === -1 && head.length < REQUEST_HEAD_MAX_BYTES) {
            return
        }
        client.off('data', onData)
        client.pause()
        const host = hostOf(head.subarray(0, end === -1 ? head.length : end).toString('latin1'))
        if (host !== null && !answered.has(host)) {
            refuse(host)
            client.end(
                'HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n' +
                    "Hopwire: this port forwards to a teammate's service and only answers requests made to its own loopback address\n"
            )
            client.once('finish', () => client.destroy())
            return
        }
        // The peer gets the bytes as they came
        client.unshift(head)
        proceed()
    }
    client.on('data', onData)
}

/** The value of the first Host header of a request head, in lower case; null when it has none. */
function hostOf(head: string): string | null {
    for (const line of head.split('\r\n').slice(1)) {
        const match = /^host[ \t]*:(.*)$/i.exec(line)
        if (match !== null) {
            return (match[1] ?? '').trim().toLowerCase()
        }
    }
    return null
}

/** A host as it is printed: what a name can consist of, and not longer than a name is. */
function printableHost(host: string): string {
    return host.replace(/[^a-z0-9.:[\]_-]/g, '?').slice(0, 80) || '?'
}

/** Joins one accepted TCP connection with one stream to the peer, byte for byte in both directions. */
function bridge(client: net.Socket, connector: PeerConnector, onUnreachable: (error: unknown) => void): void {
    client.on('error', () => {})
    // Nothing is read from the client until the peer accepted the stream
    client.pause()

    connector.open().then(
        (peer) => {
            if (client.destroyed) {
                peer.destroy()
                return
            }
            client.pipe(peer)
            peer.pipe(client)
            client.once('close', () => peer.destroy())
            peer.once('close', () => {
                if (peer.readableEnded && client.writableEnded && !client.writableFinished) {
                    // The peer ended cleanly: its last bytes go out to the client before the socket is closed
                    client.once('finish', () => client.destroy())
                } else {
                    client.destroy()
                }
            })
        },
        (error: unknown) => {
            client.destroy()
            onUnreachable(error)
        }
    )
}

/** One sentence for a stream that could not be opened: what happened and what to do. */
function connectError(
    code: string,
    options: ConnectCommandOptions,
    ownKey: string,
    relayProblem: string | null = null
): HopwireError {
    const peer = shortKey(options.peerKey)
    switch (code) {
        case 'relay':
            return new HopwireError(
                `No direct connection to the peer ${peer} came about, and the relay did not connect either: ${relayProblem ?? 'it failed'}.`
            )
        case 'PEER_NOT_FOUND':
            return new HopwireError(
                `No peer with the key ${peer} was found; check the key, your network connection and that your teammate's tunnel is running and shared (--share, or p2p.share in hopwire.yaml). ${TEAMMATE_NETWORK_HINT}`
            )
        case 'unknown_service':
            return new HopwireError(
                `The peer has no service named "${options.service ?? ''}"; ask your teammate for the name it was started with (--name, or the service name in hopwire.yaml).`
            )
        case 'service_required':
            return new HopwireError('The peer runs several services; choose one with --service <name>.')
        case 'busy':
            return new HopwireError(
                `The peer ${peer} has as many connections open as it accepts; close some of yours or try again later.`
            )
        case 'wrong_secret':
            return new HopwireError(
                'The key is missing its secret or the secret is wrong; ask your teammate for the full key that hopwire http --share prints (<public-key>.<secret>).'
            )
        case 'bad_preface':
        case 'bad_reply':
            return new HopwireError(
                'The peer did not understand this connect request; make sure both sides run the same version of Hopwire.'
            )
        case 'timeout':
            return new HopwireError(`The peer ${peer} did not answer in time; check your connection and try again.`)
        case 'PEER_CONNECTION_FAILED':
            return new HopwireError(
                options.team === undefined
                    ? `The peer ${peer} was found but did not accept the connection; if your teammate uses --allow, it has to list this machine's key ${ownKey}. If your teammate shares with --team, run this command with --team.`
                    : `The peer ${peer} was found but did not accept the connection; if your teammate uses --allow instead of --team, it has to list this machine's key ${ownKey}. Otherwise try again in a minute.`
            )
        default:
            // Hole punching failed in one of its ways, and no relay was asked for
            return new HopwireError(
                `No direct connection to the peer ${peer} was possible (${code}); try again from another network, or, on the Team plan, connect through the relay of the edge with --team --relay (your teammate shares with --relay too).`
            )
    }
}
