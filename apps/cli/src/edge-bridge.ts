import type http from 'node:http'
import { WebSocket, type ClientOptions } from 'ws'
import { proxiedConnection, proxyFor, throughProxy } from './outbound-proxy.js'
import {
    BASIC_AUTH_HEADER,
    CHUNK_SIZE_BYTES,
    CLOSE_CODE_BLOCKED,
    CLOSE_CODE_IDLE,
    CLOSE_CODE_REPLACED,
    CLOSE_CODE_TOKEN_EXPIRED,
    EDGE_CONNECT_PATH,
    FLOW_ACK_BYTES,
    FLOW_WINDOW_BYTES,
    KEEPALIVE_HEADER,
    KEEPALIVE_INTERVAL_MS,
    KEEPALIVE_MISSED_PONGS,
    PUBLIC_URL_HEADER,
    ProtocolError,
    RECONNECT_BACKOFF_MS,
    TOKEN_EXPIRES_IN_HEADER,
    USAGE_HEADER,
    WS_CLOSE,
    WS_MESSAGE_MAX_BYTES,
    closeReason,
    decodeEdgeToCliMessage,
    decodeUsageSnapshot,
    encodeMessage,
    getHeader,
    isBase64,
    keepaliveTexts,
    type CliToEdgeMessage,
    type EdgeToCliMessage,
    type HeaderList,
    type MeteredSnapshot,
    type UsageMeter,
    type UsageSnapshot,
    type WsMessageFrame,
    webSocketMessageCost,
} from '@hopwire/protocol'
import { TemporaryError, HopwireError } from './errors.js'
import { printable } from './output.js'
import type { InterceptedResponse, InterceptedUpgrade, Interceptor } from './interceptor.js'
import { closeLike, onceClosed } from './websocket.js'
import type { WsCapture } from './ws-capture.js'

/**
 * Public mode on the wire. This is the only module that opens a connection
 * to the edge; `hopwire http` loads it only for --public, so private mode
 * never contacts the edge.
 *
 * The bridge holds one WebSocket to the edge, opened outbound. Every public
 * request arrives on it as frames and goes through the interceptor with
 * source `public_edge`; the response goes back as frames with the same reqId.
 *
 * A public client's WebSocket arrives the same way (`ws_open`) and goes
 * through the interceptor as well: it opens a WebSocket to the local service,
 * and from the service's 101 on the bridge carries the messages and the close
 * of that connection as frames in both directions. A service that does not
 * accept is answered like a request.
 *
 * A token that expires (a connect token of the control plane) is renewed on
 * the open socket before it runs out: the edge says how long a token counts,
 * the bridge fetches a new one when half of that time has passed and sends it
 * as a frame. The socket, and every request in flight on it, lives on. Only
 * when no new token reached the edge in time does the edge close the socket
 * (4001), and the bridge comes back with a new token and a new socket.
 */

/** How long the edge may take to answer the upgrade request. */
const HANDSHAKE_TIMEOUT_MS = 15_000
/** Largest frame the bridge accepts: a chunk frame is about 90 kB, a start frame carries the request headers. */
const MAX_FRAME_BYTES = 4 * 1024 * 1024
/** How long `close` waits for the edge to confirm the close before the socket is dropped. */
const CLOSE_TIMEOUT_MS = 2_000
/**
 * How long the connection may stay open after both close frames went over it. A close of the edge (4000, 4001) is
 * only acted on when the connection is gone, and an edge may leave it open for seconds after the handshake (the
 * Workers edge did).
 */
const CLOSE_HANDSHAKE_TIMEOUT_MS = 500
/**
 * A token is renewed once this share of the time it still counts has passed. The rest is the time a control plane
 * that cannot be reached may take to come back before the edge closes the socket.
 */
const RENEW_AFTER_SHARE = 0.5
/** The longest wait of a timer, about 24 days. */
const MAX_TIMER_MS = 2 ** 31 - 1
/** Longest answer of a refused connect request that is read: the edge says why in one sentence. */
const MAX_REFUSAL_BYTES = 1024

export interface BridgeTiming {
    keepaliveIntervalMs: number
    /** Pings in a row without a pong after which the socket is given up */
    missedPongs: number
    backoffInitialMs: number
    backoffMaxMs: number
    /** Source of the jitter: a number in [0, 1) */
    random: () => number
    handshakeTimeoutMs: number
}

export type BridgeEvent =
    /** The socket was lost; a new attempt follows after `retryInMs` */
    | { type: 'disconnected'; retryInMs: number }
    | { type: 'reconnected' }
    /**
     * The organisation used up a daily limit of its plan: public requests get 429 for `resetsInMs` (until 00:00 UTC).
     * `cap`: it reached its metered usage cap for the month; beyond the daily limits requests get 429
     */
    | { type: 'limit_reached'; meter: UsageMeter | 'cap'; resetsInMs: number; credit?: true }
    /** The organisation's metered usage this month passed another tenth of its cap */
    | { type: 'metered_usage'; metered: MeteredSnapshot }

export interface EdgeBridgeOptions {
    /** Origin of the edge, ws:// or wss:// */
    edgeUrl: URL
    subdomain: string
    /** Sent as `Authorization: Bearer <token>` with the connect request */
    token: string
    /**
     * Fetches a new token. It is asked ahead of time, while the socket is open, whenever the token in use has
     * reached half of the time the edge said it counts; and after the edge refused the current token (401 or 403
     * on connect, close code 4001). A token the edge refused is never offered again, and the token fetched for a
     * refusal is offered at once: when the edge refuses that one as well, or without this function, the bridge
     * gives up.
     *
     * When it rejects, no new token can be had: with a TemporaryError (the control plane cannot be reached right
     * now) the bridge asks again later, with the waits of a lost connection; with anything else it gives up, and a
     * HopwireError is then the sentence it gives up with.
     */
    renewToken?: () => Promise<string>
    /**
     * `user:password` of the service's auth.basic. It goes to the edge with every connect request (as Base64 in
     * `Hopwire-Basic-Auth`); the edge keeps its hash and asks every public request for these credentials.
     */
    basicAuth?: string
    /** The interceptor of the service; every public request goes through it */
    interceptor: Interceptor
    onEvent?: (event: BridgeEvent) => void
    /**
     * Stops a start that still waits for the first connection (the process was told to stop): the attempt is given
     * up at once and the start rejects with the reason of the signal. Without effect once the bridge is started.
     */
    signal?: AbortSignal
    /** The values of the protocol unless a test shortens them */
    timing?: Partial<BridgeTiming>
}

export interface EdgeBridge {
    /** The URL under which the edge serves the subdomain, null when the edge did not say */
    publicUrl: string | null
    /** The plan and today's usage of the organisation as the edge reported them at connect; null without a plan */
    usage: UsageSnapshot | null
    /** Settles when the bridge gave up for good after it had been connected; never rejects */
    ended: Promise<HopwireError>
    close(): Promise<void>
}

/** What became of one attempt to connect. */
type Attempt =
    | { kind: 'open'; publicUrl: string | null; usage: UsageSnapshot | null }
    /** The edge answered the upgrade request with an HTTP status, and with what it said */
    | { kind: 'refused'; status: number; body: string }
    /** No answer: the edge is down, unreachable or not an edge */
    | { kind: 'unreachable'; code: string }
    /** The edge refused the token and no new one could be fetched; the edge was not asked again */
    | { kind: 'no-token'; error: unknown }

/**
 * Connects to the edge and serves the subdomain until `close`. Rejects with
 * a HopwireError when the first connection does not come about; after that a
 * lost connection is taken up again with exponential backoff and jitter.
 */
export async function startEdgeBridge(options: EdgeBridgeOptions): Promise<EdgeBridge> {
    const timing: BridgeTiming = {
        keepaliveIntervalMs: KEEPALIVE_INTERVAL_MS,
        missedPongs: KEEPALIVE_MISSED_PONGS,
        backoffInitialMs: RECONNECT_BACKOFF_MS.initial,
        backoffMaxMs: RECONNECT_BACKOFF_MS.max,
        random: Math.random,
        handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
        ...options.timing,
    }
    const { subdomain, interceptor } = options
    const edge = options.edgeUrl.origin
    // HTTPS_PROXY / HTTP_PROXY and NO_PROXY, read once per tunnel; a proxy URL that cannot be used ends the start here
    const proxy = proxyFor(options.edgeUrl)
    const proto = forwardedProto(options.edgeUrl)

    let token = options.token
    /**
     * True while the current token must not be offered again: the edge refused it (401, 403) or said that it is
     * over (4001). The next attempt starts with a new token
     */
    let stale = false
    /** True while a lost connection was reported and its return was not */
    let reportedLost = false
    let closed = false
    let socket: WebSocket | null = null
    /** The socket of an attempt the edge has not answered yet */
    let pending: WebSocket | null = null
    let keepalive: ReturnType<typeof setInterval> | null = null
    let retry: ReturnType<typeof setTimeout> | null = null
    /** The next renewal of the token on the open socket, ahead of its expiry */
    let renewal: ReturnType<typeof setTimeout> | null = null
    /** Renewals ahead of time in a row for which the control plane could not be reached */
    let renewalFailures = 0
    /** Failed attempts since the last open socket */
    let failures = 0
    /** The tenth of the metered usage cap last reported (from the connect answer, then the frames) */
    let meteredStep = 0
    let meteredMonth: string | null = null
    /** Requests of the current socket by reqId: bodies still arriving and responses still being sent */
    const bodies = new Map<string, BodyQueue>()
    const flights = new Map<string, Flight>()
    /** WebSockets of the current socket by reqId: the ones the local service accepted and the ones still asked for */
    const tunneled = new Map<string, Tunneled>()
    /** WebSockets to the local service that are not read while the socket to the edge has a window of frames unsent */
    const held = new Set<WebSocket>()

    /** Whether metered usage passed a tenth of the cap it was not reported at yet; it counts as reported from now on. */
    const passedStep = (metered: MeteredSnapshot): boolean => {
        if (metered.month !== meteredMonth) {
            meteredMonth = metered.month
            meteredStep = 0
        }
        const step = metered.capMinor > 0 ? Math.min(10, Math.floor((metered.costMinor * 10) / metered.capMinor)) : 0
        if (step <= meteredStep) {
            return false
        }
        meteredStep = step
        return true
    }

    let end: (error: HopwireError) => void = () => {}
    const ended = new Promise<HopwireError>((resolve) => {
        end = resolve
    })

    const connectOnce = (): Promise<Attempt> => {
        const url = new URL(EDGE_CONNECT_PATH, options.edgeUrl)
        url.searchParams.set('subdomain', subdomain)
        // closeTimeout is an option of ws 8.19 and later that its type definitions do not list yet
        const socketOptions: ClientOptions & { closeTimeout: number } = {
            headers: {
                authorization: `Bearer ${token}`,
                ...(options.basicAuth === undefined
                    ? {}
                    : { [BASIC_AUTH_HEADER]: Buffer.from(options.basicAuth, 'utf8').toString('base64') }),
            },
            perMessageDeflate: false,
            handshakeTimeout: timing.handshakeTimeoutMs,
            closeTimeout: CLOSE_HANDSHAKE_TIMEOUT_MS,
            maxPayload: MAX_FRAME_BYTES,
            followRedirects: false,
            // Node's http client and ws take a createConnection that answers through its callback; the ws types
            // only know the synchronous form
            ...(proxy === null
                ? {}
                : { createConnection: proxiedConnection(proxy, url) as unknown as ClientOptions['createConnection'] }),
        }
        const candidate = new WebSocket(url, socketOptions)
        pending = candidate

        return new Promise<Attempt>((resolve) => {
            let publicUrl: string | null = null
            let usage: UsageSnapshot | null = null
            let tokenExpiresInMs: number | null = null
            let keepaliveValue: string | null = null
            candidate.once('upgrade', (response: http.IncomingMessage) => {
                const header = response.headers[PUBLIC_URL_HEADER.toLowerCase()]
                publicUrl = typeof header === 'string' && header !== '' ? header : null
                const usageHeader = response.headers[USAGE_HEADER.toLowerCase()]
                usage = typeof usageHeader === 'string' ? decodeUsageSnapshot(usageHeader) : null
                tokenExpiresInMs = durationOf(response.headers[TOKEN_EXPIRES_IN_HEADER.toLowerCase()])
                const keepaliveHeader = response.headers[KEEPALIVE_HEADER.toLowerCase()]
                keepaliveValue =
                    typeof keepaliveHeader === 'string' && KEEPALIVE_VALUE.test(keepaliveHeader)
                        ? keepaliveHeader
                        : null
            })
            candidate.once('open', () => {
                if (closed) {
                    candidate.terminate()
                    resolve({ kind: 'unreachable', code: 'CLOSED' })
                    return
                }
                // Within the event itself: the first frames may arrive in the same read as the answer to the upgrade
                adopt(candidate, tokenExpiresInMs, keepaliveTexts(keepaliveValue))
                const metered = (usage as UsageSnapshot | null)?.metered
                if (metered !== undefined) {
                    // What was passed before this connection is known from the Usage line; only further steps are told
                    passedStep(metered)
                }
                resolve({ kind: 'open', publicUrl, usage })
            })
            candidate.once('unexpected-response', (_request: http.ClientRequest, response: http.IncomingMessage) => {
                // The edge says in one sentence why it refused; no more of the answer than that is read
                const chunks: Buffer[] = []
                let length = 0
                const done = (): void => {
                    resolve({
                        kind: 'refused',
                        status: response.statusCode ?? 0,
                        body: Buffer.concat(chunks).toString('utf8').trim(),
                    })
                    candidate.terminate()
                }
                response.on('data', (chunk: Buffer) => {
                    if (length < MAX_REFUSAL_BYTES) {
                        chunks.push(chunk.subarray(0, MAX_REFUSAL_BYTES - length))
                        length += chunk.length
                    }
                })
                response.once('end', done)
                response.once('error', done)
                response.once('close', done)
            })
            // Also emitted after one of the outcomes above (a settled promise ignores it), and it stays the error
            // listener of the socket for as long as it lives: its `close` event is what the bridge acts on
            candidate.on('error', (error: Error) => resolve({ kind: 'unreachable', code: errorCode(error) }))
        }).finally(() => {
            if (pending === candidate) {
                pending = null
            }
        })
    }

    /** The sentence for an answer of the edge that no retry can change, null when trying again makes sense. */
    const refusal = (status: number, body = ''): HopwireError | null => {
        if (status === 429) {
            // All tunnels of the organisation's plan are online: the edge names them; trying again changes nothing
            const said = printable(body.split('\n')[0] ?? '').slice(0, 300)
            return new HopwireError(
                said !== ''
                    ? said
                    : `The edge at ${edge} refused the tunnel for ${subdomain} (429): your organisation has all tunnels of its plan online; stop one of them first.`
            )
        }
        if (status === 401) {
            return new HopwireError(
                options.renewToken === undefined
                    ? `The edge at ${edge} refused the token (401); check the token and that it belongs to this edge.`
                    : `The edge at ${edge} refused the token (401), and a new one from the control plane as well; check that this edge belongs to the control plane you are logged in to.`
            )
        }
        if (status === 403) {
            return new HopwireError(
                `The token does not allow the subdomain ${subdomain} (403); use the subdomain the token was issued for.`
            )
        }
        if (status === 400) {
            return new HopwireError(
                `The edge at ${edge} refused the connect request for the subdomain ${subdomain} as malformed (400); check the subdomain and that CLI and edge are the same version.`
            )
        }
        return null
    }

    /**
     * One attempt, and after a 401 or 403 one more with a new token when there is a way to get one: a refused token
     * is not offered a second time. After the edge said that the token is over (4001) the new token is fetched
     * first. Without a new token the edge is not asked at all.
     *
     * The new token is offered right after it was fetched, and that attempt is the answer: a 401 or 403 for it is
     * final, which is the one renewal per refusal. A token that was fetched but could not be judged (the edge was
     * away) and is refused on a later attempt, having grown old in between, is a refusal of its own.
     */
    const connect = async (): Promise<Attempt> => {
        if (!stale) {
            const attempt = await connectOnce()
            const refusedToken = attempt.kind === 'refused' && (attempt.status === 401 || attempt.status === 403)
            if (!refusedToken || options.renewToken === undefined || closed) {
                return attempt
            }
            stale = true
        }
        if (options.renewToken === undefined) {
            return connectOnce()
        }
        try {
            token = await options.renewToken()
        } catch (error) {
            return { kind: 'no-token', error }
        }
        stale = false
        if (closed) {
            // Closed while the token was fetched: no attempt is made for a bridge nobody waits for
            return { kind: 'unreachable', code: 'CLOSED' }
        }
        return connectOnce()
    }

    /** The sentence the bridge gives up with when no new token could be fetched. */
    const withoutToken = (error: unknown): HopwireError =>
        error instanceof HopwireError
            ? error
            : new HopwireError(
                  `No new token could be fetched for the subdomain ${subdomain}, so the edge at ${edge} no longer serves it; start the tunnel again.`
              )

    /**
     * Renews the token of the open socket ahead of its expiry: a new token is fetched and sent to the edge as a
     * frame, and the edge answers with the time the socket now lasts (token_renewed), which sets the next renewal.
     * Without that answer (an edge that does not take the token) nothing follows, and the edge ends the socket
     * with 4001 when the old token runs out.
     */
    const renewAhead = async (on: WebSocket): Promise<void> => {
        const renewToken = options.renewToken
        if (renewToken === undefined || socket !== on || closed) {
            return
        }
        let fresh: string
        try {
            fresh = await renewToken()
        } catch (error) {
            if (socket !== on || closed) {
                return
            }
            if (error instanceof TemporaryError) {
                // The control plane is away for the moment: it is asked again while the token in use still counts
                scheduleRenewal(on, reconnectDelayMs(renewalFailures++, timing))
                return
            }
            // The control plane said no for good (a revoked API token, a released subdomain): the tunnel ends now
            // and not when the edge would close it, so "ended" always means that the subdomain is no longer served
            giveUp(withoutToken(error))
            on.close(1000)
            return
        }
        if (socket !== on || closed) {
            // The socket went away meanwhile; what follows fetches its own token
            return
        }
        renewalFailures = 0
        // Also the token of the next connect request, should the socket be lost
        token = fresh
        await send(on, { type: 'token_renew', token: fresh }).catch(() => {})
    }

    const scheduleRenewal = (on: WebSocket, delayMs: number): void => {
        if (options.renewToken === undefined) {
            return
        }
        cancelRenewal()
        renewal = setTimeout(
            () => {
                renewal = null
                void renewAhead(on)
            },
            // A timer cannot wait longer; a longer wait would run at once
            Math.min(delayMs, MAX_TIMER_MS)
        )
    }

    const cancelRenewal = (): void => {
        if (renewal !== null) {
            clearTimeout(renewal)
            renewal = null
        }
    }

    const adopt = (
        opened: WebSocket,
        tokenExpiresInMs: number | null,
        keepaliveText: { ping: string; pong: string }
    ): void => {
        socket = opened
        failures = 0
        renewalFailures = 0
        if (tokenExpiresInMs !== null) {
            scheduleRenewal(opened, tokenExpiresInMs * RENEW_AFTER_SHARE)
        }
        let missed = 0

        keepalive = setInterval(() => {
            if (missed >= timing.missedPongs) {
                // The edge stopped answering: drop the socket, its close starts the reconnect
                opened.terminate()
                return
            }
            missed++
            if (opened.readyState === WebSocket.OPEN) {
                opened.send(keepaliveText.ping)
            }
        }, timing.keepaliveIntervalMs)

        opened.on('message', (data: Buffer, isBinary: boolean) => {
            if (isBinary) {
                return
            }
            const text = data.toString('utf8')
            if (text === keepaliveText.pong) {
                missed = 0
                return
            }
            let frame: EdgeToCliMessage
            try {
                frame = decodeEdgeToCliMessage(text)
            } catch (error) {
                if (error instanceof ProtocolError) {
                    // Not a frame of this protocol version; nothing to match it to
                    return
                }
                throw error
            }
            handle(opened, frame)
        })
        opened.once('close', (code: number) => lost(opened, code))
    }

    const handle = (from: WebSocket, frame: EdgeToCliMessage): void => {
        switch (frame.type) {
            case 'token_renewed':
                // The edge took the new token: the next one is due when half of its time has passed
                if (from === socket && !closed) {
                    scheduleRenewal(from, frame.expiresInMs * RENEW_AFTER_SHARE)
                }
                return
            case 'limit_reached':
                if (from === socket && !closed) {
                    options.onEvent?.({
                        type: 'limit_reached',
                        meter: frame.meter,
                        resetsInMs: frame.resetsInMs,
                        ...(frame.credit === true ? { credit: true as const } : {}),
                    })
                }
                return
            case 'metered_usage': {
                const metered: MeteredSnapshot = {
                    month: frame.month,
                    currency: frame.currency,
                    costMinor: frame.costMinor,
                    capMinor: frame.capMinor,
                    capped: frame.capped,
                    ...(frame.credit === true ? { credit: true as const } : {}),
                }
                // The cap itself is told by limit_reached
                if (from === socket && !closed && passedStep(metered) && !metered.capped) {
                    options.onEvent?.({ type: 'metered_usage', metered })
                }
                return
            }
            case 'http_request_start': {
                const { reqId } = frame
                if (bodies.has(reqId) || flights.has(reqId) || tunneled.has(reqId)) {
                    return
                }
                let body: BodyQueue | null = null
                if (frame.hasBody) {
                    body = new BodyQueue(
                        // What the local service has taken is reported, so the edge sends no more than a window ahead
                        (bytes) => void send(from, { type: 'http_request_ack', reqId, bytes }).catch(() => {}),
                        () => bodies.delete(reqId)
                    )
                    bodies.set(reqId, body)
                }
                const flight = newFlight()
                flights.set(reqId, flight)
                void serve(from, frame, body, flight).finally(() => {
                    if (flights.get(reqId) === flight) {
                        flights.delete(reqId)
                    }
                })
                return
            }
            case 'http_request_chunk': {
                const body = bodies.get(frame.reqId)
                if (body === undefined) {
                    return
                }
                if (!isBase64(frame.chunkBase64)) {
                    body.fail(new Error('The edge sent a body chunk that is not Base64'))
                    return
                }
                body.push(Buffer.from(frame.chunkBase64, 'base64'))
                return
            }
            case 'http_request_end':
                bodies.get(frame.reqId)?.end()
                return
            case 'http_response_ack': {
                const flight = flights.get(frame.reqId)
                if (flight !== undefined) {
                    flight.acknowledged = Math.max(flight.acknowledged, frame.bytes)
                    flight.wake?.()
                }
                return
            }
            case 'http_request_cancel': {
                // The edge gave the request up: the client went away or the edge stopped waiting
                abort(flights.get(frame.reqId))
                bodies.get(frame.reqId)?.fail(new Error('The edge gave the request up'))
                // Also an upgrade the local service has not answered yet
                const asked = tunneled.get(frame.reqId)
                if (asked !== undefined && asked.upstream === null) {
                    tunneled.delete(frame.reqId)
                    abort(asked.flight)
                }
                return
            }
            case 'ws_open': {
                const { reqId } = frame
                if (bodies.has(reqId) || flights.has(reqId) || tunneled.has(reqId)) {
                    return
                }
                void openSocket(from, frame)
                return
            }
            case 'ws_message':
                deliver(from, frame)
                return
            case 'ws_close': {
                // The public client closed its end, or the edge closed the connection
                const entry = tunneled.get(frame.reqId)
                if (entry === undefined) {
                    return
                }
                tunneled.delete(frame.reqId)
                if (entry.upstream === null) {
                    abort(entry.flight)
                } else {
                    // Read again should it be held back: the closing handshake needs the answer of the service
                    held.delete(entry.upstream)
                    entry.upstream.resume()
                    entry.capture?.closingBy('client')
                    closeLike(entry.upstream, frame.code, frame.reason)
                }
                return
            }
        }
    }

    const newFlight = (): Flight => ({
        aborted: false,
        abandoned: new AbortController(),
        sent: 0,
        acknowledged: 0,
        wake: null,
    })

    /**
     * Sends a frame. When it has left this machine, the WebSockets to the local service that were held back for
     * the socket to the edge are read again, provided the frames waiting to be sent have dropped below half a
     * window.
     */
    const send = async (to: WebSocket, message: CliToEdgeMessage): Promise<void> => {
        await sendFrame(to, message)
        if (held.size > 0 && to.bufferedAmount <= FLOW_WINDOW_BYTES / 2) {
            for (const upstream of held) {
                upstream.resume()
            }
            held.clear()
        }
    }

    /**
     * ws_open: a public client asks for a WebSocket. The interceptor asks the local service. With its 101 the
     * edge is told (ws_accept, with the subprotocol the service chose) and upgrades the client; any other answer
     * goes back like the response to a request, and the client gets that instead of an upgrade.
     */
    const openSocket = async (to: WebSocket, frame: Extract<EdgeToCliMessage, { type: 'ws_open' }>): Promise<void> => {
        const { reqId } = frame
        const entry: Tunneled = { flight: newFlight(), upstream: null, capture: null, arriving: null, unreported: 0 }
        tunneled.set(reqId, entry)
        /** False once the edge took the upgrade back or its socket is gone */
        const wanted = (): boolean => tunneled.get(reqId) === entry && !entry.flight.aborted

        let outcome: InterceptedUpgrade
        try {
            outcome = await interceptor.upgrade({
                path: frame.path,
                headers: withForwardedHeaders(frame.headers, proto),
                source: 'public_edge',
                signal: entry.flight.abandoned.signal,
            })
        } catch {
            if (wanted()) {
                tunneled.delete(reqId)
                await send(to, {
                    type: 'http_response_error',
                    reqId,
                    status: 502,
                    message: 'Hopwire: the request could not be forwarded',
                }).catch(() => {})
            }
            return
        }

        if (!outcome.accepted) {
            // An ordinary answer; from here on the upgrade is a request that is being answered
            const { response } = outcome
            const flight = entry.flight
            if (tunneled.get(reqId) === entry) {
                tunneled.delete(reqId)
                flights.set(reqId, flight)
            }
            await answer(to, reqId, flight, async () => response).finally(() => {
                if (flights.get(reqId) === flight) {
                    flights.delete(reqId)
                }
            })
            return
        }

        const upstream = outcome.socket
        if (!wanted()) {
            upstream.terminate()
            return
        }
        entry.upstream = upstream
        entry.capture = outcome.capture
        void send(to, { type: 'ws_accept', reqId, protocol: outcome.protocol, headers: outcome.headers }).catch(
            () => {}
        )

        upstream.on('message', (data: Buffer, isBinary: boolean) => {
            if (tunneled.get(reqId) !== entry) {
                return
            }
            // In pieces of a chunk, like a body: one frame stays small whatever the message
            let offset = 0
            do {
                const piece = data.subarray(offset, offset + CHUNK_SIZE_BYTES)
                const first = offset === 0
                offset += piece.length
                void send(to, {
                    type: 'ws_message',
                    reqId,
                    binary: isBinary,
                    dataBase64: piece.toString('base64'),
                    first,
                    final: offset >= data.length,
                }).catch(() => {})
            } while (offset < data.length)
            // A service that sends faster than the frames leave is not read until they have
            if (to.bufferedAmount > FLOW_WINDOW_BYTES) {
                upstream.pause()
                held.add(upstream)
            }
        })
        onceClosed(upstream, (code, reason) => {
            held.delete(upstream)
            if (tunneled.get(reqId) !== entry) {
                // Closed from the other side: the edge knows
                return
            }
            tunneled.delete(reqId)
            void send(to, { type: 'ws_close', reqId, code, reason: closeReason(reason) }).catch(() => {})
        })
        // Paused by the interceptor until somebody listens
        upstream.resume()
    }

    /** ws_message: one piece of a message of the public client; the whole message goes to the local service. */
    const deliver = (from: WebSocket, frame: WsMessageFrame): void => {
        const { reqId } = frame
        const entry = tunneled.get(reqId)
        const upstream = entry?.upstream ?? null
        if (entry === undefined || upstream === null) {
            return
        }
        /** The connection cannot go on: both ends are closed with the code */
        const end = (code: number): void => {
            tunneled.delete(reqId)
            held.delete(upstream)
            upstream.resume()
            entry.capture?.closingBy('hopwire')
            closeLike(upstream, code, '')
            void send(from, { type: 'ws_close', reqId, code, reason: '' }).catch(() => {})
        }

        if (!isBase64(frame.dataBase64) || frame.first !== (entry.arriving === null)) {
            // Not Base64, a piece without a beginning, or a beginning inside another message
            end(WS_CLOSE.internalError)
            return
        }
        const arriving = entry.arriving ?? { binary: frame.binary, pieces: [], bytes: 0 }
        const piece = Buffer.from(frame.dataBase64, 'base64')
        arriving.pieces.push(piece)
        arriving.bytes += piece.length
        if (arriving.bytes > WS_MESSAGE_MAX_BYTES) {
            end(WS_CLOSE.messageTooBig)
            return
        }
        if (!frame.final) {
            entry.arriving = arriving
            return
        }
        entry.arriving = null
        // Counted the way the edge counted it when it sent the message: payload plus the fixed amount per message
        const bytes = webSocketMessageCost(arriving.bytes)
        const message = Buffer.concat(arriving.pieces)
        entry.capture?.inbound(message, arriving.binary)
        upstream.send(message, { binary: arriving.binary }, (error) => {
            if (error || tunneled.get(reqId) !== entry) {
                return
            }
            // What the local service took is reported, which is what lets the edge go on sending for this client
            entry.unreported += bytes
            if (entry.unreported >= FLOW_ACK_BYTES) {
                void send(from, { type: 'ws_ack', reqId, bytes: entry.unreported }).catch(() => {})
                entry.unreported = 0
            }
        })
    }

    /** Nobody wants the response any more: nothing more is sent, and the request ends at the local service. */
    const abort = (flight: Flight | undefined): void => {
        if (flight !== undefined && !flight.aborted) {
            flight.aborted = true
            // Ends the request whatever it waits for: the answer of the service, more of it, or room for its body
            flight.abandoned.abort()
            flight.wake?.()
        }
    }

    /** Runs one public request through the interceptor and sends the response back as frames. */
    const serve = (
        to: WebSocket,
        frame: Extract<EdgeToCliMessage, { type: 'http_request_start' }>,
        body: BodyQueue | null,
        flight: Flight
    ): Promise<void> =>
        answer(to, frame.reqId, flight, () =>
            interceptor.forward({
                method: frame.method,
                path: frame.path,
                headers: withForwardedHeaders(frame.headers, proto),
                body,
                source: 'public_edge',
                signal: flight.abandoned.signal,
            })
        )

    /** Sends the response `respond` produces back as frames: start, the body in chunks within the window, end. */
    const answer = async (
        to: WebSocket,
        reqId: string,
        flight: Flight,
        respond: () => Promise<InterceptedResponse>
    ): Promise<void> => {
        try {
            const response = await respond()
            if (!flight.aborted) {
                await send(to, {
                    type: 'http_response_start',
                    reqId,
                    status: response.status,
                    headers: response.headers,
                })
            }
            // Leaving the loop early ends the answer of the local service, so nothing is read for a lost socket
            for await (const chunk of response.body) {
                if (flight.aborted) {
                    break
                }
                for (let offset = 0; offset < chunk.length && !flight.aborted; offset += CHUNK_SIZE_BYTES) {
                    // No more than a window ahead of what the public client has taken from the edge
                    while (!flight.aborted && flight.sent - flight.acknowledged >= FLOW_WINDOW_BYTES) {
                        await new Promise<void>((resolve) => {
                            flight.wake = resolve
                        })
                    }
                    if (flight.aborted) {
                        break
                    }
                    const piece = chunk.subarray(offset, offset + CHUNK_SIZE_BYTES)
                    await send(to, { type: 'http_response_chunk', reqId, chunkBase64: piece.toString('base64') })
                    flight.sent += piece.length
                }
                if (flight.aborted) {
                    break
                }
            }
            if (!flight.aborted) {
                await send(to, { type: 'http_response_end', reqId })
            }
        } catch {
            if (!flight.aborted) {
                // Before the start the edge answers with this status, after it the edge breaks the body off
                await send(to, {
                    type: 'http_response_error',
                    reqId,
                    status: 502,
                    message: 'Hopwire: the request could not be forwarded',
                }).catch(() => {})
            }
            // Also when a frame could not be sent before the answer was read at all (a socket that is closing):
            // the request ends at the local service instead of keeping its connection there
            flight.abandoned.abort()
            // No end of the request body is waited for after an answer that failed: what is held for it is let go
            bodies.get(reqId)?.fail(new Error('The answer to the request failed'))
        }
    }

    /** The socket is gone: its requests fail on this side too, then the reason decides what follows. */
    const lost = (gone: WebSocket, code: number): void => {
        if (socket !== gone) {
            return
        }
        socket = null
        if (keepalive !== null) {
            clearInterval(keepalive)
            keepalive = null
        }
        cancelRenewal()
        failInFlight()
        if (closed) {
            return
        }

        if (code === CLOSE_CODE_IDLE) {
            giveUp(
                new HopwireError(
                    `The edge closed the tunnel for ${subdomain} after 24 hours without a request, as the plan of your organisation does; start Hopwire again to reconnect it.`
                )
            )
            return
        }
        if (code === CLOSE_CODE_BLOCKED) {
            giveUp(
                new HopwireError(
                    `The edge closed the tunnel for ${subdomain}: Hopwire blocked this address. Write to Hopwire support if you think this is a mistake.`
                )
            )
            return
        }
        if (code === CLOSE_CODE_REPLACED) {
            giveUp(
                new HopwireError(
                    `Another tunnel connected for the subdomain ${subdomain} and replaced this one; stop one of the two or use another subdomain.`
                )
            )
            return
        }
        if (code === CLOSE_CODE_TOKEN_EXPIRED) {
            if (options.renewToken === undefined) {
                giveUp(
                    new HopwireError(
                        `The edge at ${edge} closed the tunnel because its token expired or was revoked; start the tunnel again with a valid token.`
                    )
                )
                return
            }
            // No new token reached the edge before the old one ran out: the tunnel comes back at once with one
            stale = true
            reconnect(0)
            return
        }
        retryLater()
    }

    /** The next attempt after a wait. The loss is reported once, not with every attempt that fails. */
    const retryLater = (): void => {
        const retryInMs = backoff()
        if (!reportedLost) {
            reportedLost = true
            options.onEvent?.({ type: 'disconnected', retryInMs })
        }
        reconnect(retryInMs)
    }

    const backoff = (): number => reconnectDelayMs(failures++, timing)

    const reconnect = (delayMs: number): void => {
        retry = setTimeout(() => {
            retry = null
            void connect().then((attempt) => {
                if (closed) {
                    return
                }
                if (attempt.kind === 'open') {
                    // A tunnel that came back at once with a new token was never reported as lost
                    if (reportedLost) {
                        reportedLost = false
                        options.onEvent?.({ type: 'reconnected' })
                    }
                    return
                }
                if (attempt.kind === 'no-token' && !(attempt.error instanceof TemporaryError)) {
                    // The control plane said no for good (a revoked API token, a released subdomain)
                    giveUp(withoutToken(attempt.error))
                    return
                }
                const final = attempt.kind === 'refused' ? refusal(attempt.status, attempt.body) : null
                if (final !== null) {
                    giveUp(final)
                    return
                }
                // Also for a token that could not be fetched right now: it is asked for again before the edge is
                retryLater()
            })
        }, delayMs)
    }

    const giveUp = (error: HopwireError): void => {
        closed = true
        cancelRenewal()
        end(error)
    }

    const failInFlight = (): void => {
        for (const flight of flights.values()) {
            abort(flight)
        }
        for (const body of [...bodies.values()]) {
            body.fail(new Error('The connection to the edge was lost'))
        }
        // The tunnel is gone under every WebSocket it carried: the local service is told so
        for (const entry of tunneled.values()) {
            if (entry.upstream === null) {
                abort(entry.flight)
            } else {
                entry.upstream.resume()
                entry.capture?.closingBy('hopwire')
                closeLike(entry.upstream, WS_CLOSE.goingAway, 'Hopwire: tunnel connection lost')
            }
        }
        tunneled.clear()
        held.clear()
    }

    // A start that is stopped gives up its attempt, or the socket when the edge had just accepted it
    const stopStart = (): void => {
        closed = true
        cancelRenewal()
        pending?.terminate()
        socket?.terminate()
    }
    options.signal?.throwIfAborted()
    options.signal?.addEventListener('abort', stopStart, { once: true })
    const first = await connect()
    options.signal?.removeEventListener('abort', stopStart)
    options.signal?.throwIfAborted()

    if (first.kind === 'refused') {
        throw (
            refusal(first.status, first.body) ??
            new HopwireError(
                `The edge at ${edge} answered ${first.status} instead of accepting the tunnel; check the edge URL.`
            )
        )
    }
    if (first.kind === 'no-token') {
        throw withoutToken(first.error)
    }
    if (first.kind === 'unreachable') {
        throw new HopwireError(
            proxy !== null && first.code.startsWith('PROXY_')
                ? `The edge at ${edge} cannot be reached${throughProxy(proxy)}: ${proxyHint(first.code)}`
                : `The edge at ${edge} cannot be reached${throughProxy(proxy)} (${first.code}); check the edge URL and that the edge is running.`
        )
    }

    return {
        publicUrl: first.publicUrl,
        usage: first.usage,
        ended,
        async close(): Promise<void> {
            closed = true
            if (retry !== null) {
                clearTimeout(retry)
                retry = null
            }
            cancelRenewal()
            const open = socket
            if (open === null) {
                return
            }
            await new Promise<void>((resolve) => {
                const giveUpWaiting = setTimeout(() => open.terminate(), CLOSE_TIMEOUT_MS)
                open.once('close', () => {
                    clearTimeout(giveUpWaiting)
                    resolve()
                })
                open.close(1000)
            })
        },
    }
}

/**
 * Wait before the next attempt after `failures` failed ones: the step doubles from the initial value up to the
 * maximum, and jitter picks a point between half of the step and the whole step, so that many tunnels that lost the
 * same edge do not return at the same instant.
 */
export function reconnectDelayMs(
    failures: number,
    timing: Pick<BridgeTiming, 'backoffInitialMs' | 'backoffMaxMs' | 'random'>
): number {
    const step = Math.min(timing.backoffMaxMs, timing.backoffInitialMs * 2 ** Math.min(failures, 30))
    return Math.round(step * (0.5 + timing.random() / 2))
}

/** What the public client spoke to the edge: an edge reached over wss serves its tunnels over https. */
export function forwardedProto(edgeUrl: URL): 'http' | 'https' {
    return edgeUrl.protocol === 'wss:' ? 'https' : 'http'
}

/** A response on its way to the edge. */
interface Flight {
    /** True once nobody wants the response: its socket is gone or the edge gave the request up */
    aborted: boolean
    /** Fires with `aborted`; it is the signal of the request at the interceptor */
    abandoned: AbortController
    /** Body bytes sent, and body bytes the edge reported as taken by the public client */
    sent: number
    acknowledged: number
    /** Resumes the sender when it waits for the window to open */
    wake: (() => void) | null
}

/** A public client's WebSocket on its way through the bridge. */
interface Tunneled {
    /** The upgrade while the local service has not answered it; its signal takes the upgrade back */
    flight: Flight
    /** The WebSocket to the local service once it accepted, null before */
    upstream: WebSocket | null
    /** The recorder of its messages once it accepted, null before */
    capture: WsCapture | null
    /** The message of the client that is arriving in pieces */
    arriving: { binary: boolean; pieces: Buffer[]; bytes: number } | null
    /** Bytes the local service took that the edge was not told of yet */
    unreported: number
}

/** What the edge may name as the text of this socket's keepalive. */
const KEEPALIVE_VALUE = /^[0-9A-Za-z-]{1,64}$/

/** What the bridge sets on every public request, whatever the client sent */
const FORWARDED_HEADERS = new Set(['x-forwarded-host', 'x-forwarded-proto'])

/**
 * The headers of a public request as the local service gets them: Host
 * unchanged, plus X-Forwarded-Host and X-Forwarded-Proto. Values a client
 * sent under these names are replaced, so the service can rely on them.
 */
function withForwardedHeaders(headers: HeaderList, proto: 'http' | 'https'): HeaderList {
    const forwarded: HeaderList = []
    for (const [name, value] of headers) {
        const lower = name.toLowerCase()
        if (FORWARDED_HEADERS.has(lower)) {
            continue
        }
        if (lower === 'connection') {
            // A header named in Connection is removed on the way to the local service. A client that names these
            // two would have them removed after they were set here, so they are taken out of Connection
            const tokens = value.split(',').filter((token) => !FORWARDED_HEADERS.has(token.trim().toLowerCase()))
            if (tokens.some((token) => token.trim() !== '')) {
                forwarded.push([name, tokens.join(',')])
            }
            continue
        }
        forwarded.push([name, value])
    }
    const host = getHeader(headers, 'host')
    if (host !== undefined) {
        forwarded.push(['x-forwarded-host', host])
    }
    forwarded.push(['x-forwarded-proto', proto])
    return forwarded
}

/** Resolves when the frame was handed to the network, so a slow connection slows the sender down. */
function sendFrame(socket: WebSocket, message: CliToEdgeMessage): Promise<void> {
    return new Promise((resolve, reject) => {
        if (socket.readyState !== WebSocket.OPEN) {
            reject(new Error('The connection to the edge is closed'))
            return
        }
        socket.send(encodeMessage(message), (error) => (error ? reject(error) : resolve()))
    })
}

/**
 * Most bytes of a request body that may wait in the bridge for the reader. The edge sends a piece while fewer than
 * FLOW_WINDOW_BYTES are unacknowledged, and a piece is up to CHUNK_SIZE_BYTES, so it can have just under a window
 * and a chunk on the way. What waits here is never more than what is unacknowledged: an acknowledgement reports only
 * bytes the reader has taken out.
 */
export const REQUEST_BODY_HELD_MAX_BYTES = FLOW_WINDOW_BYTES + CHUNK_SIZE_BYTES

/**
 * The body of a public request as it arrives in chunk frames. The
 * interceptor reads it as an async iterable; it ends with the end frame and
 * fails when the socket is lost or the edge gave the request up. What the
 * reader has taken is reported, which is what lets the edge send more.
 * A reader that leaves before the end settles it as well. Exported for its tests.
 */
export class BodyQueue implements AsyncIterable<Uint8Array> {
    private readonly chunks: Uint8Array[] = []
    /** Bytes in `chunks`: what arrived and the reader has not taken yet */
    private buffered = 0
    private finished = false
    private error: Error | null = null
    private wake: (() => void) | null = null
    /** Bytes the reader has taken, and the count last reported */
    private taken = 0
    private acknowledged = 0

    constructor(
        /** Called with the total of bytes taken, at the latest every FLOW_ACK_BYTES */
        private readonly onTaken: (bytes: number) => void,
        /** Called once no more frames are expected */
        private readonly onSettled: () => void
    ) {}

    push(chunk: Uint8Array): void {
        if (this.finished || this.error !== null) {
            return
        }
        this.chunks.push(chunk)
        this.buffered += chunk.length
        if (this.buffered > REQUEST_BODY_HELD_MAX_BYTES) {
            // An edge keeps to the window, which the acknowledgements open only as the reader takes the body; one
            // that sends more is not held in memory
            this.chunks.length = 0
            this.buffered = 0
            this.fail(new Error('The edge sent more of the request body than the flow control window allows'))
            return
        }
        this.wake?.()
    }

    end(): void {
        if (this.finished || this.error !== null) {
            return
        }
        this.finished = true
        this.settle()
    }

    fail(error: Error): void {
        if (this.finished || this.error !== null) {
            return
        }
        this.error = error
        this.settle()
    }

    async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
        try {
            for (;;) {
                const chunk = this.chunks.shift()
                if (chunk !== undefined) {
                    this.buffered -= chunk.length
                    yield chunk
                    // Asked for the next one: the reader is done with this chunk
                    this.taken += chunk.length
                    if (this.taken - this.acknowledged >= FLOW_ACK_BYTES && this.error === null) {
                        this.acknowledged = this.taken
                        this.onTaken(this.taken)
                    }
                } else if (this.error !== null) {
                    throw this.error
                } else if (this.finished) {
                    return
                } else {
                    await new Promise<void>((resolve) => {
                        this.wake = resolve
                    })
                    this.wake = null
                }
            }
        } finally {
            // A reader that leaves before the end takes no more: what is held is let go and later frames are ignored
            if (!this.finished && this.error === null) {
                this.chunks.length = 0
                this.buffered = 0
                this.fail(new Error('The reader of the request body left'))
            }
        }
    }

    private settle(): void {
        this.onSettled()
        this.wake?.()
    }
}

/** The milliseconds a header of the edge names, null when it is missing or no whole number. */
function durationOf(header: string | string[] | undefined): number | null {
    if (typeof header !== 'string' || !/^\d{1,15}$/.test(header)) {
        return null
    }
    return Number(header)
}

function errorCode(error: unknown): string {
    if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
        return error.code
    }
    // ws reports its handshake timeout as a plain Error
    if (error instanceof Error && error.message.includes('timed out')) {
        return 'TIMEOUT'
    }
    return 'UNKNOWN'
}

/** What to check when the proxy step failed, by its code (outbound-proxy.ts). */
export function proxyHint(code: string): string {
    if (code === 'PROXY_407') {
        return 'the proxy asks for credentials (407); put them into the proxy URL (http://user:password@host:port).'
    }
    if (code === 'PROXY_403' || code === 'PROXY_405') {
        return `the proxy refused the tunnel (${code.slice(6)}); ask whoever runs it to allow CONNECT to the edge on port 443.`
    }
    if (code === 'PROXY_TIMEOUT') {
        return 'the proxy did not open a tunnel in time; check the proxy URL and your connection.'
    }
    if (/^PROXY_\d+$/.test(code)) {
        return `the proxy answered ${code.slice(6)} instead of opening a tunnel; check the proxy URL, or set NO_PROXY for the edge if it is reached directly.`
    }
    return `the proxy cannot be reached (${code.slice(6)}); check the proxy URL and that the proxy is running.`
}
