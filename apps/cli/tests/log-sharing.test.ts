import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import type http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import createTestnet, { type Testnet } from 'hyperdht/testnet'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ExchangeRecord, LogEntriesPage, LogEntriesRecord } from '@hopwire/protocol'
import { run } from '../src/cli.js'
import { startHttpTunnel, type HttpCommandOptions, type RunningTunnel } from '../src/commands/http.js'
import { startWatch, type RunningWatch } from '../src/commands/watch.js'
import { close, listen, openEventStream, socketRequest } from './helpers.js'
import { MARKER, entriesOf, flat, logWritingService, until } from './log-sharing-helpers.js'

/**
 * The phase 15 acceptance (spec decision 144): log files of the local service next to the traffic, linked to the
 * exchanges they were written during, local only unless --share-logs. The public-mode part, which needs the edge of
 * the monorepo, is log-sharing-public.test.ts.
 */

describe('application logs next to the traffic', { timeout: 60_000 }, () => {
    let root: string
    let ui: string
    let logFile: string
    let service: http.Server
    let requests: string[]
    let serviceUrl: string
    let lines: string[]
    let running: Array<{ close(): Promise<void> } | null>

    async function tunnel(options: Partial<HttpCommandOptions> = {}): Promise<RunningTunnel> {
        const started = await startHttpTunnel({
            port: Number(new URL(serviceUrl).port),
            listenPort: 0,
            inspectPort: 0,
            dataDir: path.join(root, 'a'),
            serviceName: 'api',
            print: (line) => lines.push(line),
            inspectorFiles: ui,
            agent: false,
            logs: [{ path: logFile, name: 'laravel' }],
            cwd: root,
            ...options,
        })
        running.push(started)
        return started
    }

    beforeEach(async () => {
        root = await mkdtemp(path.join(os.tmpdir(), 'hopwire-log-sharing-test-'))
        ui = path.join(root, 'ui')
        await mkdir(ui)
        await writeFile(path.join(ui, 'index.html'), '<!doctype html><title>Hopwire Inspector</title>')
        logFile = path.join(root, 'storage', 'logs', 'laravel.log')
        await mkdir(path.dirname(logFile), { recursive: true })
        await writeFile(logFile, `[2026-11-30 11:00:00] local.ERROR: ${MARKER} written before the start\n`)
        const writing = logWritingService(() => logFile)
        service = writing.server
        requests = writing.requests
        serviceUrl = await listen(service)
        lines = []
        running = []
    })

    afterEach(async () => {
        for (const instance of running.reverse()) {
            await instance?.close()
        }
        if (service.listening) {
            await close(service)
        }
        await rm(root, { recursive: true, force: true })
    })

    it('links the entries of each request to it, and reads nothing written before the start', async () => {
        const a = await tunnel()
        expect(lines).toContain('Logs         laravel  storage/logs/laravel.log')

        const stream = await openEventStream(`${a.inspectorUrl}/api/stream`)
        try {
            for (const target of ['/hooks/one', '/hooks/two']) {
                const answer = await fetch(`${a.url}${target}`, { method: 'POST', body: '{}' })
                expect(answer.status).toBe(200)
                await answer.text()
                await sleep(400)
            }
            // The service saw no exchange id: capture.logRequestId is off by default
            expect(requests).toEqual(['', ''])

            const exchanges = (await fetch(`${a.inspectorUrl}/api/exchanges`).then((r) => r.json())) as ExchangeRecord[]
            expect(exchanges).toHaveLength(2)
            for (const { exchange } of exchanges) {
                const page = await until(
                    () => entriesOf(a.inspectorUrl, `exchangeId=${exchange.id}`),
                    (value) => flat(value).length === 3,
                    `the entries of ${exchange.request.path}`
                )
                const entries = flat(page)
                expect(entries.every((entry) => entry.exchangeIds.includes(exchange.id) && !entry.ambiguous)).toBe(true)
                expect(entries[0]?.text).toContain(`handling ${exchange.request.path}\n  continued on a second line`)
                expect(entries[1]?.text).toMatch(/local\.ERROR: Something failed[\s\S]*#2 \{main\}\n"\}$/)
                expect(entries[2]?.text).toContain(`json for ${exchange.request.path}`)
                expect(
                    page.blocks.every((record) => record.origin === 'own' && record.block.source === 'laravel')
                ).toBe(true)
            }

            // All of them, newest last, and never the line from before the start
            const all = flat(await entriesOf(a.inspectorUrl, 'limit=100'))
            expect(all).toHaveLength(6)
            expect(all.some((entry) => entry.text.includes('before the start'))).toBe(false)
            expect(flat(await entriesOf(a.inspectorUrl, 'level=error'))).toHaveLength(2)
            expect(
                flat(await entriesOf(a.inspectorUrl, `contains=${encodeURIComponent('json for /hooks/two')}`))
            ).toHaveLength(1)

            // And they arrived live on the event stream
            let live = 0
            while (live < 6) {
                const event = await stream.nextEvent()
                if (event.event === 'log_entries') {
                    live += (JSON.parse(event.data) as LogEntriesRecord).block.entries.length
                }
            }
        } finally {
            stream.close()
        }
    })

    it('marks entries written while two requests were in flight as ambiguous, and links them exactly by id with --log-request-id', async () => {
        const plain = await tunnel()
        await Promise.all([1, 2].map(() => fetch(`${plain.url}/together`).then((r) => r.text())))
        const page = await until(
            () => entriesOf(plain.inspectorUrl, 'limit=100'),
            (value) => flat(value).length === 6,
            'six entries'
        )
        expect(flat(page).every((entry) => entry.ambiguous && entry.exchangeIds.length === 2)).toBe(true)
        await plain.close()

        const exact = await tunnel({ logRequestId: true })
        await Promise.all([1, 2].map(() => fetch(`${exact.url}/together`).then((r) => r.text())))
        const ids = requests.slice(2)
        expect(ids.every((id) => /^[0-9a-f-]{36}$/.test(id))).toBe(true)
        for (const id of ids) {
            const entries = flat(
                await until(
                    () => entriesOf(exact.inspectorUrl, `exchangeId=${id}`),
                    (value) => flat(value).length === 3,
                    `the entries of ${id}`
                )
            )
            expect(entries.every((entry) => entry.exchangeIds.length === 1 && entry.exchangeIds[0] === id)).toBe(true)
            expect(entries.every((entry) => !entry.ambiguous)).toBe(true)
        }
        // The logged request is what the client sent: without the header
        const exchanges = (await fetch(`${exact.inspectorUrl}/api/exchanges`).then((r) => r.json())) as ExchangeRecord[]
        expect(
            exchanges.some((record) =>
                record.exchange.request.headers.some(([name]) => name.toLowerCase() === 'x-hopwire-exchange-id')
            )
        ).toBe(false)
    })

    it('refuses --share-logs without --share or --log, and --log-request-id without --log', async () => {
        const io = { print: () => {}, env: { HOPWIRE_HOME: path.join(root, 'cli') }, cwd: root }
        await expect(run(['http', '3000', '--log', 'a.log', '--share-logs'], io)).rejects.toThrow(
            '--share-logs only works together with --share'
        )
        await expect(run(['http', '3000', '--share', '--share-logs'], io)).rejects.toThrow(
            '--share-logs only works together with --log <path>'
        )
        await expect(run(['http', '3000', '--log-request-id'], io)).rejects.toThrow(
            '--log-request-id only works together with --log <path>'
        )
        await expect(run(['http', '3000', '--log', 'logs/*/a.log'], io)).rejects.toThrow('only in the file name')
        await expect(run(['watch', 'a'.repeat(64), '--log', 'a.log'], io)).rejects.toThrow('--replay-target')
    })

    describe('with teammates', () => {
        let testnet: Testnet

        beforeAll(async () => {
            testnet = await createTestnet(3)
        })

        afterAll(async () => {
            await testnet.destroy()
        })

        async function watch(logKey: string, agent = false): Promise<RunningWatch> {
            const watching = await startWatch({
                logKey,
                replayTarget: null,
                inspectPort: 0,
                dataDir: path.join(root, 'b'),
                print: () => {},
                bootstrap: testnet.bootstrap,
                inspectorFiles: ui,
                agent,
            })
            running.push(watching)
            return watching
        }

        it('keeps the entries on this machine without --share-logs', async () => {
            const a = await tunnel({ share: true, bootstrap: testnet.bootstrap })
            expect(lines.some((line) => line.startsWith('Notice       Teammates who watch this log see'))).toBe(false)
            const b = await watch(a.logKey)
            await fetch(`${a.url}/hooks/private`).then((r) => r.text())
            await until(
                () => entriesOf(a.inspectorUrl, 'limit=10'),
                (value) => flat(value).length === 3,
                'the local entries'
            )
            const exchanges = await until(
                () =>
                    fetch(`${b.inspectorUrl}/api/exchanges?origin=remote`).then(
                        (r) => r.json() as Promise<ExchangeRecord[]>
                    ),
                (value) => value.length === 1,
                'the exchange at the watcher'
            )
            await sleep(500)
            expect(flat(await entriesOf(b.inspectorUrl, 'origin=remote'))).toEqual([])
            expect(flat(await entriesOf(b.inspectorUrl, `exchangeId=${exchanges[0]?.exchange.id}`))).toEqual([])
        })

        it('shares them live with --share-logs, and with agents only with --allow-agents', async () => {
            const a = await tunnel({ share: true, shareLogs: true, bootstrap: testnet.bootstrap })
            expect(lines).toContain(
                "Notice       Teammates who watch this log see new entries of laravel.log. Logs often hold secrets and other people's data."
            )
            const b = await watch(a.logKey, true)
            const stream = await openEventStream(`${b.inspectorUrl}/api/stream`)
            try {
                await fetch(`${a.url}/hooks/shared`).then((r) => r.text())
                let live: LogEntriesRecord | null = null
                while (live === null) {
                    const event = await stream.nextEvent()
                    if (event.event === 'log_entries') {
                        live = JSON.parse(event.data) as LogEntriesRecord
                    }
                }
                expect(live.origin).toBe('remote')
                expect(live.block.agents).toBeUndefined()
            } finally {
                stream.close()
            }
            const exchanges = (await fetch(`${b.inspectorUrl}/api/exchanges?origin=remote`).then((r) =>
                r.json()
            )) as ExchangeRecord[]
            const linked = await until(
                () => entriesOf(b.inspectorUrl, `exchangeId=${exchanges[0]?.exchange.id}`),
                (value) => flat(value).length === 3,
                'the shared entries'
            )
            expect(linked.blocks.every((record) => record.origin === 'remote')).toBe(true)

            // The watcher's agent socket shows only what the sharer marked for agents: nothing here
            const agentPage = JSON.parse(
                (await socketRequest(path.join(root, 'b', 'run', 'agent.sock'), '/api/log-entries?origin=remote')).body
            ) as LogEntriesPage
            expect(agentPage.blocks).toEqual([])
        })

        it('lets a teammate agent read entries shared with --allow-agents', async () => {
            const a = await tunnel({ share: true, shareLogs: true, allowAgents: true, bootstrap: testnet.bootstrap })
            await watch(a.logKey, true)
            await fetch(`${a.url}/hooks/agents`).then((r) => r.text())
            const page = await until(
                async () =>
                    JSON.parse(
                        (
                            await socketRequest(
                                path.join(root, 'b', 'run', 'agent.sock'),
                                '/api/log-entries?origin=remote'
                            )
                        ).body
                    ) as LogEntriesPage,
                (value) => flat(value).length === 3,
                'the entries for agents'
            )
            expect(page.blocks.every((record) => record.block.agents === true)).toBe(true)
        })
    })
})
