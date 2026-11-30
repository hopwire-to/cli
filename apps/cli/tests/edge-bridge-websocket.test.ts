import { once } from 'node:events'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import {
    CHUNK_SIZE_BYTES,
    FLOW_ACK_BYTES,
    WS_MESSAGE_MAX_BYTES,
    WS_MESSAGE_OVERHEAD_BYTES,
    decodeCliToEdgeMessage,
    encodeMessage,
    getHeader,
    getHeaderValues,
    type CapturedExchange,
    type CliToEdgeMessage,
    type EdgeToCliMessage,
    type HeaderList,
    webSocketMessageCost,
    isCapturedExchange,
} from '@hopwire/protocol'
import { startEdgeBridge, type BridgeTiming, type EdgeBridge } from '../src/edge-bridge.js'
import { createInterceptor } from '../src/interceptor.js'
import { binaryPayload, settled, startSocketService, type SocketService } from './websocket-helpers.js'

/** One connection a CLI made to the fake edge: every frame it sent, and what a test sends back. */
class EdgeConnection {
    readonly frames: CliToEdgeMessage[] = []
    /** Text frames that are no protocol frames: the keepalive */
    readonly texts: string[] = []
    closeCode: number | null = null

    constructor(readonly socket: WebSocket) {
        socket.on('message', (data: Buffer) => {
            const text = data.toString('utf8')
            if (text.startsWith('{')) {
                this.frames.push(decodeCliToEdgeMessage(text))
            } else {
                this.texts.push(text)
            }
        })
        socket.on('close', (code: number) => {
            this.closeCode = code
        })
        socket.on('error', () => {})
    }

    send(frame: EdgeToCliMessage): void {
        this.socket.send(encodeMessage(frame))
    }

    open(reqId: string, path: string, headers: HeaderList = []): void {
        this.send({
            type: 'ws_open',
            reqId,
            path,
            headers: [
                ['host', 'my-app.hopwire.test'],
                ['upgrade', 'websocket'],
                ['connection', 'Upgrade'],
                ['sec-websocket-key', 'dGhlIHNhbXBsZSBub25jZQ=='],
                ['sec-websocket-version', '13'],
                ...headers,
            ],
        })
    }

    /** Sends one message of the public client, in pieces of a chunk like the edge. */
    sendMessage(reqId: string, data: string | Buffer): void {
        const binary = typeof data !== 'string'
        const bytes = Buffer.from(data)
        let offset = 0
        do {
            const piece = bytes.subarray(offset, offset + CHUNK_SIZE_BYTES)
            const first = offset === 0
            offset += piece.length
            this.send({
                type: 'ws_message',
                reqId,
                binary,
                dataBase64: piece.toString('base64'),
                first,
                final: offset >= bytes.length,
            })
        } while (offset < bytes.length)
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
            await sleep(10)
        }
    }

    framesOf(reqId: string): CliToEdgeMessage[] {
        return this.frames.filter((frame) => 'reqId' in frame && frame.reqId === reqId)
    }

    async accepted(reqId: string): Promise<Extract<CliToEdgeMessage, { type: 'ws_accept' }>> {
        return this.until(
            () =>
                this.frames.find(
                    (frame): frame is Extract<CliToEdgeMessage, { type: 'ws_accept' }> =>
                        frame.type === 'ws_accept' && frame.reqId === reqId
                ),
            'ws_accept'
        )
    }

    /** The messages of the local service that arrived whole, in order. */
    messagesOf(reqId: string): Array<{ data: Buffer; binary: boolean }> {
        const messages: Array<{ data: Buffer; binary: boolean }> = []
        let pieces: Buffer[] = []
        for (const frame of this.frames) {
            if (frame.type !== 'ws_message' || frame.reqId !== reqId) {
                continue
            }
            if (frame.first) {
                pieces = []
            }
            pieces.push(Buffer.from(frame.dataBase64, 'base64'))
            if (frame.final) {
                messages.push({ data: Buffer.concat(pieces), binary: frame.binary })
            }
        }
        return messages
    }

    async message(reqId: string, index: number): Promise<{ data: Buffer; binary: boolean }> {
        return this.until(() => this.messagesOf(reqId)[index], `message ${index} of the service`)
    }

    closesOf(reqId: string): Array<{ code: number; reason: string }> {
        return this.frames.flatMap((frame) =>
            frame.type === 'ws_close' && frame.reqId === reqId ? [{ code: frame.code, reason: frame.reason }] : []
        )
    }

    async closeOf(reqId: string): Promise<{ code: number; reason: string }> {
        return this.until(() => this.closesOf(reqId)[0], 'ws_close')
    }

    /** The response frames the bridge sent instead of an accept, once they are complete. */
    async response(reqId: string): Promise<{ status: number; headers: HeaderList; body: string }> {
        await this.until(
            () =>
                this.framesOf(reqId).find(
                    (frame) => frame.type === 'http_response_end' || frame.type === 'http_response_error'
                ),
            'the end of the response'
        )
        const frames = this.framesOf(reqId)
        const start = frames[0]
        if (start?.type !== 'http_response_start') {
            throw new Error(`The answer began with ${start?.type}`)
        }
        const body = Buffer.concat(
            frames.flatMap((frame) =>
                frame.type === 'http_response_chunk' ? [Buffer.from(frame.chunkBase64, 'base64')] : []
            )
        )
        return { status: start.status, headers: start.headers, body: body.toString('utf8') }
    }
}

/** A stand-in for the edge: accepts the connect request and records what the CLI sends. */
class FakeEdge {
    readonly connections: EdgeConnection[] = []
    /** Sent as Hopwire-Keepalive with the 101; null leaves the header out */
    keepalive: string | null = null
    /** Whether the keepalive of the CLI is answered */
    answerPings = true
    private readonly server = http.createServer()
    private readonly sockets = new Set<Duplex>()
    private readonly accepter = new WebSocketServer({ noServer: true })
    port = 0

    async start(): Promise<void> {
        this.accepter.on('headers', (headers: string[]) => {
            if (this.keepalive !== null) {
                headers.push(`Hopwire-Keepalive: ${this.keepalive}`)
            }
        })
        this.server.on('upgrade', (request, socket, head) => {
            this.sockets.add(socket)
            socket.once('close', () => this.sockets.delete(socket))
            this.accepter.handleUpgrade(request, socket, head, (accepted) => {
                const connection = new EdgeConnection(accepted)
                accepted.on('message', (data: Buffer) => {
                    const text = data.toString('utf8')
                    if (this.answerPings && text.startsWith('ping')) {
                        accepted.send(text.replace('ping', 'pong'))
                    }
                })
                this.connections.push(connection)
            })
        })
        this.server.listen(0, '127.0.0.1')
        await once(this.server, 'listening')
        this.port = (this.server.address() as AddressInfo).port
    }

    get url(): URL {
        return new URL(`ws://127.0.0.1:${this.port}`)
    }

    async connection(index: number): Promise<EdgeConnection> {
        const deadline = Date.now() + 10_000
        while (this.connections[index] === undefined) {
            if (Date.now() > deadline) {
                throw new Error(`Connection ${index} never came`)
            }
            await sleep(10)
        }
        return this.connections[index]
    }

    /** Cuts every connection, like an edge that went away. */
    cut(): void {
        for (const socket of this.sockets) {
            socket.destroy()
        }
    }

    async stop(): Promise<void> {
        this.server.close()
        this.cut()
        await once(this.server, 'close')
    }
}

const FAST: Partial<BridgeTiming> = {
    keepaliveIntervalMs: 10_000,
    backoffInitialMs: 40,
    backoffMaxMs: 160,
    random: () => 1,
}

/** The CLI side of public WebSockets: the real bridge and interceptor, a fake edge and a local WebSocket service. */
describe('edge bridge: WebSocket passthrough', { timeout: 20_000 }, () => {
    let edge: FakeEdge
    let service: SocketService
    let bridges: EdgeBridge[]
    let logged: CapturedExchange[]

    async function bridge(timing: Partial<BridgeTiming> = {}): Promise<EdgeConnection> {
        const interceptor = createInterceptor({
            target: new URL(service.url),
            serviceName: 'default',
            log: { append: async (block) => void (isCapturedExchange(block) && logged.push(block)) },
        })
        bridges.push(
            await startEdgeBridge({
                edgeUrl: edge.url,
                subdomain: 'my-app',
                token: 'dev-token',
                interceptor,
                timing: { ...FAST, ...timing },
            })
        )
        return edge.connection(edge.connections.length - 1)
    }

    beforeEach(async () => {
        edge = new FakeEdge()
        await edge.start()
        service = await startSocketService()
        bridges = []
        logged = []
    })

    afterEach(async () => {
        await Promise.all(bridges.map((running) => running.close()))
        await edge.stop()
        await service.close()
    })

    it('opens a WebSocket to the local service for ws_open and answers ws_accept with what the service chose', async () => {
        const connection = await bridge()

        connection.open('w1', '/chat/room?token=a%2Fb', [
            ['origin', 'https://app.example.test'],
            ['cookie', 'session=abc'],
            ['sec-websocket-protocol', 'other, chosen'],
            ['sec-websocket-extensions', 'permessage-deflate'],
            ['x-forwarded-host', 'spoofed'],
        ])
        const accept = await connection.accepted('w1')
        const seen = await service.socket(0)

        expect(accept.protocol).toBe('chosen')
        expect(getHeaderValues(accept.headers, 'set-cookie')).toEqual(['ws=1; Path=/'])
        expect(getHeader(accept.headers, 'x-service')).toBe('echo')
        // Nothing of the handshake between CLI and service goes on to the client
        expect(accept.headers.map(([name]) => name.toLowerCase())).not.toContain('sec-websocket-accept')
        expect(accept.headers.map(([name]) => name.toLowerCase())).not.toContain('upgrade')

        expect(seen.path).toBe('/chat/room?token=a%2Fb')
        expect(seen.headers.host).toBe('my-app.hopwire.test')
        expect(seen.headers.origin).toBe('https://app.example.test')
        expect(seen.headers.cookie).toBe('session=abc')
        expect(seen.headers['sec-websocket-protocol']).toBe('other,chosen')
        expect(seen.headers['sec-websocket-extensions']).toBeUndefined()
        expect(seen.headers['x-forwarded-host']).toBe('my-app.hopwire.test')
        expect(seen.headers['x-forwarded-proto']).toBe('http')
        expect(seen.protocol).toBe('chosen')

        await expect.poll(() => logged).toHaveLength(1)
        expect(logged[0]).toMatchObject({
            source: 'public_edge',
            request: { method: 'GET', path: '/chat/room?token=a%2Fb', bodyBase64: '' },
            response: { status: 101, bodyBase64: '' },
        })
    })

    it('keeps X-Forwarded-Host and X-Forwarded-Proto when the client names them in Connection', async () => {
        const connection = await bridge()

        // The edge passes the client's Connection header on with an upgrade
        connection.send({
            type: 'ws_open',
            reqId: 'w1',
            path: '/chat',
            headers: [
                ['host', 'my-app.hopwire.test'],
                ['upgrade', 'websocket'],
                ['connection', 'Upgrade, X-Forwarded-Proto, X-Forwarded-Host'],
                ['sec-websocket-key', 'dGhlIHNhbXBsZSBub25jZQ=='],
                ['sec-websocket-version', '13'],
            ],
        })
        await connection.accepted('w1')
        const seen = await service.socket(0)

        expect(seen.headers['x-forwarded-host']).toBe('my-app.hopwire.test')
        expect(seen.headers['x-forwarded-proto']).toBe('http')
    })

    it('answers ws_accept without a subprotocol when none was offered', async () => {
        const connection = await bridge()
        connection.open('w1', '/')
        expect((await connection.accepted('w1')).protocol).toBeNull()
    })

    it('carries messages of the client to the service: whole, text as text, binary as binary', async () => {
        const connection = await bridge()
        connection.open('w1', '/echo')
        await connection.accepted('w1')
        const binary = binaryPayload()

        connection.sendMessage('w1', 'hello, wörld')
        connection.sendMessage('w1', binary)
        connection.sendMessage('w1', '')

        // The service echoes: what comes back is what it got
        expect(await connection.message('w1', 0)).toEqual({ data: Buffer.from('hello, wörld'), binary: false })
        const second = await connection.message('w1', 1)
        expect(second.binary).toBe(true)
        expect(second.data.equals(binary)).toBe(true)
        expect(await connection.message('w1', 2)).toEqual({ data: Buffer.alloc(0), binary: false })
        // On the way back 100 kB travel as two frames of at most a chunk
        const pieces = connection.frames.filter((frame) => frame.type === 'ws_message' && frame.binary)
        expect(pieces.map((frame) => (frame.type === 'ws_message' ? [frame.first, frame.final] : []))).toEqual([
            [true, false],
            [false, true],
        ])
        // And none of it is in the log
        await sleep(50)
        expect(logged).toHaveLength(1)
    })

    it('reports what the local service took, at the latest every FLOW_ACK_BYTES', async () => {
        const connection = await bridge()
        connection.open('w1', '/echo')
        await connection.accepted('w1')
        const piece = Buffer.alloc(100_000, 5)

        for (let i = 0; i < 8; i++) {
            connection.sendMessage('w1', piece)
        }
        await connection.message('w1', 7)
        await sleep(50)

        const reports = connection.frames.flatMap((frame) => (frame.type === 'ws_ack' ? [frame.bytes] : []))
        // What the messages count for since the last report each time: three of them twice, the rest is below the step
        expect(reports).toEqual([3 * webSocketMessageCost(100_000), 3 * webSocketMessageCost(100_000)])
        expect(reports.every((bytes) => bytes >= FLOW_ACK_BYTES)).toBe(true)
    })

    it('reports empty messages too, each with the fixed amount a message counts for', async () => {
        const connection = await bridge()
        connection.open('w1', '/echo')
        await connection.accepted('w1')
        // As many empty messages as make up two reports, and a few that stay below the step
        const perReport = Math.ceil(FLOW_ACK_BYTES / webSocketMessageCost(0))
        const sent = 2 * perReport + 10

        for (let i = 0; i < sent; i++) {
            connection.sendMessage('w1', Buffer.alloc(0))
        }
        await connection.message('w1', sent - 1)
        await sleep(50)

        const reports = connection.frames.flatMap((frame) => (frame.type === 'ws_ack' ? [frame.bytes] : []))
        // Without the amount per message nothing would ever be reported and the edge would count nothing either
        expect(reports).toEqual([perReport * WS_MESSAGE_OVERHEAD_BYTES, perReport * WS_MESSAGE_OVERHEAD_BYTES])
    })

    it('closes the socket to the service the way the client closed, and sends no close back', async () => {
        const connection = await bridge()
        connection.open('w1', '/echo')
        await connection.accepted('w1')
        const seen = await service.socket(0)

        connection.send({ type: 'ws_close', reqId: 'w1', code: 4001, reason: 'client says bye' })
        await expect.poll(() => seen.closed).toEqual({ code: 4001, reason: 'client says bye' })
        await sleep(100)
        expect(connection.closesOf('w1')).toEqual([])

        connection.open('w2', '/echo')
        await connection.accepted('w2')
        const second = await service.socket(1)
        connection.send({ type: 'ws_close', reqId: 'w2', code: 1005, reason: '' })
        await expect.poll(() => second.closed?.code).toBe(1005)
        connection.open('w3', '/echo')
        await connection.accepted('w3')
        const third = await service.socket(2)
        connection.send({ type: 'ws_close', reqId: 'w3', code: 1006, reason: '' })
        await expect.poll(() => third.closed?.code).toBe(1006)
    })

    it('tells the edge how the service closed, with code and reason', async () => {
        const connection = await bridge()
        connection.open('w1', '/echo')
        await connection.accepted('w1')

        connection.sendMessage('w1', 'close-me')
        expect(await connection.closeOf('w1')).toEqual({ code: 4001, reason: 'service says bye' })

        connection.open('w2', '/echo')
        await connection.accepted('w2')
        connection.sendMessage('w2', 'drop-me')
        expect((await connection.closeOf('w2')).code).toBe(1006)
        // A connection that is over takes nothing more and is not closed twice
        connection.sendMessage('w2', 'too late')
        connection.send({ type: 'ws_close', reqId: 'w2', code: 1000, reason: '' })
        await sleep(100)
        expect(connection.closesOf('w2')).toHaveLength(1)
    })

    it('answers like a request when the service refuses the upgrade, and logs the answer', async () => {
        const connection = await bridge()
        connection.open('w1', '/refuse?x=1')

        const answer = await connection.response('w1')
        expect(answer.status).toBe(403)
        expect(answer.body).toBe('not for you')
        expect(getHeader(answer.headers, 'x-reason')).toBe('refused')
        expect(connection.frames.some((frame) => frame.type === 'ws_accept')).toBe(false)
        await expect.poll(() => logged).toHaveLength(1)
        expect(logged[0]).toMatchObject({ source: 'public_edge', response: { status: 403 } })
    })

    it('answers 502 like a request when the service is down', async () => {
        const connection = await bridge()
        await service.close()
        connection.open('w1', '/chat')

        const answer = await connection.response('w1')
        expect(answer.status).toBe(502)
        expect(answer.body).toContain('the local service did not answer (ECONNREFUSED)')
        await expect.poll(() => logged).toHaveLength(1)
        // For afterEach
        service = await startSocketService()
    })

    it('answers 502 to a path with characters above U+00FF instead of writing them as CR, LF and space', async () => {
        const connection = await bridge()
        // Written as latin1, U+0120 is a space and U+010D U+010A are CR LF: a header line of the edge's choosing
        connection.open('w1', '/aĠHTTP/1.1čĊX-Injected:ĠyesčĊX-Rest:')
        // And one with a character just above ASCII, which the path of a request line must not carry either
        connection.open('w2', '/café')

        for (const reqId of ['w1', 'w2']) {
            const answer = await connection.response(reqId)
            expect(answer.status).toBe(502)
            expect(answer.body).toContain('the path cannot be sent')
        }
        expect(service.sockets).toHaveLength(0)
        expect(service.requests).toHaveLength(0)
    })

    it('gives the handshake with the service up when the edge takes the upgrade back', async () => {
        const connection = await bridge()
        connection.open('w1', '/slow')
        await sleep(150)

        connection.send({ type: 'http_request_cancel', reqId: 'w1' })
        await expect.poll(() => service.abandoned).toBe(1)
        service.release()
        await sleep(100)
        expect(connection.framesOf('w1')).toEqual([])
        expect(logged).toHaveLength(0)
    })

    it('closes every socket to the service with "going away" when the socket to the edge is lost', async () => {
        const connection = await bridge()
        connection.open('w1', '/a')
        connection.open('w2', '/b')
        connection.open('w3', '/slow')
        await connection.accepted('w1')
        await connection.accepted('w2')
        const [first, second] = [await service.socket(0), await service.socket(1)]

        edge.cut()

        await expect.poll(() => first.closed).toEqual({ code: 1001, reason: 'Hopwire: tunnel connection lost' })
        await expect.poll(() => second.closed).toEqual({ code: 1001, reason: 'Hopwire: tunnel connection lost' })
        // The one the service had not answered yet is given up
        await expect.poll(() => service.abandoned).toBe(1)

        // The bridge comes back and carries new ones
        const next = await edge.connection(1)
        next.open('w4', '/c')
        await next.accepted('w4')
    })

    it('closes them when the bridge is closed', async () => {
        const connection = await bridge()
        connection.open('w1', '/a')
        await connection.accepted('w1')
        const seen = await service.socket(0)

        await bridges[0]?.close()
        await expect.poll(() => seen.closed?.code).toBe(1001)
    })

    it('ends a connection whose message exceeds the limit with 1009 on both sides', async () => {
        const connection = await bridge()
        connection.open('w1', '/echo')
        await connection.accepted('w1')
        const seen = await service.socket(0)

        connection.sendMessage('w1', Buffer.alloc(WS_MESSAGE_MAX_BYTES + 1))
        expect((await connection.closeOf('w1')).code).toBe(1009)
        await expect.poll(() => seen.closed?.code).toBe(1009)

        // From the service: its own socket to the CLI refuses the message
        connection.open('w2', '/echo')
        await connection.accepted('w2')
        const second = await service.socket(1)
        second.socket.send(Buffer.alloc(WS_MESSAGE_MAX_BYTES + 1))
        expect((await connection.closeOf('w2')).code).toBe(1009)
    })

    it('ends a connection with 1011 when the pieces of a message do not fit together', async () => {
        const connection = await bridge()
        connection.open('w1', '/echo')
        await connection.accepted('w1')
        const seen = await service.socket(0)

        connection.send({
            type: 'ws_message',
            reqId: 'w1',
            binary: true,
            dataBase64: 'AAEC',
            first: false,
            final: true,
        })
        expect((await connection.closeOf('w1')).code).toBe(1011)
        await expect.poll(() => seen.closed?.code).toBe(1011)

        connection.open('w2', '/echo')
        await connection.accepted('w2')
        connection.send({ type: 'ws_message', reqId: 'w2', binary: true, dataBase64: '!!', first: true, final: true })
        expect((await connection.closeOf('w2')).code).toBe(1011)
    })

    it('ignores frames for connections it does not know and a second ws_open with a known reqId', async () => {
        const connection = await bridge()
        connection.sendMessage('nobody', 'x')
        connection.send({ type: 'ws_close', reqId: 'nobody', code: 1000, reason: '' })
        connection.open('w1', '/echo')
        await connection.accepted('w1')
        connection.open('w1', '/echo')
        await sleep(150)

        expect(service.sockets).toHaveLength(1)
        expect(connection.framesOf('nobody')).toEqual([])
        connection.sendMessage('w1', 'still fine')
        expect((await connection.message('w1', 0)).data.toString()).toBe('still fine')
    })

    it('holds the local service back while the frames do not leave towards the edge, and loses nothing', async () => {
        const connection = await bridge()
        connection.open('w1', '/flood')
        await connection.accepted('w1')
        const seen = await service.socket(0)
        // The edge stops reading; the service sends 64 MB as fast as it can
        connection.socket.pause()
        const piece = Buffer.alloc(64 * 1024, 7)
        const pieces = 1000
        let flushed = 0
        for (let i = 0; i < pieces; i++) {
            seen.socket.send(piece, { binary: true }, (error) => {
                flushed += error ? 0 : piece.length
            })
        }

        // The sender comes to a halt, far from its end: what left the service waits in socket buffers and one window
        const whileStopped = await settled(() => flushed)
        expect(whileStopped).toBeLessThan(40 * 1024 * 1024)

        connection.socket.resume()
        await connection.message('w1', pieces - 1)
        const messages = connection.messagesOf('w1')
        expect(messages).toHaveLength(pieces)
        expect(messages.every((message) => message.binary && message.data.equals(piece))).toBe(true)
    }, 30_000)

    it('uses the keepalive text the edge named, so no message of a client can be taken for it', async () => {
        edge.keepalive = 'abc-123'
        const connection = await bridge({ keepaliveIntervalMs: 40 })

        await connection.until(() => (connection.texts.length >= 3 ? true : undefined), 'three pings')
        expect(new Set(connection.texts)).toEqual(new Set(['ping abc-123']))
        // Answered with the matching text, the socket stays
        await sleep(200)
        expect(edge.connections).toHaveLength(1)
    })

    it('does not take the bare pong for an answer when the edge named a keepalive text', async () => {
        edge.keepalive = 'abc-123'
        edge.answerPings = false
        const connection = await bridge({ keepaliveIntervalMs: 40 })
        connection.socket.on('message', (data: Buffer) => {
            if (data.toString().startsWith('ping')) {
                connection.socket.send('pong')
            }
        })

        // Two pings without their pong: the bridge gives the socket up and comes back
        await edge.connection(1)
        expect(connection.closeCode).not.toBeNull()
    })
})
