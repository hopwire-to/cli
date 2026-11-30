import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CapturedExchange, ExchangeRecord } from '@hopwire/protocol'
import { startHttpTunnel, type RunningTunnel } from '../src/commands/http.js'
import { close, createRecordingServer, listedExchanges, listen, openEventStream, type SeenRequest } from './helpers.js'

/** The phase 2 acceptance on the command itself: entry point, log, inspector API, event stream and replay together. */
describe('hopwire http with the inspector', () => {
    let dir: string
    let echo: http.Server
    let seen: SeenRequest[]
    let echoPort: number
    let tunnel: RunningTunnel | null
    let lines: string[]

    async function start(serviceName = 'default'): Promise<RunningTunnel> {
        tunnel = await startHttpTunnel({
            port: echoPort,
            listenPort: 0,
            inspectPort: 0,
            dataDir: dir,
            serviceName,
            print: (line) => lines.push(line),
            inspectorFiles: path.join(dir, 'ui'),
        })
        return tunnel
    }

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-http-test-'))
        await mkdir(path.join(dir, 'ui'))
        await writeFile(path.join(dir, 'ui', 'index.html'), '<!doctype html><title>Hopwire Inspector</title>')
        const recording = createRecordingServer()
        echo = recording.server
        seen = recording.seen
        echoPort = Number(new URL(await listen(echo)).port)
        lines = []
        tunnel = null
    })

    afterEach(async () => {
        await tunnel?.close()
        if (echo.listening) {
            await close(echo)
        }
        await rm(dir, { recursive: true, force: true })
    })

    it('shows a request to the entry point in the API and on the open stream, and replays it with a changed body', async () => {
        const { url, inspectorUrl } = await start()
        const stream = await openEventStream(`${inspectorUrl}/api/stream`)

        try {
            const answer = await fetch(`${url}/hooks?n=1`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: '{"amount":1}',
            })
            expect(answer.status).toBe(200)
            await answer.arrayBuffer()

            // Live: the exchange arrives on the connection that was opened before the request
            const live = JSON.parse((await stream.nextEvent()).data) as ExchangeRecord
            expect(live).toMatchObject({
                index: 0,
                origin: 'own',
                exchange: { source: 'local', serviceName: 'default', request: { method: 'POST', path: '/hooks?n=1' } },
            })

            const listed = (await fetch(`${inspectorUrl}/api/exchanges`).then((r) => r.json())) as ExchangeRecord[]
            expect(listed).toEqual([live])

            const changed = '{"amount":4200,"edited":true}'
            const replayed = (await fetch(`${inspectorUrl}/api/replay/${live.exchange.id}`, {
                method: 'POST',
                // An Origin is never a URL with a path, and the inspector address may carry one
                headers: { 'content-type': 'application/json', origin: new URL(inspectorUrl ?? '').origin },
                body: JSON.stringify({ bodyBase64: Buffer.from(changed).toString('base64') }),
            }).then((r) => r.json())) as CapturedExchange

            expect(seen.map((request) => request.body)).toEqual(['{"amount":1}', changed])
            expect(seen[1]).toMatchObject({ method: 'POST', path: '/hooks?n=1' })
            expect(replayed).toMatchObject({ source: 'replay', replayOf: live.exchange.id, response: { status: 200 } })

            // The result is a new entry: second event on the same connection, first in the list
            expect(JSON.parse((await stream.nextEvent()).data)).toEqual({ index: 1, origin: 'own', exchange: replayed })
            const after = (await fetch(`${inspectorUrl}/api/exchanges`).then((r) => r.json())) as ExchangeRecord[]
            expect(after.map((record) => record.exchange.id)).toEqual([replayed.id, live.exchange.id])

            expect(lines.filter((line) => line.includes('/hooks?n=1'))).toHaveLength(2)
        } finally {
            stream.close()
        }
    })

    it('replays a request that arrived while the local service was down with its whole body', async () => {
        await close(echo)
        const { url, inspectorUrl } = await start()
        const stream = await openEventStream(`${inspectorUrl}/api/stream`)
        const payload = JSON.stringify({ event: 'invoice.paid', note: 'x'.repeat(2000) })

        try {
            const missed = await fetch(`${url}/hooks`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: payload,
            })
            expect(missed.status).toBe(502)
            await missed.arrayBuffer()

            const { exchange } = JSON.parse((await stream.nextEvent()).data) as ExchangeRecord
            expect(exchange.response.status).toBe(502)
            expect(exchange.request.bodyTruncated).toBe(false)
            expect(Buffer.from(exchange.request.bodyBase64, 'base64').toString()).toBe(payload)

            // The service comes up on the same port and the stored request is sent again
            const recording = createRecordingServer()
            echo = recording.server
            echo.listen(echoPort, '127.0.0.1')
            await once(echo, 'listening')

            const replayed = await fetch(`${inspectorUrl}/api/replay/${exchange.id}`, { method: 'POST' })

            expect(replayed.status).toBe(200)
            expect(await replayed.json()).toMatchObject({ source: 'replay', response: { status: 200 } })
            expect(recording.seen.map((request) => request.body)).toEqual([payload])
        } finally {
            stream.close()
        }
    })

    it('serves the inspector UI on its own port and nothing of it on the entry point', async () => {
        const { url, inspectorUrl } = await start()

        const page = await fetch(`${inspectorUrl}/`)
        expect(page.status).toBe(200)
        expect(await page.text()).toContain('Hopwire Inspector')

        // The entry point forwards everything, /api/status included, to the local service
        const forwarded = (await fetch(`${url}/api/status`).then((r) => r.json())) as SeenRequest
        expect(forwarded.path).toBe('/api/status')
    })

    it('has no replay target for an exchange of a service that is not running', async () => {
        const first = await start('billing')
        await fetch(`${first.url}/hooks`, { method: 'POST', body: 'x' }).then((r) => r.arrayBuffer())
        const [record] = await listedExchanges(first.inspectorUrl, 1)
        await first.close()

        // Same data directory, so the same log, but the tunnel now runs another service
        const second = await start('shop')
        const response = await fetch(`${second.inspectorUrl}/api/replay/${record?.exchange.id}`, { method: 'POST' })

        expect(second.logKey).toBe(first.logKey)
        expect(response.status).toBe(409)
        expect(await response.json()).toMatchObject({ error: 'no_replay_target' })
        expect(seen).toHaveLength(1)
    })

    it('stops answering on both ports after close', async () => {
        const { url, inspectorUrl } = await start()
        const stream = await openEventStream(`${inspectorUrl}/api/stream`)

        await tunnel?.close()
        tunnel = null
        stream.close()

        await expect(fetch(`${url}/`)).rejects.toThrow()
        await expect(fetch(`${inspectorUrl}/api/status`)).rejects.toThrow()
    })
})
