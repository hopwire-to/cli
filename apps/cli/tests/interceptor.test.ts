import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import net, { type AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getHeader, getHeaderValues, type CapturedExchange } from '@hopwire/protocol'
import { RequestAbandonedError, createInterceptor, type InterceptedResponse } from '../src/interceptor.js'
import { ExchangeLog } from '../src/log.js'
import { createProxyServer } from '../src/proxy-server.js'

/** Local service under test: echoes method, path, headers and body as JSON and sets two cookies. */
function createEchoServer(): http.Server {
    return http.createServer((req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
            const body = Buffer.concat(chunks)
            if (req.url === '/big') {
                res.writeHead(200, { 'content-type': 'application/octet-stream' })
                res.end(Buffer.alloc(5000, 'r'))
                return
            }
            res.writeHead(req.url?.startsWith('/created') ? 201 : 200, [
                'Content-Type',
                'application/json',
                'Set-Cookie',
                'a=1',
                'Set-Cookie',
                'b=2',
                'X-Echo',
                'yes',
            ])
            res.end(
                JSON.stringify({
                    method: req.method,
                    path: req.url,
                    contentType: req.headers['content-type'] ?? null,
                    custom: req.headers['x-custom'] ?? null,
                    bodyLength: body.byteLength,
                    body: body.byteLength <= 1000 ? body.toString('utf8') : null,
                })
            )
        })
    })
}

async function listen(server: http.Server): Promise<string> {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

async function close(server: http.Server): Promise<void> {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
}

/**
 * A client on a bare socket, so a test decides when each part of the request
 * is sent. `answered` resolves with everything received once the status line
 * and the given text arrived.
 */
async function openSocket(url: string, expected: string): Promise<{ socket: net.Socket; answered: Promise<string> }> {
    const socket = net.connect(Number(new URL(url).port), '127.0.0.1')
    await once(socket, 'connect')
    const answered = new Promise<string>((resolve, reject) => {
        let received = ''
        socket.on('data', (chunk: Buffer) => {
            received += chunk.toString('latin1')
            if (received.includes(expected)) {
                resolve(received)
            }
        })
        socket.on('error', reject)
    })
    return { socket, answered }
}

describe('interceptor behind the local proxy listener', () => {
    let dir: string
    let log: ExchangeLog
    let echo: http.Server
    let proxy: http.Server | null
    let echoUrl: string
    let proxyUrl: string
    let logged: Promise<CapturedExchange | null>[]

    async function startProxy(target: string, captureLimitBytes?: number): Promise<void> {
        const interceptor = createInterceptor({ target: new URL(target), serviceName: 'api', log, captureLimitBytes })
        // The HTTP client gets the last byte before the append finishes, so tests wait on `completed`
        const server = createProxyServer(
            {
                async forward(request): Promise<InterceptedResponse> {
                    const response = await interceptor.forward(request)
                    logged.push(response.completed)
                    return response
                },
                upgrade: (request) => interceptor.upgrade(request),
            },
            'local'
        )
        proxy = server
        proxyUrl = await listen(server)
    }

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-test-'))
        log = await ExchangeLog.open(path.join(dir, 'store'))
        logged = []
        proxy = null
        echo = createEchoServer()
        echoUrl = await listen(echo)
    })

    afterEach(async () => {
        if (proxy !== null) {
            await close(proxy)
        }
        if (echo.listening) {
            await close(echo)
        }
        await log.close()
        await rm(dir, { recursive: true, force: true })
    })

    it('forwards a JSON POST, returns status, headers and body unchanged and logs the exchange', async () => {
        await startProxy(echoUrl)
        const payload = JSON.stringify({ event: 'invoice.paid', amount: 4200 })

        const response = await fetch(`${proxyUrl}/created?source=test`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-custom': 'abc' },
            body: payload,
        })
        const body = (await response.json()) as Record<string, unknown>

        expect(response.status).toBe(201)
        expect(response.headers.get('x-echo')).toBe('yes')
        expect(response.headers.getSetCookie()).toEqual(['a=1', 'b=2'])
        expect(body).toEqual({
            method: 'POST',
            path: '/created?source=test',
            contentType: 'application/json',
            custom: 'abc',
            bodyLength: Buffer.byteLength(payload),
            body: payload,
        })

        const exchange = await logged[0]
        expect(log.length).toBe(1)
        expect(await log.get(0)).toEqual(exchange)
        expect(exchange).toMatchObject({
            serviceName: 'api',
            source: 'local',
            request: { method: 'POST', path: '/created?source=test', bodyTruncated: false },
            response: { status: 201, bodyTruncated: false },
        })
        expect(exchange?.id).toMatch(/^[0-9a-f-]{36}$/)
        expect(Buffer.from(exchange?.request.bodyBase64 ?? '', 'base64').toString()).toBe(payload)
        expect(JSON.parse(Buffer.from(exchange?.response.bodyBase64 ?? '', 'base64').toString())).toEqual(body)
        expect(getHeader(exchange?.request.headers ?? [], 'x-custom')).toBe('abc')
        expect(getHeaderValues(exchange?.response.headers ?? [], 'set-cookie')).toEqual(['a=1', 'b=2'])
        expect(exchange?.response.durationMs).toBeGreaterThanOrEqual(0)
    })

    it('forwards a GET without a body', async () => {
        await startProxy(echoUrl)

        const response = await fetch(`${proxyUrl}/ping`)
        const body = (await response.json()) as Record<string, unknown>

        expect(response.status).toBe(200)
        expect(body).toMatchObject({ method: 'GET', path: '/ping', bodyLength: 0 })
        expect((await logged[0])?.request.bodyBase64).toBe('')
    })

    it("marks every exchange for teammates' agents with allowAgents, and none without it", async () => {
        const service = http.createServer((_req, res) => res.end('ok'))
        const target = await listen(service)
        try {
            for (const allowAgents of [true, false]) {
                const interceptor = createInterceptor({ target: new URL(target), serviceName: 'api', log, allowAgents })
                const response = await interceptor.forward({
                    method: 'GET',
                    path: '/x',
                    headers: [['host', 'api.local']],
                    body: null,
                    source: 'local',
                })
                for await (const chunk of response.body) {
                    void chunk
                }
                const exchange = await response.completed
                expect(exchange?.agents).toBe(allowAgents ? true : undefined)
                expect(exchange === null ? false : 'agents' in exchange).toBe(allowAgents)
            }
        } finally {
            await close(service)
        }
    })

    it('announces no body to the local service for a request that is forwarded without one', async () => {
        // An Upgrade request that is not for a WebSocket reaches the interceptor without its body on Node before
        // 24.9. A Content-Length of the client would make the service read the next request on the pooled
        // connection as that body (request desync)
        const announced: Array<{ path: string | undefined; length: string | undefined }> = []
        const service = http.createServer((req, res) => {
            announced.push({ path: req.url, length: req.headers['content-length'] })
            res.end('ok')
        })
        const target = await listen(service)
        try {
            const interceptor = createInterceptor({ target: new URL(target), serviceName: 'api', log })
            const send = async (method: string, requestPath: string, headers: Array<[string, string]>) => {
                const response = await interceptor.forward({
                    method,
                    path: requestPath,
                    headers: [['host', 'api.local'], ...headers],
                    body: null,
                    source: 'p2p_peer',
                })
                const chunks: Buffer[] = []
                for await (const chunk of response.body) {
                    chunks.push(chunk)
                }
                return Buffer.concat(chunks).toString('utf8')
            }

            expect(
                await send('POST', '/upgrade', [
                    ['connection', 'Upgrade'],
                    ['upgrade', 'foo'],
                    ['content-length', '120'],
                ])
            ).toBe('ok')
            expect(announced[0]?.length === undefined || announced[0]?.length === '0').toBe(true)
            // The next request on the same pooled connection is a request of its own, not the rest of a body
            expect(await send('GET', '/next', [])).toBe('ok')
            expect(announced.map((request) => request.path)).toEqual(['/upgrade', '/next'])
        } finally {
            await close(service)
        }
    })

    it('frames the body of a request whose method usually has none, so the service reads one request', async () => {
        // Security audit of 2026-11-28: the body of a GET or DELETE went out unframed, and the service handled it
        // as a second request with headers of the sender's choice
        const seen: Array<{ method: string | undefined; path: string | undefined; body: string }> = []
        const framing: Array<string | undefined> = []
        const service = http.createServer((req, res) => {
            const chunks: Buffer[] = []
            req.on('data', (chunk: Buffer) => chunks.push(chunk))
            req.on('end', () => {
                seen.push({ method: req.method, path: req.url, body: Buffer.concat(chunks).toString('latin1') })
                framing.push(req.headers['transfer-encoding'])
                res.end('ok')
            })
        })
        const target = await listen(service)
        try {
            await startProxy(target)
            const smuggled = 'GET /smuggled HTTP/1.1\r\nHost: internal\r\nX-Forwarded-Host: of-my-choice\r\n\r\n'
            for (const method of ['GET', 'DELETE']) {
                const socket = net.connect(Number(new URL(proxyUrl).port), '127.0.0.1')
                let received = ''
                socket.on('data', (data: Buffer) => {
                    received += data.toString('latin1')
                })
                socket.write(
                    `${method} /outer HTTP/1.1\r\nHost: api.local\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n` +
                        `${smuggled.length.toString(16)}\r\n${smuggled}\r\n0\r\n\r\n`
                )
                await once(socket, 'close')
                expect(received.startsWith('HTTP/1.1 200')).toBe(true)
            }
            // A request without a body is sent without framing, as before
            expect((await fetch(`${proxyUrl}/plain`)).status).toBe(200)
            expect(seen.pop()).toEqual({ method: 'GET', path: '/plain', body: '' })
            expect(framing).toEqual(['chunked', 'chunked', undefined])
            // The bytes are the body of the one request, for both methods
            expect(seen).toEqual([
                { method: 'GET', path: '/outer', body: smuggled },
                { method: 'DELETE', path: '/outer', body: smuggled },
            ])
            expect(Buffer.from((await logged[0])?.request.bodyBase64 ?? '', 'base64').toString('latin1')).toBe(smuggled)
        } finally {
            await close(service)
        }
    })

    it('proxies bodies above the capture limit in full and truncates only the log copy', async () => {
        await startProxy(echoUrl, 1000)
        const upload = Buffer.alloc(4000, 'u')

        const response = await fetch(`${proxyUrl}/big`, { method: 'POST', body: upload })
        const download = Buffer.from(await response.arrayBuffer())

        expect(download.byteLength).toBe(5000)

        const exchange = await logged[0]
        expect(exchange?.request.bodyTruncated).toBe(true)
        expect(exchange?.response.bodyTruncated).toBe(true)
        expect(Buffer.from(exchange?.request.bodyBase64 ?? '', 'base64')).toEqual(upload.subarray(0, 1000))
        expect(Buffer.from(exchange?.response.bodyBase64 ?? '', 'base64').byteLength).toBe(1000)
    })

    it('tells the local service how much was uploaded when the body exceeds the limit', async () => {
        await startProxy(echoUrl, 1000)

        const response = await fetch(`${proxyUrl}/upload`, { method: 'POST', body: Buffer.alloc(4000, 'u') })
        const body = (await response.json()) as Record<string, unknown>

        expect(body.bodyLength).toBe(4000)
    })

    it('answers 502 and logs the exchange when the local service is down', async () => {
        await close(echo)
        await startProxy(echoUrl)

        const response = await fetch(`${proxyUrl}/hooks`, { method: 'POST', body: '{}' })

        expect(response.status).toBe(502)
        expect(await response.text()).toContain('ECONNREFUSED')
        expect((await logged[0])?.response.status).toBe(502)
        expect(log.length).toBe(1)
    })

    it('logs the whole request body when the local service is down and the body arrives after the answer', async () => {
        await close(echo)
        await startProxy(echoUrl)
        const payload = JSON.stringify({ event: 'invoice.paid', note: 'x'.repeat(1000) })
        const { socket, answered } = await openSocket(proxyUrl, 'ECONNREFUSED')

        try {
            socket.write(
                `POST /hooks HTTP/1.1\r\nHost: ${new URL(proxyUrl).host}\r\n` +
                    `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n`
            )
            // The 502 is complete before any of the body was sent
            expect(await answered).toMatch(/^HTTP\/1\.1 502 /)
            socket.write(payload.slice(0, 400))
            await new Promise((resolve) => setTimeout(resolve, 20))
            socket.write(payload.slice(400))

            const exchange = await logged[0]
            expect(exchange?.response.status).toBe(502)
            expect(exchange?.request.bodyTruncated).toBe(false)
            expect(Buffer.from(exchange?.request.bodyBase64 ?? '', 'base64').toString()).toBe(payload)
        } finally {
            socket.destroy()
        }
    })

    it('marks the request body as truncated when it breaks off before its end', async () => {
        await close(echo)
        await startProxy(echoUrl)
        const { socket, answered } = await openSocket(proxyUrl, 'ECONNREFUSED')

        socket.write(`POST /hooks HTTP/1.1\r\nHost: ${new URL(proxyUrl).host}\r\nContent-Length: 100\r\n\r\n0123456789`)
        await answered
        socket.destroy()

        const exchange = await logged[0]
        expect(exchange?.response.status).toBe(502)
        expect(exchange?.request.bodyTruncated).toBe(true)
        expect(Buffer.from(exchange?.request.bodyBase64 ?? '', 'base64').toString()).toBe('0123456789')
        expect(log.length).toBe(1)
    })

    it('reads the rest of the request body for the log when the local service answers early and stops reading', async () => {
        // Answers the request head with a complete response, then neither reads on nor closes
        const connections: net.Socket[] = []
        const early = net.createServer((socket) => {
            connections.push(socket)
            socket.once('data', () => {
                socket.pause()
                socket.write('HTTP/1.1 413 Payload Too Large\r\nContent-Length: 9\r\n\r\ntoo large')
            })
            socket.on('error', () => {})
        })
        early.listen(0, '127.0.0.1')
        await once(early, 'listening')
        const interceptor = createInterceptor({
            target: new URL(`http://127.0.0.1:${(early.address() as AddressInfo).port}`),
            serviceName: 'api',
            log,
            captureLimitBytes: 16 * 1024 * 1024,
        })
        // Far more than the socket buffers hold, so forwarding stalls until the answer is through
        const chunk = Buffer.alloc(64 * 1024, 'u')
        const chunks = 128
        async function* upload(): AsyncGenerator<Buffer> {
            for (let sent = 0; sent < chunks; sent++) {
                yield chunk
                await new Promise((resolve) => setImmediate(resolve))
            }
        }

        try {
            const response = await interceptor.forward({
                method: 'POST',
                path: '/upload',
                headers: [['content-length', String(chunk.byteLength * chunks)]],
                body: upload(),
                source: 'local',
            })
            const received: Buffer[] = []
            for await (const part of response.body) {
                received.push(part)
            }

            expect(response.status).toBe(413)
            expect(Buffer.concat(received).toString()).toBe('too large')

            const exchange = await response.completed
            expect(exchange?.response).toMatchObject({ status: 413, bodyTruncated: false })
            expect(exchange?.request.bodyTruncated).toBe(false)
            expect(Buffer.from(exchange?.request.bodyBase64 ?? '', 'base64').byteLength).toBe(chunk.byteLength * chunks)
            expect(log.length).toBe(1)
        } finally {
            for (const socket of connections) {
                socket.destroy()
            }
            early.close()
            await once(early, 'close')
        }
    })

    it('says that the connection was closed during the upload when the local service gives up on a request body', async () => {
        // Takes the first bytes of the body and closes the connection without an answer
        const service = net.createServer((socket) => {
            socket.on('error', () => {})
            socket.once('data', () => socket.destroy())
        })
        service.listen(0, '127.0.0.1')
        await once(service, 'listening')
        const interceptor = createInterceptor({
            target: new URL(`http://127.0.0.1:${(service.address() as AddressInfo).port}`),
            serviceName: 'api',
            log,
        })
        let stop = false
        async function* upload(): AsyncGenerator<Buffer> {
            // Goes on until the answer is there, as a client does that is in the middle of a large upload
            while (!stop) {
                yield Buffer.alloc(16 * 1024, 1)
                await new Promise((resolve) => setTimeout(resolve, 5))
            }
        }

        try {
            const response = await interceptor.forward({
                method: 'POST',
                path: '/upload',
                headers: [['transfer-encoding', 'chunked']],
                body: upload(),
                source: 'local',
            })
            const parts: Buffer[] = []
            for await (const part of response.body) {
                parts.push(part)
                stop = true
            }

            expect(response.status).toBe(502)
            expect(Buffer.concat(parts).toString()).toMatch(
                /^Hopwire: the local service closed the connection while the request body was being sent \((EPIPE|ECONNRESET)\); if it answered before that, the answer was lost\n$/
            )
            expect((await response.completed)?.response.status).toBe(502)
        } finally {
            stop = true
            service.close()
        }
    })

    it('answers 502 and logs the request with its body when Node cannot send it', async () => {
        const interceptor = createInterceptor({ target: new URL(echoUrl), serviceName: 'api', log })
        async function* body(): AsyncGenerator<Buffer> {
            yield Buffer.from('{"kept":true}')
        }

        const response = await interceptor.forward({
            method: 'NOT A METHOD',
            path: '/hooks',
            headers: [],
            body: body(),
            source: 'local',
        })
        const received: Buffer[] = []
        for await (const part of response.body) {
            received.push(part)
        }

        expect(response.status).toBe(502)
        expect(Buffer.concat(received).toString()).toContain('ERR_INVALID_HTTP_TOKEN')
        expect(await response.completed).toMatchObject({
            request: { method: 'NOT A METHOD', bodyBase64: Buffer.from('{"kept":true}').toString('base64') },
            response: { status: 502 },
        })
        expect((await response.completed)?.request.bodyTruncated).toBe(false)
    })

    describe('a request that is given up through its signal', () => {
        let service: http.Server
        let serviceUrl: string
        /** Set when the connection of a request to the service was closed before the service had answered in full */
        let closedEarly: boolean
        let handler: http.RequestListener

        beforeEach(async () => {
            closedEarly = false
            handler = () => {}
            service = http.createServer((req, res) => {
                res.on('close', () => {
                    closedEarly = !res.writableFinished
                })
                handler(req, res)
            })
            serviceUrl = await listen(service)
        })

        afterEach(async () => {
            await close(service)
        })

        async function until(read: () => boolean, what: string): Promise<void> {
            const deadline = Date.now() + 5000
            while (!read()) {
                if (Date.now() > deadline) {
                    throw new Error(`Timed out waiting for ${what}`)
                }
                await new Promise((resolve) => setTimeout(resolve, 20))
            }
        }

        it('ends the request at a local service that has not answered, rejects and logs nothing', async () => {
            let arrived = false
            handler = () => {
                arrived = true
            }
            const interceptor = createInterceptor({ target: new URL(serviceUrl), serviceName: 'api', log })
            const abandoned = new AbortController()

            const forwarded = interceptor.forward({
                method: 'GET',
                path: '/never',
                headers: [],
                body: null,
                source: 'public_edge',
                signal: abandoned.signal,
            })
            await until(() => arrived, 'the request at the service')
            abandoned.abort()

            await expect(forwarded).rejects.toBeInstanceOf(RequestAbandonedError)
            await until(() => closedEarly, 'the request to be ended at the service')
            expect(log.length).toBe(0)
        })

        it('ends a request whose body the local service does not take, and stops reading that body', async () => {
            let arrived: http.IncomingMessage | null = null
            handler = (req) => {
                // Does not read the body and never answers
                arrived = req
            }
            const interceptor = createInterceptor({ target: new URL(serviceUrl), serviceName: 'api', log })
            const abandoned = new AbortController()
            let produced = 0
            let bodyClosed = false
            async function* body(): AsyncGenerator<Buffer> {
                try {
                    for (;;) {
                        produced++
                        yield Buffer.alloc(65536, 1)
                    }
                } finally {
                    bodyClosed = true
                }
            }

            const forwarded = interceptor.forward({
                method: 'POST',
                path: '/unread',
                headers: [['transfer-encoding', 'chunked']],
                body: body(),
                source: 'public_edge',
                signal: abandoned.signal,
            })
            // The connection to the service backs up and the body waits for room
            await until(() => arrived !== null, 'the request at the service')
            let before = -1
            await until(() => {
                const still = produced === before
                before = produced
                return still
            }, 'the body to wait for the service')
            abandoned.abort()

            // Without the service taking a single byte more
            await expect(forwarded).rejects.toBeInstanceOf(RequestAbandonedError)
            await until(() => bodyClosed, 'the body to be left alone')
            // A service that does not read does not see its connection go either; it does once it reads on
            ;(arrived as http.IncomingMessage | null)?.resume()
            await until(() => closedEarly, 'the request to be ended at the service')
            expect(log.length).toBe(0)
        })

        it('breaks off an answer that is under way and does not log it', async () => {
            handler = (_req, res) => {
                res.writeHead(200, { 'content-type': 'text/plain' })
                // The rest never comes
                res.write('first part')
            }
            const interceptor = createInterceptor({ target: new URL(serviceUrl), serviceName: 'api', log })
            const abandoned = new AbortController()

            const response = await interceptor.forward({
                method: 'GET',
                path: '/half',
                headers: [],
                body: null,
                source: 'public_edge',
                signal: abandoned.signal,
            })
            const parts = response.body[Symbol.asyncIterator]()
            expect((await parts.next()).value?.toString()).toBe('first part')
            const next = parts.next()
            abandoned.abort()

            await expect(next).rejects.toThrow()
            expect(await response.completed).toBeNull()
            await until(() => closedEarly, 'the request to be ended at the service')
            expect(log.length).toBe(0)
        })

        it('ends an answer whose body nobody ever started to read, and logs nothing', async () => {
            handler = (_req, res) => {
                res.writeHead(200, { 'content-type': 'text/plain' })
                // The rest never comes
                res.write('first part')
            }
            const interceptor = createInterceptor({ target: new URL(serviceUrl), serviceName: 'api', log })
            const abandoned = new AbortController()

            const response = await interceptor.forward({
                method: 'GET',
                path: '/unread',
                headers: [],
                body: null,
                source: 'local',
                signal: abandoned.signal,
            })
            abandoned.abort()

            expect(await response.completed).toBeNull()
            await until(() => closedEarly, 'the request to be ended at the service')
            expect(log.length).toBe(0)
        })

        describe('behind the proxy listener, by a client that hangs up', () => {
            let entry: http.Server
            let entryUrl: string

            beforeEach(async () => {
                const interceptor = createInterceptor({ target: new URL(serviceUrl), serviceName: 'api', log })
                entry = createProxyServer(interceptor, 'local')
                entryUrl = await listen(entry)
            })

            afterEach(async () => {
                await close(entry)
            })

            it('ends the request at a local service that has not answered yet', async () => {
                let arrived = false
                handler = () => {
                    arrived = true
                }
                const { socket } = await openSocket(entryUrl, 'never')
                socket.on('error', () => {})
                socket.write(`GET /slow HTTP/1.1\r\nHost: ${new URL(entryUrl).host}\r\n\r\n`)
                await until(() => arrived, 'the request at the service')

                socket.destroy()

                await until(() => closedEarly, 'the request to be ended at the service')
                expect(log.length).toBe(0)
            })

            it('ends an answer the client no longer reads, also when the service answers after the client left', async () => {
                let answer: (() => void) | null = null
                handler = (_req, res) => {
                    answer = () => {
                        res.writeHead(200, { 'content-type': 'application/octet-stream' })
                        // More than the connection takes at once, and it never ends
                        res.write(Buffer.alloc(8 * 1024 * 1024, 1))
                    }
                }
                const { socket } = await openSocket(entryUrl, 'never')
                socket.on('error', () => {})
                socket.write(`GET /large HTTP/1.1\r\nHost: ${new URL(entryUrl).host}\r\n\r\n`)
                await until(() => answer !== null, 'the request at the service')

                socket.destroy()
                await new Promise((resolve) => setTimeout(resolve, 50))
                ;(answer as (() => void) | null)?.()

                await until(() => closedEarly, 'the request to be ended at the service')
                expect(log.length).toBe(0)
            })

            it('leaves a request alone whose answer the client received in full', async () => {
                handler = (_req, res) => {
                    res.end('done')
                }

                const response = await fetch(`${entryUrl}/done`)

                expect(await response.text()).toBe('done')
                await until(() => log.length === 1, 'the exchange in the log')
                expect(closedEarly).toBe(false)
            })
        })

        it('changes nothing for a request that was already answered in full', async () => {
            handler = (_req, res) => {
                res.end('done')
            }
            const interceptor = createInterceptor({ target: new URL(serviceUrl), serviceName: 'api', log })
            const abandoned = new AbortController()

            const response = await interceptor.forward({
                method: 'GET',
                path: '/done',
                headers: [],
                body: null,
                source: 'public_edge',
                signal: abandoned.signal,
            })
            const received: Buffer[] = []
            for await (const part of response.body) {
                received.push(part)
            }
            abandoned.abort()

            expect(Buffer.concat(received).toString()).toBe('done')
            expect(await response.completed).toMatchObject({ response: { status: 200 } })
            expect(log.length).toBe(1)
        })
    })

    it('reaches a local service on the IPv6 loopback address', async (context) => {
        const service = http.createServer((req, res) => {
            res.end(`six ${req.headers.host ?? ''}`)
        })
        service.listen(0, '::1')
        const listening = await Promise.race([
            once(service, 'listening').then(() => true),
            once(service, 'error').then(() => false),
        ])
        if (!listening) {
            // A machine without an IPv6 loopback interface has nothing to reach there
            context.skip()
            return
        }
        const target = `http://[::1]:${(service.address() as AddressInfo).port}`
        try {
            await startProxy(target)

            const response = await fetch(`${proxyUrl}/hello`)

            expect(response.status).toBe(200)
            expect(await response.text()).toBe(`six ${new URL(proxyUrl).host}`)
            expect((await logged[0])?.response.status).toBe(200)
        } finally {
            await close(service)
        }
    })

    it('keeps the log and its key across a restart', async () => {
        await startProxy(echoUrl)
        await fetch(`${proxyUrl}/one`).then((response) => response.text())
        await fetch(`${proxyUrl}/two`).then((response) => response.text())
        await Promise.all(logged)
        const key = log.key

        await log.close()
        log = await ExchangeLog.open(path.join(dir, 'store'))

        expect(log.key).toBe(key)
        expect((await log.recent(10)).map((exchange) => exchange.request.path)).toEqual(['/one', '/two'])
    })
})
