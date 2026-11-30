import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import type { CapturedExchange, CapturedWsMessage, CapturedWsMessages, WsMessagesPage } from '@hopwire/protocol'
import { startHttpTunnel, type HttpCommandOptions, type RunningTunnel } from '../src/commands/http.js'
import { listedExchanges, openEventStream, rawRequest } from './helpers.js'
import { connectClient, wsUrl } from './websocket-helpers.js'

/** The service of the phase 11 acceptance test: a greeting with a counter, then every message echoed. */
interface GreetingService {
    url: string
    /** What each connection received, in order */
    received: Array<Array<{ data: Buffer; binary: boolean }>>
    close(): Promise<void>
}

async function startGreetingService(): Promise<GreetingService> {
    const server = http.createServer((_req, res) => res.end('plain'))
    const accepter = new WebSocketServer({ server })
    const received: GreetingService['received'] = []
    const sockets = new Set<WebSocket>()
    accepter.on('connection', (socket) => {
        sockets.add(socket)
        socket.once('close', () => sockets.delete(socket))
        const seen: Array<{ data: Buffer; binary: boolean }> = []
        received.push(seen)
        socket.send(JSON.stringify({ hello: received.length }))
        socket.on('message', (data: Buffer, binary: boolean) => {
            seen.push({ data, binary })
            socket.send(data, { binary })
        })
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return {
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        received,
        async close() {
            for (const socket of sockets) {
                socket.terminate()
            }
            accepter.close()
            server.closeAllConnections()
            server.close()
            await once(server, 'close')
        },
    }
}

/** Every recorded message of a WebSocket, once its close is in the log. */
async function recorded(
    inspectorUrl: string | null,
    id: string
): Promise<{ blocks: CapturedWsMessages[]; messages: CapturedWsMessage[] }> {
    const deadline = Date.now() + 15_000
    for (;;) {
        const page = (await fetch(`${inspectorUrl}/api/ws-messages/${id}`).then((r) => r.json())) as WsMessagesPage
        if (page.blocks.at(-1)?.close !== undefined || Date.now() > deadline) {
            return { blocks: page.blocks, messages: page.blocks.flatMap((block) => block.messages) }
        }
        await new Promise((resolve) => setTimeout(resolve, 50))
    }
}

function text(message: CapturedWsMessage | undefined): string {
    return Buffer.from(message?.dataBase64 ?? '', 'base64').toString('utf8')
}

describe('WebSocket messages: recording and replay (phase 11)', { timeout: 60_000 }, () => {
    let root: string
    let ui: string
    let service: GreetingService
    let running: RunningTunnel[]

    async function tunnel(options: Partial<HttpCommandOptions> = {}): Promise<RunningTunnel> {
        const started = await startHttpTunnel({
            port: Number(new URL(service.url).port),
            listenPort: 0,
            inspectPort: 0,
            dataDir: path.join(root, 'data'),
            serviceName: 'default',
            print: () => {},
            inspectorFiles: ui,
            agent: false,
            ...options,
        })
        running.push(started)
        return started
    }

    /** The acceptance session: 3 text and 2 binary messages, closed with 4001 "done"; resolves with the handshake. */
    async function session(url: string, inspectorUrl: string | null): Promise<CapturedExchange> {
        const client = await connectClient(wsUrl(url, '/live'))
        await client.message(0)
        client.socket.send('one')
        client.socket.send(Buffer.from([0, 1, 2]))
        client.socket.send(JSON.stringify({ two: 2 }))
        client.socket.send(Buffer.from([255]))
        client.socket.send('three')
        await client.message(5)
        client.socket.close(4001, 'done')
        await client.closed
        const [handshake] = await listedExchanges(inspectorUrl, 1)
        if (handshake === undefined) {
            throw new Error('The handshake was not logged')
        }
        return handshake.exchange
    }

    beforeEach(async () => {
        root = await mkdtemp(path.join(os.tmpdir(), 'hopwire-ws-recording-'))
        ui = path.join(root, 'ui')
        await mkdir(ui)
        await writeFile(path.join(ui, 'index.html'), '<!doctype html><title>Hopwire Inspector</title>')
        service = await startGreetingService()
        running = []
    })

    afterEach(async () => {
        for (const instance of running.reverse()) {
            await instance.close()
        }
        await service.close()
        await rm(root, { recursive: true, force: true })
    })

    it('records both directions in order with the close, live on the stream and after a reload', async () => {
        const { url, inspectorUrl } = await tunnel()
        const stream = await openEventStream(`${inspectorUrl}/api/stream`)
        try {
            const handshake = await session(url, inspectorUrl)
            expect(handshake.response.status).toBe(101)

            const { blocks, messages } = await recorded(inspectorUrl, handshake.id)
            expect(blocks.map((block) => block.seq)).toEqual(blocks.map((_block, position) => position))
            expect(messages.filter((message) => message.direction === 'in')).toHaveLength(5)
            expect(messages.filter((message) => message.direction === 'out')).toHaveLength(6)
            const ins = messages.filter((message) => message.direction === 'in')
            expect(ins.map((message) => [message.binary, message.length])).toEqual([
                [false, 3],
                [true, 3],
                [false, 9],
                [true, 1],
                [false, 5],
            ])
            expect(text(messages[0])).toBe('{"hello":1}')
            expect(messages[0]?.direction).toBe('out')
            expect(blocks.at(-1)?.close).toEqual({
                code: 4001,
                reason: 'done',
                by: 'client',
                omittedMessages: 0,
                omittedBytes: 0,
            })
            // Times since the 101 never go backwards
            const times = messages.map((message) => message.atMs)
            expect(times).toEqual([...times].sort((a, b) => a - b))

            // Live: the handshake, then its batches
            const events: string[] = []
            for (;;) {
                const event = await stream.nextEvent()
                events.push(event.event)
                if (event.event === 'ws_messages' && JSON.parse(event.data).block.close !== undefined) {
                    expect(JSON.parse(event.data)).toMatchObject({ origin: 'own', block: { exchangeId: handshake.id } })
                    break
                }
            }
            expect(events[0]).toBe('exchange')
            expect(events.slice(1).every((event) => event === 'ws_messages')).toBe(true)

            // The list counts exchanges: the blocks of messages are not in it
            await fetch(`${url}/plain`).then((answer) => answer.text())
            const listed = await listedExchanges(inspectorUrl, 2)
            expect(listed.map((record) => record.exchange.response.status)).toEqual([200, 101])
            const page = (await fetch(`${inspectorUrl}/api/exchanges?limit=1&before=${listed[0]?.index}`).then((r) =>
                r.json()
            )) as Array<{ exchange: CapturedExchange }>
            expect(page.map((record) => record.exchange.id)).toEqual([handshake.id])
        } finally {
            stream.close()
        }
    })

    it('captures a long message up to 64 KiB and still carries it in full', async () => {
        const { url, inspectorUrl } = await tunnel()
        const client = await connectClient(wsUrl(url, '/big'))
        await client.message(0)
        client.socket.send('a'.repeat(204_800))
        await client.message(1)
        client.socket.close(1000)
        await client.closed

        expect(service.received[0]?.[0]?.data.byteLength).toBe(204_800)
        const [handshake] = await listedExchanges(inspectorUrl, 1)
        const { messages } = await recorded(inspectorUrl, handshake?.exchange.id ?? '')
        const big = messages.find((message) => message.direction === 'in')
        expect(big).toMatchObject({ length: 204_800, truncated: true })
        expect(Buffer.from(big?.dataBase64 ?? '', 'base64').byteLength).toBe(65_536)
    })

    it('logs the handshake only with --no-ws-capture', async () => {
        const { url, inspectorUrl } = await tunnel({ captureWebSocket: false })
        const handshake = await session(url, inspectorUrl)
        await new Promise((resolve) => setTimeout(resolve, 400))
        const page = (await fetch(`${inspectorUrl}/api/ws-messages/${handshake.id}`).then((r) =>
            r.json()
        )) as WsMessagesPage
        expect(page).toEqual({ blocks: [], more: false })
    })

    it('answers 404 for an id that is no handshake', async () => {
        const { url, inspectorUrl } = await tunnel()
        await fetch(`${url}/plain`).then((answer) => answer.text())
        const [plain] = await listedExchanges(inspectorUrl, 1)
        for (const id of [plain?.exchange.id, 'unknown']) {
            const answer = await rawRequest(`${inspectorUrl}/api/ws-messages/${id}`)
            expect(answer.status).toBe(404)
            expect(JSON.parse(answer.body)).toMatchObject({ error: 'not_found' })
        }
    })

    it('replays a handshake with the recorded client messages and records the answers', async () => {
        const { url, inspectorUrl } = await tunnel()
        const handshake = await session(url, inspectorUrl)
        await recorded(inspectorUrl, handshake.id)

        const startedAt = Date.now()
        const answer = await rawRequest(`${inspectorUrl}/api/replay/${handshake.id}`, { method: 'POST' })
        expect(answer.status).toBe(200)
        const replay = JSON.parse(answer.body) as CapturedExchange
        expect(replay).toMatchObject({ source: 'replay', replayOf: handshake.id, response: { status: 101 } })
        expect(replay.request.path).toBe('/live')

        const { blocks, messages } = await recorded(inspectorUrl, replay.id)
        // Open for the answers after the last message, then closed by Hopwire as the client
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(5_000)
        expect(blocks.at(-1)?.close).toMatchObject({ code: 1000, by: 'client' })
        const ins = messages.filter((message) => message.direction === 'in')
        expect(ins.map((message) => [message.binary, text(message)])).toEqual([
            [false, 'one'],
            [true, '\u0000\u0001\u0002'],
            [false, '{"two":2}'],
            [true, '�'],
            [false, 'three'],
        ])
        // The service answered anew: its counter is not the recorded one
        expect(text(messages.find((message) => message.direction === 'out'))).toBe('{"hello":2}')
        expect(service.received[1]?.map((message) => message.data.toString('utf8'))).toEqual(
            service.received[0]?.map((message) => message.data.toString('utf8'))
        )
    })

    it('replays fast, with changed and added text messages', async () => {
        const { url, inspectorUrl } = await tunnel()
        const handshake = await session(url, inspectorUrl)
        const original = await recorded(inspectorUrl, handshake.id)
        const ins = original.messages.filter((message) => message.direction === 'in')

        const edited = [
            { binary: false, dataBase64: Buffer.from('changed').toString('base64') },
            { binary: ins[1]?.binary ?? true, dataBase64: ins[1]?.dataBase64 ?? '' },
            { binary: false, dataBase64: Buffer.from('added').toString('base64') },
        ]
        const answer = await rawRequest(`${inspectorUrl}/api/replay/${handshake.id}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ messages: edited, timing: 'fast' }),
        })
        expect(answer.status).toBe(200)
        const replay = JSON.parse(answer.body) as CapturedExchange
        await recorded(inspectorUrl, replay.id)
        expect(service.received[1]?.map((message) => [message.binary, message.data.toString('base64')])).toEqual(
            edited.map((message) => [message.binary, message.dataBase64])
        )
    })

    it('refuses to replay a WebSocket whose client message was captured in part, unless the messages are given', async () => {
        const { url, inspectorUrl } = await tunnel()
        const client = await connectClient(wsUrl(url, '/big'))
        await client.message(0)
        client.socket.send('a'.repeat(100_000))
        await client.message(1)
        client.socket.close(1000)
        await client.closed
        const [handshake] = await listedExchanges(inspectorUrl, 1)
        const id = handshake?.exchange.id ?? ''
        await recorded(inspectorUrl, id)

        const refused = await rawRequest(`${inspectorUrl}/api/replay/${id}`, { method: 'POST' })
        expect(refused.status).toBe(409)
        expect(JSON.parse(refused.body)).toMatchObject({ error: 'message_truncated' })
        expect(service.received).toHaveLength(1)

        const wrongFields = await rawRequest(`${inspectorUrl}/api/replay/${id}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ bodyBase64: '' }),
        })
        expect(wrongFields.status).toBe(400)

        const replaced = await rawRequest(`${inspectorUrl}/api/replay/${id}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ messages: [], timing: 'fast' }),
        })
        expect(replaced.status).toBe(200)
    })

    it('ends a replay that still runs when the tunnel stops', async () => {
        const started = await tunnel()
        const handshake = await session(started.url, started.inspectorUrl)
        await recorded(started.inspectorUrl, handshake.id)
        const answer = await rawRequest(`${started.inspectorUrl}/api/replay/${handshake.id}`, { method: 'POST' })
        expect(answer.status).toBe(200)

        const stoppingAt = Date.now()
        await started.close()
        running = []
        expect(Date.now() - stoppingAt).toBeLessThan(3_000)
    })
})
