import http from 'node:http'
import type net from 'node:net'
import type { Duplex } from 'node:stream'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { WebSocket, WebSocketServer, type ServerOptions } from 'ws'
import {
    WS_CLOSE,
    WS_MESSAGE_MAX_BYTES,
    headerListFromRaw,
    headerListToRaw,
    isWebSocketUpgrade,
    type ExchangeSource,
    type HeaderList,
} from '@hopwire/protocol'
import { RequestAbandonedError, type InterceptedResponse, type Interceptor } from './interceptor.js'
import { WS_CLOSE_TIMEOUT_MS, joinWebSockets } from './websocket.js'
import type { WsCapture } from './ws-capture.js'

/**
 * An HTTP listener that hands every request to the interceptor and streams
 * the answer back. The CLI binds it to the loopback interface as the local
 * entry point of a tunnel, and private mode gives it the streams of
 * teammates as connections.
 *
 * A request for a WebSocket goes to the interceptor as well. When the local
 * service accepts it, the client gets its own handshake answered here, with
 * the subprotocol the service chose, and the two sockets are joined; when the
 * service answers anything else or is down, the client gets that answer
 * instead of an upgrade.
 */
export function createProxyServer(interceptor: Interceptor, source: ExchangeSource): http.Server {
    const server = new ProxyServer(
        {
            // Only a WebSocket is an upgrade here. Any other Upgrade header is ignored, as HTTP allows, and the
            // request is handled like every request (Node before 24.9 does not ask: see the listener below)
            shouldUpgradeCallback: (req) => isWebSocketRequest(req),
        },
        (req, res) => {
            handle(interceptor, source, req, res, hasBody(req)).catch((error: unknown) => {
                if (res.headersSent || res.destroyed || error instanceof RequestAbandonedError) {
                    res.destroy()
                    return
                }
                res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
                res.end('Hopwire: the request could not be forwarded\n')
            })
        }
    )

    /** What the local service answered, for the handshake with the client of the same request */
    const answers = new WeakMap<http.IncomingMessage, { protocol: string | null; headers: HeaderList }>()
    // closeTimeout is an option of ws 8.19 and later that its type definitions do not list yet
    const accepterOptions: ServerOptions & { closeTimeout: number } = {
        noServer: true,
        // Extensions are not negotiated on either hop, so a message is the same bytes on both
        perMessageDeflate: false,
        maxPayload: WS_MESSAGE_MAX_BYTES,
        closeTimeout: WS_CLOSE_TIMEOUT_MS,
        // The subprotocol the local service chose, or none; never one the service did not choose
        handleProtocols: (_offered, req) => answers.get(req)?.protocol ?? false,
    }
    const accepter = new WebSocketServer(accepterOptions)
    accepter.on('headers', (lines: string[], req: http.IncomingMessage) => {
        for (const [name, value] of answers.get(req)?.headers ?? []) {
            lines.push(`${name}: ${value}`)
        }
    })

    server.on('upgrade', (req, socket, head) => {
        socket.on('error', () => {})
        server.upgrading.add(socket)
        socket.once('close', () => server.upgrading.delete(socket))
        if (!isWebSocketRequest(req)) {
            // Node before 24.9: every request with an Upgrade header arrives here. Its body, if it has one, is no
            // longer parsed, so it is forwarded without one and the connection ends with the answer
            answerAsRequest(interceptor, source, req, socket)
            return
        }
        tunnelWebSocket(server, accepter, answers, interceptor, source, req, socket, head).catch(() => socket.destroy())
    })

    return server
}

/** The listener, with the WebSockets that pass through it: Node's server does not know them once they are upgraded. */
class ProxyServer extends http.Server {
    /** Both ends of every WebSocket that passes through: the client's and the one to the local service */
    readonly tunneled = new Set<WebSocket>()
    /** The recorder of every socket to the local service that passes through */
    readonly captures = new Map<WebSocket, WsCapture>()
    /** The connections of upgrade requests that are not a WebSocket yet: the local service has not answered */
    readonly upgrading = new Set<Duplex>()

    /**
     * Also closes the WebSockets, with "going away", and the upgrades that still wait for their answer: a listener
     * that stops would otherwise wait for them.
     */
    override closeAllConnections(): void {
        super.closeAllConnections()
        for (const socket of this.upgrading) {
            socket.destroy()
        }
        // Said before any socket closes: a client that answers the close quickly must not be taken for the one
        // that ended the WebSocket
        for (const capture of this.captures.values()) {
            capture.closingBy('hopwire')
        }
        for (const socket of this.tunneled) {
            if (socket.readyState === WebSocket.OPEN) {
                socket.close(WS_CLOSE.goingAway, 'Hopwire stopped')
            } else {
                socket.terminate()
            }
        }
    }
}

function isWebSocketRequest(req: http.IncomingMessage): boolean {
    return isWebSocketUpgrade(req.method ?? 'GET', headerListFromRaw(req.rawHeaders))
}

function hasBody(req: http.IncomingMessage): boolean {
    return req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length'] ?? 0) > 0
}

async function handle(
    interceptor: Interceptor,
    source: ExchangeSource,
    req: http.IncomingMessage,
    res: http.ServerResponse,
    withBody: boolean
): Promise<void> {
    // A client that hangs up before it has the whole answer: the request ends at the local service as well,
    // whatever it was waiting for, instead of holding a connection there that nobody reads
    const abandoned = new AbortController()
    res.once('close', () => {
        if (!res.writableFinished) {
            abandoned.abort()
        }
    })

    const response = await interceptor.forward({
        method: req.method ?? 'GET',
        path: req.url ?? '/',
        headers: headerListFromRaw(req.rawHeaders),
        // A request announces its body with Content-Length or Transfer-Encoding; one with neither has none. The
        // interceptor frames every body it is given, so a request without one must not be handed over as if it had
        body:
            withBody && (req.headers['transfer-encoding'] !== undefined || req.headers['content-length'] !== undefined)
                ? req
                : null,
        source,
        signal: abandoned.signal,
    })

    res.writeHead(response.status, headerListToRaw(response.headers))
    await pipeline(Readable.from(response.body), res)
}

/** What a WebSocket handshake needs before the local service is asked at all; ws answers anything else itself. */
const HANDSHAKE_KEY = /^[+/0-9A-Za-z]{22}==$/
const HANDSHAKE_VERSIONS = new Set(['13', '8'])
/** Most bytes a client may send while the local service has not answered its upgrade. */
const EARLY_BYTES_LIMIT = 64 * 1024

/**
 * One request for a WebSocket: through the interceptor to the local service, and with its answer back to the
 * client. The client is upgraded only after the service accepted.
 */
async function tunnelWebSocket(
    server: ProxyServer,
    accepter: WebSocketServer,
    answers: WeakMap<http.IncomingMessage, { protocol: string | null; headers: HeaderList }>,
    interceptor: Interceptor,
    source: ExchangeSource,
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer
): Promise<void> {
    const key = req.headers['sec-websocket-key']
    const version = req.headers['sec-websocket-version']
    if (key === undefined || !HANDSHAKE_KEY.test(key) || version === undefined || !HANDSHAKE_VERSIONS.has(version)) {
        // Not a handshake that could be completed: ws refuses it with 400 and the local service is not asked
        accepter.handleUpgrade(req, socket, head, (refused) => refused.terminate())
        return
    }

    // A client that hangs up before the local service answered: the handshake there is given up. The connection is
    // read meanwhile, or its end would go unnoticed; a client has nothing to send before it has its 101, and what
    // it sends anyway is kept for the WebSocket, up to a limit
    const abandoned = new AbortController()
    socket.once('close', () => abandoned.abort())
    // The listener leaves a connection half open when its client ends it; before the 101 that is a client gone
    const hangUp = (): void => {
        socket.destroy()
    }
    socket.once('end', hangUp)
    const early: Buffer[] = [head]
    let earlyBytes = head.byteLength
    const keep = (chunk: Buffer): void => {
        early.push(chunk)
        earlyBytes += chunk.byteLength
        if (earlyBytes > EARLY_BYTES_LIMIT) {
            socket.destroy()
        }
    }
    socket.on('data', keep)

    let outcome
    try {
        outcome = await interceptor.upgrade({
            path: req.url ?? '/',
            headers: headerListFromRaw(req.rawHeaders),
            source,
            signal: abandoned.signal,
        })
    } catch (error) {
        if (error instanceof RequestAbandonedError || socket.destroyed) {
            socket.destroy()
            return
        }
        await answerOn(req, socket, failure('Hopwire: the request could not be forwarded\n'))
        return
    }

    if (!outcome.accepted) {
        await answerOn(req, socket, outcome.response)
        return
    }
    const upstream = outcome.socket
    if (socket.destroyed) {
        upstream.terminate()
        return
    }

    answers.set(req, { protocol: outcome.protocol, headers: outcome.headers })
    let accepted: WebSocket | null = null
    socket.off('data', keep)
    socket.off('end', hangUp)
    // Without verifyClient the handshake is completed before handleUpgrade returns
    accepter.handleUpgrade(req, socket, Buffer.concat(early), (client) => {
        accepted = client
    })
    const client = accepted as WebSocket | null
    if (client === null) {
        upstream.terminate()
        return
    }

    // From here on the connection is the WebSocket's to close
    server.upgrading.delete(socket)
    for (const end of [client, upstream]) {
        server.tunneled.add(end)
        end.once('close', () => server.tunneled.delete(end))
    }
    const { capture } = outcome
    server.captures.set(upstream, capture)
    upstream.once('close', () => server.captures.delete(upstream))
    joinWebSockets(client, upstream, {
        message(from, data, isBinary) {
            if (from === client) {
                capture.inbound(data, isBinary)
            }
        },
        closed(from) {
            if (from === client) {
                capture.closingBy('client')
            }
        },
    })
    // Paused by the interceptor until somebody listens
    upstream.resume()
}

/** Answers a request whose connection Node handed over as an upgrade, and ends the connection with the answer. */
async function answerOn(req: http.IncomingMessage, socket: Duplex, response: InterceptedResponse): Promise<void> {
    const res = attachResponse(req, socket)
    res.writeHead(response.status, headerListToRaw(response.headers))
    await pipeline(Readable.from(response.body), res)
}

/** A request with an Upgrade header that is not for a WebSocket, on a Node that treats it as an upgrade anyway. */
function answerAsRequest(
    interceptor: Interceptor,
    source: ExchangeSource,
    req: http.IncomingMessage,
    socket: Duplex
): void {
    const res = attachResponse(req, socket)
    handle(interceptor, source, req, res, false).catch((error: unknown) => {
        if (res.headersSent || res.destroyed || error instanceof RequestAbandonedError) {
            socket.destroy()
            return
        }
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('Hopwire: the request could not be forwarded\n')
    })
}

/** A response on a connection the HTTP server no longer manages: it says `Connection: close` and then does. */
function attachResponse(req: http.IncomingMessage, socket: Duplex): http.ServerResponse {
    const res = new http.ServerResponse(req)
    res.shouldKeepAlive = false
    // A stream of a teammate is a Duplex and no net.Socket; the in-process server writes its answers to it as well
    res.assignSocket(socket as net.Socket)
    res.once('finish', () => {
        res.detachSocket(socket as net.Socket)
        socket.end()
    })
    socket.once('close', () => res.destroy())
    return res
}

function failure(sentence: string): InterceptedResponse {
    const payload = Buffer.from(sentence)
    return {
        status: 502,
        headers: [
            ['content-type', 'text/plain; charset=utf-8'],
            ['content-length', String(payload.byteLength)],
        ],
        body: (async function* () {
            yield payload
        })(),
        completed: Promise.resolve(null),
    }
}
