import { randomUUID } from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import { WebSocket, type ClientOptions } from 'ws'
import {
    BODY_CAPTURE_LIMIT_BYTES,
    EXCHANGE_ID_HEADER,
    WS_MESSAGE_MAX_BYTES,
    getHeader,
    headerListFromRaw,
    headerListToRaw,
    offeredSubprotocols,
    withoutHandshakeHeaders,
    withoutHopByHopHeaders,
    type CapturedExchange,
    type ExchangeSource,
    type HeaderList,
    type LogBlock,
} from '@hopwire/protocol'
import { BodyCapture } from './body-capture.js'
import type { InFlightExchanges } from './log-follow.js'
import { WS_CLOSE_TIMEOUT_MS } from './websocket.js'
import { NO_WS_CAPTURE, captureWebSocket, type WsCapture, type WsCaptureLimits } from './ws-capture.js'

/** A request on its way to the local service, whichever plane it came from. */
export interface InboundRequest {
    method: string
    /** Path including the query string */
    path: string
    headers: HeaderList
    /** null when the request has no body */
    body: AsyncIterable<Uint8Array> | null
    source: ExchangeSource
    /** Id of the exchange this request replays; set together with source `replay` */
    replayOf?: string
    /**
     * Fires when nobody waits for the answer any more. The request to the local service is then ended, whatever
     * it was waiting for; `forward` rejects with a RequestAbandonedError when it had not returned yet, the body of
     * the answer breaks off when it had. Such an exchange is not logged.
     */
    signal?: AbortSignal
}

/** Thrown by `forward` when the signal of the request fired before the local service had answered. */
export class RequestAbandonedError extends Error {
    constructor() {
        super('The request was given up before the local service answered')
        this.name = 'RequestAbandonedError'
    }
}

export interface InterceptedResponse {
    status: number
    headers: HeaderList
    /**
     * Must be consumed; the exchange is logged when it ends. Only when the
     * local service answered before the request body was through, the log
     * entry follows once the rest of that body was read.
     */
    body: AsyncIterable<Buffer>
    /**
     * Settles once the exchange is in the log. Resolves with null when it was
     * not logged: the body was abandoned or broke off, or the append failed.
     * Never rejects.
     */
    completed: Promise<CapturedExchange | null>
}

/** A client's request for a WebSocket on its way to the local service, whichever plane it came from. */
export interface InboundUpgrade {
    /** Path including the query string */
    path: string
    /** The headers of the client's upgrade request, as they came in */
    headers: HeaderList
    source: ExchangeSource
    /** Id of the exchange this WebSocket replays; set together with source `replay` */
    replayOf?: string
    /**
     * Fires when the client no longer waits for the answer to its upgrade. The handshake with the local service is
     * then given up and `upgrade` rejects with a RequestAbandonedError; nothing is logged. Once `upgrade` has
     * returned an open socket the signal has no effect: the socket is the caller's to close.
     */
    signal?: AbortSignal
}

export type InterceptedUpgrade =
    | {
          accepted: true
          /**
           * The WebSocket to the local service, open and paused so that no message is lost: the caller attaches its
           * listeners and then calls `resume`. The caller closes it.
           */
          socket: WebSocket
          /** The subprotocol the local service chose among the ones the client offered, null for none */
          protocol: string | null
          /** What the service set on its 101 next to the handshake (Set-Cookie and the like), for the client's 101 */
          headers: HeaderList
          /** Settles once the handshake is in the log, with null when the append failed. Never rejects. */
          completed: Promise<CapturedExchange | null>
          /**
           * Records the messages (phase 11): the caller reports every client message it sends to `socket` and who
           * closes it. Records nothing with --no-ws-capture.
           */
          capture: WsCapture
      }
    /** The service answered with another status, or cannot be reached: an ordinary answer, logged like one */
    | { accepted: false; response: InterceptedResponse }

export interface InterceptorOptions {
    /** Origin of the local service, for example http://127.0.0.1:3000 */
    target: URL
    serviceName: string
    /** The traffic log: exchanges, and the blocks of recorded WebSocket messages */
    log: { append(block: LogBlock): Promise<void> }
    captureLimitBytes?: number
    /** False for --no-ws-capture: the handshake of a WebSocket is logged, its messages are not. Default true */
    captureWebSocketMessages?: boolean
    /** Limits of recorded WebSocket messages; a test passes small ones */
    webSocketCaptureLimits?: WsCaptureLimits
    /** --allow-agents: every exchange is marked for teammates' coding agents (agents: true, decision 140) */
    allowAgents?: boolean
    /**
     * The exchanges of this service in flight, for linking the entries of its log files (phase 15): every exchange
     * is reported from its start until it is in the log or given up
     */
    inFlight?: InFlightExchanges
    /**
     * capture.logRequestId (decision 144): every request forwarded to the local service carries
     * X-Hopwire-Exchange-Id with the id of its exchange; the logged request stays as the client sent it
     */
    logRequestId?: boolean
    /** Called after an exchange was appended to the log. */
    onExchange?: (exchange: CapturedExchange) => void
    /** Called when appending to the log failed. Proxying is not affected. */
    onLogError?: (error: unknown) => void
}

export interface Interceptor {
    forward(request: InboundRequest): Promise<InterceptedResponse>
    /**
     * A client asks for a WebSocket. A real WebSocket is opened to the local service with the path, the headers
     * that are not part of one hop's handshake (Host, Origin, cookies, ...) and the subprotocols the client
     * offered. The opening handshake is logged as one exchange with status 101, the headers of both sides, empty
     * bodies and the time until the 101; the messages that follow are recorded in batches after it, unless
     * captureWebSocketMessages is false. A service that answers
     * anything else is passed on and logged like a request, and one that cannot be reached is a 502.
     */
    upgrade(request: InboundUpgrade): Promise<InterceptedUpgrade>
}

/**
 * The single place every inbound request and every inbound WebSocket passes
 * through: it forwards the request to the local service, streams the
 * response back, measures the duration, keeps a capped copy of both bodies
 * and appends the exchange to the traffic log. Bodies above the cap are
 * still proxied in full.
 */
export function createInterceptor(options: InterceptorOptions): Interceptor {
    const { target, serviceName, log } = options
    const limit = options.captureLimitBytes ?? BODY_CAPTURE_LIMIT_BYTES

    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
        throw new Error('The local target must be an http or https URL')
    }

    /** What every exchange starts with: the clock, the two capped copies and the way into the log. */
    const begin = (request: Pick<InboundRequest, 'method' | 'path' | 'headers' | 'source' | 'replayOf'>) => {
        // Known ahead, so the messages of a WebSocket can name their handshake before it is in the log
        const id = randomUUID()
        const timestamp = Date.now()
        const startedAt = performance.now()
        const requestCapture = new BodyCapture(limit)
        const responseCapture = new BodyCapture(limit)

        let settle: (exchange: CapturedExchange | null) => void = () => {}
        const completed = new Promise<CapturedExchange | null>((resolve) => {
            settle = resolve
        })
        const ended = options.inFlight?.begin(id)
        if (ended !== undefined) {
            void completed.then(ended)
        }

        /** Logs the exchange once the request body was read; the duration ends with the response. */
        const record = async (
            status: number,
            headers: HeaderList,
            requestBodyRead: Promise<boolean>
        ): Promise<void> => {
            const durationMs = Math.round(performance.now() - startedAt)
            const requestBodyWhole = await requestBodyRead
            const exchange: CapturedExchange = {
                id,
                timestamp,
                serviceName,
                source: request.source,
                ...(request.replayOf === undefined ? {} : { replayOf: request.replayOf }),
                ...(options.allowAgents === true ? { agents: true as const } : {}),
                request: {
                    method: request.method,
                    path: request.path,
                    headers: request.headers,
                    bodyBase64: requestCapture.toBase64(),
                    // A body that broke off before its end is not the whole request either
                    bodyTruncated: requestCapture.truncated || !requestBodyWhole,
                },
                response: {
                    status,
                    headers,
                    bodyBase64: responseCapture.toBase64(),
                    bodyTruncated: responseCapture.truncated,
                    durationMs,
                },
            }

            try {
                await log.append(exchange)
            } catch (error) {
                options.onLogError?.(error)
                settle(null)
                return
            }
            options.onExchange?.(exchange)
            settle(exchange)
        }

        return { id, requestCapture, responseCapture, completed, settle, record }
    }

    /** The request as it goes to the local service: with capture.logRequestId it names its exchange. */
    function withExchangeId<T extends { headers: HeaderList }>(request: T, id: string): T {
        if (options.logRequestId !== true) {
            return request
        }
        const name = EXCHANGE_ID_HEADER.toLowerCase()
        // A client cannot choose the id the service logs
        const headers: HeaderList = request.headers.filter(([header]) => header.toLowerCase() !== name)
        headers.push([EXCHANGE_ID_HEADER, id])
        return { ...request, headers }
    }

    return {
        async forward(request: InboundRequest): Promise<InterceptedResponse> {
            const { id, requestCapture, responseCapture, completed, settle, record: recordAfter } = begin(request)

            const sent = sendUpstream(target, withExchangeId(request, id), requestCapture)
            const record = (status: number, headers: HeaderList): Promise<void> =>
                recordAfter(status, headers, sent.requestBody.read)

            let upstream: http.IncomingMessage
            try {
                upstream = await sent.response
            } catch (error) {
                if (request.signal?.aborted === true) {
                    // Not a service that is down: the request was taken back, so there is no exchange to log
                    settle(null)
                    throw new RequestAbandonedError()
                }
                // Still sending the body when the connection went: the service gave up on the request, it is not down
                return unreachableResponse(error, !sent.requestBody.settled, responseCapture, record, completed)
            }

            const answer = upstream
            if (request.signal?.aborted === true) {
                // Given up in the moment the answer arrived: nobody reads it
                answer.destroy()
                settle(null)
                throw new RequestAbandonedError()
            }
            // A body nobody ever starts to read has no `finally` that could end the answer, so a request that is
            // given up ends it from here: the connection to the local service is closed and nothing is logged
            const abandon = (): void => {
                answer.destroy()
                settle(null)
            }
            request.signal?.addEventListener('abort', abandon, { once: true })

            const status = upstream.statusCode ?? 502
            const headers = withoutHopByHopHeaders(headerListFromRaw(upstream.rawHeaders))

            async function* body(): AsyncGenerator<Buffer> {
                let finished = false
                try {
                    for await (const chunk of upstream as AsyncIterable<Buffer>) {
                        responseCapture.push(chunk)
                        yield chunk
                    }
                    finished = true
                } finally {
                    request.signal?.removeEventListener('abort', abandon)
                    if (!finished) {
                        upstream.destroy()
                        settle(null)
                    } else if (sent.requestBody.settled) {
                        await record(status, headers)
                    } else {
                        // The service answered without taking the whole request body. The answer must not wait
                        // for a client that stops sending once it has it, so the log entry follows on its own.
                        sent.requestBody.stopForwarding()
                        void record(status, headers).catch(() => settle(null))
                    }
                }
            }

            return { status, headers, body: body(), completed }
        },

        async upgrade(request: InboundUpgrade): Promise<InterceptedUpgrade> {
            const { id, responseCapture, completed, settle, record: recordAfter } = begin({ ...request, method: 'GET' })
            // An upgrade request has no body
            const record = (status: number, headers: HeaderList): Promise<void> =>
                recordAfter(status, headers, Promise.resolve(true))

            let answer: UpstreamHandshake
            try {
                answer = await openUpstreamSocket(target, withExchangeId(request, id))
            } catch (error) {
                if (request.signal?.aborted === true) {
                    settle(null)
                    throw new RequestAbandonedError()
                }
                return {
                    accepted: false,
                    response: unreachableResponse(error, false, responseCapture, record, completed),
                }
            }

            if (request.signal?.aborted === true) {
                // Given up in the moment the answer arrived: nobody takes the socket or reads the answer
                answer.socket.terminate()
                answer.response.destroy()
                settle(null)
                throw new RequestAbandonedError()
            }

            if (answer.accepted) {
                const answered = headerListFromRaw(answer.response.rawHeaders)
                // Logged as the service answered, with its Upgrade and handshake headers. Not awaited: the client
                // has its WebSocket while the entry is written
                void record(101, withoutHopByHopHeaders(answered, [], true)).catch(() => settle(null))
                const capture =
                    options.captureWebSocketMessages === false
                        ? NO_WS_CAPTURE
                        : captureWebSocket({
                              socket: answer.socket,
                              exchangeId: id,
                              handshake: completed,
                              append: (block) => log.append(block),
                              onLogError: options.onLogError,
                              limits: options.webSocketCaptureLimits,
                          })
                return {
                    accepted: true,
                    socket: answer.socket,
                    protocol: answer.socket.protocol === '' ? null : answer.socket.protocol,
                    headers: withoutHandshakeHeaders(answered),
                    completed,
                    capture,
                }
            }

            // Any other answer is an ordinary response: passed on, captured and logged like one
            const { response: refusal, socket } = answer
            const status = refusal.statusCode ?? 502
            const headers = withoutHopByHopHeaders(headerListFromRaw(refusal.rawHeaders))
            const abandon = (): void => {
                socket.terminate()
                refusal.destroy()
                settle(null)
            }
            request.signal?.addEventListener('abort', abandon, { once: true })

            async function* body(): AsyncGenerator<Buffer> {
                let finished = false
                try {
                    for await (const chunk of refusal as AsyncIterable<Buffer>) {
                        responseCapture.push(chunk)
                        yield chunk
                    }
                    finished = true
                } finally {
                    request.signal?.removeEventListener('abort', abandon)
                    // The handshake is over either way; this also ends an answer that was not read to its end
                    socket.terminate()
                    if (finished) {
                        await record(status, headers)
                    } else {
                        refusal.destroy()
                        settle(null)
                    }
                }
            }

            return { accepted: false, response: { status, headers, body: body(), completed } }
        },
    }
}

/** How the local service answered the request for a WebSocket. */
type UpstreamHandshake =
    /** With 101: the socket is open and paused */
    | { accepted: true; socket: WebSocket; response: http.IncomingMessage }
    /** With anything else; `response` is that answer, its body not read yet */
    | { accepted: false; socket: WebSocket; response: http.IncomingMessage }

/**
 * A path the handshake request can carry: it starts with a slash and has nothing but visible ASCII. The request head
 * is written as latin1, which cuts a code unit above 0xFF to its low byte (U+010D would become CR), and Node's own
 * check of the path is bypassed by setting it in `finishRequest`.
 */
function isSendablePath(path: string): boolean {
    if (!path.startsWith('/')) {
        return false
    }
    for (let index = 0; index < path.length; index++) {
        const code = path.charCodeAt(index)
        if (code <= 0x20 || code >= 0x7f) {
            return false
        }
    }
    return true
}

/**
 * Opens a WebSocket to the local service the way the client asked for one: same path and query, the client's
 * headers except the ones that belong to a single hop or its handshake, and the subprotocols it offered. Extensions
 * are not negotiated. Rejects when the service cannot be reached or the handshake fails, and with a
 * RequestAbandonedError when the signal fires first.
 */
function openUpstreamSocket(target: URL, request: InboundUpgrade): Promise<UpstreamHandshake> {
    return new Promise((resolve, reject) => {
        if (!isSendablePath(request.path)) {
            reject(new HandshakeError('the path cannot be sent'))
            return
        }
        // Repeated headers (several Cookie lines) are set as one header with several values
        const forwarded = new Map<string, { name: string; values: string[] }>()
        for (const [name, value] of withoutHandshakeHeaders(request.headers)) {
            const known = forwarded.get(name.toLowerCase())
            if (known === undefined) {
                forwarded.set(name.toLowerCase(), { name, values: [value] })
            } else {
                known.values.push(value)
            }
        }

        // closeTimeout is an option of ws 8.19 and later that its type definitions do not list yet
        const socketOptions: ClientOptions & { closeTimeout: number } = {
            // Extensions are not negotiated on either hop, so a message is the same bytes on both
            perMessageDeflate: false,
            followRedirects: false,
            maxPayload: WS_MESSAGE_MAX_BYTES,
            closeTimeout: WS_CLOSE_TIMEOUT_MS,
            finishRequest: (outgoing: http.ClientRequest) => {
                try {
                    // As the client wrote it: a URL would normalise dot segments and escape characters
                    outgoing.path = request.path
                    // Host as the client sent it, like for every request; without one Node's stays
                    for (const { name, values } of forwarded.values()) {
                        outgoing.setHeader(name, values.length === 1 ? (values[0] as string) : values)
                    }
                } catch (error) {
                    outgoing.destroy()
                    throw error
                }
                outgoing.end()
            },
        }
        let socket: WebSocket
        try {
            socket = new WebSocket(
                `${target.protocol === 'https:' ? 'wss:' : 'ws:'}//${target.host}/`,
                offeredSubprotocols(request.headers),
                socketOptions
            )
        } catch (error) {
            // A subprotocol or a header that cannot be sent
            reject(error instanceof Error ? new HandshakeError(error.message) : error)
            return
        }

        let answer: http.IncomingMessage | null = null
        const abandon = (): void => {
            reject(new RequestAbandonedError())
            socket.terminate()
        }
        const settled = (): void => request.signal?.removeEventListener('abort', abandon)

        socket.once('upgrade', (response: http.IncomingMessage) => {
            answer = response
        })
        socket.once('open', () => {
            settled()
            if (request.signal?.aborted === true || answer === null) {
                socket.terminate()
                reject(new RequestAbandonedError())
                return
            }
            // Until the caller listens: a message that came right behind the 101 must not be emitted to nobody
            socket.pause()
            resolve({ accepted: true, socket, response: answer })
        })
        socket.once('unexpected-response', (_outgoing: http.ClientRequest, response: http.IncomingMessage) => {
            settled()
            resolve({ accepted: false, socket, response })
        })
        // Stays for the life of the socket: its `close` event is what callers act on
        socket.on('error', (error: Error) => {
            settled()
            reject('code' in error ? error : new HandshakeError(error.message))
        })

        if (request.signal?.aborted === true) {
            abandon()
            return
        }
        request.signal?.addEventListener('abort', abandon, { once: true })
    })
}

/** The local service was reached but the WebSocket handshake with it did not come about. */
class HandshakeError extends Error {
    constructor(reason: string) {
        super(reason)
        this.name = 'HandshakeError'
    }
}

/** A request on its way to the local service. */
interface UpstreamRequest {
    /** The answer of the local service; rejects when it cannot be reached. */
    response: Promise<http.IncomingMessage>
    requestBody: {
        /**
         * Resolves once the request body was read: true when to its end (or
         * there is none), false when it broke off. The body is read to its end
         * for the log even after the local service failed or answered.
         */
        read: Promise<boolean>
        /** Whether `read` has resolved */
        readonly settled: boolean
        /** Gives up sending what is left of the body to the local service. */
        stopForwarding(): void
    }
}

function sendUpstream(target: URL, request: InboundRequest, capture: BodyCapture): UpstreamRequest {
    const client = target.protocol === 'https:' ? https : http
    // Expect is answered by the listener that accepted the request, not by the local service. A request without a
    // body (an Upgrade request Node handed over without parsing its body) must not announce one either: the service
    // would wait for bytes that never come on a pooled connection and take the next request on it for them
    const headers = withoutHopByHopHeaders(
        request.headers,
        request.body === null ? ['expect', 'content-length', 'transfer-encoding'] : ['expect']
    )
    if (request.body !== null && getHeader(headers, 'content-length') === undefined) {
        // The body is framed here, whatever the method: Node chunks a body by itself only for methods that usually
        // have one. A GET or DELETE with a chunked body would go out as its bare bytes, and the service would read
        // them as a second request that no listener accepted, no limit counted and no log entry shows
        headers.push(['transfer-encoding', 'chunked'])
    }
    if (getHeader(headers, 'host') === undefined) {
        // HTTP/1.1 requires Host; a replay with edited headers may arrive without one
        headers.push(['host', target.host])
    }
    let upstream: http.ClientRequest | null = null
    let response: Promise<http.IncomingMessage>
    try {
        const outgoing = client.request({
            protocol: target.protocol,
            // The URL spells an IPv6 address in brackets; as a host name Node would ask the resolver for it
            hostname: target.hostname.replace(/^\[(.*)\]$/, '$1'),
            port: target.port,
            method: request.method,
            path: request.path,
            headers: headerListToRaw(headers),
        })
        response = new Promise((resolve, reject) => {
            outgoing.once('response', resolve)
            // Not `once`: a request that is given up later may report an error a second time
            outgoing.on('error', reject)
        })
        upstream = outgoing
        endWhenAbandoned(outgoing, request.signal)
    } catch (error) {
        // Node refuses a method, path or header it cannot send; answered and logged like a service that is down
        response = Promise.reject(error)
    }

    return { response, requestBody: pumpBody(request.body, upstream, capture, request.signal) }
}

/**
 * Ends the request at the local service when its signal fires: before the answer the wait for it fails, during
 * the answer its body breaks off, and a request body that waits for the service to take more stops waiting.
 */
function endWhenAbandoned(outgoing: http.ClientRequest, signal: AbortSignal | undefined): void {
    if (signal === undefined) {
        return
    }
    const end = (): void => {
        outgoing.destroy(new RequestAbandonedError())
    }
    if (signal.aborted) {
        end()
        return
    }
    signal.addEventListener('abort', end, { once: true })
    // A request that is over has nothing to end; the signal may live longer than it
    outgoing.once('close', () => signal.removeEventListener('abort', end))
}

/** Sends the request body to the local service (null: there is no request to send it with) and keeps the copy for the log. */
function pumpBody(
    body: AsyncIterable<Uint8Array> | null,
    upstream: http.ClientRequest | null,
    capture: BodyCapture,
    signal: AbortSignal | undefined
): UpstreamRequest['requestBody'] {
    if (body === null) {
        upstream?.end()
        return { read: Promise.resolve(true), settled: true, stopForwarding: () => {} }
    }

    let settled = false
    const pump = async (): Promise<boolean> => {
        try {
            for await (const chunk of body) {
                capture.push(chunk)
                // A request that failed or was given up takes no more; the body is still read for the log
                if (upstream !== null && !upstream.destroyed && !upstream.write(chunk)) {
                    await drainOrClose(upstream)
                }
                if (signal?.aborted === true) {
                    // Given up: there will be no log entry the rest of the body could be read for
                    return false
                }
            }
        } catch (error) {
            upstream?.destroy(error instanceof Error ? error : new Error('Request body failed'))
            return false
        }
        if (upstream !== null && !upstream.destroyed) {
            upstream.end()
        }
        return true
    }
    const read = pump().finally(() => {
        settled = true
    })

    return {
        read,
        get settled(): boolean {
            return settled
        },
        stopForwarding(): void {
            if (upstream !== null && !upstream.writableEnded) {
                upstream.destroy()
            }
        },
    }
}

/** Resolves when the request takes more data, or never will because it was closed. */
function drainOrClose(upstream: http.ClientRequest): Promise<void> {
    return new Promise((resolve) => {
        const done = (): void => {
            upstream.off('drain', done)
            upstream.off('close', done)
            resolve()
        }
        upstream.once('drain', done)
        upstream.once('close', done)
    })
}

/** How a connection reports that the other side closed it while data was still being written to it */
const CLOSED_BY_SERVICE = new Set(['EPIPE', 'ECONNRESET'])

/**
 * The answer when the local service cannot be reached, or closed the connection before it had the whole request
 * body. It is logged like any other exchange.
 *
 * A service that answers early (413 for an upload it does not want) and then closes can end up here although it
 * answered: when the failed write is reported before the answer was read, Node's HTTP client drops the answer. The
 * sentence then says what is known, that the connection was closed during the upload.
 */
function unreachableResponse(
    error: unknown,
    duringRequestBody: boolean,
    capture: BodyCapture,
    record: (status: number, headers: HeaderList) => Promise<void>,
    completed: Promise<CapturedExchange | null>
): InterceptedResponse {
    const code = errorCode(error)
    const payload = Buffer.from(
        error instanceof HandshakeError
            ? `Hopwire: the WebSocket handshake with the local service failed (${error.message})\n`
            : duringRequestBody && CLOSED_BY_SERVICE.has(code)
              ? `Hopwire: the local service closed the connection while the request body was being sent (${code}); if it answered before that, the answer was lost\n`
              : `Hopwire: the local service did not answer (${code})\n`
    )
    const headers: HeaderList = [
        ['content-type', 'text/plain; charset=utf-8'],
        ['content-length', String(payload.byteLength)],
    ]

    async function* body(): AsyncGenerator<Buffer> {
        capture.push(payload)
        // The answer carries its length, so the client has all of it while the rest of its request is read for the log
        yield payload
        await record(502, headers)
    }

    return { status: 502, headers, body: body(), completed }
}

function errorCode(error: unknown): string {
    if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') {
        return error.code
    }
    return 'UNKNOWN'
}
