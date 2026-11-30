import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { text } from 'node:stream/consumers'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CapturedExchange, ExchangeRecord, InspectorStatus } from '@hopwire/protocol'
import { startInspectorServer, type InspectorServer } from '../src/inspector-server.js'
import { createInterceptor, type InterceptedResponse, type Interceptor } from '../src/interceptor.js'
import { ExchangeLog } from '../src/log.js'
import { createProxyServer } from '../src/proxy-server.js'
import { close, createRecordingServer, listen, openEventStream, rawRequest, type SeenRequest } from './helpers.js'

const INDEX_HTML = '<!doctype html><title>Hopwire inspector</title><div id="app"></div>'

describe('inspector server', () => {
    let dir: string
    let log: ExchangeLog
    let echo: http.Server
    let seen: SeenRequest[]
    let proxy: http.Server
    let proxyUrl: string
    let inspector: InspectorServer
    let status: InspectorStatus
    let logged: Promise<CapturedExchange | null>[]
    let replayTarget: Interceptor | null

    /** Sends a request through the entry point and waits until it is in the log. */
    async function send(requestPath: string, init?: RequestInit): Promise<CapturedExchange> {
        const count = logged.length
        await fetch(`${proxyUrl}${requestPath}`, init).then((response) => response.arrayBuffer())
        const exchange = await logged[count]
        if (!exchange) {
            throw new Error('The exchange was not logged')
        }
        return exchange
    }

    async function start(
        options: { captureLimitBytes?: number; heartbeatIntervalMs?: number; listBodyBudgetBytes?: number } = {}
    ): Promise<void> {
        const recording = createRecordingServer()
        echo = recording.server
        seen = recording.seen
        const echoUrl = await listen(echo)

        const interceptor = createInterceptor({
            target: new URL(echoUrl),
            serviceName: 'api',
            log,
            captureLimitBytes: options.captureLimitBytes,
        })
        replayTarget = interceptor
        proxy = createProxyServer(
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
        proxyUrl = await listen(proxy)

        status = {
            mode: 'private',
            services: [{ name: 'api', target: echoUrl, entryUrl: proxyUrl }],
            replayTarget: echoUrl,
            logKey: log.key,
            peerKey: null,
            publicUrls: [],
            watching: false,
        }
        inspector = await startInspectorServer({
            port: 0,
            staticDir: path.join(dir, 'ui'),
            sources: [{ origin: 'own', log }],
            status: () => status,
            replayThrough: () => replayTarget,
            heartbeatIntervalMs: options.heartbeatIntervalMs,
            listBodyBudgetBytes: options.listBodyBudgetBytes,
        })
    }

    async function replay(id: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
        return fetch(`${inspector.url}/api/replay/${id}`, {
            method: 'POST',
            headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
            body: body === undefined ? undefined : JSON.stringify(body),
        })
    }

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-inspector-test-'))
        await mkdir(path.join(dir, 'ui', 'assets'), { recursive: true })
        await writeFile(path.join(dir, 'ui', 'index.html'), INDEX_HTML)
        await writeFile(path.join(dir, 'ui', 'assets', 'app.js'), 'console.log("ui")')
        await writeFile(path.join(dir, 'secret.txt'), 'outside the UI directory')
        log = await ExchangeLog.open(path.join(dir, 'store'))
        logged = []
    })

    afterEach(async () => {
        await inspector.close()
        await close(proxy)
        await close(echo)
        await log.close()
        await rm(dir, { recursive: true, force: true })
    })

    describe('API', () => {
        it('listens on 127.0.0.1 only and reports the status', async () => {
            await start()

            expect(inspector.url).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${inspector.port}/[A-Za-z0-9_-]{43}$`))

            const response = await fetch(`${inspector.url}/api/status`)
            expect(response.status).toBe(200)
            expect(response.headers.get('access-control-allow-origin')).toBeNull()
            expect(response.headers.get('cross-origin-resource-policy')).toBe('same-origin')
            expect(response.headers.get('x-content-type-options')).toBe('nosniff')
            expect(response.headers.get('referrer-policy')).toBe('no-referrer')
            expect(await response.json()).toEqual(status)
        })

        it('lists exchanges newest first with their index and origin, and pages with limit and before', async () => {
            await start()
            await send('/one')
            await send('/two')
            await send('/three', { method: 'POST', body: '{"n":3}' })

            const all = (await fetch(`${inspector.url}/api/exchanges`).then((r) => r.json())) as ExchangeRecord[]
            expect(all.map((record) => [record.index, record.origin, record.exchange.request.path])).toEqual([
                [2, 'own', '/three'],
                [1, 'own', '/two'],
                [0, 'own', '/one'],
            ])
            expect(all[0]?.exchange).toEqual(await log.get(2))

            const newest = (await fetch(`${inspector.url}/api/exchanges?limit=2`).then((r) =>
                r.json()
            )) as ExchangeRecord[]
            expect(newest.map((record) => record.index)).toEqual([2, 1])

            const older = (await fetch(`${inspector.url}/api/exchanges?limit=2&before=1`).then((r) =>
                r.json()
            )) as ExchangeRecord[]
            expect(older.map((record) => record.index)).toEqual([0])
        })

        it('leaves blocks of its own log that are no exchanges out of the list', async () => {
            await start()
            await send('/one')
            // What a CLI with WebSocket recording writes next to the handshake (spec decision 135)
            await log.appendBlock({ kind: 'ws_messages', exchangeId: 'x', seq: 0, messages: [] })
            await send('/two')

            const all = (await fetch(`${inspector.url}/api/exchanges`).then((r) => r.json())) as ExchangeRecord[]
            expect(all.map((record) => [record.index, record.exchange.request.path])).toEqual([
                [2, '/two'],
                [0, '/one'],
            ])
            expect((await fetch(`${inspector.url}/api/exchanges/x`)).status).toBe(404)
        })

        it('lists more exchanges than it reads at once, in order and without a gap', async () => {
            await start()
            for (let n = 0; n < 40; n++) {
                await send(`/n${n}`)
            }

            const all = (await fetch(`${inspector.url}/api/exchanges`).then((r) => r.json())) as ExchangeRecord[]

            expect(all.map((record) => record.index)).toEqual(Array.from({ length: 40 }, (_, n) => 39 - n))
            expect(all[39]?.exchange.request.path).toBe('/n0')
        })

        it('answers with a shorter page when the bodies of a full one are too much, and pages on below it', async () => {
            // Each exchange holds about 2.8 kB of bodies as Base64: 1000 bytes sent, and echoed in the answer
            await start({ listBodyBudgetBytes: 5000 })
            for (let n = 0; n < 5; n++) {
                await send(`/large${n}`, { method: 'POST', body: 'x'.repeat(1000) })
            }

            const pages: number[][] = []
            let before: number | undefined
            do {
                const query = before === undefined ? 'origin=own' : `origin=own&before=${before}`
                const page = (await fetch(`${inspector.url}/api/exchanges?${query}`).then((r) =>
                    r.json()
                )) as ExchangeRecord[]
                pages.push(page.map((record) => record.index))
                before = page.at(-1)?.index
            } while (before !== undefined && before > 0)

            // Never a whole page of five, never an empty one, and together every exchange once
            expect(pages).toEqual([[4, 3], [2, 1], [0]])
        })

        it('answers with one exchange when it alone is above the budget for bodies', async () => {
            await start({ listBodyBudgetBytes: 10 })
            await send('/one', { method: 'POST', body: 'x'.repeat(1000) })
            await send('/two', { method: 'POST', body: 'x'.repeat(1000) })

            const page = (await fetch(`${inspector.url}/api/exchanges`).then((r) => r.json())) as ExchangeRecord[]

            expect(page.map((record) => record.index)).toEqual([1])
        })

        it('lists one log with origin, and nothing for a log this tunnel does not have', async () => {
            await start()
            await send('/one')
            await send('/two')

            const own = (await fetch(`${inspector.url}/api/exchanges?origin=own&before=1`).then((r) =>
                r.json()
            )) as ExchangeRecord[]
            expect(own.map((record) => [record.index, record.origin])).toEqual([[0, 'own']])

            expect(await fetch(`${inspector.url}/api/exchanges?origin=remote`).then((r) => r.json())).toEqual([])
        })

        it.each(['limit=0', 'limit=abc', 'limit=501', 'before=-1', 'before=1.5', 'origin=both', 'origin='])(
            'answers 400 for the query %s',
            async (query) => {
                await start()

                const response = await fetch(`${inspector.url}/api/exchanges?${query}`)

                expect(response.status).toBe(400)
                expect(await response.json()).toMatchObject({ error: 'invalid_request' })
            }
        )

        it('answers 404 for an unknown API route and 405 for a wrong method', async () => {
            await start()

            expect((await fetch(`${inspector.url}/api/nope`)).status).toBe(404)
            const wrong = await fetch(`${inspector.url}/api/status`, { method: 'POST' })
            expect(wrong.status).toBe(405)
            expect(wrong.headers.get('allow')).toBe('GET')
            expect((await fetch(`${inspector.url}/api/replay/some-id`)).status).toBe(405)
        })
    })

    describe('with the log of a teammate next to the own one', () => {
        let teammate: ExchangeLog
        let remote: ExchangeLog
        let pipes: Array<{ destroy(): void; once(event: 'close', listener: () => void): unknown }>

        const block = (requestPath: string, timestamp: number): CapturedExchange => ({
            id: `id-${timestamp}`,
            timestamp,
            serviceName: 'api',
            source: 'local',
            request: { method: 'GET', path: requestPath, headers: [], bodyBase64: '', bodyTruncated: false },
            response: { status: 200, headers: [], bodyBase64: '', bodyTruncated: false, durationMs: 1 },
        })

        const list = async (query = ''): Promise<Array<[string, number, string]>> =>
            ((await fetch(`${inspector.url}/api/exchanges${query}`).then((r) => r.json())) as ExchangeRecord[]).map(
                (record) => [record.origin, record.index, record.exchange.request.path]
            )

        beforeEach(async () => {
            teammate = await ExchangeLog.open(path.join(dir, 'teammate-store'))
            remote = await log.openRemote(teammate.key)

            // Replication over an in-process stream pair: no socket, no DHT
            const outgoing = teammate.store.replicate(true)
            const incoming = log.store.replicate(false)
            outgoing.pipe(incoming).pipe(outgoing)
            outgoing.on('error', () => {})
            incoming.on('error', () => {})
            pipes = [outgoing, incoming]

            const recording = createRecordingServer()
            echo = recording.server
            seen = recording.seen
            proxy = echo
            const echoUrl = await listen(echo)
            const interceptor = createInterceptor({ target: new URL(echoUrl), serviceName: 'api', log })

            inspector = await startInspectorServer({
                port: 0,
                staticDir: path.join(dir, 'ui'),
                sources: [
                    { origin: 'remote', log: remote },
                    { origin: 'own', log },
                ],
                status: () => status,
                replayThrough: () => interceptor,
            })
        })

        afterEach(async () => {
            await remote.close()
            await teammate.close()
        })

        it('lists both logs by time, and each one exactly with origin and before', async () => {
            await teammate.append(block('/remote-0', 1000))
            await log.append(block('/own-0', 1500))
            await teammate.append(block('/remote-1', 2000))
            await teammate.append(block('/remote-2', 3000))
            await log.append(block('/own-1', 3500))
            await expect.poll(() => remote.length).toBe(3)

            expect(await list()).toEqual([
                ['own', 1, '/own-1'],
                ['remote', 2, '/remote-2'],
                ['remote', 1, '/remote-1'],
                ['own', 0, '/own-0'],
                ['remote', 0, '/remote-0'],
            ])
            expect(await list('?origin=remote&limit=2')).toEqual([
                ['remote', 2, '/remote-2'],
                ['remote', 1, '/remote-1'],
            ])
            expect(await list('?origin=remote&limit=2&before=1')).toEqual([['remote', 0, '/remote-0']])
            expect(await list('?origin=own&before=1')).toEqual([['own', 0, '/own-0']])
        })

        it('replays the block that is named when the watched log holds one id twice, and refuses a place with another id', async () => {
            // Security audit of 2026-11-28: the writer of a log chooses its ids, so an id alone does not say which
            // request a replay sends
            const stream = await openEventStream(`${inspector.url}/api/stream`)
            try {
                await teammate.append(block('/health', 1000))
                await teammate.append({ ...block('/admin/delete-all', 500), id: 'id-1000' })
                await teammate.append(block('/other', 2000))
                for (let i = 0; i < 3; i++) {
                    await stream.nextEvent()
                }
                const at = (query: string, id = 'id-1000'): Promise<Response> =>
                    fetch(`${inspector.url}/api/replay/${id}?${query}`, { method: 'POST' })

                expect((await at('origin=remote&index=0')).status).toBe(200)
                expect((await at('origin=remote&index=1')).status).toBe(200)
                expect(seen.map((request) => request.path)).toEqual(['/health', '/admin/delete-all'])

                // Another exchange is at that place: nothing is sent
                const refused = await at('origin=remote&index=2')
                expect(refused.status).toBe(409)
                expect(await refused.json()).toMatchObject({ error: 'exchange_mismatch' })
                expect((await at('origin=remote&index=9')).status).toBe(404)
                expect((await at('index=0')).status).toBe(400)
                expect((await at('origin=remote')).status).toBe(400)
                expect(seen).toHaveLength(2)
            } finally {
                stream.close()
            }
        })

        it('streams the blocks of both logs with their origin and replays a remote one into the own log', async () => {
            const stream = await openEventStream(`${inspector.url}/api/stream`)

            try {
                await teammate.append(block('/remote-0', 1000))
                expect(JSON.parse((await stream.nextEvent()).data)).toMatchObject({ index: 0, origin: 'remote' })

                const response = await fetch(`${inspector.url}/api/replay/id-1000`, { method: 'POST' })
                expect(response.status).toBe(200)
                const replayed = (await response.json()) as CapturedExchange

                expect(replayed).toMatchObject({ source: 'replay', replayOf: 'id-1000' })
                expect(JSON.parse((await stream.nextEvent()).data)).toEqual({
                    index: 0,
                    origin: 'own',
                    exchange: replayed,
                })
                expect(seen.map((request) => request.path)).toEqual(['/remote-0'])
                // The teammate's log is only read
                expect(teammate.length).toBe(1)
                expect(remote.writable).toBe(false)
            } finally {
                stream.close()
            }
        })

        it('leaves out blocks of the teammate that did not arrive, instead of waiting for them forever', async () => {
            await teammate.append(block('/remote-0', 1000))
            await log.append(block('/own-0', 1500))
            // The length is known, the teammate is gone, and the block itself is not on this machine (whether it
            // made it over before the connection ended depends on timing, so it is removed again)
            await expect.poll(() => remote.length).toBe(1)
            // Closed before the block is removed: what was still on its way over would put it back
            await Promise.all(
                pipes.map(
                    (pipe) =>
                        new Promise<void>((resolve) => {
                            pipe.once('close', resolve)
                            pipe.destroy()
                        })
                )
            )
            const copy = log.store.get({ key: Buffer.from(teammate.key, 'hex'), valueEncoding: 'json' })
            await copy.ready()
            await copy.clear(0)
            await copy.close()

            expect(await list()).toEqual([['own', 0, '/own-0']])

            // A replay does not wait for them either: the own exchange is replayed, the one that never arrived is unknown
            const started = Date.now()
            const own = await fetch(`${inspector.url}/api/replay/id-1500`, { method: 'POST' })
            expect(own.status).toBe(200)
            expect(await own.json()).toMatchObject({ source: 'replay', replayOf: 'id-1500' })
            const missing = await fetch(`${inspector.url}/api/replay/id-1000`, { method: 'POST' })
            expect(missing.status).toBe(404)
            expect(Date.now() - started).toBeLessThan(3_000)
        }, 20_000)

        it('ignores blocks of the teammate that are not captured exchanges and keeps listing, streaming and replaying', async () => {
            // What a changed client of the teammate could write into its own log
            const anything = (value: unknown): CapturedExchange => value as CapturedExchange
            const badBody = block('/bad-body', 3000)
            badBody.response.bodyBase64 = '<img src=x>'
            const stream = await openEventStream(`${inspector.url}/api/stream`)

            try {
                await teammate.append(block('/remote-0', 1000))
                await teammate.append(anything(null))
                await teammate.append(anything({ id: 'a3' }))
                await teammate.append(badBody)
                await teammate.append(block('/remote-4', 5000))
                await expect.poll(() => remote.length).toBe(5)

                // Only the two exchanges reach the UI; the stream goes on after the blocks in between
                expect(JSON.parse((await stream.nextEvent()).data)).toMatchObject({ index: 0, origin: 'remote' })
                expect(JSON.parse((await stream.nextEvent()).data)).toMatchObject({ index: 4, origin: 'remote' })

                await log.append(block('/own-0', 1500))
                expect(JSON.parse((await stream.nextEvent()).data)).toMatchObject({ index: 0, origin: 'own' })

                expect((await fetch(`${inspector.url}/api/exchanges`)).status).toBe(200)
                expect(await list()).toEqual([
                    ['remote', 4, '/remote-4'],
                    ['own', 0, '/own-0'],
                    ['remote', 0, '/remote-0'],
                ])
                expect(await list('?origin=remote')).toEqual([
                    ['remote', 4, '/remote-4'],
                    ['remote', 0, '/remote-0'],
                ])

                // Replays still work: a teammate's exchange from before the bad blocks, one after them, and an own one
                for (const id of ['id-1000', 'id-5000', 'id-1500']) {
                    const response = await fetch(`${inspector.url}/api/replay/${id}`, { method: 'POST' })
                    expect(response.status).toBe(200)
                    expect(await response.json()).toMatchObject({ source: 'replay', replayOf: id })
                }
                for (const id of ['a3', 'id-3000']) {
                    expect((await fetch(`${inspector.url}/api/replay/${id}`, { method: 'POST' })).status).toBe(404)
                }
                expect(seen.map((request) => request.path)).toEqual(['/remote-0', '/remote-4', '/own-0'])
            } finally {
                stream.close()
            }
        })
    })

    describe('event stream', () => {
        it('sends every new exchange over one open connection, in order', async () => {
            await start()
            const before = await send('/before-the-stream')
            const stream = await openEventStream(`${inspector.url}/api/stream`)

            try {
                expect(stream.status).toBe(200)
                expect(stream.contentType).toContain('text/event-stream')

                const first = await send('/hooks?n=1', { method: 'POST', body: '{"n":1}' })
                const second = await send('/hooks?n=2')

                const events = [await stream.nextEvent(), await stream.nextEvent()]
                expect(events.map((event) => event.event)).toEqual(['exchange', 'exchange'])
                const records = events.map((event) => JSON.parse(event.data) as ExchangeRecord)
                expect(records).toEqual([
                    { index: 1, origin: 'own', exchange: first },
                    { index: 2, origin: 'own', exchange: second },
                ])
                expect(records.some((record) => record.exchange.id === before.id)).toBe(false)
            } finally {
                stream.close()
            }
        })

        it('reaches several clients and sends a comment as heartbeat', async () => {
            await start({ heartbeatIntervalMs: 20 })
            const a = await openEventStream(`${inspector.url}/api/stream`)
            const b = await openEventStream(`${inspector.url}/api/stream`)

            try {
                const exchange = await send('/both')

                expect(JSON.parse((await a.nextEvent()).data)).toMatchObject({ exchange: { id: exchange.id } })
                expect(JSON.parse((await b.nextEvent()).data)).toMatchObject({ exchange: { id: exchange.id } })
                await a.comment('heartbeat')
            } finally {
                a.close()
                b.close()
            }
        })

        it('carries the result of a replay as a new exchange', async () => {
            await start()
            const original = await send('/hooks', { method: 'POST', body: '{"n":1}' })
            const stream = await openEventStream(`${inspector.url}/api/stream`)

            try {
                const replayed = (await (await replay(original.id)).json()) as CapturedExchange

                const record = JSON.parse((await stream.nextEvent()).data) as ExchangeRecord
                expect(record).toEqual({ index: 1, origin: 'own', exchange: replayed })
            } finally {
                stream.close()
            }
        })
    })

    describe('replay', () => {
        it('sends the stored request again and logs it with source replay and replayOf', async () => {
            await start()
            const original = await send('/hooks?attempt=1', {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-signature': 'sha256=abc' },
                body: '{"event":"invoice.paid"}',
            })

            const response = await replay(original.id)
            const replayed = (await response.json()) as CapturedExchange

            expect(response.status).toBe(200)
            expect(seen).toHaveLength(2)
            expect(seen[1]).toMatchObject({
                method: 'POST',
                path: '/hooks?attempt=1',
                body: '{"event":"invoice.paid"}',
                headers: { 'content-type': 'application/json', 'x-signature': 'sha256=abc' },
            })
            expect(replayed).toMatchObject({
                source: 'replay',
                replayOf: original.id,
                serviceName: 'api',
                request: { method: 'POST', path: '/hooks?attempt=1', bodyBase64: original.request.bodyBase64 },
                response: { status: 200 },
            })
            expect(replayed.id).not.toBe(original.id)
            expect(original.replayOf).toBeUndefined()
            expect(log.length).toBe(2)
            expect(await log.get(1)).toEqual(replayed)
        })

        it('sends a changed JSON body with the matching Content-Length', async () => {
            await start()
            const original = await send('/hooks', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: '{"amount":1}',
            })
            const changed = '{"amount":4200,"note":"edited in the inspector"}'

            const response = await replay(original.id, { bodyBase64: Buffer.from(changed).toString('base64') })
            const replayed = (await response.json()) as CapturedExchange

            expect(response.status).toBe(200)
            expect(seen[1]?.body).toBe(changed)
            expect(seen[1]?.headers['content-length']).toBe(String(Buffer.byteLength(changed)))
            expect(seen[1]?.headers['content-type']).toBe('application/json')
            expect(Buffer.from(replayed.request.bodyBase64, 'base64').toString()).toBe(changed)
            expect(replayed).toMatchObject({ source: 'replay', replayOf: original.id })
        })

        it('takes method, path and headers from the request when they are given', async () => {
            await start()
            const original = await send('/hooks', { method: 'POST', headers: { 'x-old': '1' }, body: 'payload' })

            const response = await replay(original.id, {
                method: 'put',
                path: '/other?x=1',
                headers: [
                    ['X-New', 'a'],
                    ['X-New', 'b'],
                ],
            })
            const replayed = (await response.json()) as CapturedExchange

            expect(response.status).toBe(200)
            expect(seen[1]).toMatchObject({ method: 'PUT', path: '/other?x=1', body: 'payload' })
            expect(seen[1]?.headers['x-new']).toBe('a, b')
            expect(seen[1]?.headers['x-old']).toBeUndefined()
            // The edited header list has no Host; the interceptor adds the one of the local target
            expect(seen[1]?.headers.host).toBe(new URL(status.replayTarget ?? '').host)
            expect(replayed.request.headers).toEqual([
                ['X-New', 'a'],
                ['X-New', 'b'],
                ['content-length', '7'],
            ])
            expect(replayed.request).toMatchObject({ method: 'PUT', path: '/other?x=1' })
        })

        it('replays a request without a body', async () => {
            await start()
            const original = await send('/ping')

            const response = await replay(original.id, {})

            expect(response.status).toBe(200)
            expect(seen[1]).toMatchObject({ method: 'GET', path: '/ping', body: '' })
            expect(seen[1]?.headers['content-length']).toBeUndefined()
        })

        it('answers 200 with a 502 exchange when the local service is down', async () => {
            await start()
            const original = await send('/hooks', { method: 'POST', body: '{}' })
            await close(echo)

            const response = await replay(original.id)
            const replayed = (await response.json()) as CapturedExchange

            expect(response.status).toBe(200)
            expect(replayed).toMatchObject({ source: 'replay', replayOf: original.id, response: { status: 502 } })

            echo = createRecordingServer().server
            await listen(echo)
        })

        it('answers 404 for an unknown id', async () => {
            await start()
            await send('/hooks')

            const response = await replay('00000000-0000-4000-8000-000000000000')

            expect(response.status).toBe(404)
            expect(await response.json()).toMatchObject({ error: 'unknown_exchange' })
            expect(seen).toHaveLength(1)
        })

        it('answers 409 when there is no replay target', async () => {
            await start()
            const original = await send('/hooks')
            replayTarget = null

            const response = await replay(original.id)

            expect(response.status).toBe(409)
            expect(await response.json()).toMatchObject({ error: 'no_replay_target' })
            expect(seen).toHaveLength(1)
            expect(log.length).toBe(1)
        })

        it('answers 422 when the stored body was truncated and no body is supplied', async () => {
            await start({ captureLimitBytes: 10 })
            const original = await send('/upload', { method: 'POST', body: 'a body longer than ten bytes' })
            expect(original.request.bodyTruncated).toBe(true)

            const refused = await replay(original.id, { path: '/elsewhere' })
            expect(refused.status).toBe(422)
            expect(await refused.json()).toMatchObject({ error: 'body_truncated' })
            expect(seen).toHaveLength(1)

            const supplied = await replay(original.id, { bodyBase64: Buffer.from('short').toString('base64') })
            expect(supplied.status).toBe(200)
            expect(seen[1]?.body).toBe('short')
        })

        it('answers 413 for a replay request above 16 MiB and sends nothing', async () => {
            await start()
            const original = await send('/hooks')

            const response = await replay(original.id, { bodyBase64: 'A'.repeat(17 * 1024 * 1024) })

            expect(response.status).toBe(413)
            expect(await response.json()).toMatchObject({ error: 'request_too_large' })
            expect(seen).toHaveLength(1)
        })

        it.each([
            ['a body that is not JSON', 'not json'],
            ['an unknown field', '{"body":"x"}'],
            ['a method with a space', '{"method":"GET IT"}'],
            ['the CONNECT method', '{"method":"CONNECT"}'],
            ['a path with a space', '{"path":"/a b"}'],
            ['a header name with a space', '{"headers":[["x y","1"]]}'],
            ['a header value with a line break', '{"headers":[["x-a","1\\r\\nx-b: 2"]]}'],
        ])('answers 400 for %s and sends nothing', async (_label, body) => {
            await start()
            const original = await send('/hooks')

            const response = await fetch(`${inspector.url}/api/replay/${original.id}`, { method: 'POST', body })

            expect(response.status).toBe(400)
            expect(seen).toHaveLength(1)
            expect(log.length).toBe(1)
        })
    })

    describe('Host and Origin checks', () => {
        it.each(['evil.example', 'evil.example:4040', '127.0.0.1', '127.0.0.1:1', 'localhost'])(
            'refuses a request with the Host header %s',
            async (host) => {
                await start()

                for (const requestPath of ['/', '/api/status', '/api/exchanges', '/api/stream']) {
                    const response = await rawRequest(`${inspector.url}${requestPath}`, { headers: { host } })
                    expect(response.status).toBe(403)
                    expect(JSON.parse(response.body)).toMatchObject({ error: 'forbidden_host' })
                }
            }
        )

        it('refuses a request without a Host header', async () => {
            await start()

            const socket = net.connect(inspector.port, '127.0.0.1')
            socket.end('GET /api/status HTTP/1.0\r\n\r\n')
            const answer = (await text(socket)).split('\r\n')[0]

            expect(answer).toBe('HTTP/1.1 403 Forbidden')
        })

        it('answers on localhost with the inspector port', async () => {
            await start()

            const response = await rawRequest(`${inspector.url}/api/status`, {
                headers: { host: `LOCALHOST:${inspector.port}` },
            })

            expect(response.status).toBe(200)
        })

        it.each(['http://evil.example', 'http://127.0.0.1:1', 'https://127.0.0.1', 'null'])(
            'refuses a replay with the Origin %s',
            async (origin) => {
                await start()
                const original = await send('/hooks')

                const response = await replay(original.id, undefined, { origin })

                expect(response.status).toBe(403)
                expect(await response.json()).toMatchObject({ error: 'forbidden_origin' })
                expect(seen).toHaveLength(1)
                expect(log.length).toBe(1)
            }
        )

        it('accepts a replay from the inspector page itself', async () => {
            await start()
            const original = await send('/hooks')

            for (const origin of [new URL(inspector.url).origin, `http://localhost:${inspector.port}`]) {
                expect((await replay(original.id, undefined, { origin })).status).toBe(200)
            }
        })
    })

    describe('access key (audit finding 8)', () => {
        /** The inspector URL with another first path segment in place of the key */
        function withKey(key: string, requestPath: string): string {
            return `${new URL(inspector.url).origin}/${key}${requestPath}`
        }

        it('starts with a new random key of 32 bytes every time', async () => {
            await start()
            const first = new URL(inspector.url).pathname.slice(1)
            await inspector.close()
            await close(proxy)
            await close(echo)
            await start()
            const second = new URL(inspector.url).pathname.slice(1)

            expect(Buffer.from(first, 'base64url')).toHaveLength(32)
            expect(second).not.toBe(first)
        })

        it('answers nothing, UI or API, without the key, with a wrong one or with the key of another run', async () => {
            await start()
            await send('/hooks')
            const key = new URL(inspector.url).pathname.slice(1)
            const flipped = `${key.slice(0, -1)}${key.endsWith('A') ? 'B' : 'A'}`
            const origin = new URL(inspector.url).origin

            for (const url of [
                `${origin}/`,
                `${origin}/index.html`,
                `${origin}/assets/app.js`,
                `${origin}/api/status`,
                `${origin}/api/exchanges`,
                `${origin}/api/stream`,
                withKey(flipped, '/api/status'),
                withKey(key.slice(0, -1), '/api/exchanges'),
                withKey(`${key}x`, '/api/exchanges'),
                withKey('', '/api/status'),
                `${origin}/api/${key}/status`,
                `${origin}/api/status?key=${key}`,
            ]) {
                const response = await fetch(url)
                expect(response.status, url).toBe(403)
                const answer = (await response.json()) as { error: string; message: string }
                expect(answer.error).toBe('forbidden_key')
                expect(JSON.stringify(answer)).not.toContain(key)
            }
        })

        it('replays nothing without the key, whatever the request carries', async () => {
            await start()
            const original = await send('/hooks')
            const origin = new URL(inspector.url).origin

            for (const headers of [{}, { origin }, { 'sec-fetch-site': 'same-origin' }]) {
                const response = await fetch(`${origin}/api/replay/${original.id}`, { method: 'POST', headers })
                expect(response.status).toBe(403)
                expect(await response.json()).toMatchObject({ error: 'forbidden_key' })
            }
            expect(seen).toHaveLength(1)
            expect(log.length).toBe(1)
        })

        it('sends the address without a trailing slash on to the page', async () => {
            await start()

            const response = await fetch(inspector.url, { redirect: 'manual' })

            expect(response.status).toBe(308)
            expect(response.headers.get('location')).toBe(`${new URL(inspector.url).pathname}/`)
            expect(await fetch(inspector.url).then((r) => r.text())).toBe(INDEX_HTML)
        })
    })

    describe('requests without an Origin (audit finding 16)', () => {
        it('accepts a replay with the key and no Origin, as curl sends it', async () => {
            await start()
            const original = await send('/hooks')

            const response = await replay(original.id)

            expect(response.status).toBe(200)
            expect(seen).toHaveLength(2)
        })

        it.each(['cross-site', 'same-site'])(
            'refuses a replay without an Origin that the browser marks as %s',
            async (site) => {
                await start()
                const original = await send('/hooks')

                const response = await replay(original.id, undefined, { 'sec-fetch-site': site })

                expect(response.status).toBe(403)
                expect(await response.json()).toMatchObject({ error: 'forbidden_origin' })
                expect(seen).toHaveLength(1)
                expect(log.length).toBe(1)
            }
        )

        it.each(['same-origin', 'none'])('accepts a replay the browser marks as %s', async (site) => {
            await start()
            const original = await send('/hooks')

            expect((await replay(original.id, undefined, { 'sec-fetch-site': site })).status).toBe(200)
        })

        it('still reads with GET whatever Sec-Fetch-Site says', async () => {
            await start()

            const response = await fetch(`${inspector.url}/api/status`, { headers: { 'sec-fetch-site': 'cross-site' } })

            expect(response.status).toBe(200)
        })
    })

    describe('UI files', () => {
        it('serves index.html at /<key>/ and assets with their content type', async () => {
            await start()

            const page = await fetch(`${inspector.url}/`)
            expect(page.status).toBe(200)
            expect(page.headers.get('content-type')).toBe('text/html; charset=utf-8')
            expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
            expect(await page.text()).toBe(INDEX_HTML)

            const asset = await fetch(`${inspector.url}/assets/app.js`)
            expect(asset.headers.get('content-type')).toBe('text/javascript; charset=utf-8')
            expect(asset.headers.get('cache-control')).toContain('immutable')
            expect(await asset.text()).toBe('console.log("ui")')
        })

        it('answers 404 for a missing file and never leaves the UI directory', async () => {
            await start()

            expect((await fetch(`${inspector.url}/missing.js`)).status).toBe(404)
            for (const requestPath of [
                '/../secret.txt',
                '/%2e%2e/secret.txt',
                '/assets/../../secret.txt',
                '/..%2fsecret.txt',
            ]) {
                const response = await rawRequest(inspector.url, {
                    path: `${new URL(inspector.url).pathname}${requestPath}`,
                })
                expect(response.status).toBe(404)
                expect(response.body).not.toContain('outside the UI directory')
            }
        })

        it('refuses to change files', async () => {
            await start()

            const response = await fetch(`${inspector.url}/index.html`, { method: 'POST', body: 'x' })

            expect(response.status).toBe(405)
        })

        it('says that the UI is not built when the files are missing, and keeps the API working', async () => {
            await rm(path.join(dir, 'ui'), { recursive: true })
            await start()

            const page = await fetch(`${inspector.url}/`)
            expect(page.status).toBe(503)
            expect(await page.json()).toMatchObject({ error: 'ui_not_built' })
            expect((await fetch(`${inspector.url}/api/status`)).status).toBe(200)
        })
    })
})
