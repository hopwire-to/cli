import { Duplex } from 'node:stream'
import NoiseSecretStream, { type SecretStream } from '@hyperswarm/secret-stream'
import type { KeyPair, NoiseStream } from 'hyperdht'
import { WebSocket, type ClientOptions, type RawData } from 'ws'
import {
    RECONNECT_BACKOFF_MS,
    RELAY_ACCEPT_PATH,
    RELAY_BACKPRESSURE_BYTES,
    RELAY_CHUNK_BYTES,
    RELAY_CLOSE,
    RELAY_DIAL_PATH,
    RELAY_DIAL_TIMEOUT_MS,
    RELAY_FRAME,
    RELAY_LISTEN_PATH,
    RELAY_MESSAGE_MAX_BYTES,
    decodeRelayControl,
} from '@hopwire/protocol'
import type { ControlPlaneClient } from './control-plane-client.js'
import { HopwireError, TemporaryError } from './errors.js'
import { proxiedConnection, proxyFor, throughProxy } from './outbound-proxy.js'

/**
 * The relay for strict networks (`--relay`, spec phase 12, decision 136). When no direct P2P connection comes about
 * (both sides behind a symmetric NAT, or a network that blocks UDP), both CLIs open a WebSocket on 443 to the edge,
 * which pairs them within one organisation and passes the bytes on. Over that pipe they run the Noise handshake of the
 * DHT path (@hyperswarm/secret-stream, the same key pairs), so the edge passes on bytes it cannot read, and whoever
 * gets in is decided by the sharer on the peer's public key, as on the DHT path.
 *
 * This is the only module that opens a relay socket. It is loaded only for --relay, which turns on --team: without it
 * private mode never contacts the edge.
 */

/** How long the edge may take to answer the upgrade request. */
const HANDSHAKE_TIMEOUT_MS = 15_000
/** How long the Noise handshake over a pipe may take. */
const NOISE_TIMEOUT_MS = 15_000
/** How often a listen socket pings the edge; two pings without a pong and it is given up. */
const PING_INTERVAL_MS = 30_000
/** How long before the token of a listen socket runs out the socket is replaced with one of a new token. */
const RENEW_BEFORE_MS = 60_000

/** Where the CLI gets relay tokens and which edge it relays through. */
export interface RelayAccess {
    /** Origin of the edge the account is bound to (ws:// or wss://) */
    edgeUrl: URL
    /** The control plane of the account */
    tokens: Pick<ControlPlaneClient, 'relayToken'>
    /** Public key of this machine as hex, registered as a team key before (--team) */
    peerKey: string
}

/** What --relay brings from the account: the edge and the control plane. The key of the machine is added by the command. */
export type RelayOption = Omit<RelayAccess, 'peerKey'>

/** The relay of one run: its access and the tokens all its sockets share. */
export function relaySetup(option: RelayOption, peerKey: string): { access: RelayAccess; tokens: RelayTokens } {
    const access: RelayAccess = { ...option, peerKey }
    return { access, tokens: new RelayTokens(access) }
}

/** Why a relay socket did not become what it was opened for. `code` is for messages; see relayProblem. */
export class RelayError extends Error {
    constructor(
        readonly code:
            | 'unreachable'
            | 'refused'
            | 'no_listener'
            | 'dial_timeout'
            | 'limit'
            | 'handshake'
            | 'wrong_peer'
            | 'closed',
        readonly detail: string = ''
    ) {
        super(`The relay did not connect (${code}${detail === '' ? '' : `: ${detail}`})`)
    }
}

/** Tokens for the relay sockets: fetched from the control plane, used until shortly before they run out. */
export class RelayTokens {
    private current: { token: string; validUntil: number } | null = null
    private fetching: Promise<{ token: string; validUntil: number }> | null = null

    constructor(private readonly access: RelayAccess) {}

    /** A token that still counts for at least a minute; fetched anew otherwise. */
    async get(signal?: AbortSignal): Promise<{ token: string; validUntil: number }> {
        if (this.current !== null && this.current.validUntil - Date.now() > RENEW_BEFORE_MS) {
            return this.current
        }
        this.fetching ??= this.access.tokens
            .relayToken(this.access.peerKey, signal)
            .then((answer) => {
                this.current = { token: answer.token, validUntil: Date.now() + answer.expiresInMs }
                return this.current
            })
            .finally(() => {
                this.fetching = null
            })
        return this.fetching
    }

    /** The edge refused the token: the next socket fetches a new one. */
    drop(): void {
        this.current = null
    }
}

/**
 * A relay socket as the raw stream of a Noise stream: binary messages of the pipe, each with a first byte that says
 * what it is (RELAY_FRAME). Stream bytes go both ways with backpressure (the socket stops being read while the
 * reader is full); datagrams (the flow control of hopwire connect) go next to them; the end of one direction is a
 * message of its own, since a WebSocket cannot be half closed.
 */
class RelayDuplex extends Duplex {
    private localEnded = false
    private remoteEnded = false

    constructor(private readonly ws: WebSocket) {
        super({ allowHalfOpen: true })
        ws.on('message', (data: RawData, isBinary: boolean) => this.receive(data, isBinary))
        ws.once('close', (code: number, reason: Buffer) => {
            if (this.destroyed) {
                return
            }
            if (this.remoteEnded && (this.localEnded || code === 1000)) {
                this.destroy()
                return
            }
            this.destroy(new RelayError(closeError(code), reason.toString()))
        })
        ws.on('error', () => {})
    }

    /** A datagram next to the stream; dropped when the socket is not open or has a lot waiting (it is unreliable). */
    trySend(message: Uint8Array): void {
        if (this.ws.readyState === WebSocket.OPEN && this.ws.bufferedAmount < RELAY_BACKPRESSURE_BYTES) {
            this.ws.send(frame(RELAY_FRAME.datagram, message), { binary: true })
        }
    }

    send(message: Uint8Array): boolean {
        this.trySend(message)
        return true
    }

    override _read(): void {
        if (this.ws.isPaused) {
            this.ws.resume()
        }
    }

    override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
        if (this.ws.readyState !== WebSocket.OPEN) {
            callback(new RelayError('closed'))
            return
        }
        // Pieces the edge takes whole; the callback waits for the last, so the writer feels the socket's pace
        for (let offset = 0; offset < chunk.length; offset += RELAY_CHUNK_BYTES) {
            const last = offset + RELAY_CHUNK_BYTES >= chunk.length
            this.ws.send(
                frame(RELAY_FRAME.data, chunk.subarray(offset, offset + RELAY_CHUNK_BYTES)),
                { binary: true },
                last ? (error) => callback(error ?? null) : undefined
            )
        }
        if (chunk.length === 0) {
            callback()
        }
    }

    override _final(callback: (error?: Error | null) => void): void {
        this.localEnded = true
        if (this.ws.readyState !== WebSocket.OPEN) {
            callback()
            return
        }
        this.ws.send(frame(RELAY_FRAME.end, new Uint8Array(0)), { binary: true }, () => {
            callback()
            this.closeWhenBothEnded()
        })
    }

    override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
        if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
            this.ws.close(error === null ? 1000 : 1001)
        }
        callback(error)
    }

    private receive(data: RawData, isBinary: boolean): void {
        const message = toBuffer(data)
        if (!isBinary || message.length === 0) {
            this.destroy(new RelayError('closed', 'unexpected message'))
            return
        }
        const kind = message[0]
        const body = message.subarray(1)
        if (kind === RELAY_FRAME.data) {
            if (!this.push(body)) {
                this.ws.pause()
            }
        } else if (kind === RELAY_FRAME.datagram) {
            this.emit('message', body)
        } else if (kind === RELAY_FRAME.end) {
            this.remoteEnded = true
            this.push(null)
            this.closeWhenBothEnded()
        }
    }

    private closeWhenBothEnded(): void {
        if (this.localEnded && this.remoteEnded && this.ws.readyState === WebSocket.OPEN) {
            this.ws.close(1000)
        }
    }
}

/** Opens a relay socket at the edge; rejects with a RelayError when it is refused or cannot be reached. */
async function openSocket(
    access: RelayAccess,
    tokens: RelayTokens,
    pathAndQuery: string,
    signal?: AbortSignal
): Promise<WebSocket> {
    for (let attempt = 0; ; attempt++) {
        signal?.throwIfAborted()
        const { token } = await tokens.get(signal)
        const url = new URL(pathAndQuery, access.edgeUrl)
        const proxy = proxyFor(url)
        const options: ClientOptions = {
            headers: { authorization: `Bearer ${token}` },
            handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
            maxPayload: RELAY_MESSAGE_MAX_BYTES,
            perMessageDeflate: false,
            ...(proxy === null
                ? {}
                : { createConnection: proxiedConnection(proxy, url) as unknown as ClientOptions['createConnection'] }),
        }
        const ws = new WebSocket(url, options)
        ws.on('error', () => {})
        const outcome = await new Promise<WebSocket | RelayError>((resolve) => {
            const abort = (): void => {
                ws.terminate()
                resolve(new RelayError('closed', 'stopped'))
            }
            signal?.addEventListener('abort', abort, { once: true })
            const done = (value: WebSocket | RelayError): void => {
                signal?.removeEventListener('abort', abort)
                resolve(value)
            }
            ws.once('open', () => done(ws))
            ws.once('unexpected-response', (_request, response) => {
                response.resume()
                ws.terminate()
                done(new RelayError('refused', String(response.statusCode ?? 0)))
            })
            ws.once('error', (error: Error & { code?: string }) =>
                done(
                    new RelayError(
                        'unreachable',
                        `${error.code ?? error.message}${throughProxy(proxy)}`.replace(/^ /, '')
                    )
                )
            )
        })
        if (outcome instanceof WebSocket) {
            return outcome
        }
        signal?.throwIfAborted()
        // A token the edge did not take (it expired on the way, the clocks differ): once more with a new one
        if (outcome.code === 'refused' && outcome.detail === '401' && attempt === 0) {
            tokens.drop()
            continue
        }
        throw outcome
    }
}

/** Runs the Noise handshake over a relay socket; resolves with the stream once it is open. */
async function secure(ws: WebSocket, isInitiator: boolean, keyPair: KeyPair): Promise<SecretStream> {
    const stream = new NoiseSecretStream(isInitiator, new RelayDuplex(ws), { keyPair })
    stream.on('error', () => {})
    let timer: NodeJS.Timeout | undefined
    const opened = await Promise.race([
        stream.opened,
        new Promise<false>((resolve) => {
            timer = setTimeout(() => resolve(false), NOISE_TIMEOUT_MS)
        }),
    ])
    clearTimeout(timer)
    if (!opened) {
        stream.destroy()
        throw new RelayError('handshake')
    }
    return stream
}

export interface DialOptions {
    access: RelayAccess
    tokens: RelayTokens
    /** The topic: the sharer's public key (hopwire connect) or the discovery key of its log (hopwire watch), hex */
    target: string
    keyPair: KeyPair
    /** The public key the other side must have; checked after the handshake. Null takes whoever answers */
    remotePublicKey: Buffer | null
    signal?: AbortSignal
}

/**
 * Dials a topic through the relay: resolves with an end-to-end encrypted stream to the machine that listens on it,
 * or rejects with a RelayError (nobody listens, a limit, the edge cannot be reached).
 */
export async function dialRelay(options: DialOptions): Promise<NoiseStream> {
    const ws = await openSocket(
        options.access,
        options.tokens,
        `${RELAY_DIAL_PATH}?target=${options.target}`,
        options.signal
    )
    try {
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                ws.terminate()
                reject(new RelayError('dial_timeout'))
            }, RELAY_DIAL_TIMEOUT_MS + 5_000)
            const onMessage = (data: RawData, isBinary: boolean): void => {
                clearTimeout(timer)
                ws.off('close', onClose)
                if (isBinary || safeControl(toBuffer(data).toString())?.type !== 'paired') {
                    ws.terminate()
                    reject(new RelayError('closed', 'unexpected message'))
                    return
                }
                resolve()
            }
            const onClose = (code: number, reason: Buffer): void => {
                clearTimeout(timer)
                ws.off('message', onMessage)
                reject(new RelayError(closeError(code), reason.toString()))
            }
            ws.once('message', onMessage)
            ws.once('close', onClose)
        })
        const stream = await secure(ws, true, options.keyPair)
        if (options.remotePublicKey !== null && !stream.remotePublicKey.equals(options.remotePublicKey)) {
            // Someone of the organisation listened on the topic, but it is not the machine that was asked for
            stream.destroy()
            throw new RelayError('wrong_peer')
        }
        return stream
    } catch (error) {
        ws.terminate()
        throw error
    }
}

/** What happens to the listen socket of a sharer. */
export type RelayListenerEvent =
    /** The listen socket is open: teammates can reach this machine through the relay */
    | { type: 'ready' }
    /** It was lost and is being opened again */
    | { type: 'lost'; problem: string }
    /** A teammate's connection came in through the relay, the first of this run */
    | { type: 'relayed' }

export interface RelayTopic {
    keyPair: KeyPair
    /** A connection that came in on the topic, Noise handshake done; who it is from is for this to decide */
    onStream(stream: NoiseStream): void
}

export interface RelayListenerOptions {
    access: RelayAccess
    tokens: RelayTokens
    /** The topics (hex) and what answers each */
    topics: ReadonlyMap<string, RelayTopic>
    onEvent?: (event: RelayListenerEvent) => void
    /** Stops a start that waits for the first socket */
    signal?: AbortSignal
}

export interface RelayListener {
    /** Why the first listen socket could not be opened; null when it is open. The listener keeps trying */
    problem: string | null
    /**
     * Settles when the control plane refuses relay tokens for good (the organisation left the Team plan, the API
     * token was revoked): the relay is off from then on. Never rejects.
     */
    ended: Promise<HopwireError>
    close(): Promise<void>
}

/**
 * The sharer's side: keeps a listen socket open at the edge for its topics, replaces it with one of a new token
 * before the token runs out, and comes back with the backoff of the edge bridge when it is lost. Every dial the edge
 * reports is answered with an accept socket and a Noise handshake as the responder.
 *
 * Resolves once the first socket is open; a first socket that cannot be opened is no error: the tunnel runs on
 * direct P2P and the listener keeps trying.
 */
export async function startRelayListener(options: RelayListenerOptions): Promise<RelayListener> {
    const { access, tokens, topics } = options
    const query = [...topics.keys()].map((topic) => `topic=${topic}`).join('&')
    const streams = new Set<NoiseStream>()
    let closed = false
    let current: WebSocket | null = null
    let relayedOnce = false
    let ready = false
    /** Events wait until the start is over, so the lines of the start come first; its outcome is `problem` */
    let started = false
    let problem: string | null = null
    let backoff: number = RECONNECT_BACKOFF_MS.initial
    let retry: NodeJS.Timeout | undefined
    let renew: NodeJS.Timeout | undefined
    let end: (error: HopwireError) => void = () => {}
    const ended = new Promise<HopwireError>((resolve) => {
        end = resolve
    })

    const answer = async (dial: string, topic: string): Promise<void> => {
        const answering = topics.get(topic)
        if (answering === undefined || closed) {
            return
        }
        try {
            const ws = await openSocket(access, tokens, `${RELAY_ACCEPT_PATH}?dial=${dial}`)
            if (closed) {
                ws.terminate()
                return
            }
            const stream = await secure(ws, false, answering.keyPair)
            if (closed) {
                stream.destroy()
                return
            }
            streams.add(stream)
            stream.once('close', () => streams.delete(stream))
            if (!relayedOnce) {
                relayedOnce = true
                options.onEvent?.({ type: 'relayed' })
            }
            answering.onStream(stream)
        } catch {
            // The dialer hears of it from the edge; nothing to say here
        }
    }

    const watch = (ws: WebSocket, validUntil: number): void => {
        let missed = 0
        const pinger = setInterval(() => {
            if (missed >= 2) {
                ws.terminate()
                return
            }
            missed += 1
            ws.ping()
        }, PING_INTERVAL_MS)
        pinger.unref()
        ws.on('pong', () => {
            missed = 0
        })
        ws.on('message', (data: RawData, isBinary: boolean) => {
            const control = isBinary ? null : safeControl(toBuffer(data).toString())
            if (control?.type === 'dial') {
                void answer(control.dial, control.topic)
            }
        })
        ws.once('close', (code: number) => {
            clearInterval(pinger)
            if (ws !== current || closed) {
                return
            }
            current = null
            clearTimeout(renew)
            if (ready) {
                ready = false
                options.onEvent?.({ type: 'lost', problem: `the connection to the edge closed (${code})` })
            }
            schedule()
        })
        clearTimeout(renew)
        // A new socket with a new token before this one's runs out; the old one goes once the new one is open
        renew = setTimeout(() => void connect(true), Math.max(30_000, validUntil - Date.now() - RENEW_BEFORE_MS))
        renew.unref()
    }

    const connect = async (replacing: boolean): Promise<void> => {
        if (closed) {
            return
        }
        try {
            const ws = await openSocket(access, tokens, `${RELAY_LISTEN_PATH}?${query}`, options.signal)
            if (closed) {
                ws.close(1000)
                return
            }
            const previous = current
            current = ws
            backoff = RECONNECT_BACKOFF_MS.initial
            watch(ws, (await tokens.get()).validUntil)
            previous?.close(1000)
            if (!ready) {
                ready = true
                if (started) {
                    options.onEvent?.({ type: 'ready' })
                }
            }
        } catch (error) {
            if (closed || options.signal?.aborted === true) {
                return
            }
            if (error instanceof HopwireError && !(error instanceof TemporaryError)) {
                // The control plane refuses relay tokens for good: the relay is off for this run
                closed = true
                current?.close(1000)
                end(error)
                return
            }
            if (replacing && current !== null) {
                // The old socket still counts until its token runs out; the edge closes it then
                renew = setTimeout(() => void connect(true), 10_000)
                renew.unref()
                return
            }
            if (!replacing || current === null) {
                if (started) {
                    if (ready) {
                        ready = false
                        options.onEvent?.({ type: 'lost', problem: relayProblem(error) })
                    }
                } else {
                    problem = relayProblem(error)
                }
                schedule()
            }
        }
    }

    const schedule = (): void => {
        if (closed) {
            return
        }
        clearTimeout(retry)
        const wait = backoff * (0.5 + Math.random() / 2)
        backoff = Math.min(backoff * 2, RECONNECT_BACKOFF_MS.max)
        retry = setTimeout(() => void connect(false), wait)
    }

    await connect(false)
    started = true

    return {
        problem: ready ? null : problem,
        ended,
        async close() {
            closed = true
            clearTimeout(retry)
            clearTimeout(renew)
            current?.close(1000)
            for (const stream of streams) {
                stream.destroy()
            }
        },
    }
}

/** One sentence about what went wrong with the relay, for a line of output. */
export function relayProblem(error: unknown): string {
    if (error instanceof HopwireError) {
        return error.message
    }
    if (!(error instanceof RelayError)) {
        return 'the relay failed'
    }
    switch (error.code) {
        case 'unreachable':
            return `the edge cannot be reached (${error.detail})`
        case 'refused':
            return `the edge refused the relay socket (${error.detail})`
        case 'no_listener':
            return 'the teammate is not reachable through the relay: its tunnel runs without --relay, is not running, or belongs to another organisation'
        case 'dial_timeout':
            return 'the teammate did not answer through the relay in time'
        case 'limit':
            return error.detail === 'relay_bytes'
                ? 'your organisation has used up the relayed data of the day; the relay works again from 00:00 UTC'
                : 'your organisation has as many relayed connections open as it may'
        case 'handshake':
            return 'the end-to-end handshake through the relay failed'
        case 'wrong_peer':
            return 'the machine that answered through the relay is not the one with that key'
        case 'closed':
            return 'the relay connection closed'
    }
}

/** Whether the relay refused because of a limit of the organisation (4029): said on a Limit line. */
export function isRelayLimit(error: unknown): boolean {
    return error instanceof RelayError && error.code === 'limit'
}

function closeError(code: number): RelayError['code'] {
    switch (code) {
        case RELAY_CLOSE.noListener:
            return 'no_listener'
        case RELAY_CLOSE.dialTimeout:
            return 'dial_timeout'
        case RELAY_CLOSE.limit:
            return 'limit'
        default:
            return 'closed'
    }
}

function safeControl(text: string): ReturnType<typeof decodeRelayControl> | null {
    try {
        return decodeRelayControl(text)
    } catch {
        return null
    }
}

function frame(kind: number, body: Uint8Array): Buffer {
    const message = Buffer.allocUnsafe(body.length + 1)
    message[0] = kind
    message.set(body, 1)
    return message
}

function toBuffer(data: RawData): Buffer {
    if (Array.isArray(data)) {
        return Buffer.concat(data)
    }
    return data instanceof ArrayBuffer ? Buffer.from(data) : data
}

/**
 * `hopwire doctor --network`: whether the relay of the edge answers from this network, through the proxy public mode
 * would use. Sends a listen request without a token: the edge answers 401 and learns nothing but the address.
 */
export async function probeRelay(edgeUrl: URL): Promise<{ reachable: true } | { reachable: false; problem: string }> {
    const url = new URL(`${RELAY_LISTEN_PATH}?topic=${'0'.repeat(64)}`, edgeUrl)
    const proxy = proxyFor(url)
    const ws = new WebSocket(url, {
        handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
        perMessageDeflate: false,
        ...(proxy === null
            ? {}
            : { createConnection: proxiedConnection(proxy, url) as unknown as ClientOptions['createConnection'] }),
    })
    ws.on('error', () => {})
    return new Promise((resolve) => {
        ws.once('unexpected-response', (_request, response) => {
            response.resume()
            ws.terminate()
            resolve(
                response.statusCode === 401
                    ? { reachable: true }
                    : {
                          reachable: false,
                          problem: `the edge answered ${response.statusCode ?? 0} on the relay path; it may run an older version`,
                      }
            )
        })
        ws.once('open', () => {
            ws.terminate()
            resolve({ reachable: false, problem: 'the edge took the relay socket without a token' })
        })
        ws.once('error', (error: Error & { code?: string }) =>
            resolve({ reachable: false, problem: `${error.code ?? error.message}${throughProxy(proxy)}` })
        )
    })
}
