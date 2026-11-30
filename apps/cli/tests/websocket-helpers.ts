import { once } from 'node:events'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer, type ClientOptions } from 'ws'

/** What the local service saw of one WebSocket. */
export interface SeenSocket {
    path: string
    headers: http.IncomingHttpHeaders
    rawHeaders: string[]
    /** The subprotocol the service chose, '' for none */
    protocol: string
    socket: WebSocket
    /** Set once the socket closed */
    closed: { code: number; reason: string } | null
}

/** What the local service saw of one plain request. */
export interface SeenPlainRequest {
    method: string
    path: string
    headers: http.IncomingHttpHeaders
    body: string
}

/**
 * Local service under test that speaks WebSocket. It echoes every message as it came (text as text, binary as
 * binary), chooses the subprotocol `chosen` when it is offered, sets a cookie on its 101, and:
 * - the text `close-me` makes it close with 4001 and the reason `service says bye`
 * - the text `drop-me` makes it drop the connection without a close frame
 * - the path /refuse is answered 403 with a body instead of an upgrade
 * - the path /slow answers the upgrade only when `release()` is called
 * A request without an upgrade is answered 200 with what was received as JSON.
 */
export interface SocketService {
    /** http://127.0.0.1:<port> */
    url: string
    server: http.Server
    sockets: SeenSocket[]
    requests: SeenPlainRequest[]
    /** Connections that asked for /slow and were closed before they were answered */
    abandoned: number
    /** Lets the upgrades on /slow through */
    release(): void
    /** Resolves once the n-th socket (from 0) is there */
    socket(index: number): Promise<SeenSocket>
    close(): Promise<void>
}

export async function startSocketService(): Promise<SocketService> {
    const sockets: SeenSocket[] = []
    const requests: SeenPlainRequest[] = []
    const held: Array<() => void> = []
    /** The connections of every upgrade; the HTTP server no longer closes them */
    const upgraded = new Set<Duplex>()

    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
            const seen: SeenPlainRequest = {
                method: req.method ?? '',
                path: req.url ?? '',
                headers: req.headers,
                body: Buffer.concat(chunks).toString('utf8'),
            }
            requests.push(seen)
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify(seen))
        })
    })
    const accepter = new WebSocketServer({
        noServer: true,
        handleProtocols: (offered) => (offered.has('chosen') ? 'chosen' : false),
    })
    accepter.on('headers', (lines: string[]) => {
        lines.push('Set-Cookie: ws=1; Path=/')
        lines.push('X-Service: echo')
    })

    const service: SocketService = {
        url: '',
        server,
        sockets,
        requests,
        abandoned: 0,
        release() {
            for (const go of held.splice(0)) {
                go()
            }
        },
        async socket(index) {
            const deadline = Date.now() + 5_000
            while (sockets[index] === undefined) {
                if (Date.now() > deadline) {
                    throw new Error(`The service never got socket ${index}`)
                }
                await new Promise((resolve) => setTimeout(resolve, 10))
            }
            return sockets[index]
        },
        async close() {
            for (const socket of upgraded) {
                socket.destroy()
            }
            server.closeAllConnections()
            server.close()
            await once(server, 'close')
        },
    }

    server.on('upgrade', (req, socket, head) => {
        socket.on('error', () => {})
        upgraded.add(socket)
        socket.once('close', () => upgraded.delete(socket))
        const accept = (): void => {
            if (socket.destroyed) {
                return
            }
            accepter.handleUpgrade(req, socket, head, (ws) => {
                const seen: SeenSocket = {
                    path: req.url ?? '',
                    headers: req.headers,
                    rawHeaders: req.rawHeaders,
                    protocol: ws.protocol,
                    socket: ws,
                    closed: null,
                }
                sockets.push(seen)
                ws.on('error', () => {})
                ws.on('message', (data: Buffer, isBinary: boolean) => {
                    const text = isBinary ? '' : data.toString('utf8')
                    if (text === 'close-me') {
                        ws.close(4001, 'service says bye')
                    } else if (text === 'drop-me') {
                        ws.terminate()
                    } else {
                        ws.send(data, { binary: isBinary })
                    }
                })
                ws.on('close', (code: number, reason: Buffer) => {
                    seen.closed = { code, reason: reason.toString('utf8') }
                })
            })
        }
        if (req.url?.startsWith('/refuse')) {
            const body = 'not for you'
            socket.end(
                `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: ${body.length}\r\nX-Reason: refused\r\nConnection: close\r\n\r\n${body}`
            )
        } else if (req.url?.startsWith('/slow')) {
            socket.once('close', () => {
                service.abandoned += sockets.some((seen) => seen.rawHeaders === req.rawHeaders) ? 0 : 1
            })
            // Read while it waits, or the end of the connection would go unnoticed
            socket.resume()
            socket.once('end', () => socket.destroy())
            held.push(accept)
        } else {
            accept()
        }
    })

    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    service.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    return service
}

/** A WebSocket client under test, or the HTTP answer it got instead of an upgrade. */
export interface OpenedClient {
    socket: WebSocket
    /** Headers of the 101 */
    headers: http.IncomingHttpHeaders
    /** Every message received, in order */
    messages: Array<{ data: Buffer; binary: boolean }>
    /** Resolves with the n-th message (from 0) */
    message(index: number): Promise<{ data: Buffer; binary: boolean }>
    /** Resolves once the socket closed */
    closed: Promise<{ code: number; reason: string }>
}

export interface RefusedClient {
    status: number
    headers: http.IncomingHttpHeaders
    body: string
}

/** `ws://` for an `http://` origin. */
export function wsUrl(origin: string, path = '/'): string {
    return origin.replace(/^http/, 'ws') + path
}

/** Opens a WebSocket; resolves with the client, or with the answer when the other side did not upgrade. */
export function openClient(
    url: string,
    protocols: string[] = [],
    options: ClientOptions = {}
): Promise<OpenedClient | RefusedClient> {
    // No compression is offered: the tunnel does not negotiate extensions
    const socket = new WebSocket(url, protocols, { perMessageDeflate: false, ...options })
    return new Promise((resolve, reject) => {
        let headers: http.IncomingHttpHeaders = {}
        const messages: OpenedClient['messages'] = []
        let waiting: Array<() => void> = []
        const closed = new Promise<{ code: number; reason: string }>((done) => {
            socket.once('close', (code: number, reason: Buffer) => done({ code, reason: reason.toString('utf8') }))
        })
        socket.on('message', (data: Buffer, binary: boolean) => {
            messages.push({ data, binary })
            for (const resume of waiting.splice(0)) {
                resume()
            }
            waiting = []
        })
        socket.once('upgrade', (response: http.IncomingMessage) => {
            headers = response.headers
        })
        socket.once('open', () =>
            resolve({
                socket,
                headers,
                messages,
                closed,
                async message(index) {
                    const deadline = Date.now() + 10_000
                    while (messages[index] === undefined) {
                        if (Date.now() > deadline) {
                            throw new Error(`Message ${index} never arrived`)
                        }
                        await new Promise<void>((resume) => {
                            waiting.push(resume)
                            setTimeout(resume, 100)
                        })
                    }
                    return messages[index]
                },
            })
        )
        socket.once('unexpected-response', (_request: http.ClientRequest, response: http.IncomingMessage) => {
            const chunks: Buffer[] = []
            response.on('data', (chunk: Buffer) => chunks.push(chunk))
            response.on('end', () =>
                resolve({
                    status: response.statusCode ?? 0,
                    headers: response.headers,
                    body: Buffer.concat(chunks).toString('utf8'),
                })
            )
        })
        socket.on('error', (error: Error) => reject(error))
    })
}

/** Like `openClient`, for the tests that expect the upgrade to come about. */
export async function connectClient(
    url: string,
    protocols: string[] = [],
    options: ClientOptions = {}
): Promise<OpenedClient> {
    const opened = await openClient(url, protocols, options)
    if (!('socket' in opened)) {
        throw new Error(`The upgrade was answered with ${opened.status}: ${opened.body}`)
    }
    return opened
}

/** Like `openClient`, for the tests that expect an answer instead of an upgrade. */
export async function refusedClient(
    url: string,
    protocols: string[] = [],
    options: ClientOptions = {}
): Promise<RefusedClient> {
    const opened = await openClient(url, protocols, options)
    if ('socket' in opened) {
        opened.socket.terminate()
        throw new Error('The upgrade came about although an answer was expected')
    }
    return opened
}

/** 100 kB that are no valid UTF-8 and differ at every position a chunk boundary could fall on. */
export function binaryPayload(bytes = 100_000): Buffer {
    const payload = Buffer.alloc(bytes)
    for (let i = 0; i < bytes; i++) {
        payload[i] = (i * 31 + (i >> 8)) & 0xff
    }
    return payload
}

/** Resolves with the value once it did not change for the given time; rejects when it never comes to rest. */
export async function settled(read: () => number, quietMs = 400, withinMs = 15_000): Promise<number> {
    const deadline = Date.now() + withinMs
    let last = read()
    let since = Date.now()
    while (Date.now() - since < quietMs) {
        if (Date.now() > deadline) {
            throw new Error(`The value was still changing after ${withinMs} ms (last: ${last})`)
        }
        await new Promise((resolve) => setTimeout(resolve, 25))
        const now = read()
        if (now !== last) {
            last = now
            since = Date.now()
        }
    }
    return last
}
