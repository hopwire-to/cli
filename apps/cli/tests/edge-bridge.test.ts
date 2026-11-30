import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import {
    CHUNK_SIZE_BYTES,
    FLOW_ACK_BYTES,
    FLOW_WINDOW_BYTES,
    RECONNECT_BACKOFF_MS,
    decodeCliToEdgeMessage,
    encodeMessage,
    getHeaderValues,
    type CapturedExchange,
    type CliToEdgeMessage,
    type EdgeToCliMessage,
    type HeaderList,
    isCapturedExchange,
} from '@hopwire/protocol'
import {
    BodyQueue,
    REQUEST_BODY_HELD_MAX_BYTES,
    forwardedProto,
    reconnectDelayMs,
    startEdgeBridge,
    type BridgeEvent,
    type BridgeTiming,
    type EdgeBridge,
    type EdgeBridgeOptions,
} from '../src/edge-bridge.js'
import { TemporaryError, HopwireError } from '../src/errors.js'
import { createInterceptor, type Interceptor } from '../src/interceptor.js'
import { close, listen } from './helpers.js'

/** One connection a CLI made to the fake edge. */
class EdgeConnection {
    readonly frames: CliToEdgeMessage[] = []
    /** Keepalive pings received */
    pings = 0
    closeCode: number | null = null
    private waiting: Array<() => void> = []

    constructor(
        readonly socket: WebSocket,
        readonly request: http.IncomingMessage,
        answerPings: () => boolean
    ) {
        socket.on('message', (data: Buffer, isBinary: boolean) => {
            const text = isBinary ? '' : data.toString('utf8')
            if (text === 'ping') {
                this.pings++
                if (answerPings()) {
                    socket.send('pong')
                }
            } else {
                this.frames.push(decodeCliToEdgeMessage(text))
            }
            this.wake()
        })
        socket.on('close', (code: number) => {
            this.closeCode = code
            this.wake()
        })
        socket.on('error', () => {})
    }

    send(frame: EdgeToCliMessage): void {
        this.socket.send(encodeMessage(frame))
    }

    /**
     * Sends request body chunks by the rule of the edge (HopwireDO.sendBody): a chunk goes out while fewer than
     * FLOW_WINDOW_BYTES are unacknowledged, whatever its size. Resolves once every chunk is sent; `end` sends
     * http_request_end after them.
     */
    async sendWithinWindow(reqId: string, chunks: Buffer[], end = true): Promise<void> {
        let sent = 0
        for (const chunk of chunks) {
            await this.until(
                () => (sent - (this.acksOf(reqId).at(-1) ?? 0) < FLOW_WINDOW_BYTES ? true : undefined),
                'room in the window'
            )
            this.send({ type: 'http_request_chunk', reqId, chunkBase64: chunk.toString('base64') })
            sent += chunk.length
        }
        if (end) {
            this.send({ type: 'http_request_end', reqId })
        }
    }

    /** Sends a whole request: start, the body in the given chunks, end. */
    request_(reqId: string, method: string, path: string, headers: HeaderList = [], chunks: Buffer[] = []): void {
        this.send({ type: 'http_request_start', reqId, method, path, headers, hasBody: chunks.length > 0 })
        for (const chunk of chunks) {
            this.send({ type: 'http_request_chunk', reqId, chunkBase64: chunk.toString('base64') })
        }
        this.send({ type: 'http_request_end', reqId })
    }

    async until<T>(read: () => T | undefined, what: string): Promise<T> {
        const deadline = Date.now() + 10_000
        for (;;) {
            const value = read()
            if (value !== undefined) {
                return value
            }
            if (Date.now() > deadline) {
                throw new Error(`Timed out waiting for ${what}`)
            }
            await new Promise<void>((resume) => {
                this.waiting.push(resume)
                setTimeout(resume, 100)
            })
        }
    }

    /** The frames of a response in arrival order; the acknowledgements of its request body are left out. */
    framesOf(reqId: string): CliToEdgeMessage[] {
        return this.frames.filter((frame) => reqIdOf(frame) === reqId && frame.type !== 'http_request_ack')
    }

    /** The tokens the CLI sent to renew its claim, in arrival order. */
    renewals(): string[] {
        return this.frames.flatMap((frame) => (frame.type === 'token_renew' ? [frame.token] : []))
    }

    /** The byte counts the CLI acknowledged for a request body, in arrival order. */
    acksOf(reqId: string): number[] {
        return this.frames.flatMap((frame) =>
            frame.type === 'http_request_ack' && frame.reqId === reqId ? [frame.bytes] : []
        )
    }

    /** Bytes of response body received for a request so far. */
    bodyBytesOf(reqId: string): number {
        let bytes = 0
        for (const frame of this.frames) {
            if (frame.type === 'http_response_chunk' && frame.reqId === reqId) {
                bytes += Buffer.from(frame.chunkBase64, 'base64').length
            }
        }
        return bytes
    }

    /** The complete response to a request, once its end (or error) frame arrived. */
    async response(
        reqId: string
    ): Promise<{ status: number; headers: HeaderList; body: Buffer; chunkSizes: number[] }> {
        await this.until(
            () =>
                this.frames.find(
                    (frame) =>
                        reqIdOf(frame) === reqId &&
                        (frame.type === 'http_response_end' || frame.type === 'http_response_error')
                ),
            `the end of the response to ${reqId}`
        )
        const frames = this.framesOf(reqId)
        const start = frames[0]
        if (start?.type !== 'http_response_start') {
            throw new Error(`The response to ${reqId} did not begin with a start frame but with ${start?.type}`)
        }
        const chunks = frames.flatMap((frame) =>
            frame.type === 'http_response_chunk' ? [Buffer.from(frame.chunkBase64, 'base64')] : []
        )
        return {
            status: start.status,
            headers: start.headers,
            body: Buffer.concat(chunks),
            chunkSizes: chunks.map((chunk) => chunk.length),
        }
    }

    private wake(): void {
        const wake = this.waiting
        this.waiting = []
        for (const resume of wake) {
            resume()
        }
    }
}

/** The request a frame of the CLI belongs to; null for a frame that belongs to the socket. */
function reqIdOf(frame: CliToEdgeMessage): string | null {
    return 'reqId' in frame ? frame.reqId : null
}

/**
 * A stand-in for the edge: an HTTP server that answers the connect request the way a test asks for and records
 * every attempt and every frame.
 */
class FakeEdge {
    /** Time and Authorization header of every connect request, accepted or not */
    readonly attempts: Array<{ at: number; authorization: string | undefined; url: string }> = []
    readonly connections: EdgeConnection[] = []
    /** Decides the answer to a connect request: a status refuses it, null accepts it */
    answer: (request: http.IncomingMessage) => number | null = () => null
    answerPings = true
    /** Sent as Hopwire-Public-Url with the 101; null leaves the header out */
    publicUrl: string | null = 'http://127.0.0.1:8787/my-app'
    /** Sent as Hopwire-Token-Expires-In with the 101; null (a token that does not expire) leaves the header out */
    tokenExpiresInMs: number | null = null
    /** Sent as Hopwire-Usage with the 101; null leaves the header out */
    usage: string | null = null
    /** Body of a refused connect request */
    refusalBody = ''
    private server: http.Server | null = null
    private readonly sockets = new Set<Duplex>()
    private readonly wss = new WebSocketServer({ noServer: true })
    private waiting: Array<() => void> = []
    port = 0

    constructor() {
        this.wss.on('headers', (headers: string[]) => {
            if (this.publicUrl !== null) {
                headers.push(`Hopwire-Public-Url: ${this.publicUrl}`)
            }
            if (this.tokenExpiresInMs !== null) {
                headers.push(`Hopwire-Token-Expires-In: ${this.tokenExpiresInMs}`)
            }
            if (this.usage !== null) {
                headers.push(`Hopwire-Usage: ${this.usage}`)
            }
        })
    }

    get url(): URL {
        return new URL(`ws://127.0.0.1:${this.port}`)
    }

    /** Starts listening; on the port of an earlier start when there was one. */
    async start(): Promise<void> {
        const server = http.createServer((_request, response) => {
            response.writeHead(426).end()
        })
        server.on('connection', (socket) => {
            this.sockets.add(socket)
            socket.once('close', () => this.sockets.delete(socket))
        })
        server.on('upgrade', (request: http.IncomingMessage, socket: Duplex, head: Buffer) => {
            this.attempts.push({ at: Date.now(), authorization: request.headers.authorization, url: request.url ?? '' })
            const status = this.answer(request)
            if (status !== null) {
                const body = Buffer.from(this.refusalBody)
                socket.end(
                    Buffer.concat([
                        Buffer.from(
                            `HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Length: ${body.length}\r\n\r\n`
                        ),
                        body,
                    ])
                )
                this.wake()
                return
            }
            this.wss.handleUpgrade(request, socket, head, (accepted) => {
                this.connections.push(new EdgeConnection(accepted, request, () => this.answerPings))
                this.wake()
            })
        })
        server.listen(this.port, '127.0.0.1')
        await once(server, 'listening')
        this.port = (server.address() as AddressInfo).port
        this.server = server
    }

    /** Stops listening and cuts every connection, like an edge that went away. */
    async stop(): Promise<void> {
        const server = this.server
        if (server === null) {
            return
        }
        this.server = null
        server.close()
        for (const socket of this.sockets) {
            socket.destroy()
        }
        await once(server, 'close')
    }

    /**
     * Sends a close frame with this code on every connection and then neither reads nor closes it: the edge as a
     * runtime that keeps the connection after the closing handshake.
     */
    closeAndLinger(code: number): void {
        for (const socket of this.sockets) {
            socket.pause()
            // A close frame of a server: FIN and opcode 8, two bytes of payload, the code
            socket.write(Buffer.from([0x88, 0x02, code >> 8, code & 0xff]))
        }
    }

    /** The connection with this number (0 is the first), once it was made. */
    async connection(index: number): Promise<EdgeConnection> {
        return this.until(() => this.connections[index], `connection ${index}`)
    }

    async until<T>(read: () => T | undefined, what: string): Promise<T> {
        const deadline = Date.now() + 10_000
        for (;;) {
            const value = read()
            if (value !== undefined) {
                return value
            }
            if (Date.now() > deadline) {
                throw new Error(`Timed out waiting for ${what}`)
            }
            await new Promise<void>((resume) => {
                this.waiting.push(resume)
                setTimeout(resume, 50)
            })
        }
    }

    private wake(): void {
        const wake = this.waiting
        this.waiting = []
        for (const resume of wake) {
            resume()
        }
    }
}

/** Short waits, and jitter fixed at the whole step, so the tests are quick and their timing can be checked. */
const FAST: Partial<BridgeTiming> = {
    keepaliveIntervalMs: 10_000,
    backoffInitialMs: 40,
    backoffMaxMs: 160,
    random: () => 1,
}

describe('edge bridge', { timeout: 20_000 }, () => {
    let edge: FakeEdge
    let bridges: EdgeBridge[]
    let services: http.Server[]
    let events: BridgeEvent[]
    let logged: CapturedExchange[]

    /** A local service and the interceptor in front of it, as `hopwire http` builds them. */
    async function serviceBehind(handler: http.RequestListener): Promise<Interceptor> {
        const server = http.createServer(handler)
        services.push(server)
        const target = new URL(await listen(server))
        return createInterceptor({
            target,
            serviceName: 'default',
            log: { append: async (block) => void (isCapturedExchange(block) && logged.push(block)) },
        })
    }

    const echo: http.RequestListener = (req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
            const body = JSON.stringify({
                method: req.method,
                path: req.url,
                headers: req.headers,
                body: Buffer.concat(chunks).toString('utf8'),
            })
            res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) })
            res.end(body)
        })
    }

    async function bridge(options: Partial<EdgeBridgeOptions> = {}): Promise<EdgeBridge> {
        const started = await startEdgeBridge({
            edgeUrl: edge.url,
            subdomain: 'my-app',
            token: 'dev-token-EXAMPLE',
            interceptor: options.interceptor ?? (await serviceBehind(echo)),
            onEvent: (event) => events.push(event),
            ...options,
            timing: { ...FAST, ...options.timing },
        })
        bridges.push(started)
        return started
    }

    /** Resolves once the bridge reported its n-th reconnect. */
    async function reconnected(times = 1): Promise<void> {
        await edge.until(
            () => (events.filter((event) => event.type === 'reconnected').length >= times ? true : undefined),
            `reconnect ${times} to be reported`
        )
    }

    beforeEach(async () => {
        edge = new FakeEdge()
        await edge.start()
        bridges = []
        services = []
        events = []
        logged = []
    })

    afterEach(async () => {
        await Promise.all(bridges.map((started) => started.close()))
        await edge.stop()
        await Promise.all(services.map((server) => close(server)))
    })

    describe('connect', () => {
        it('asks for the subdomain with the token as Bearer and without compression', async () => {
            const started = await bridge()
            const { request } = await edge.connection(0)

            expect(request.url).toBe('/_hopwire/connect?subdomain=my-app')
            expect(request.headers.authorization).toBe('Bearer dev-token-EXAMPLE')
            expect(request.headers.upgrade).toBe('websocket')
            expect(request.headers['sec-websocket-extensions']).toBeUndefined()
            expect(started.publicUrl).toBe('http://127.0.0.1:8787/my-app')
        })

        it('sends the credentials of auth.basic as Base64 in Hopwire-Basic-Auth, and no such header without them', async () => {
            await bridge()
            await bridge({ basicAuth: 'jürgen:päss:wört' })

            const plain = (await edge.connection(0)).request
            const protectedRequest = (await edge.connection(1)).request
            expect(plain.headers['hopwire-basic-auth']).toBeUndefined()
            expect(Buffer.from(String(protectedRequest.headers['hopwire-basic-auth']), 'base64').toString('utf8')).toBe(
                'jürgen:päss:wört'
            )
            // Next to the token, not instead of it
            expect(protectedRequest.headers.authorization).toBe('Bearer dev-token-EXAMPLE')
        })

        it('has no public URL when the edge does not report one', async () => {
            edge.publicUrl = null

            expect((await bridge()).publicUrl).toBeNull()
        })

        it.each([
            [401, /refused the token \(401\)/],
            [403, /does not allow the subdomain my-app \(403\)/],
            [400, /refused the connect request for the subdomain my-app as malformed \(400\)/],
            [503, /answered 503 instead of accepting the tunnel/],
        ])('fails with one sentence when the edge answers %i, without a second attempt', async (status, sentence) => {
            edge.answer = () => status

            const failure = await bridge().catch((error: unknown) => error)

            expect(failure).toBeInstanceOf(HopwireError)
            expect((failure as HopwireError).message).toMatch(sentence)
            await sleep(150)
            expect(edge.attempts).toHaveLength(1)
        })

        it('never puts the token into the sentence', async () => {
            edge.answer = () => 401

            const failure = (await bridge({ token: 'very-secret-token' }).catch((error: unknown) => error)) as Error

            expect(failure.message).not.toContain('very-secret-token')
        })

        it('fails with one sentence when the edge cannot be reached', async () => {
            await edge.stop()

            const failure = await bridge().catch((error: unknown) => error)

            expect(failure).toBeInstanceOf(HopwireError)
            expect((failure as HopwireError).message).toMatch(/cannot be reached \(ECONNREFUSED\)/)
        })

        it('fetches a new token once after a 401 and connects with it', async () => {
            edge.answer = (request) => (request.headers.authorization === 'Bearer fresh-token' ? null : 401)
            let renewals = 0

            await bridge({
                token: 'stale-token',
                renewToken: async () => {
                    renewals++
                    return 'fresh-token'
                },
            })

            expect(renewals).toBe(1)
            expect(edge.attempts.map((attempt) => attempt.authorization)).toEqual([
                'Bearer stale-token',
                'Bearer fresh-token',
            ])
        })

        it('gives up when the new token is refused as well', async () => {
            edge.answer = () => 403
            let renewals = 0

            const failure = await bridge({
                renewToken: async () => {
                    renewals++
                    return 'another-token'
                },
            }).catch((error: unknown) => error)

            expect(failure).toBeInstanceOf(HopwireError)
            expect(renewals).toBe(1)
            expect(edge.attempts).toHaveLength(2)
        })
    })

    describe('the plan of the organisation', () => {
        const usage = {
            plan: 'free',
            day: '2026-11-26',
            requests: [12, 2000],
            bytes: [1_200_000, 200_000_000],
            inflightMs: [60_000, 1_200_000],
            tunnels: [1, 1],
        }

        it('reports the usage the edge sent with the 101, and none when it sent nothing or something malformed', async () => {
            edge.usage = JSON.stringify(usage)
            expect((await bridge()).usage).toEqual(usage)

            edge.usage = null
            expect((await bridge()).usage).toBeNull()

            edge.usage = '{"plan":"free"}'
            expect((await bridge()).usage).toBeNull()
        })

        it('reports a daily limit the edge says was reached', async () => {
            await bridge()
            ;(await edge.connection(0)).send({ type: 'limit_reached', meter: 'bytes', resetsInMs: 3_600_000 })

            await edge.until(() => events.find((event) => event.type === 'limit_reached'), 'the limit event')
            expect(events).toEqual([{ type: 'limit_reached', meter: 'bytes', resetsInMs: 3_600_000 }])
        })

        it('reports each further tenth of the metered usage cap once, and leaves the cap to limit_reached (phase 9)', async () => {
            const metered = { month: '2026-11', currency: 'eur', costMinor: 150, capMinor: 1000, capped: false }
            edge.usage = JSON.stringify({ ...usage, plan: 'pro', metered })
            expect((await bridge()).usage?.metered).toEqual(metered)
            const connection = await edge.connection(0)
            for (const costMinor of [190, 200, 250, 410, 1000]) {
                connection.send({ type: 'metered_usage', ...metered, costMinor, capped: costMinor === 1000 })
            }
            connection.send({ type: 'limit_reached', meter: 'cap', resetsInMs: 1000 })

            await edge.until(() => events.find((event) => event.type === 'limit_reached'), 'the cap event')
            expect(events).toEqual([
                { type: 'metered_usage', metered: { ...metered, costMinor: 200 } },
                { type: 'metered_usage', metered: { ...metered, costMinor: 410 } },
                { type: 'limit_reached', meter: 'cap', resetsInMs: 1000 },
            ])
        })

        it('fails with the sentence of the edge when all tunnels of the plan are online (429), without a second attempt', async () => {
            edge.answer = () => 429
            edge.refusalBody =
                'Your organisation already has 1 of 1 tunnels online, the most its plan allows at once; stop one of them and start this one again.'

            const failure = await bridge({ renewToken: async () => 'fresh' }).catch((error: unknown) => error)

            expect(failure).toBeInstanceOf(HopwireError)
            expect((failure as Error).message).toBe(edge.refusalBody)
            await sleep(150)
            expect(edge.attempts).toHaveLength(1)
        })

        it('keeps escape sequences of a 429 out of the sentence, and has one of its own without a body', async () => {
            edge.answer = () => 429
            edge.refusalBody = 'All tunnels online\u001b[2J'
            expect(((await bridge().catch((error: unknown) => error)) as Error).message).toBe(
                'All tunnels online\\u{001b}[2J'
            )

            edge.refusalBody = ''
            expect(((await bridge().catch((error: unknown) => error)) as Error).message).toMatch(
                /refused the tunnel for my-app \(429\): your organisation has all tunnels of its plan online/
            )
        })

        it('gives up a reconnect that the edge answers 429', async () => {
            const started = await bridge()
            edge.answer = () => 429
            edge.refusalBody = 'Your organisation already has 3 of 3 tunnels online.'
            ;(await edge.connection(0)).socket.terminate()

            expect((await started.ended).message).toBe('Your organisation already has 3 of 3 tunnels online.')
        })

        it('ends with one sentence and does not reconnect when the edge closes an idle tunnel (4002)', async () => {
            const started = await bridge({ renewToken: async () => 'fresh' })
            ;(await edge.connection(0)).socket.close(4002, 'Idle')

            expect((await started.ended).message).toBe(
                'The edge closed the tunnel for my-app after 24 hours without a request, as the plan of your organisation does; start Hopwire again to reconnect it.'
            )
            await sleep(150)
            expect(edge.attempts).toHaveLength(1)
        })
    })

    describe('a start that is stopped', () => {
        it('does not connect at all when it was stopped before it began', async () => {
            const controller = new AbortController()
            controller.abort()

            await expect(bridge({ signal: controller.signal })).rejects.toBe(controller.signal.reason)
            expect(edge.attempts).toEqual([])
        })

        it('gives its attempt up at once while the edge has not answered', async () => {
            // An edge that takes the connection and never answers the connect request
            const sockets: net.Socket[] = []
            const silent = net.createServer((socket) => {
                sockets.push(socket)
                socket.on('error', () => {})
                socket.resume()
            })
            silent.listen(0, '127.0.0.1')
            await once(silent, 'listening')
            const controller = new AbortController()

            try {
                const starting = bridge({
                    edgeUrl: new URL(`ws://127.0.0.1:${(silent.address() as AddressInfo).port}`),
                    signal: controller.signal,
                })
                await edge.until(() => sockets[0], 'the connect request')
                const [socket] = sockets
                const closed = socket === undefined ? Promise.resolve([]) : once(socket, 'close')
                const stoppedAt = Date.now()

                controller.abort()

                await expect(starting).rejects.toBe(controller.signal.reason)
                await closed
                // Not the 15 s the edge has to answer
                expect(Date.now() - stoppedAt).toBeLessThan(2000)
            } finally {
                silent.close()
                await once(silent, 'close')
            }
        })

        it('makes no second attempt when it was stopped while a new token was fetched', async () => {
            edge.answer = () => 401
            const controller = new AbortController()
            let deliver: ((token: string) => void) | undefined

            const starting = bridge({
                signal: controller.signal,
                renewToken: () =>
                    new Promise<string>((resolve) => {
                        deliver = resolve
                    }),
            })
            // The edge refused the first token and the bridge now waits for a new one
            const deliverToken = await edge.until(() => deliver, 'the request for a new token')
            controller.abort()
            edge.answer = () => null
            deliverToken('token-2-EXAMPLE')

            await expect(starting).rejects.toBe(controller.signal.reason)
            await sleep(100)
            expect(edge.attempts).toHaveLength(1)
            expect(edge.connections).toEqual([])
        })

        it('leaves a bridge alone that is already started', async () => {
            const controller = new AbortController()
            await bridge({ signal: controller.signal })
            const connection = await edge.connection(0)

            controller.abort()
            await sleep(50)

            expect(connection.closeCode).toBeNull()
            connection.request_('r1', 'GET', '/still-served')
            expect((await connection.response('r1')).status).toBe(200)
        })
    })

    describe('requests', () => {
        it('runs a request through the interceptor with source public_edge and sends the response back', async () => {
            const interceptor = await serviceBehind((_req, res) => {
                res.writeHead(201, [
                    ['Content-Type', 'application/json'],
                    ['Set-Cookie', 'session=abc; Path=/; HttpOnly'],
                    ['Set-Cookie', 'theme=dark; Path=/'],
                    ['X-Request-Id', 'req-42'],
                ])
                res.end('{"received":true}')
            })
            await bridge({ interceptor })
            const connection = await edge.connection(0)

            connection.request_(
                'r1',
                'POST',
                '/hooks/stripe?attempt=2',
                [['host', 'my-app.hopwire.test']],
                [Buffer.from('{}')]
            )

            const response = await connection.response('r1')
            expect(response.status).toBe(201)
            expect(getHeaderValues(response.headers, 'set-cookie')).toEqual([
                'session=abc; Path=/; HttpOnly',
                'theme=dark; Path=/',
            ])
            expect(getHeaderValues(response.headers, 'x-request-id')).toEqual(['req-42'])
            expect(response.body.toString()).toBe('{"received":true}')
            expect(connection.framesOf('r1').at(-1)).toEqual({ type: 'http_response_end', reqId: 'r1' })

            await connection.until(() => logged[0], 'the exchange in the log')
            expect(logged[0]).toMatchObject({
                source: 'public_edge',
                request: { method: 'POST', path: '/hooks/stripe?attempt=2' },
                response: { status: 201 },
            })
        })

        it('passes the Host header on unchanged and adds X-Forwarded-Host and X-Forwarded-Proto', async () => {
            await bridge()
            const connection = await edge.connection(0)

            connection.request_('r1', 'GET', '/whoami', [
                ['host', 'my-app.hopwire.test'],
                ['x-forwarded-host', 'spoofed.example'],
                ['X-Forwarded-Proto', 'gopher'],
                ['x-custom', 'kept'],
            ])

            const seen = JSON.parse((await connection.response('r1')).body.toString()) as {
                headers: Record<string, string>
            }
            expect(seen.headers.host).toBe('my-app.hopwire.test')
            expect(seen.headers['x-forwarded-host']).toBe('my-app.hopwire.test')
            // The fake edge is reached over ws, so the public side is http
            expect(seen.headers['x-forwarded-proto']).toBe('http')
            expect(seen.headers['x-custom']).toBe('kept')
            // The log holds the request as the local service got it
            await connection.until(() => logged[0], 'the exchange in the log')
            expect(getHeaderValues(logged[0]?.request.headers ?? [], 'x-forwarded-host')).toEqual([
                'my-app.hopwire.test',
            ])
        })

        it('keeps X-Forwarded-Host and X-Forwarded-Proto when the client names them in Connection', async () => {
            await bridge()
            const connection = await edge.connection(0)

            connection.request_('r1', 'GET', '/whoami', [
                ['host', 'my-app.hopwire.test'],
                ['connection', 'keep-alive, X-Forwarded-Proto , x-forwarded-host, x-drop-me'],
                ['x-drop-me', 'gone'],
            ])

            const seen = JSON.parse((await connection.response('r1')).body.toString()) as {
                headers: Record<string, string>
            }
            expect(seen.headers['x-forwarded-host']).toBe('my-app.hopwire.test')
            expect(seen.headers['x-forwarded-proto']).toBe('http')
            // Every other header the client named there is still a hop-by-hop header
            expect(seen.headers['x-drop-me']).toBeUndefined()
        })

        it('says https in X-Forwarded-Proto for an edge reached over wss', async () => {
            // Asked of the function the bridge uses: a wss edge needs a certificate no test has
            expect(forwardedProto(new URL('wss://edge.example.com'))).toBe('https')
            expect(forwardedProto(new URL('ws://127.0.0.1:8787'))).toBe('http')
        })

        it('hands the chunks of a request body to the local service in order', async () => {
            const interceptor = await serviceBehind((req, res) => {
                const hash = createHash('sha256')
                req.on('data', (chunk: Buffer) => hash.update(chunk))
                req.on('end', () => res.end(hash.digest('hex')))
            })
            await bridge({ interceptor })
            const connection = await edge.connection(0)
            const upload = randomBytes(200_000)
            const chunks = [upload.subarray(0, 65536), upload.subarray(65536, 131072), upload.subarray(131072)]

            connection.request_('r1', 'PUT', '/upload', [['content-length', String(upload.length)]], chunks)

            const response = await connection.response('r1')
            expect(response.body.toString()).toBe(createHash('sha256').update(upload).digest('hex'))
        })

        it('sends a large response in chunks of at most 64 KiB', async () => {
            const download = randomBytes(300_000)
            const interceptor = await serviceBehind((_req, res) => {
                res.writeHead(200, { 'content-length': download.length })
                res.end(download)
            })
            await bridge({ interceptor })
            const connection = await edge.connection(0)

            connection.request_('r1', 'GET', '/download')

            const response = await connection.response('r1')
            expect(response.body.equals(download)).toBe(true)
            expect(Math.max(...response.chunkSizes)).toBeLessThanOrEqual(CHUNK_SIZE_BYTES)
            expect(getHeaderValues(response.headers, 'content-length')).toEqual([String(download.length)])
        })

        it('serves several requests at once, each under its own reqId', async () => {
            const interceptor = await serviceBehind((req, res) => {
                // The first request is answered last
                setTimeout(() => res.end(`answer to ${req.url}`), req.url === '/first' ? 150 : 0)
            })
            await bridge({ interceptor })
            const connection = await edge.connection(0)

            connection.request_('r1', 'GET', '/first')
            connection.request_('r2', 'GET', '/second')

            const [first, second] = await Promise.all([connection.response('r1'), connection.response('r2')])
            expect(first.body.toString()).toBe('answer to /first')
            expect(second.body.toString()).toBe('answer to /second')
            const ends = connection.frames
                .filter((frame) => frame.type === 'http_response_end')
                .map((frame) => frame.reqId)
            expect(ends).toEqual(['r2', 'r1'])
        })

        it('answers 502 like every other plane when the local service is down', async () => {
            const down = http.createServer()
            const target = new URL(await listen(down))
            await close(down)
            const interceptor = createInterceptor({
                target,
                serviceName: 'default',
                log: { append: async (block) => void (isCapturedExchange(block) && logged.push(block)) },
            })
            await bridge({ interceptor })
            const connection = await edge.connection(0)

            connection.request_('r1', 'GET', '/hooks')

            const response = await connection.response('r1')
            expect(response.status).toBe(502)
            expect(response.body.toString()).toContain('the local service did not answer')
            await connection.until(() => logged[0], 'the exchange in the log')
            expect(logged[0]).toMatchObject({ source: 'public_edge', response: { status: 502 } })
        })

        it('sends http_response_error when the request cannot be forwarded at all', async () => {
            const interceptor: Interceptor = {
                forward: async () => {
                    throw new Error('boom')
                },
                upgrade: async () => {
                    throw new Error('boom')
                },
            }
            await bridge({ interceptor })
            const connection = await edge.connection(0)

            connection.request_('r1', 'GET', '/hooks')

            await connection.until(() => connection.framesOf('r1')[0], 'a frame for r1')
            expect(connection.framesOf('r1')).toEqual([
                {
                    type: 'http_response_error',
                    reqId: 'r1',
                    status: 502,
                    message: 'Hopwire: the request could not be forwarded',
                },
            ])
        })

        it('sends http_response_error after the start when the answer of the local service breaks off', async () => {
            const interceptor = await serviceBehind((_req, res) => {
                res.writeHead(200, { 'content-length': '1000' })
                res.write('only the first part')
                setTimeout(() => res.destroy(), 50)
            })
            await bridge({ interceptor })
            const connection = await edge.connection(0)

            connection.request_('r1', 'GET', '/half')

            await connection.until(
                () => connection.framesOf('r1').find((frame) => frame.type === 'http_response_error'),
                'the error frame'
            )
            expect(connection.framesOf('r1').map((frame) => frame.type)).toEqual([
                'http_response_start',
                'http_response_chunk',
                'http_response_error',
            ])
        })

        it('ignores frames it cannot read and frames for requests it does not know', async () => {
            await bridge()
            const connection = await edge.connection(0)

            connection.socket.send('{"type":"nonsense"}')
            connection.socket.send('not json at all')
            connection.socket.send(Buffer.from([1, 2, 3]))
            connection.send({ type: 'http_request_chunk', reqId: 'never-started', chunkBase64: 'aGk=' })
            connection.send({ type: 'http_request_end', reqId: 'never-started' })
            connection.request_('r1', 'GET', '/still-here')

            expect((await connection.response('r1')).status).toBe(200)
            expect(edge.connections).toHaveLength(1)
        })

        it('gives a request up whose body chunk is not Base64', async () => {
            await bridge()
            const connection = await edge.connection(0)

            connection.send({
                type: 'http_request_start',
                reqId: 'r1',
                method: 'POST',
                path: '/upload',
                headers: [],
                hasBody: true,
            })
            connection.send({ type: 'http_request_chunk', reqId: 'r1', chunkBase64: '***' })

            expect((await connection.response('r1')).status).toBe(502)
        })
    })

    describe('flow control', () => {
        /** Resolves once the value did not change for the given time. */
        async function settled(read: () => number, quietMs = 300): Promise<number> {
            let last = read()
            let since = Date.now()
            while (Date.now() - since < quietMs) {
                await sleep(20)
                const now = read()
                if (now !== last) {
                    last = now
                    since = Date.now()
                }
            }
            return last
        }

        it('sends no more than a window of a response ahead of the acknowledgements of the edge', async () => {
            // Much more than the buffers of the loopback connection to the service take on their own
            const download = randomBytes(32 * FLOW_WINDOW_BYTES)
            let written = 0
            const interceptor = await serviceBehind((_req, res) => {
                res.writeHead(200, { 'content-length': download.length })
                const pump = (): void => {
                    while (written < download.length) {
                        const piece = download.subarray(written, written + 16384)
                        written += piece.length
                        if (!res.write(piece)) {
                            res.once('drain', pump)
                            return
                        }
                    }
                    res.end()
                }
                pump()
            })
            await bridge({ interceptor })
            const connection = await edge.connection(0)

            connection.request_('r1', 'GET', '/download')

            // Nothing is acknowledged: the sender stops at the window, give or take the chunk it was at
            const first = await settled(() => connection.bodyBytesOf('r1'))
            expect(first).toBeGreaterThanOrEqual(FLOW_WINDOW_BYTES)
            expect(first).toBeLessThan(FLOW_WINDOW_BYTES + CHUNK_SIZE_BYTES)
            // And with it the local service: it was not read to the end to fill the memory of the CLI
            expect(written).toBeLessThan(download.length)

            // The public client took the first window: one more window follows
            connection.send({ type: 'http_response_ack', reqId: 'r1', bytes: FLOW_WINDOW_BYTES })
            const second = await settled(() => connection.bodyBytesOf('r1'))
            expect(second).toBeGreaterThanOrEqual(2 * FLOW_WINDOW_BYTES)
            expect(second).toBeLessThan(2 * FLOW_WINDOW_BYTES + CHUNK_SIZE_BYTES)
            // An older count that arrives late changes nothing
            connection.send({ type: 'http_response_ack', reqId: 'r1', bytes: 1 })
            expect(await settled(() => connection.bodyBytesOf('r1'))).toBe(second)

            connection.send({ type: 'http_response_ack', reqId: 'r1', bytes: download.length })
            const response = await connection.response('r1')
            expect(response.body.equals(download)).toBe(true)
        })

        it('keeps other requests going while one waits for its window', async () => {
            const interceptor = await serviceBehind((req, res) => {
                res.end(req.url === '/big' ? Buffer.alloc(3 * FLOW_WINDOW_BYTES, 1) : 'small')
            })
            await bridge({ interceptor })
            const connection = await edge.connection(0)

            connection.request_('big', 'GET', '/big')
            await settled(() => connection.bodyBytesOf('big'))
            connection.request_('small', 'GET', '/small')

            expect((await connection.response('small')).body.toString()).toBe('small')
            expect(connection.framesOf('big').some((frame) => frame.type === 'http_response_end')).toBe(false)
        })

        it('stops a response and ends the request at the local service when the edge cancels it', async () => {
            // Much more than the buffers of the loopback connection to the service take on their own
            const total = 64 * FLOW_WINDOW_BYTES
            let written = 0
            let closed = false
            const interceptor = await serviceBehind((req, res) => {
                if (req.url === '/next') {
                    res.end('next')
                    return
                }
                const piece = Buffer.alloc(16384, 1)
                const pump = (): void => {
                    while (written < total && !closed) {
                        written += piece.length
                        if (!res.write(piece)) {
                            res.once('drain', pump)
                            return
                        }
                    }
                    res.end()
                }
                res.on('close', () => {
                    closed = true
                })
                pump()
            })
            await bridge({ interceptor })
            const connection = await edge.connection(0)

            connection.request_('r1', 'GET', '/download')
            const before = await settled(() => connection.bodyBytesOf('r1'))
            connection.send({ type: 'http_request_cancel', reqId: 'r1' })

            // The connection to the local service is closed long before it has written everything
            await connection.until(() => (closed ? true : undefined), 'the local response to be closed')
            expect(written).toBeLessThan(total)
            // Nothing follows: no chunk, no end and no error frame
            await sleep(200)
            expect(connection.bodyBytesOf('r1')).toBe(before)
            expect(connection.framesOf('r1').at(-1)?.type).toBe('http_response_chunk')
            // The tunnel is unharmed, and an answer nobody received is not an exchange
            connection.request_('r2', 'GET', '/next')
            expect((await connection.response('r2')).body.toString()).toBe('next')
            expect(logged.map((exchange) => exchange.request.path)).toEqual(['/next'])
        })

        it('ends a request whose body was still arriving when the edge cancels it', async () => {
            let failed = false
            const interceptor = await serviceBehind((req, res) => {
                if (req.url === '/next') {
                    res.end('next')
                    return
                }
                req.on('data', () => {})
                req.on('error', () => {
                    failed = true
                })
            })
            await bridge({ interceptor })
            const connection = await edge.connection(0)

            // The client of the edge went away in the middle of its upload
            connection.send({
                type: 'http_request_start',
                reqId: 'r1',
                method: 'POST',
                path: '/upload',
                headers: [],
                hasBody: true,
            })
            connection.send({
                type: 'http_request_chunk',
                reqId: 'r1',
                chunkBase64: Buffer.from('half').toString('base64'),
            })
            await sleep(100)
            connection.send({ type: 'http_request_cancel', reqId: 'r1' })

            await connection.until(() => (failed ? true : undefined), 'the local request to be given up')
            await sleep(200)
            expect(connection.framesOf('r1')).toEqual([])
            // Chunks that are still on the way for it are for nobody
            connection.send({ type: 'http_request_chunk', reqId: 'r1', chunkBase64: 'aGk=' })
            connection.send({ type: 'http_request_end', reqId: 'r1' })
            connection.request_('r2', 'GET', '/next')
            expect((await connection.response('r2')).status).toBe(200)
        })

        it('ends a request the local service has not answered when the edge cancels it', async () => {
            // The edge stopped waiting (504) or its client went away, and the service still sits on the request
            let arrived = 0
            let closedEarly = 0
            const interceptor = await serviceBehind((req, res) => {
                if (req.url === '/next') {
                    res.end('next')
                    return
                }
                arrived++
                res.on('close', () => {
                    closedEarly += res.writableFinished ? 0 : 1
                })
            })
            await bridge({ interceptor })
            const connection = await edge.connection(0)

            connection.request_('r1', 'GET', '/hangs')
            connection.request_('r2', 'POST', '/hangs', [], [Buffer.from('{}')])
            await connection.until(() => (arrived === 2 ? true : undefined), 'both requests at the service')
            connection.send({ type: 'http_request_cancel', reqId: 'r1' })
            connection.send({ type: 'http_request_cancel', reqId: 'r2' })

            await connection.until(() => (closedEarly === 2 ? true : undefined), 'both requests to be ended')
            // Nothing is sent for them, and a request nobody waited for is not an exchange
            connection.request_('r3', 'GET', '/next')
            expect((await connection.response('r3')).body.toString()).toBe('next')
            expect(connection.frames.filter((frame) => reqIdOf(frame) !== 'r3')).toEqual([])
            expect(logged.map((exchange) => exchange.request.path)).toEqual(['/next'])
        })

        it('ends a request whose body the local service stopped reading when the edge cancels it', async () => {
            let closedEarly = false
            let unread: http.IncomingMessage | null = null
            const service = await serviceBehind((req, res) => {
                if (req.url === '/next') {
                    res.end('next')
                    return
                }
                // Takes nothing of the body and never answers
                unread = req
                res.on('close', () => {
                    closedEarly = !res.writableFinished
                })
            })
            /** Requests the bridge handed to the interceptor and has not got back, answered or given up */
            let held = 0
            const interceptor: Interceptor = {
                forward(request) {
                    held++
                    return service.forward(request).finally(() => held--)
                },
                upgrade: (request) => service.upgrade(request),
            }
            await bridge({ interceptor })
            const connection = await edge.connection(0)

            // More than the connection to the service takes on its own: the body backs up in the bridge, a window of it
            const chunk = randomBytes(CHUNK_SIZE_BYTES)
            connection.send({
                type: 'http_request_start',
                reqId: 'r1',
                method: 'POST',
                path: '/unread',
                headers: [],
                hasBody: true,
            })
            const chunks = Array.from({ length: (64 * FLOW_WINDOW_BYTES) / CHUNK_SIZE_BYTES }, () => chunk)
            // Never through: the service stops taking, and the cancel ends it
            connection.sendWithinWindow('r1', chunks, false).catch(() => {})
            await settled(() => connection.acksOf('r1').at(-1) ?? 0, 500)
            expect(held).toBe(1)
            connection.send({ type: 'http_request_cancel', reqId: 'r1' })

            // The bridge lets go of the request without the service taking a single byte more
            await connection.until(() => (held === 0 ? true : undefined), 'the request to be given up')
            // A service that does not read does not see its connection go either; it does once it reads on
            ;(unread as http.IncomingMessage | null)?.resume()
            await connection.until(() => (closedEarly ? true : undefined), 'the request to be ended at the service')
            connection.request_('r2', 'GET', '/next')
            expect((await connection.response('r2')).body.toString()).toBe('next')
            expect(connection.framesOf('r1')).toEqual([])
            expect(logged.map((exchange) => exchange.request.path)).toEqual(['/next'])
        })

        it('acknowledges a request body as the local service takes it, not as it arrives', async () => {
            // Much more than the buffers of the loopback connection to the service take on their own
            const upload = randomBytes(64 * FLOW_WINDOW_BYTES)
            let resume: () => void = () => {}
            const interceptor = await serviceBehind((req, res) => {
                const hash = createHash('sha256')
                // The service takes nothing until it is told to
                resume = () => {
                    req.on('data', (chunk: Buffer) => hash.update(chunk))
                    req.on('end', () => res.end(hash.digest('hex')))
                }
            })
            await bridge({ interceptor })
            const connection = await edge.connection(0)

            // The edge sends a window ahead of the acknowledgements, no more
            const chunks: Buffer[] = []
            for (let offset = 0; offset < upload.length; offset += CHUNK_SIZE_BYTES) {
                chunks.push(upload.subarray(offset, offset + CHUNK_SIZE_BYTES))
            }
            connection.send({
                type: 'http_request_start',
                reqId: 'r1',
                method: 'PUT',
                path: '/upload',
                headers: [['content-length', String(upload.length)]],
                hasBody: true,
            })
            const sending = connection.sendWithinWindow('r1', chunks)

            // What is acknowledged is what went into the connection to the service before it backed up
            const stalled = await settled(() => connection.acksOf('r1').at(-1) ?? 0, 500)
            expect(stalled).toBeLessThan(upload.length / 2)

            resume()
            await sending
            const response = await connection.response('r1')
            expect(response.body.toString()).toBe(createHash('sha256').update(upload).digest('hex'))
            const acks = connection.acksOf('r1')
            expect(acks).toEqual([...acks].sort((a, b) => a - b))
            expect(acks.at(-1)).toBeGreaterThan(upload.length - 2 * FLOW_ACK_BYTES)
            expect(acks.at(-1)).toBeLessThanOrEqual(upload.length)
        })
    })

    describe('a request body beyond the window', () => {
        it('gives the body up when the edge sends more than a window and a chunk the service has not taken', async () => {
            // An interceptor that holds the request and reads nothing of its body until the test does
            let held: AsyncIterable<Uint8Array> | null = null
            const interceptor: Interceptor = {
                forward(request) {
                    held ??= request.body
                    return new Promise(() => {})
                },
                upgrade: () => new Promise(() => {}),
            }
            await bridge({ interceptor })
            const connection = await edge.connection(0)

            // A window, one chunk and a byte more, without waiting for an acknowledgement
            const chunk = randomBytes(CHUNK_SIZE_BYTES)
            const chunks = Array.from({ length: FLOW_WINDOW_BYTES / CHUNK_SIZE_BYTES + 1 }, () => chunk)
            chunks.push(randomBytes(1))
            expect(chunks.reduce((sum, piece) => sum + piece.length, 0)).toBeGreaterThan(REQUEST_BODY_HELD_MAX_BYTES)
            connection.request_('r1', 'PUT', '/upload', [], chunks)
            // A request of its own after it, so the frames before it have been handled
            connection.request_('r2', 'GET', '/after')
            await connection.until(() => (held === null ? undefined : true), 'the request to reach the interceptor')
            await sleep(200)

            // What waited in the bridge is dropped, and the body fails instead of handing it on
            let read = 0
            const failure = await (async () => {
                for await (const piece of held as unknown as AsyncIterable<Uint8Array>) {
                    read += piece.length
                }
            })().catch((error: unknown) => error)
            expect(failure).toBeInstanceOf(Error)
            expect((failure as Error).message).toBe(
                'The edge sent more of the request body than the flow control window allows'
            )
            expect(read).toBe(0)
        })

        it('hands on the most an edge may send unacknowledged: just under a window, then a whole chunk', async () => {
            let held: AsyncIterable<Uint8Array> | null = null
            const interceptor: Interceptor = {
                forward(request) {
                    held ??= request.body
                    return new Promise(() => {})
                },
                upgrade: () => new Promise(() => {}),
            }
            await bridge({ interceptor })
            const connection = await edge.connection(0)

            // A client's uneven reads: one byte short of a full window the edge still sends a whole chunk
            const small = randomBytes(1_000)
            const chunks = Array.from({ length: Math.floor((FLOW_WINDOW_BYTES - 1) / small.length) }, () => small)
            chunks.push(randomBytes((FLOW_WINDOW_BYTES - 1) % small.length), randomBytes(CHUNK_SIZE_BYTES))
            connection.send({
                type: 'http_request_start',
                reqId: 'r1',
                method: 'PUT',
                path: '/upload',
                headers: [],
                hasBody: true,
            })
            await connection.sendWithinWindow('r1', chunks)
            await connection.until(() => (held === null ? undefined : true), 'the request to reach the interceptor')
            await sleep(200)
            expect(connection.acksOf('r1')).toEqual([])

            let read = 0
            for await (const piece of held as unknown as AsyncIterable<Uint8Array>) {
                read += piece.length
            }
            expect(read).toBe(FLOW_WINDOW_BYTES - 1 + CHUNK_SIZE_BYTES)
        })

        it('takes an upload in uneven pieces in full from a reader that starts late and takes slowly', async () => {
            let held: AsyncIterable<Uint8Array> | null = null
            const interceptor: Interceptor = {
                forward(request) {
                    held ??= request.body
                    return new Promise(() => {})
                },
                upgrade: () => new Promise(() => {}),
            }
            await bridge({ interceptor })
            const connection = await edge.connection(0)

            // Small pieces up to just short of the window, then whole chunks: the first of them goes beyond the window
            const small = randomBytes(1_000)
            const chunks = Array.from({ length: Math.floor(FLOW_WINDOW_BYTES / small.length) }, () => small)
            for (let i = 0; i < (2 * FLOW_WINDOW_BYTES) / CHUNK_SIZE_BYTES; i++) {
                chunks.push(randomBytes(CHUNK_SIZE_BYTES))
            }
            const total = chunks.reduce((sum, piece) => sum + piece.length, 0)
            connection.send({
                type: 'http_request_start',
                reqId: 'r1',
                method: 'PUT',
                path: '/upload',
                headers: [],
                hasBody: true,
            })
            const sending = connection.sendWithinWindow('r1', chunks)
            await connection.until(() => (held === null ? undefined : true), 'the request to reach the interceptor')
            await sleep(200)

            let read = 0
            for await (const piece of held as unknown as AsyncIterable<Uint8Array>) {
                read += piece.length
                await sleep(1)
            }
            await sending
            expect(read).toBe(total)
        })
    })

    describe('keepalive', () => {
        it('sends ping at the interval and keeps the connection while pongs come back', async () => {
            await bridge({ timing: { keepaliveIntervalMs: 30 } })
            const connection = await edge.connection(0)

            await connection.until(() => (connection.pings >= 5 ? true : undefined), 'five pings')

            expect(edge.connections).toHaveLength(1)
            expect(connection.closeCode).toBeNull()
            expect(events).toEqual([])
        })

        it('reconnects after two pings without a pong', async () => {
            edge.answerPings = false
            await bridge({ timing: { keepaliveIntervalMs: 40 } })
            const first = await edge.connection(0)

            const second = await edge.connection(1)

            // Two pings went unanswered; at the third tick the socket was given up instead of pinged again
            expect(first.pings).toBe(2)
            expect(first.closeCode).not.toBeNull()
            expect(events[0]).toMatchObject({ type: 'disconnected' })
            edge.answerPings = true
            second.request_('r1', 'GET', '/after')
            expect((await second.response('r1')).status).toBe(200)
        })

        it('counts missed pongs anew after every pong', async () => {
            let answered = 0
            await bridge({ timing: { keepaliveIntervalMs: 30 } })
            const connection = await edge.connection(0)
            // Every second ping is answered: never two misses in a row
            edge.answerPings = false
            connection.socket.on('message', (data: Buffer) => {
                if (data.toString() === 'ping' && connection.pings % 2 === 0) {
                    answered++
                    connection.socket.send('pong')
                }
            })

            await connection.until(() => (connection.pings >= 8 ? true : undefined), 'eight pings')

            expect(answered).toBeGreaterThanOrEqual(3)
            expect(edge.connections).toHaveLength(1)
        })
    })

    describe('reconnect', () => {
        it('doubles the wait from the initial value to the maximum, with jitter between half and the whole step', () => {
            const spec = { backoffInitialMs: RECONNECT_BACKOFF_MS.initial, backoffMaxMs: RECONNECT_BACKOFF_MS.max }
            const whole = (failures: number) => reconnectDelayMs(failures, { ...spec, random: () => 1 })
            const least = (failures: number) => reconnectDelayMs(failures, { ...spec, random: () => 0 })

            expect([0, 1, 2, 3, 4, 5, 6, 7, 50].map(whole)).toEqual([
                500, 1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000,
            ])
            expect([0, 1, 2, 6, 50].map(least)).toEqual([250, 500, 1000, 15000, 15000])
            expect(reconnectDelayMs(2, { ...spec, random: () => 0.5 })).toBe(1500)
        })

        it('comes back after the edge closed the socket, and serves again', async () => {
            await bridge()
            const first = await edge.connection(0)

            first.socket.close(1001)
            const second = await edge.connection(1)
            second.request_('r1', 'GET', '/again')

            expect((await second.response('r1')).status).toBe(200)
            await reconnected()
            expect(events).toEqual([{ type: 'disconnected', retryInMs: 40 }, { type: 'reconnected' }])
        })

        it('sends the credentials of auth.basic again with every reconnect, so the service stays protected', async () => {
            await bridge({ basicAuth: 'demo:secret' })
            await edge.connection(0)

            edge.connections[0]?.socket.terminate()
            const { request } = await edge.connection(1)

            expect(request.headers['hopwire-basic-auth']).toBe(Buffer.from('demo:secret').toString('base64'))
        })

        it('keeps trying with growing waits while the edge is away, and starts small again after it was back', async () => {
            await bridge()
            await edge.connection(0)
            const lostAt = Date.now()

            // The edge refuses three attempts (as a restarting edge does), then accepts
            let refusals = 3
            edge.answer = () => (refusals-- > 0 ? 503 : null)
            edge.connections[0]?.socket.terminate()
            await edge.connection(1)

            const waits = edge.attempts
                .slice(1)
                .map((attempt, index, all) => attempt.at - (all[index - 1]?.at ?? lostAt))
            // 40, 80, 160 and the maximum 160 again (jitter is fixed at the whole step); timers are never early
            expect(waits).toHaveLength(4)
            expect(waits[0]).toBeGreaterThanOrEqual(38)
            expect(waits[1]).toBeGreaterThanOrEqual(78)
            expect(waits[2]).toBeGreaterThanOrEqual(158)
            expect(waits[3]).toBeGreaterThanOrEqual(158)
            // One line for the outage, not one per attempt
            await reconnected()
            expect(events).toEqual([{ type: 'disconnected', retryInMs: 40 }, { type: 'reconnected' }])

            // The count starts over once a connection was made
            const again = Date.now()
            edge.connections[1]?.socket.terminate()
            await edge.connection(2)
            expect((edge.attempts.at(-1)?.at ?? 0) - again).toBeLessThan(150)
            await reconnected(2)
            expect(events.at(-2)).toEqual({ type: 'disconnected', retryInMs: 40 })
        })

        it('reconnects when the edge was stopped and started again on the same port', async () => {
            await bridge()
            await edge.connection(0)

            await edge.stop()
            await sleep(200)
            await edge.start()

            const back = await edge.connection(1)
            back.request_('r1', 'GET', '/after-restart')
            expect((await back.response('r1')).status).toBe(200)
        })

        it('does not reconnect after close code 4000 and says that another tunnel took the subdomain', async () => {
            const started = await bridge()
            const connection = await edge.connection(0)

            connection.socket.close(4000, 'Replaced by a newer connection')

            const reason = await started.ended
            expect(reason).toBeInstanceOf(HopwireError)
            expect(reason.message).toMatch(/Another tunnel connected for the subdomain my-app/)
            await sleep(300)
            expect(edge.attempts).toHaveLength(1)
            expect(events).toEqual([])
        })

        it('gives up when the edge answers a reconnect with 401', async () => {
            const started = await bridge()
            const connection = await edge.connection(0)

            edge.answer = () => 401
            connection.socket.terminate()

            expect((await started.ended).message).toMatch(/refused the token \(401\)/)
            await sleep(200)
            expect(edge.attempts).toHaveLength(2)
        })

        it('fetches a new token when a reconnect is answered with 401, once per refusal', async () => {
            let valid = 'token-1'
            let renewals = 0
            edge.answer = (request) => (request.headers.authorization === `Bearer ${valid}` ? null : 401)
            await bridge({
                token: 'token-1',
                renewToken: async () => `token-${++renewals + 1}`,
            })

            // The first token expires while the tunnel is up; the next connect needs a new one
            valid = 'token-2'
            edge.connections[0]?.socket.terminate()
            await edge.connection(1)
            valid = 'token-3'
            edge.connections[1]?.socket.terminate()
            await edge.connection(2)

            expect(renewals).toBe(2)
            expect(edge.attempts.map((attempt) => attempt.authorization)).toEqual([
                'Bearer token-1',
                'Bearer token-1',
                'Bearer token-2',
                'Bearer token-2',
                'Bearer token-3',
            ])
        })

        it('treats close code 4001 as a token that has to be replaced', async () => {
            const withoutRenewal = await bridge()
            ;(await edge.connection(0)).socket.close(4001, 'Token expired')

            expect((await withoutRenewal.ended).message).toMatch(/token expired or was revoked/)
            await sleep(150)
            expect(edge.attempts).toHaveLength(1)

            let valid = 'token-1'
            let renewals = 0
            edge.answer = (request) => (request.headers.authorization === `Bearer ${valid}` ? null : 401)
            await bridge({ token: 'token-1', renewToken: async () => `token-${++renewals + 1}` })
            valid = 'token-2'
            const before = edge.attempts.length
            ;(await edge.connection(1)).socket.close(4001, 'Token expired')

            // The new token is fetched before the attempt: the expired one is not offered again
            await edge.connection(2)
            expect(edge.attempts.slice(before).map((attempt) => attempt.authorization)).toEqual(['Bearer token-2'])
            expect(renewals).toBe(1)
            // An expiry is no lost connection: nothing is reported, and the next expiry is handled the same
            await sleep(100)
            expect(events).toEqual([])
            valid = 'token-3'
            ;(await edge.connection(2)).socket.close(4001, 'Token expired')
            await edge.connection(3)
            expect(edge.attempts.at(-1)?.authorization).toBe('Bearer token-3')
            expect(renewals).toBe(2)
        })

        it('reports the loss when the edge is away after close code 4001, and the return', async () => {
            await bridge({ renewToken: async () => 'token-2' })
            edge.answer = () => 503
            ;(await edge.connection(0)).socket.close(4001, 'Token expired')
            await edge.until(() => (edge.attempts.length >= 3 ? true : undefined), 'two attempts that fail')
            edge.answer = () => null

            await reconnected()
            expect(events.map((event) => event.type)).toEqual(['disconnected', 'reconnected'])
            expect(edge.attempts.slice(1).every((attempt) => attempt.authorization === 'Bearer token-2')).toBe(true)
        })

        it('fetches another token when the renewed one grew old while the edge was away', async () => {
            // Close code 4001, a new token, and then an edge that cannot be reached until that token has expired
            // too: its 401 is a refusal of its own, not the second refusal of the first one
            let renewals = 0
            let phase: 'up' | 'away' | 'back' = 'up'
            edge.answer = (request) => {
                if (phase === 'away') {
                    return 503
                }
                return phase === 'back' && request.headers.authorization !== 'Bearer token-3' ? 401 : null
            }
            const started = await bridge({ token: 'token-1', renewToken: async () => `token-${++renewals + 1}` })
            let ended = false
            void started.ended.then(() => (ended = true))

            phase = 'away'
            ;(await edge.connection(0)).socket.close(4001, 'Token expired')
            await edge.until(() => (edge.attempts.length >= 4 ? true : undefined), 'three attempts that fail')
            phase = 'back'

            const back = await edge.connection(1)
            await reconnected()
            expect(ended).toBe(false)
            expect(renewals).toBe(2)
            const offered = edge.attempts.map((attempt) => attempt.authorization)
            // token-2 was offered while the edge was away and once more when it was back; never after its refusal
            expect(offered[0]).toBe('Bearer token-1')
            expect(offered.slice(1, -1).every((authorization) => authorization === 'Bearer token-2')).toBe(true)
            expect(offered.at(-1)).toBe('Bearer token-3')
            expect(offered.lastIndexOf('Bearer token-2')).toBe(offered.length - 2)
            back.request_('r1', 'GET', '/served-again')
            expect((await back.response('r1')).status).toBe(200)
            expect(events.map((event) => event.type)).toEqual(['disconnected', 'reconnected'])
        })

        it('gives up when the token fetched for that second refusal is refused at once', async () => {
            let renewals = 0
            let phase: 'up' | 'away' | 'back' = 'up'
            edge.answer = () => (phase === 'up' ? null : phase === 'away' ? 503 : 401)
            const started = await bridge({ token: 'token-1', renewToken: async () => `token-${++renewals + 1}` })

            phase = 'away'
            ;(await edge.connection(0)).socket.close(4001, 'Token expired')
            await edge.until(() => (edge.attempts.length >= 3 ? true : undefined), 'two attempts that fail')
            phase = 'back'

            expect((await started.ended).message).toMatch(/refused the token \(401\), and a new one/)
            // One renewal per refusal: token-2 for the 4001, token-3 for the 401 of token-2, and no fourth
            expect(renewals).toBe(2)
            expect(edge.attempts.at(-1)?.authorization).toBe('Bearer token-3')
            expect(edge.attempts.at(-2)?.authorization).toBe('Bearer token-2')
            await sleep(200)
            expect(renewals).toBe(2)
        })

        it('gives up when the token fetched after close code 4001 is refused as well', async () => {
            let valid = 'token-1'
            edge.answer = (request) => (request.headers.authorization === `Bearer ${valid}` ? null : 401)
            const started = await bridge({ token: 'token-1', renewToken: async () => 'token-2' })
            valid = 'none'
            ;(await edge.connection(0)).socket.close(4001, 'Token expired')

            expect((await started.ended).message).toMatch(/refused the token \(401\)/)
            expect(edge.attempts.map((attempt) => attempt.authorization)).toEqual(['Bearer token-1', 'Bearer token-2'])
        })

        it('says that the new token of the control plane was refused as well', async () => {
            let valid = 'token-1'
            edge.answer = (request) => (request.headers.authorization === `Bearer ${valid}` ? null : 401)
            const started = await bridge({ token: 'token-1', renewToken: async () => 'token-2' })
            valid = 'none'
            ;(await edge.connection(0)).socket.close(4001, 'Token expired')

            expect((await started.ended).message).toBe(
                `The edge at ws://127.0.0.1:${edge.port} refused the token (401), and a new one from the control plane as well; check that this edge belongs to the control plane you are logged in to.`
            )
        })
    })

    describe('a token renewed ahead of its expiry', () => {
        const revoked = new HopwireError('The control plane does not accept the API token (401).')
        const away = new TemporaryError('The control plane cannot be reached (ECONNREFUSED).')

        it('sends a new token on the open socket when half of the time the edge named has passed', async () => {
            edge.tokenExpiresInMs = 400
            let renewals = 0
            const startedAt = Date.now()
            await bridge({ token: 'token-1', renewToken: async () => `token-${++renewals + 1}` })
            const connection = await edge.connection(0)

            await connection.until(() => (connection.renewals().length > 0 ? true : undefined), 'a token_renew frame')

            // Timers are never early
            expect(Date.now() - startedAt).toBeGreaterThanOrEqual(195)
            expect(connection.renewals()).toEqual(['token-2'])
            // Nothing else happened: the same socket, no new connect request, nothing reported
            expect(edge.attempts).toHaveLength(1)
            expect(connection.closeCode).toBeNull()
            expect(events).toEqual([])
        })

        it('keeps renewing at half of the time each answer of the edge names, and serves on the same socket', async () => {
            edge.tokenExpiresInMs = 200
            let renewals = 0
            let release: () => void = () => {}
            const held = new Promise<void>((resolve) => {
                release = resolve
            })
            const interceptor = await serviceBehind((_req, res) => {
                void held.then(() => res.end('whole'))
            })
            await bridge({ interceptor, token: 'token-1', renewToken: async () => `token-${++renewals + 1}` })
            const connection = await edge.connection(0)
            // A request that is in flight across every renewal
            connection.request_('r1', 'GET', '/slow')

            for (const expected of ['token-2', 'token-3', 'token-4']) {
                await connection.until(
                    () => (connection.renewals().at(-1) === expected ? true : undefined),
                    `the renewal with ${expected}`
                )
                connection.send({ type: 'token_renewed', expiresInMs: 200 })
            }
            release()

            expect((await connection.response('r1')).body.toString()).toBe('whole')
            expect(edge.attempts).toHaveLength(1)
            expect(events).toEqual([])
        })

        it('waits for the answer of the edge before it plans the next renewal', async () => {
            edge.tokenExpiresInMs = 100
            let renewals = 0
            await bridge({ renewToken: async () => `token-${++renewals + 1}` })
            const connection = await edge.connection(0)
            await connection.until(() => (connection.renewals().length > 0 ? true : undefined), 'a token_renew frame')

            // An edge that does not take the token says nothing: the bridge does not send token after token
            await sleep(300)

            expect(renewals).toBe(1)
            expect(connection.renewals()).toEqual(['token-2'])
        })

        it('connects with the newest token after the socket was lost', async () => {
            edge.tokenExpiresInMs = 100
            await bridge({ token: 'token-1', renewToken: async () => 'token-2' })
            const connection = await edge.connection(0)
            await connection.until(() => (connection.renewals().length > 0 ? true : undefined), 'a token_renew frame')

            connection.socket.terminate()
            await edge.connection(1)

            expect(edge.attempts.map((attempt) => attempt.authorization)).toEqual(['Bearer token-1', 'Bearer token-2'])
        })

        it('renews nothing for a token that does not expire, and nothing without a way to get a new one', async () => {
            let renewals = 0
            await bridge({ renewToken: async () => `token-${++renewals + 1}` })
            edge.tokenExpiresInMs = 100
            await bridge({ subdomain: 'other-app' })

            await sleep(300)

            expect(renewals).toBe(0)
            expect(edge.connections.flatMap((connection) => connection.renewals())).toEqual([])
        })

        it('asks the control plane again while it is away, with the waits of a lost connection', async () => {
            edge.tokenExpiresInMs = 100
            const fetchedAt: number[] = []
            await bridge({
                token: 'token-1',
                renewToken: async () => {
                    fetchedAt.push(Date.now())
                    if (fetchedAt.length < 4) {
                        throw away
                    }
                    return 'token-2'
                },
            })
            const connection = await edge.connection(0)

            await connection.until(() => (connection.renewals().length > 0 ? true : undefined), 'a token_renew frame')

            expect(connection.renewals()).toEqual(['token-2'])
            // 40, 80 and 160 ms between the four fetches (jitter is fixed at the whole step); timers are never early
            const waits = fetchedAt.slice(1).map((at, index) => at - (fetchedAt[index] ?? 0))
            expect(waits[0]).toBeGreaterThanOrEqual(38)
            expect(waits[1]).toBeGreaterThanOrEqual(78)
            expect(waits[2]).toBeGreaterThanOrEqual(158)
            // The socket was up all the time: the public URL was never offline, so nothing is reported
            expect(edge.attempts).toHaveLength(1)
            expect(events).toEqual([])
        })

        it('ends the tunnel with the sentence of the control plane when it says no for good', async () => {
            edge.tokenExpiresInMs = 100
            let fetches = 0
            const started = await bridge({
                renewToken: async () => {
                    fetches++
                    throw revoked
                },
            })

            expect(await started.ended).toBe(revoked)
            // Ended means not served any more: the bridge closed its socket and does not come back
            const connection = await edge.connection(0)
            await connection.until(() => connection.closeCode ?? undefined, 'the close of the socket')
            expect(connection.closeCode).toBe(1000)
            await sleep(150)
            expect(fetches).toBe(1)
            expect(edge.attempts).toHaveLength(1)
            expect(events).toEqual([])
        })

        it('falls back to a new socket when the edge closes with 4001 before a new token reached it', async () => {
            edge.tokenExpiresInMs = 10_000
            let renewals = 0
            await bridge({ token: 'token-1', renewToken: async () => `token-${++renewals + 1}` })

            ;(await edge.connection(0)).socket.close(4001, 'Token expired')
            const second = await edge.connection(1)

            expect(second.request.headers.authorization).toBe('Bearer token-2')
            expect(renewals).toBe(1)
        })

        it('stops renewing once the bridge is closed', async () => {
            edge.tokenExpiresInMs = 200
            let renewals = 0
            const started = await bridge({ renewToken: async () => `token-${++renewals + 1}` })
            await edge.connection(0)

            await started.close()
            await sleep(300)

            expect(renewals).toBe(0)
        })

        it('ignores an answer of the edge that names no whole number of milliseconds', async () => {
            let renewals = 0
            edge.tokenExpiresInMs = -1
            await bridge({ renewToken: async () => `token-${++renewals + 1}` })

            await sleep(200)

            expect(renewals).toBe(0)
        })
    })

    describe('a new token that cannot be fetched', () => {
        const revoked = new HopwireError('The control plane does not accept the API token (401).')
        const away = new TemporaryError('The control plane cannot be reached (ECONNREFUSED).')

        it('fails the start with the sentence of the control plane, and does not ask the edge again', async () => {
            edge.answer = () => 401

            const failure = await bridge({
                token: 'token-1',
                renewToken: async () => {
                    throw revoked
                },
            }).catch((error: unknown) => error)

            expect(failure).toBe(revoked)
            await sleep(150)
            // The refused token was not offered a second time
            expect(edge.attempts.map((attempt) => attempt.authorization)).toEqual(['Bearer token-1'])
        })

        it('fails the start as well when the control plane is only away for the moment', async () => {
            edge.answer = () => 403

            const failure = await bridge({
                renewToken: async () => {
                    throw away
                },
            }).catch((error: unknown) => error)

            expect(failure).toBe(away)
            expect(edge.attempts).toHaveLength(1)
        })

        it('fails the start with a sentence of its own when the fetch failed without one', async () => {
            edge.answer = () => 401

            const failure = await bridge({
                renewToken: async () => {
                    throw new Error('boom')
                },
            }).catch((error: unknown) => error)

            expect(failure).toBeInstanceOf(HopwireError)
            expect((failure as Error).message).toBe(
                `No new token could be fetched for the subdomain my-app, so the edge at ws://127.0.0.1:${edge.port} no longer serves it; start the tunnel again.`
            )
        })

        it('ends a running tunnel with the sentence of the control plane when it says no for good', async () => {
            let fetches = 0
            const started = await bridge({
                token: 'token-1',
                renewToken: async () => {
                    fetches++
                    throw revoked
                },
            })
            ;(await edge.connection(0)).socket.close(4001, 'Token expired')

            expect(await started.ended).toBe(revoked)
            await sleep(150)
            expect(fetches).toBe(1)
            // The expired token was not offered again, and nothing was reported as a lost connection
            expect(edge.attempts).toHaveLength(1)
            expect(events).toEqual([])
        })

        it('asks again later while the control plane is away, and never offers the expired token', async () => {
            let fetches = 0
            edge.answer = (request) => (request.headers.authorization === 'Bearer token-1' && fetches > 0 ? 401 : null)
            await bridge({
                token: 'token-1',
                renewToken: async () => {
                    if (++fetches < 4) {
                        throw away
                    }
                    return 'token-2'
                },
            })
            ;(await edge.connection(0)).socket.close(4001, 'Token expired')

            await edge.connection(1)
            await reconnected()
            expect(fetches).toBe(4)
            expect(edge.attempts.map((attempt) => attempt.authorization)).toEqual(['Bearer token-1', 'Bearer token-2'])
            // The public URL was offline meanwhile: reported once, and its return once
            expect(events.map((event) => event.type)).toEqual(['disconnected', 'reconnected'])
        })

        it('asks again later after a 401 on a reconnect, and gives up when the control plane then says no', async () => {
            let valid = 'token-1'
            let fetches = 0
            edge.answer = (request) => (request.headers.authorization === `Bearer ${valid}` ? null : 401)
            const started = await bridge({
                token: 'token-1',
                renewToken: async () => {
                    throw ++fetches < 3 ? away : revoked
                },
            })
            valid = 'token-2'
            edge.connections[0]?.socket.terminate()

            expect(await started.ended).toBe(revoked)
            expect(fetches).toBe(3)
            // One attempt with the token that had worked until then; after its refusal only the control plane is asked
            expect(edge.attempts.map((attempt) => attempt.authorization)).toEqual(['Bearer token-1', 'Bearer token-1'])
        })

        it('makes no further attempt once it is closed while it waits for the control plane', async () => {
            let fetches = 0
            const started = await bridge({
                renewToken: async () => {
                    fetches++
                    throw away
                },
            })
            ;(await edge.connection(0)).socket.close(4001, 'Token expired')
            await edge.until(() => (fetches >= 2 ? true : undefined), 'two fetches that fail')

            await started.close()
            const after = fetches
            await sleep(200)

            expect(fetches).toBe(after)
            expect(edge.attempts).toHaveLength(1)
        })
    })

    describe('requests in flight when the socket is lost', () => {
        it('ends the request to the local service and sends nothing of it on the next connection', async () => {
            let closedEarly = false
            const interceptor = await serviceBehind((req, res) => {
                if (req.url === '/after') {
                    res.end('after')
                    return
                }
                res.writeHead(200, { 'content-type': 'text/plain' })
                // A response that goes on until its connection is closed
                const timer = setInterval(() => res.write('x'.repeat(1024)), 10)
                res.on('close', () => {
                    clearInterval(timer)
                    closedEarly = !res.writableFinished
                })
            })
            await bridge({ interceptor })
            const first = await edge.connection(0)

            first.request_('r1', 'GET', '/stream')
            await first.until(() => first.frames.find((frame) => frame.type === 'http_response_chunk'), 'a first chunk')
            first.socket.terminate()

            const second = await edge.connection(1)
            await second.until(() => (closedEarly ? true : undefined), 'the local response to be closed')
            second.request_('r2', 'GET', '/after')
            expect((await second.response('r2')).body.toString()).toBe('after')
            expect(second.framesOf('r1')).toEqual([])
            // An answer nobody received is not an exchange
            expect(logged.map((exchange) => exchange.request.path)).toEqual(['/after'])
        })

        it('breaks off a request body that was still arriving', async () => {
            let failed = false
            const received: Buffer[] = []
            const interceptor = await serviceBehind((req, res) => {
                req.on('data', (chunk: Buffer) => received.push(chunk))
                req.on('error', () => {
                    failed = true
                })
                req.on('end', () => res.end('complete'))
            })
            await bridge({ interceptor })
            const first = await edge.connection(0)

            first.send({
                type: 'http_request_start',
                reqId: 'r1',
                method: 'POST',
                path: '/upload',
                headers: [],
                hasBody: true,
            })
            first.send({
                type: 'http_request_chunk',
                reqId: 'r1',
                chunkBase64: Buffer.from('first half').toString('base64'),
            })
            await first.until(() => (received.length > 0 ? true : undefined), 'the first half at the local service')
            first.socket.terminate()

            await edge.connection(1)
            await first.until(() => (failed ? true : undefined), 'the local request to fail')
            expect(Buffer.concat(received).toString()).toBe('first half')
        })

        it('does not answer a request whose response had not begun, and stops reading the late answer', async () => {
            let release: () => void = () => {}
            let closedEarly = false
            const interceptor = await serviceBehind((_req, res) => {
                release = () => {
                    res.writeHead(200)
                    res.write('late')
                }
                res.on('close', () => {
                    closedEarly = !res.writableFinished
                })
            })
            await bridge({ interceptor })
            const first = await edge.connection(0)

            first.request_('r1', 'GET', '/slow')
            await sleep(100)
            first.socket.terminate()
            const second = await edge.connection(1)
            release()

            await second.until(() => (closedEarly ? true : undefined), 'the late answer to be closed')
            expect(second.frames).toEqual([])
        })

        it('ends an answer that arrives while the socket is closing and can no longer be sent', async () => {
            let release: () => void = () => {}
            let closedEarly = false
            const interceptor = await serviceBehind((_req, res) => {
                release = () => {
                    res.writeHead(200)
                    // An answer that never ends: only a closed connection ends it
                    res.write('late')
                }
                res.on('close', () => {
                    closedEarly = !res.writableFinished
                })
            })
            await bridge({ interceptor })
            const first = await edge.connection(0)

            first.request_('r1', 'GET', '/slow')
            await sleep(100)
            // The edge closes; until the connection is gone the socket takes no frame any more
            edge.closeAndLinger(1012)
            await sleep(100)
            release()

            await first.until(() => (closedEarly ? true : undefined), 'the late answer to be closed')
            expect(logged).toEqual([])
        })
    })

    describe('requests the local service has not answered', () => {
        /** A service that never answers and counts the requests whose connection was closed under it. */
        async function hanging(): Promise<{ interceptor: Interceptor; state: { arrived: number; closed: number } }> {
            const state = { arrived: 0, closed: 0 }
            const interceptor = await serviceBehind((_req, res) => {
                state.arrived++
                res.on('close', () => {
                    state.closed += res.writableFinished ? 0 : 1
                })
            })
            return { interceptor, state }
        }

        it('are ended at the service when the socket to the edge is lost', async () => {
            const { interceptor, state } = await hanging()
            await bridge({ interceptor })
            const first = await edge.connection(0)

            first.request_('r1', 'GET', '/hangs')
            await first.until(() => (state.arrived === 1 ? true : undefined), 'the request at the service')
            first.socket.terminate()

            await first.until(() => (state.closed === 1 ? true : undefined), 'the request to be ended at the service')
            const second = await edge.connection(1)
            await sleep(150)
            expect(second.frames).toEqual([])
            expect(logged).toEqual([])
        })

        it('are ended at the service when the bridge is closed', async () => {
            const { interceptor, state } = await hanging()
            const started = await bridge({ interceptor })
            const connection = await edge.connection(0)

            connection.request_('r1', 'GET', '/hangs')
            await connection.until(() => (state.arrived === 1 ? true : undefined), 'the request at the service')
            await started.close()

            await connection.until(() => (state.closed === 1 ? true : undefined), 'the request to be ended')
            expect(logged).toEqual([])
        })
    })

    describe('close', () => {
        it('acts on a close of the edge although the edge leaves the connection open after the handshake', async () => {
            // An edge may answer the close frame of the CLI and then keep the connection for seconds
            const started = await bridge()
            await edge.connection(0)
            const closedAt = Date.now()
            edge.closeAndLinger(4000)

            expect((await started.ended).message).toMatch(/Another tunnel connected/)
            expect(Date.now() - closedAt).toBeLessThan(3000)
        })

        it('closes the socket with 1000 and does not come back', async () => {
            const started = await bridge()
            const connection = await edge.connection(0)

            await started.close()

            await connection.until(() => connection.closeCode ?? undefined, 'the close')
            expect(connection.closeCode).toBe(1000)
            await sleep(200)
            expect(edge.attempts).toHaveLength(1)
            expect(events).toEqual([])
        })

        it('stops a reconnect that was waiting', async () => {
            const started = await bridge({ timing: { backoffInitialMs: 200, backoffMaxMs: 200 } })
            ;(await edge.connection(0)).socket.terminate()
            await edge.until(() => (events.length > 0 ? true : undefined), 'the loss to be noticed')

            await started.close()

            await sleep(400)
            expect(edge.attempts).toHaveLength(1)
        })
    })
})

/** Security audit of 2026-11-28: a body queue is let go by every way its reader can end. */
describe('the body queue of a public request', () => {
    it('is settled, and takes no more, when its reader leaves before the end', async () => {
        let settled = 0
        const queue = new BodyQueue(
            () => {},
            () => {
                settled++
            }
        )
        queue.push(Buffer.alloc(1024, 1))
        queue.push(Buffer.alloc(1024, 2))
        for await (const chunk of queue) {
            expect(chunk.length).toBe(1024)
            // The local service answered and the interceptor stops reading
            break
        }
        expect(settled).toBe(1)

        // Frames that still arrive are for nobody: nothing is held, and a second reader gets the failure
        queue.push(Buffer.alloc(CHUNK_SIZE_BYTES, 3))
        queue.end()
        expect(settled).toBe(1)
        const again = (async () => {
            for await (const chunk of queue) {
                void chunk
            }
        })()
        await expect(again).rejects.toThrow('The reader of the request body left')
    })

    it('is settled once by the end frame for a reader that takes everything', async () => {
        let settled = 0
        const queue = new BodyQueue(
            () => {},
            () => {
                settled++
            }
        )
        queue.push(Buffer.from('ab'))
        queue.end()
        const taken: string[] = []
        for await (const chunk of queue) {
            taken.push(Buffer.from(chunk).toString())
        }
        expect(taken).toEqual(['ab'])
        expect(settled).toBe(1)
    })
})
