import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import createTestnet, { type Testnet } from 'hyperdht/testnet'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { getHeader, type CapturedExchange, type ExchangeRecord, type WsMessagesPage } from '@hopwire/protocol'
import { startConnect } from '../src/commands/connect.js'
import { startHttpTunnel, type HttpCommandOptions, type RunningTunnel } from '../src/commands/http.js'
import { startWatch } from '../src/commands/watch.js'
import { listedExchanges, openEventStream, rawRequest } from './helpers.js'
import {
    binaryPayload,
    connectClient,
    refusedClient,
    startSocketService,
    wsUrl,
    type SocketService,
} from './websocket-helpers.js'

/** WebSocket passthrough on the commands themselves: `hopwire http`, its inspector, and private mode on a local testnet. */
describe('WebSocket through the commands', { timeout: 60_000 }, () => {
    let testnet: Testnet
    let root: string
    let ui: string
    let service: SocketService
    let lines: string[]
    let running: Array<{ close(): Promise<void> }>

    async function tunnel(options: Partial<HttpCommandOptions> = {}): Promise<RunningTunnel> {
        const started = await startHttpTunnel({
            port: Number(new URL(service.url).port),
            listenPort: 0,
            inspectPort: 0,
            dataDir: path.join(root, 'a'),
            serviceName: 'default',
            print: (line) => lines.push(line),
            inspectorFiles: ui,
            ...options,
        })
        running.push(started)
        return started
    }

    beforeAll(async () => {
        testnet = await createTestnet(3)
    })

    afterAll(async () => {
        await testnet.destroy()
    })

    beforeEach(async () => {
        root = await mkdtemp(path.join(os.tmpdir(), 'hopwire-ws-test-'))
        ui = path.join(root, 'ui')
        await mkdir(ui)
        await writeFile(path.join(ui, 'index.html'), '<!doctype html><title>Hopwire Inspector</title>')
        service = await startSocketService()
        lines = []
        running = []
    })

    afterEach(async () => {
        for (const instance of running.reverse()) {
            await instance.close()
        }
        await service.close()
        await rm(root, { recursive: true, force: true })
    })

    describe('hopwire http', () => {
        it('echoes through the loopback entry point and shows the handshake in the inspector as a 101 exchange', async () => {
            const { url, inspectorUrl } = await tunnel()
            const stream = await openEventStream(`${inspectorUrl}/api/stream`)

            try {
                const client = await connectClient(wsUrl(url, '/chat?room=1'), ['chosen'])
                const binary = binaryPayload()
                client.socket.send('hello through the entry point')
                client.socket.send(binary)
                expect((await client.message(0)).data.toString()).toBe('hello through the entry point')
                expect((await client.message(1)).data.equals(binary)).toBe(true)
                expect(client.socket.protocol).toBe('chosen')

                // Live, while the connection is still open: the handshake is the exchange
                const live = JSON.parse((await stream.nextEvent()).data) as ExchangeRecord
                expect(live).toMatchObject({
                    index: 0,
                    origin: 'own',
                    exchange: {
                        source: 'local',
                        serviceName: 'default',
                        request: { method: 'GET', path: '/chat?room=1', bodyBase64: '', bodyTruncated: false },
                        response: { status: 101, bodyBase64: '', bodyTruncated: false },
                    },
                })
                expect(getHeader(live.exchange.request.headers, 'upgrade')).toBe('websocket')
                expect(getHeader(live.exchange.response.headers, 'sec-websocket-protocol')).toBe('chosen')
                expect(typeof live.exchange.response.durationMs).toBe('number')

                client.socket.close(4001, 'done')
                expect((await client.closed).code).toBe(4001)
                await sleep(100)
                // One entry, whatever was sent over the connection
                const listed = await listedExchanges(inspectorUrl, 1)
                expect(listed).toEqual([live])
                expect(JSON.stringify(listed)).not.toContain(Buffer.from('hello through').toString('base64'))
                // Printed like every exchange
                await expect.poll(() => lines.some((line) => /^GET\s+\/chat\?room=1\s+101\s/.test(line))).toBe(true)
            } finally {
                stream.close()
            }
        })

        it('replays a handshake as a new WebSocket, refuses request fields for it, and still replays a request', async () => {
            const { url, inspectorUrl } = await tunnel()
            const client = await connectClient(wsUrl(url, '/chat'))
            client.socket.close()
            await client.closed
            await fetch(`${url}/plain`).then((answer) => answer.arrayBuffer())
            const listed = await listedExchanges(inspectorUrl, 2)
            const handshake = listed.find((record) => record.exchange.response.status === 101)
            const plain = listed.find((record) => record.exchange.request.path === '/plain')

            const refusedEdited = await rawRequest(`${inspectorUrl}/api/replay/${handshake?.exchange.id}`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ method: 'GET', path: '/other' }),
            })
            expect(refusedEdited.status).toBe(400)
            expect(JSON.parse(refusedEdited.body)).toMatchObject({ error: 'invalid_request' })
            // Nothing was sent to the service for it
            expect(service.sockets).toHaveLength(1)

            const replayedSocket = await rawRequest(`${inspectorUrl}/api/replay/${handshake?.exchange.id}`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ path: '/other', timing: 'fast' }),
            })
            expect(replayedSocket.status).toBe(200)
            expect(JSON.parse(replayedSocket.body)).toMatchObject({
                source: 'replay',
                replayOf: handshake?.exchange.id,
                request: { path: '/other' },
                response: { status: 101 },
            })
            expect((await service.socket(1)).path).toBe('/other')
            expect(service.requests).toHaveLength(1)

            const replayed = await rawRequest(`${inspectorUrl}/api/replay/${plain?.exchange.id}`, { method: 'POST' })
            expect(replayed.status).toBe(200)
            expect((JSON.parse(replayed.body) as CapturedExchange).source).toBe('replay')
        })

        it('answers an upgrade to a service that is down with 502 and logs it, replayable like a request', async () => {
            const { url, inspectorUrl } = await tunnel()
            await service.close()

            const refused = await refusedClient(wsUrl(url, '/chat'))
            expect(refused.status).toBe(502)
            const [record] = await listedExchanges(inspectorUrl, 1)
            expect(record?.exchange.response.status).toBe(502)
            // For afterEach
            service = await startSocketService()
        })

        it('closes the WebSockets with "going away" when the tunnel stops, and stops at once', async () => {
            const started = await tunnel()
            const client = await connectClient(wsUrl(started.url))
            const seen = await service.socket(0)

            const startedAt = Date.now()
            await started.close()
            running = []
            expect(Date.now() - startedAt).toBeLessThan(1500)
            expect((await client.closed).code).toBe(1001)
            await expect.poll(() => seen.closed?.code).toBe(1001)
        })
    })

    describe('private mode on a local HyperDHT testnet', () => {
        it("carries a WebSocket through hopwire connect to the sharer's service and logs it there as p2p_peer", async () => {
            const a = await tunnel({ share: true, bootstrap: testnet.bootstrap })
            const b = await startConnect({
                peerKey: a.peerKey ?? '',
                port: 0,
                service: null,
                dataDir: path.join(root, 'b'),
                print: () => {},
                bootstrap: testnet.bootstrap,
            })
            running.push(b)

            const client = await connectClient(wsUrl(b.url, '/chat?via=connect'), ['other', 'chosen'], {
                origin: 'https://app.example.test',
                headers: { cookie: 'session=abc' },
            })
            const seen = await service.socket(0)
            expect(seen.path).toBe('/chat?via=connect')
            expect(seen.headers.origin).toBe('https://app.example.test')
            expect(seen.headers.cookie).toBe('session=abc')
            expect(client.socket.protocol).toBe('chosen')
            expect(client.headers['set-cookie']).toEqual(['ws=1; Path=/'])

            const binary = binaryPayload()
            client.socket.send('hello through connect')
            client.socket.send(binary)
            expect(await client.message(0)).toEqual({ data: Buffer.from('hello through connect'), binary: false })
            const echoed = await client.message(1)
            expect(echoed.binary).toBe(true)
            expect(echoed.data.equals(binary)).toBe(true)
            // The service speaks first as well
            seen.socket.send('from the sharer')
            expect((await client.message(2)).data.toString()).toBe('from the sharer')

            const [record] = await listedExchanges(a.inspectorUrl, 1)
            expect(record?.exchange).toMatchObject({
                source: 'p2p_peer',
                request: { path: '/chat?via=connect' },
                response: { status: 101 },
            })

            // A close from each side reaches the other
            client.socket.close(4001, 'connector says bye')
            expect(await client.closed).toEqual({ code: 4001, reason: 'connector says bye' })
            await expect.poll(() => seen.closed).toEqual({ code: 4001, reason: 'connector says bye' })

            const second = await connectClient(wsUrl(b.url, '/chat'))
            second.socket.send('close-me')
            expect(await second.closed).toEqual({ code: 4001, reason: 'service says bye' })

            // The sharer recorded the messages of both, and who closed each
            const closes: unknown[] = []
            for (const listed of await listedExchanges(a.inspectorUrl, 2)) {
                let page: WsMessagesPage = { blocks: [], more: false }
                await expect
                    .poll(async () => {
                        page = (await fetch(`${a.inspectorUrl}/api/ws-messages/${listed.exchange.id}`).then((answer) =>
                            answer.json()
                        )) as WsMessagesPage
                        return page.blocks.at(-1)?.close !== undefined
                    })
                    .toBe(true)
                closes.push(page.blocks.at(-1)?.close)
                if (listed.exchange.request.path === '/chat?via=connect') {
                    const messages = page.blocks.flatMap((block) => block.messages)
                    const of = (direction: string): unknown[] =>
                        messages
                            .filter((message) => message.direction === direction)
                            .map((message) => [message.binary, message.length])
                    expect(of('in')).toEqual([
                        [false, 21],
                        [true, binary.byteLength],
                    ])
                    expect(of('out')).toEqual([
                        [false, 21],
                        [true, binary.byteLength],
                        [false, 15],
                    ])
                }
            }
            expect(closes).toEqual(
                expect.arrayContaining([
                    { code: 4001, reason: 'connector says bye', by: 'client', omittedMessages: 0, omittedBytes: 0 },
                    { code: 4001, reason: 'service says bye', by: 'service', omittedMessages: 0, omittedBytes: 0 },
                ])
            )
        })

        it('carries a burst of 16 MB through hopwire connect and back: nothing is lost and nothing is closed', async () => {
            const a = await tunnel({ share: true, bootstrap: testnet.bootstrap })
            const b = await startConnect({
                peerKey: a.peerKey ?? '',
                port: 0,
                service: null,
                dataDir: path.join(root, 'b'),
                print: () => {},
                bootstrap: testnet.bootstrap,
            })
            running.push(b)
            const client = await connectClient(wsUrl(b.url, '/burst'))
            const piece = binaryPayload(256 * 1024)

            // All at once, four times the window of a stream between the two machines: in private mode a sender
            // that is ahead is held back, never cut off
            for (let i = 0; i < 64; i++) {
                client.socket.send(piece)
            }
            await client.message(63)
            expect(client.messages.every((message) => message.binary && message.data.equals(piece))).toBe(true)
            expect(client.socket.readyState).toBe(1)
            client.socket.close()
            await client.closed
        })

        it('passes the answer of a service that refuses on through hopwire connect', async () => {
            const a = await tunnel({ share: true, bootstrap: testnet.bootstrap })
            const b = await startConnect({
                peerKey: a.peerKey ?? '',
                port: 0,
                service: null,
                dataDir: path.join(root, 'b'),
                print: () => {},
                bootstrap: testnet.bootstrap,
            })
            running.push(b)

            const refused = await refusedClient(wsUrl(b.url, '/refuse'))
            expect(refused.status).toBe(403)
            expect(refused.body).toBe('not for you')
            // The connection is usable for the next request
            const plain = await rawRequest(`${b.url}/plain`)
            expect(plain.status).toBe(200)
        })

        it("shows a teammate the handshake and its messages in hopwire watch, and replays them to the watcher's target", async () => {
            const a = await tunnel({ share: true, bootstrap: testnet.bootstrap })
            const client = await connectClient(wsUrl(a.url, '/chat'))
            client.socket.send('hello watcher')
            await client.message(0)
            client.socket.close(4001, 'done')
            await client.closed

            const watching = await startWatch({
                logKey: a.logKey,
                replayTarget: new URL(service.url),
                inspectPort: 0,
                dataDir: path.join(root, 'b'),
                print: () => {},
                bootstrap: testnet.bootstrap,
                inspectorFiles: ui,
            })
            running.push(watching)

            const [record] = await listedExchanges(watching.inspectorUrl, 1, '?origin=remote')
            expect(record).toMatchObject({ origin: 'remote', exchange: { response: { status: 101 } } })
            const messagesOf = async (id: string, origin: string): Promise<WsMessagesPage> => {
                const deadline = Date.now() + 15_000
                for (;;) {
                    const page = (await fetch(`${watching.inspectorUrl}/api/ws-messages/${id}?origin=${origin}`).then(
                        (answer) => answer.json()
                    )) as WsMessagesPage
                    if (page.blocks.at(-1)?.close !== undefined || Date.now() > deadline) {
                        return page
                    }
                    await sleep(50)
                }
            }
            const shared = await messagesOf(record?.exchange.id ?? '', 'remote')
            expect(
                shared.blocks
                    .flatMap((block) => block.messages)
                    .map((message) => [message.direction, Buffer.from(message.dataBase64, 'base64').toString()])
            ).toEqual([
                ['in', 'hello watcher'],
                ['out', 'hello watcher'],
            ])
            expect(shared.blocks.at(-1)?.close).toMatchObject({ code: 4001, reason: 'done', by: 'client' })

            const replayed = await rawRequest(
                `${watching.inspectorUrl}/api/replay/${record?.exchange.id}?origin=remote&index=${record?.index}`,
                { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"timing":"fast"}' }
            )
            expect(replayed.status).toBe(200)
            const replay = JSON.parse(replayed.body) as CapturedExchange
            expect(replay).toMatchObject({ source: 'replay', replayOf: record?.exchange.id })
            const own = await messagesOf(replay.id, 'own')
            expect(own.blocks.flatMap((block) => block.messages).map((message) => message.direction)).toEqual([
                'in',
                'out',
            ])
            expect(own.blocks.at(-1)?.close).toMatchObject({ code: 1000, by: 'client' })
            // The replay went to the watcher's target: the service saw a second WebSocket
            expect(service.sockets).toHaveLength(2)
        })
    })
})
