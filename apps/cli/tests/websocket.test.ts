import { once } from 'node:events'
import http from 'node:http'
import net from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import {
    WS_MESSAGE_MAX_BYTES,
    getHeader,
    getHeaderValues,
    isCapturedExchange,
    type CapturedExchange,
} from '@hopwire/protocol'
import { createInterceptor } from '../src/interceptor.js'
import { createProxyServer } from '../src/proxy-server.js'
import { close, listen } from './helpers.js'
import {
    binaryPayload,
    connectClient,
    refusedClient,
    settled,
    startSocketService,
    wsUrl,
    type SocketService,
} from './websocket-helpers.js'

/** The loopback entry point: a WebSocket through the proxy listener and the interceptor to a local service. */
describe('WebSocket through the local entry point', () => {
    let service: SocketService
    let proxy: http.Server
    let proxyUrl: string
    let logged: CapturedExchange[]

    async function logEntries(count: number): Promise<CapturedExchange[]> {
        const deadline = Date.now() + 5_000
        while (logged.length < count && Date.now() < deadline) {
            await sleep(10)
        }
        return logged
    }

    beforeEach(async () => {
        service = await startSocketService()
        logged = []
        const interceptor = createInterceptor({
            target: new URL(service.url),
            serviceName: 'api',
            log: {
                async append(block) {
                    if (isCapturedExchange(block)) {
                        logged.push(block)
                    }
                },
            },
        })
        proxy = createProxyServer(interceptor, 'local')
        proxyUrl = await listen(proxy)
    })

    afterEach(async () => {
        await close(proxy)
        await service.close()
    })

    it('carries text and binary messages both ways unchanged', async () => {
        const client = await connectClient(wsUrl(proxyUrl, '/chat'))
        const binary = binaryPayload()

        client.socket.send('hello, wörld')
        client.socket.send(binary)
        client.socket.send('')
        client.socket.send(Buffer.alloc(0))

        const [first, second, third, fourth] = await Promise.all([0, 1, 2, 3].map((index) => client.message(index)))
        expect(first).toEqual({ data: Buffer.from('hello, wörld'), binary: false })
        expect(second?.binary).toBe(true)
        expect(second?.data.equals(binary)).toBe(true)
        expect(third).toEqual({ data: Buffer.alloc(0), binary: false })
        expect(fourth).toEqual({ data: Buffer.alloc(0), binary: true })

        // Not an echo: the service speaks first
        const seen = await service.socket(0)
        seen.socket.send('from the service')
        seen.socket.send(binary, { binary: true })
        expect((await client.message(4)).data.toString()).toBe('from the service')
        expect((await client.message(5)).data.equals(binary)).toBe(true)
        client.socket.close()
        await client.closed
    })

    it('forwards path, query, Host, Origin, cookies and other headers, and makes its own handshake', async () => {
        const client = await connectClient(wsUrl(proxyUrl, '/chat/room%201?token=a%2Fb&x=1'), [], {
            origin: 'https://app.example.test',
            headers: { cookie: 'session=abc; theme=dark', 'x-custom': 'yes', authorization: 'Bearer client-token' },
        })
        const seen = await service.socket(0)

        expect(seen.path).toBe('/chat/room%201?token=a%2Fb&x=1')
        expect(seen.headers.host).toBe(new URL(proxyUrl).host)
        expect(seen.headers.origin).toBe('https://app.example.test')
        expect(seen.headers.cookie).toBe('session=abc; theme=dark')
        expect(seen.headers['x-custom']).toBe('yes')
        expect(seen.headers.authorization).toBe('Bearer client-token')
        // The handshake of this hop: one Upgrade, one key, no extension offered
        expect(seen.headers.upgrade).toBe('websocket')
        expect(seen.rawHeaders.filter((name) => name.toLowerCase() === 'sec-websocket-key')).toHaveLength(1)
        expect(seen.headers['sec-websocket-extensions']).toBeUndefined()
        expect(seen.headers['sec-websocket-protocol']).toBeUndefined()
        client.socket.close()
        await client.closed
    })

    it('answers the client with the subprotocol the service chose, and with what the service set on its 101', async () => {
        const client = await connectClient(wsUrl(proxyUrl), ['other', 'chosen'])
        const seen = await service.socket(0)

        expect(seen.headers['sec-websocket-protocol']).toBe('other,chosen')
        expect(seen.protocol).toBe('chosen')
        expect(client.socket.protocol).toBe('chosen')
        expect(client.headers['sec-websocket-protocol']).toBe('chosen')
        expect(client.headers['set-cookie']).toEqual(['ws=1; Path=/'])
        expect(client.headers['x-service']).toBe('echo')
        client.socket.close()
        await client.closed
    })

    it('offers no subprotocol when the client offered none', async () => {
        const client = await connectClient(wsUrl(proxyUrl))
        expect(client.socket.protocol).toBe('')
        expect(client.headers['sec-websocket-protocol']).toBeUndefined()
        client.socket.close()
        await client.closed
    })

    it('answers 502 when the service chose none of the subprotocols offered, as a browser would fail', async () => {
        const refused = await refusedClient(wsUrl(proxyUrl), ['only-this'])
        expect(refused.status).toBe(502)
        expect(refused.body).toContain('the WebSocket handshake with the local service failed')
        expect((await logEntries(1))[0]).toMatchObject({ response: { status: 502 } })
    })

    it('carries a close from the client to the service with code and reason', async () => {
        const client = await connectClient(wsUrl(proxyUrl))
        const seen = await service.socket(0)

        client.socket.close(4001, 'client says bye')
        expect(await client.closed).toEqual({ code: 4001, reason: 'client says bye' })
        await expect.poll(() => seen.closed).toEqual({ code: 4001, reason: 'client says bye' })
    })

    it('carries a close from the service to the client with code and reason', async () => {
        const client = await connectClient(wsUrl(proxyUrl))
        const seen = await service.socket(0)

        client.socket.send('close-me')
        expect(await client.closed).toEqual({ code: 4001, reason: 'service says bye' })
        await expect.poll(() => seen.closed).toEqual({ code: 4001, reason: 'service says bye' })
    })

    it('carries a close without a code as one without a code', async () => {
        const client = await connectClient(wsUrl(proxyUrl))
        const seen = await service.socket(0)

        client.socket.close()
        expect((await client.closed).code).toBe(1005)
        await expect.poll(() => seen.closed).toEqual({ code: 1005, reason: '' })
    })

    it('drops the client when the service drops the connection, and the other way round', async () => {
        const first = await connectClient(wsUrl(proxyUrl))
        first.socket.send('drop-me')
        expect((await first.closed).code).toBe(1006)

        const second = await connectClient(wsUrl(proxyUrl))
        const seen = await service.socket(1)
        second.socket.terminate()
        await expect.poll(() => seen.closed?.code).toBe(1006)
    })

    it('passes the answer of a service that refuses the upgrade on, before any upgrade, and logs it', async () => {
        const refused = await refusedClient(wsUrl(proxyUrl, '/refuse?why=1'))

        expect(refused.status).toBe(403)
        expect(refused.body).toBe('not for you')
        expect(refused.headers['x-reason']).toBe('refused')
        const [entry] = await logEntries(1)
        expect(entry).toMatchObject({
            source: 'local',
            request: { method: 'GET', path: '/refuse?why=1' },
            response: { status: 403, bodyBase64: Buffer.from('not for you').toString('base64') },
        })
    })

    it('answers 502 before any upgrade when the service is down, and logs it', async () => {
        await service.close()
        const refused = await refusedClient(wsUrl(proxyUrl, '/chat'))

        expect(refused.status).toBe(502)
        expect(refused.body).toContain('the local service did not answer (ECONNREFUSED)')
        expect((await logEntries(1))[0]).toMatchObject({ response: { status: 502 }, request: { path: '/chat' } })
        // For afterEach
        service = await startSocketService()
    })

    it('logs the opening handshake as one exchange with status 101, and none of the messages', async () => {
        const client = await connectClient(wsUrl(proxyUrl, '/chat?room=1'), ['chosen'], {
            origin: 'https://app.example.test',
        })
        client.socket.send('a message that must not be recorded')
        client.socket.send(binaryPayload(2000))
        await client.message(1)
        client.socket.close(1000)
        await client.closed
        await sleep(100)

        expect(logged).toHaveLength(1)
        const entry = logged[0] as CapturedExchange
        expect(entry).toMatchObject({
            serviceName: 'api',
            source: 'local',
            request: { method: 'GET', path: '/chat?room=1', bodyBase64: '', bodyTruncated: false },
            response: { status: 101, bodyBase64: '', bodyTruncated: false },
        })
        expect(entry.replayOf).toBeUndefined()
        expect(entry.response.durationMs).toBeGreaterThanOrEqual(0)
        expect(entry.response.durationMs).toBeLessThan(2000)
        // The request as the client sent it, the answer as the service gave it
        expect(getHeader(entry.request.headers, 'upgrade')).toBe('websocket')
        expect(getHeader(entry.request.headers, 'origin')).toBe('https://app.example.test')
        expect(getHeader(entry.request.headers, 'sec-websocket-protocol')).toBe('chosen')
        expect(getHeader(entry.request.headers, 'sec-websocket-key')).toMatch(/==$/)
        expect(getHeader(entry.response.headers, 'upgrade')).toBe('websocket')
        expect(getHeader(entry.response.headers, 'sec-websocket-accept')).toBeDefined()
        expect(getHeader(entry.response.headers, 'sec-websocket-protocol')).toBe('chosen')
        expect(getHeaderValues(entry.response.headers, 'set-cookie')).toEqual(['ws=1; Path=/'])
        expect(JSON.stringify(entry)).not.toContain('must not be recorded')
    })

    it('measures the time to the 101', async () => {
        const opening = connectClient(wsUrl(proxyUrl, '/slow'))
        await sleep(300)
        service.release()
        const client = await opening

        const [entry] = await logEntries(1)
        expect(entry?.response.status).toBe(101)
        expect(entry?.response.durationMs).toBeGreaterThanOrEqual(250)
        client.socket.close()
        await client.closed
    })

    it('gives the handshake with the service up when the client hangs up before the answer, and logs nothing', async () => {
        const socket = net.connect(Number(new URL(proxyUrl).port), '127.0.0.1')
        await once(socket, 'connect')
        socket.write(
            'GET /slow HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
                'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
        )
        await sleep(200)
        socket.destroy()

        await expect.poll(() => service.abandoned).toBe(1)
        service.release()
        await sleep(100)
        expect(logged).toHaveLength(0)
        expect(service.sockets).toHaveLength(0)
    })

    it('refuses a handshake that could not be completed without asking the service', async () => {
        const answer = await new Promise<string>((resolve, reject) => {
            const socket = net.connect(Number(new URL(proxyUrl).port), '127.0.0.1')
            let received = ''
            socket.on('data', (chunk: Buffer) => {
                received += chunk.toString('latin1')
            })
            socket.on('close', () => resolve(received))
            socket.on('error', reject)
            socket.write('GET /chat HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
        })

        expect(answer).toMatch(/^HTTP\/1\.1 400 /)
        await sleep(50)
        expect(service.sockets).toHaveLength(0)
        expect(logged).toHaveLength(0)
    })

    it('still handles a request with another Upgrade header as a request, body included', async () => {
        const response = await new Promise<{ status: number; body: string }>((resolve, reject) => {
            const request = http.request(
                `${proxyUrl}/plain`,
                {
                    method: 'POST',
                    agent: false,
                    headers: { connection: 'Upgrade, HTTP2-Settings', upgrade: 'h2c', 'http2-settings': 'AAMAAABk' },
                },
                (res) => {
                    const chunks: Buffer[] = []
                    res.on('data', (chunk: Buffer) => chunks.push(chunk))
                    res.on('end', () =>
                        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString() })
                    )
                }
            )
            request.on('error', reject)
            request.end('{"a":1}')
        })

        expect(response.status).toBe(200)
        expect(service.requests[0]).toMatchObject({ method: 'POST', path: '/plain', body: '{"a":1}' })
        expect(service.requests[0]?.headers.upgrade).toBeUndefined()
        expect((await logEntries(1))[0]).toMatchObject({ request: { method: 'POST' }, response: { status: 200 } })
    })

    it('closes both ends with "going away" when the listener is closed', async () => {
        const client = await connectClient(wsUrl(proxyUrl))
        const seen = await service.socket(0)

        const closing = close(proxy)
        expect((await client.closed).code).toBe(1001)
        await expect.poll(() => seen.closed?.code).toBe(1001)
        await closing
        // For afterEach
        proxy = http.createServer()
        await listen(proxy)
    })

    it('gives an upgrade up that still waits for its answer when the listener is closed', async () => {
        const opening = connectClient(wsUrl(proxyUrl, '/slow')).catch((error: unknown) => error)
        await sleep(150)

        const startedAt = Date.now()
        await close(proxy)
        expect(Date.now() - startedAt).toBeLessThan(1000)
        expect(await opening).toBeInstanceOf(Error)
        await expect.poll(() => service.abandoned).toBe(1)
        expect(logged).toHaveLength(0)
        // For afterEach
        proxy = http.createServer()
        await listen(proxy)
    })

    it('ends a connection whose message is larger than the limit with 1009 on both sides', async () => {
        const client = await connectClient(wsUrl(proxyUrl))
        const seen = await service.socket(0)

        client.socket.send(Buffer.alloc(WS_MESSAGE_MAX_BYTES + 1))
        expect((await client.closed).code).toBe(1009)
        await expect.poll(() => seen.closed?.code).toBe(1009)
    })

    it('carries a message of exactly the limit', async () => {
        const client = await connectClient(wsUrl(proxyUrl))
        const payload = binaryPayload(WS_MESSAGE_MAX_BYTES)

        client.socket.send(payload)
        expect((await client.message(0)).data.equals(payload)).toBe(true)
        client.socket.close()
        await client.closed
    })

    it('holds a fast sender back while the receiver does not read, and loses nothing', async () => {
        const client = await connectClient(wsUrl(proxyUrl))
        const seen = await service.socket(0)
        // The client stops reading; the service sends 64 MB as fast as it can
        client.socket.pause()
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
        expect(seen.socket.bufferedAmount).toBeGreaterThan(20 * 1024 * 1024)

        client.socket.resume()
        await client.message(pieces - 1)
        expect(client.messages).toHaveLength(pieces)
        expect(client.messages.every((message) => message.binary && message.data.equals(piece))).toBe(true)
        client.socket.close()
        await client.closed
    }, 30_000)

    it('keeps several connections apart', async () => {
        const clients = await Promise.all(
            Array.from({ length: 12 }, (_, index) => connectClient(wsUrl(proxyUrl, `/room/${index}`)))
        )
        clients.forEach((client, index) => client.socket.send(`from ${index}`))
        const answers = await Promise.all(clients.map((client) => client.message(0)))

        expect(answers.map((answer) => answer.data.toString())).toEqual(clients.map((_, index) => `from ${index}`))
        expect(clients.every((client) => client.socket.readyState === WebSocket.OPEN)).toBe(true)
        for (const client of clients) {
            client.socket.close()
        }
        await Promise.all(clients.map((client) => client.closed))
    })
})
