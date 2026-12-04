import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import HyperDHT from 'hyperdht'
import createTestnet, { type Testnet } from 'hyperdht/testnet'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { CapturedExchange, ExchangeRecord, InspectorStatus } from '@hopwire/protocol'
import { CONNECT_RECORDING_NOTICE, startConnect } from '../src/commands/connect.js'
import { startHttpTunnel, type HttpCommandOptions, type RunningTunnel } from '../src/commands/http.js'
import { startWatch, type RunningWatch } from '../src/commands/watch.js'
import { HopwireError } from '../src/errors.js'
import { loadOrCreateConnectSecret, loadOrCreateIdentity } from '../src/identity.js'
import { AGENTS_ALLOWED_LINE, MODE_LOCAL, MODE_P2P } from '../src/output.js'
import {
    close,
    createRecordingServer,
    listedExchanges,
    listen,
    openEventStream,
    socketRequest,
    type SeenRequest,
} from './helpers.js'

/**
 * The phase 3 acceptance: two CLI instances A and B with separate data
 * directories on a HyperDHT testnet that lives on 127.0.0.1. No edge, no
 * control plane, no account, and nothing reaches the public network.
 */
describe('private mode between two data directories', { timeout: 60_000 }, () => {
    let testnet: Testnet
    let root: string
    let dirA: string
    let dirB: string
    let ui: string
    let serviceA: http.Server
    let serviceB: http.Server
    let seenA: SeenRequest[]
    let seenB: SeenRequest[]
    let urlA: string
    let urlB: string
    let linesA: string[]
    let linesB: string[]
    let running: Array<{ close(): Promise<void> }>

    /**
     * The print function of one start: it writes to the array of the test that started it. A line
     * an instance prints late, after its test (a peer that disconnects while it closes), must not
     * land in the lines of the next test.
     */
    function printer(lines: string[]): (line: string) => void {
        return (line) => lines.push(line)
    }

    /** A: `hopwire http <a-port> --share [--allow ...]` */
    async function share(options: Partial<HttpCommandOptions> = {}): Promise<RunningTunnel> {
        const tunnel = await startHttpTunnel({
            port: Number(new URL(urlA).port),
            listenPort: 0,
            inspectPort: 0,
            dataDir: dirA,
            serviceName: 'default',
            print: printer(linesA),
            share: true,
            bootstrap: testnet.bootstrap,
            inspectorFiles: ui,
            ...options,
        })
        running.push(tunnel)
        return tunnel
    }

    /** B: `hopwire watch <log-key> [--replay-target <b-service>]` */
    async function watch(logKey: string, replayTarget: string | null = urlB): Promise<RunningWatch> {
        const watching = await startWatch({
            logKey,
            replayTarget: replayTarget === null ? null : new URL(replayTarget),
            inspectPort: 0,
            dataDir: dirB,
            print: printer(linesB),
            bootstrap: testnet.bootstrap,
            inspectorFiles: ui,
        })
        running.push(watching)
        return watching
    }

    /** B: `hopwire connect <peer-key> --port 0 [--service <name>] [--allow-host <host>]` */
    async function connect(peerKey: string, service: string | null = null, allowHosts: string[] = []) {
        const connected = await startConnect({
            peerKey,
            port: 0,
            service,
            allowHosts,
            dataDir: dirB,
            print: printer(linesB),
            bootstrap: testnet.bootstrap,
        })
        running.push(connected)
        return connected
    }

    /** Resolves once the value did not change for the given time. */
    async function settled(read: () => number, quietMs: number): Promise<number> {
        let last = read()
        let since = Date.now()
        while (Date.now() - since < quietMs) {
            await sleep(25)
            const now = read()
            if (now !== last) {
                last = now
                since = Date.now()
            }
        }
        return last
    }

    async function exchangesOf(inspectorUrl: string | null, query = ''): Promise<ExchangeRecord[]> {
        return (await fetch(`${inspectorUrl}/api/exchanges${query}`).then((r) => r.json())) as ExchangeRecord[]
    }

    beforeAll(async () => {
        testnet = await createTestnet(3)
    })

    afterAll(async () => {
        await testnet.destroy()
    })

    beforeEach(async () => {
        root = await mkdtemp(path.join(os.tmpdir(), 'hopwire-p2p-test-'))
        dirA = path.join(root, 'a')
        dirB = path.join(root, 'b')
        ui = path.join(root, 'ui')
        await mkdir(ui)
        await writeFile(path.join(ui, 'index.html'), '<!doctype html><title>Hopwire Inspector</title>')

        const a = createRecordingServer()
        const b = createRecordingServer()
        serviceA = a.server
        serviceB = b.server
        seenA = a.seen
        seenB = b.seen
        urlA = await listen(serviceA)
        urlB = await listen(serviceB)
        linesA = []
        linesB = []
        running = []
    })

    afterEach(async () => {
        for (const instance of running.reverse()) {
            await instance.close()
        }
        await close(serviceA)
        await close(serviceB)
        await rm(root, { recursive: true, force: true })
    })

    it('(1) shows a request to A live in the inspector of B, which replays it to its own service', async () => {
        const a = await share()

        // Traffic from before B started watching is part of the log B replicates
        await fetch(`${a.url}/earlier`).then((r) => r.arrayBuffer())

        const b = await watch(a.logKey)
        const stream = await openEventStream(`${b.inspectorUrl}/api/stream`)

        try {
            expect(await fetch(`${b.inspectorUrl}/api/status`).then((r) => r.json())).toEqual({
                mode: 'private',
                services: [],
                replayTarget: urlB,
                logKey: a.logKey,
                peerKey: b.peerKey,
                publicUrls: [],
                watching: true,
            } satisfies InspectorStatus)
            expect(
                (await listedExchanges(b.inspectorUrl, 1)).map((record) => [
                    record.origin,
                    record.exchange.request.path,
                ])
            ).toEqual([['remote', '/earlier']])

            const answer = await fetch(`${a.url}/hooks?n=1`, {
                method: 'POST',
                headers: { 'content-type': 'application/json', 'x-signature': 'sig-1' },
                body: '{"amount":1}',
            })
            expect(answer.status).toBe(200)
            await answer.arrayBuffer()

            // Live: the exchange arrives on the stream B opened before the request reached A
            const live = JSON.parse((await stream.nextEvent()).data) as ExchangeRecord
            expect(live).toMatchObject({
                index: 1,
                origin: 'remote',
                exchange: { source: 'local', serviceName: 'default', request: { method: 'POST', path: '/hooks?n=1' } },
            })
            expect(seenB).toHaveLength(0)

            // B replays it: the request goes to B's own service, not to A's
            const replayed = (await fetch(`${b.inspectorUrl}/api/replay/${live.exchange.id}`, {
                method: 'POST',
            }).then((r) => r.json())) as CapturedExchange

            expect(replayed).toMatchObject({
                source: 'replay',
                replayOf: live.exchange.id,
                serviceName: 'default',
                response: { status: 200 },
            })
            expect(seenB).toHaveLength(1)
            expect(seenB[0]).toMatchObject({ method: 'POST', path: '/hooks?n=1', body: '{"amount":1}' })
            expect(seenB[0]?.headers['x-signature']).toBe('sig-1')
            expect(seenA.map((request) => request.path)).toEqual(['/earlier', '/hooks?n=1'])

            // The replay is a new entry of B's own log; A's log is untouched
            expect(JSON.parse((await stream.nextEvent()).data)).toEqual({ index: 0, origin: 'own', exchange: replayed })
            expect((await exchangesOf(b.inspectorUrl)).map((record) => [record.origin, record.index])).toEqual([
                ['own', 0],
                ['remote', 1],
                ['remote', 0],
            ])
            expect(
                (await exchangesOf(b.inspectorUrl, '?origin=remote&before=1')).map((r) => r.exchange.request.path)
            ).toEqual(['/earlier'])
            expect(await exchangesOf(a.inspectorUrl)).toHaveLength(2)

            expect(linesB).toContain(MODE_P2P)
            expect(linesB).toContain(`Watching     ${a.logKey} (1 exchanges)`)
            expect(linesB).toContain(`Replay to    ${urlB}`)
            expect(linesB.filter((line) => line.includes('/hooks?n=1'))).toHaveLength(2)
        } finally {
            stream.close()
        }
    })

    it('gives the agent of a watcher with --agent only the exchanges the sharer allowed for agents', async () => {
        // A allows agents for two requests, then runs again without --allow-agents and gets a third
        const allowing = await share({ allowAgents: true })
        expect(linesA).toContain(AGENTS_ALLOWED_LINE)
        await fetch(`${allowing.url}/allowed-1`).then((r) => r.arrayBuffer())
        await fetch(`${allowing.url}/allowed-2`).then((r) => r.arrayBuffer())
        await allowing.close()
        running.splice(running.indexOf(allowing), 1)
        const closed = await share()
        await fetch(`${closed.url}/closed`).then((r) => r.arrayBuffer())

        const b = await startWatch({
            logKey: closed.logKey,
            replayTarget: new URL(urlB),
            inspectPort: 0,
            dataDir: dirB,
            print: printer(linesB),
            bootstrap: testnet.bootstrap,
            inspectorFiles: ui,
            agent: true,
        })
        running.push(b)
        const socket = b.agentSocket ?? ''
        expect(socket).not.toBe('')
        expect(linesB).toContainEqual(expect.stringContaining('the exchanges your teammate allowed for agents'))

        // The browser inspector shows all three
        const all = await listedExchanges(b.inspectorUrl, 3)
        expect(all.map((record) => record.exchange.request.path).sort()).toEqual([
            '/allowed-1',
            '/allowed-2',
            '/closed',
        ])
        const closedId = all.find((record) => record.exchange.request.path === '/closed')?.exchange.id ?? ''

        // The agent socket only the two allowed ones
        const listed = JSON.parse((await socketRequest(socket, '/api/exchanges?limit=50')).body) as ExchangeRecord[]
        expect(listed.map((record) => record.exchange.request.path).sort()).toEqual(['/allowed-1', '/allowed-2'])
        expect(listed.every((record) => record.exchange.agents === true)).toBe(true)
        expect((await socketRequest(socket, `/api/exchanges/${closedId}`)).status).toBe(404)
        const refused = await socketRequest(socket, `/api/replay/${closedId}?origin=remote&index=2`, { method: 'POST' })
        expect(refused.status).toBe(404)
        expect(seenB).toHaveLength(0)

        // An allowed one can be replayed through the socket, to B's own service
        const allowed = listed[0]
        const replayed = await socketRequest(
            socket,
            `/api/replay/${allowed?.exchange.id}?origin=remote&index=${allowed?.index}`,
            { method: 'POST' }
        )
        expect(replayed.status).toBe(200)
        expect(seenB).toHaveLength(1)
    })

    it('opens no agent socket for hopwire watch without --agent', async () => {
        const a = await share({ allowAgents: true })
        const b = await watch(a.logKey)
        expect(b.agentSocket).toBeNull()
        expect(linesB.some((line) => line.startsWith('Agent'))).toBe(false)
    })

    it('(1) turns Replay off without --replay-target and says so', async () => {
        const a = await share()
        const b = await watch(a.logKey, null)

        await fetch(`${a.url}/hooks`, { method: 'POST', body: 'x' }).then((r) => r.arrayBuffer())
        await expect.poll(() => exchangesOf(b.inspectorUrl)).toHaveLength(1)
        const [record] = await exchangesOf(b.inspectorUrl)

        const response = await fetch(`${b.inspectorUrl}/api/replay/${record?.exchange.id}`, { method: 'POST' })

        expect(response.status).toBe(409)
        expect(await response.json()).toMatchObject({ error: 'no_replay_target' })
        expect((await fetch(`${b.inspectorUrl}/api/status`).then((r) => r.json())) as InspectorStatus).toMatchObject({
            watching: true,
            replayTarget: null,
        })
        expect(linesB.join('\n')).toContain('Replay       off; start hopwire watch with --replay-target <url>')
        expect(seenB).toHaveLength(0)
    })

    it('refuses a request to the port of B that names another host, unless that host was allowed', async () => {
        // Security audit of 2026-11-28: a web page that points a name of its own at 127.0.0.1 would read the
        // answers of the teammate's service through this port
        const a = await share()
        const b = await connect(a.peerKey ?? '')
        const port = new URL(b.url).port
        const ask = (host: string, url = b.url): Promise<{ status: number; body: string }> =>
            new Promise((resolve, reject) => {
                const request = http.request(url, { headers: { host }, agent: false }, (response) => {
                    const chunks: Buffer[] = []
                    response.on('data', (chunk: Buffer) => chunks.push(chunk))
                    response.on('end', () =>
                        resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
                    )
                })
                request.on('error', reject)
                request.end()
            })

        const foreign = await ask(`rebound.example:${port}`)
        expect(foreign.status).toBe(403)
        expect(foreign.body).toContain('only answers requests made to its own loopback address')
        expect((await ask('rebound.example')).status).toBe(403)
        expect(seenA).toHaveLength(0)
        // Said once per host, with what to do when the request was meant
        expect(linesB.filter((line) => line.startsWith('Refused      '))).toEqual([
            `Refused      a request for the host rebound.example:${port}: this port only answers 127.0.0.1:${port} and localhost:${port}. If you sent it yourself, start hopwire connect with --allow-host rebound.example:${port}.`,
            `Refused      a request for the host rebound.example: this port only answers 127.0.0.1:${port} and localhost:${port}. If you sent it yourself, start hopwire connect with --allow-host rebound.example.`,
        ])

        expect((await ask(`127.0.0.1:${port}`)).status).toBe(200)
        expect((await ask(`localhost:${port}`)).status).toBe(200)
        expect(seenA).toHaveLength(2)

        // A virtual host of the teammate's service, named on purpose
        const allowed = await connect(a.peerKey ?? '', null, ['app.test'])
        const allowedPort = new URL(allowed.url).port
        expect((await ask('app.test', allowed.url)).status).toBe(200)
        expect((await ask(`app.test:${allowedPort}`, allowed.url)).status).toBe(200)
        expect((await ask('other.test', allowed.url)).status).toBe(403)
        expect(seenA).toHaveLength(4)
    })

    it('(2) answers a request to the port of B from the service of A and logs it on A with source p2p_peer', async () => {
        const a = await share()
        const b = await connect(a.peerKey ?? '')

        const answer = await fetch(`${b.url}/orders?id=7`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{"order":7}',
        })

        expect(answer.status).toBe(200)
        expect(await answer.json()).toMatchObject({ method: 'POST', path: '/orders?id=7', body: '{"order":7}' })
        expect(seenA).toHaveLength(1)
        expect(seenB).toHaveLength(0)

        // Several requests, also at the same time: every TCP connection is a stream of its own
        const more = await Promise.all(
            [1, 2, 3].map((n) => fetch(`${b.url}/n/${n}`).then((r) => r.json() as Promise<SeenRequest>))
        )
        expect(more.map((request) => request.path).sort()).toEqual(['/n/1', '/n/2', '/n/3'])

        // The log entry follows the answer, so the list is read once it holds all four
        const logged = await listedExchanges(a.inspectorUrl, 4)
        expect(logged).toHaveLength(4)
        expect(logged.every((record) => record.exchange.source === 'p2p_peer')).toBe(true)
        expect(logged.at(-1)?.exchange).toMatchObject({
            serviceName: 'default',
            request: { method: 'POST', path: '/orders?id=7' },
            response: { status: 200 },
        })
        expect(Buffer.from(logged.at(-1)?.exchange.request.bodyBase64 ?? '', 'base64').toString()).toBe('{"order":7}')

        expect(linesB[0]).toBe(MODE_P2P)
        expect(linesB).toContain(`Forwarding   ${b.url} -> peer ${a.peerKey?.split('.')[0]}`)
        expect(linesB).toContain(`Peer key     ${b.peerKey}`)
        // the one connecting is told that the peer records what it sends (spec decision 112)
        expect(linesB).toContain(CONNECT_RECORDING_NOTICE)
        expect(linesA.filter((line) => line.startsWith('POST    /orders?id=7  200'))).toHaveLength(1)
    })

    it('(2) passes large bodies through the private tunnel intact in both directions', async () => {
        await close(serviceA)
        // A service that answers with the digest of what it got and 5 MB of its own
        const download = randomBytes(5 * 1024 * 1024)
        serviceA = http.createServer((req, res) => {
            const hash = createHash('sha256')
            req.on('data', (chunk: Buffer) => hash.update(chunk))
            req.on('end', () => {
                res.writeHead(200, { 'x-upload-sha256': hash.digest('hex'), 'content-length': download.byteLength })
                res.end(download)
            })
        })
        urlA = await listen(serviceA)

        const a = await share()
        const b = await connect(a.peerKey ?? '')
        const upload = randomBytes(5 * 1024 * 1024)

        const answer = await fetch(`${b.url}/blob`, { method: 'PUT', body: upload })
        const received = Buffer.from(await answer.arrayBuffer())

        expect(answer.headers.get('x-upload-sha256')).toBe(createHash('sha256').update(upload).digest('hex'))
        expect(received.equals(download)).toBe(true)

        // The log keeps the capped copy, the tunnel carried everything
        await expect.poll(() => exchangesOf(a.inspectorUrl, '?limit=1')).toHaveLength(1)
        const [record] = await exchangesOf(a.inspectorUrl, '?limit=1')
        expect(record?.exchange).toMatchObject({
            source: 'p2p_peer',
            request: { bodyTruncated: true },
            response: { bodyTruncated: true },
        })
    })

    it('(2) holds a fast service back while the client behind the private tunnel does not read', async () => {
        await close(serviceA)
        // A service that sends 48 MB as fast as its connection takes them
        const total = 48 * 1024 * 1024
        const chunk = randomBytes(64 * 1024)
        const sentHash = createHash('sha256')
        let written = 0
        serviceA = http.createServer((_req, res) => {
            res.writeHead(200, { 'content-type': 'application/octet-stream' })
            const pump = (): void => {
                while (written < total) {
                    written += chunk.byteLength
                    sentHash.update(chunk)
                    if (!res.write(chunk)) {
                        res.once('drain', pump)
                        return
                    }
                }
                res.end()
            }
            pump()
        })
        urlA = await listen(serviceA)

        const a = await share()
        const b = await connect(a.peerKey ?? '')

        // A client that takes the head of the answer and then stops reading
        const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
            http.get(`${b.url}/big`, { agent: false }, resolve).on('error', reject)
        })
        response.pause()

        // The service comes to a halt long before its 48 MB are out: nothing piles up in A or B
        const stalledAt = await settled(() => written, 750)
        expect(stalledAt).toBeLessThan(total / 2)

        const receivedHash = createHash('sha256')
        let received = 0
        response.on('data', (part: Buffer) => {
            received += part.byteLength
            receivedHash.update(part)
        })
        response.resume()
        await once(response, 'end')

        expect(received).toBe(total)
        expect(receivedHash.digest('hex')).toBe(sentHash.digest('hex'))
    })

    it('(2) holds a fast client back while the service of A does not read', async () => {
        await close(serviceA)
        // A service that leaves the upload alone until it is told to read it
        let startReading = (): void => {}
        const reading = new Promise<void>((resolve) => {
            startReading = resolve
        })
        serviceA = http.createServer((req, res) => {
            const hash = createHash('sha256')
            void reading.then(() => {
                req.on('data', (part: Buffer) => hash.update(part))
                req.on('end', () => res.end(hash.digest('hex')))
            })
        })
        urlA = await listen(serviceA)

        const a = await share()
        const b = await connect(a.peerKey ?? '')

        const total = 48 * 1024 * 1024
        const chunk = randomBytes(64 * 1024)
        const sentHash = createHash('sha256')
        let written = 0
        const request = http.request(`${b.url}/upload`, { method: 'PUT', agent: false })
        const answer = new Promise<string>((resolve, reject) => {
            request.on('error', reject)
            request.on('response', (response) => {
                response.setEncoding('utf8')
                let body = ''
                response.on('data', (part: string) => (body += part))
                response.on('end', () => resolve(body))
            })
        })
        const pump = (): void => {
            while (written < total) {
                written += chunk.byteLength
                sentHash.update(chunk)
                if (!request.write(chunk)) {
                    request.once('drain', pump)
                    return
                }
            }
            request.end()
        }
        pump()

        const stalledAt = await settled(() => written, 750)
        expect(stalledAt).toBeLessThan(total / 2)

        startReading()
        expect(await answer).toBe(sentHash.digest('hex'))
        expect(written).toBe(total)
    })

    it('(1) keeps following the log after A was restarted', async () => {
        const first = await share()
        const b = await watch(first.logKey)
        const stream = await openEventStream(`${b.inspectorUrl}/api/stream`)

        try {
            await fetch(`${first.url}/before-restart`).then((r) => r.arrayBuffer())
            expect(JSON.parse((await stream.nextEvent()).data)).toMatchObject({ index: 0, origin: 'remote' })

            await first.close()
            running = running.filter((instance) => instance !== first)
            const second = await share()
            await fetch(`${second.url}/after-restart`).then((r) => r.arrayBuffer())

            // B finds A again by itself; nothing is restarted on B
            expect(JSON.parse((await stream.nextEvent()).data)).toMatchObject({
                index: 1,
                origin: 'remote',
                exchange: { request: { path: '/after-restart' } },
            })
        } finally {
            stream.close()
        }
    })

    it('(2) says on B why a request could not be passed on once A is gone', async () => {
        const a = await share()
        const b = await connect(a.peerKey ?? '')
        expect((await fetch(`${b.url}/while-up`)).status).toBe(200)

        await a.close()
        running = running.filter((instance) => instance !== a)

        await expect(fetch(`${b.url}/while-down`)).rejects.toThrow()
        expect(linesB.at(-1)).toMatch(/No peer with the key .* was found|did not accept the connection/)
        expect(seenA.map((request) => request.path)).toEqual(['/while-up'])
    })

    it('(3) refuses connect and watch from B when A only allows another key', async () => {
        const other = HyperDHT.keyPair().publicKey.toString('hex')
        const a = await share({ allow: [other] })
        const keyOfB = (await loadOrCreateIdentity(dirB)).publicKey.toString('hex')

        const connecting = connect(a.peerKey ?? '')
        await expect(connecting).rejects.toBeInstanceOf(HopwireError)
        await expect(connecting).rejects.toThrow(`has to list this machine's key ${keyOfB}`)

        const watching = watch(a.logKey)
        await expect(watching).rejects.toBeInstanceOf(HopwireError)
        await expect(watching).rejects.toThrow(/was found but no connection came about.*--allow/)
        await expect(watching).rejects.toThrow(keyOfB)

        // Nothing of B reached A's service or log, and A still serves its own entry point
        expect(seenA).toHaveLength(0)
        expect((await fetch(`${a.url}/own`)).status).toBe(200)
        expect((await listedExchanges(a.inspectorUrl, 1)).map((record) => record.exchange.source)).toEqual(['local'])
        expect(linesA.join('\n')).toContain('Only the one allowed key can read it or reach the service.')

        // The refused watch left nothing running and released B's data directory
        const again = watch(a.logKey)
        await expect(again).rejects.toThrow(/no connection came about/)
    })

    it('(3) lets B connect and watch when its key is on the allowlist', async () => {
        const keyOfB = (await loadOrCreateIdentity(dirB)).publicKey.toString('hex')
        const other = HyperDHT.keyPair().publicKey.toString('hex')
        const a = await share({ allow: [other, keyOfB.toUpperCase()] })

        const connected = await connect(a.peerKey ?? '')
        expect((await fetch(`${connected.url}/allowed`)).status).toBe(200)

        const watching = await watch(a.logKey)
        await expect.poll(() => exchangesOf(watching.inspectorUrl)).toHaveLength(1)
        expect((await exchangesOf(watching.inspectorUrl))[0]).toMatchObject({
            origin: 'remote',
            exchange: { source: 'p2p_peer', request: { path: '/allowed' } },
        })
    })

    it('prints the mode, the peer key, the log key and the share notice when sharing', async () => {
        const a = await share()

        expect(linesA[0]).toBe(MODE_P2P)
        expect(linesA[0]).toContain(
            'no account, no servers of ours, end-to-end encrypted between you and the teammates you choose'
        )
        expect(linesA).toContain(`Forwarding   ${a.url} -> ${urlA}`)
        expect(linesA).toContain(`Traffic log  ${a.logKey} (0 exchanges)`)
        expect(linesA).toContain(`Peer key     ${a.peerKey}`)
        expect(linesA).toContain(`Inspector    ${a.inspectorUrl}`)

        const notices = linesA.filter((line) => line.startsWith('Notice'))
        expect(notices).toHaveLength(1)
        expect(notices[0]).toContain('The shared log contains headers and bodies as captured, including credentials.')
        expect(linesA.join('\n')).not.toMatch(/nothing is shared/i)

        // The peer key is the identity of the data directory, stored for its owner only
        // With the secret of the connect key after the dot, stored next to it (spec decision 158)
        expect(a.peerKey).toBe(
            `${(await loadOrCreateIdentity(dirA)).publicKey.toString('hex')}.${await loadOrCreateConnectSecret(dirA)}`
        )
        expect((await stat(path.join(dirA, 'connect-secret'))).mode & 0o777).toBe(0o600)
        expect((await stat(path.join(dirA, 'identity.json'))).mode & 0o777).toBe(0o600)
        expect((await fetch(`${a.inspectorUrl}/api/status`).then((r) => r.json())) as InspectorStatus).toMatchObject({
            mode: 'private',
            peerKey: a.peerKey,
            watching: false,
        })
    })

    it('keeps the same peer key and log key over a restart', async () => {
        const first = await share()
        await first.close()
        running = []

        const second = await share()

        expect(second.peerKey).toBe(first.peerKey)
        expect(second.logKey).toBe(first.logKey)
    })

    it('says so and starts nothing when the peer key or the log key is not shared by anyone', async () => {
        const nobody = HyperDHT.keyPair().publicKey.toString('hex')

        const connecting = connect(nobody)
        await expect(connecting).rejects.toBeInstanceOf(HopwireError)
        await expect(connecting).rejects.toThrow(/No peer with the key .* was found/)
        // The sharer's network can keep its key off the DHT: the teammate is sent to doctor, and the relay is named
        await expect(connecting).rejects.toThrow(
            'ask your teammate to run hopwire doctor --network on the sharing machine. On the Team plan both sides then use --team --relay.'
        )

        const watching = watch(nobody)
        await expect(watching).rejects.toBeInstanceOf(HopwireError)
        await expect(watching).rejects.toThrow(/Nobody is sharing the log/)
        await expect(watching).rejects.toThrow(
            'ask your teammate to run hopwire doctor --network on the sharing machine. On the Team plan both sides then use --team --relay.'
        )

        expect(linesB).toEqual([])
    })

    it('refuses to watch the log of the same data directory', async () => {
        const own = await startHttpTunnel({
            port: 1,
            listenPort: 0,
            inspectPort: null,
            dataDir: dirB,
            serviceName: 'default',
            print: () => {},
        })
        await own.close()

        await expect(watch(own.logKey)).rejects.toThrow('That is the key of the traffic log on this machine')
    })

    it('tells a connecting peer that the service it asked for does not exist', async () => {
        const a = await share({ serviceName: 'api' })

        const connecting = connect(a.peerKey ?? '', 'billing')
        await expect(connecting).rejects.toBeInstanceOf(HopwireError)
        await expect(connecting).rejects.toThrow('The peer has no service named "billing"')

        // The right name and no name (the only service) both work
        const named = await connect(a.peerKey ?? '', 'api')
        expect((await fetch(`${named.url}/named`)).status).toBe(200)
        expect(linesB).toContain(`Forwarding   ${named.url} -> peer ${a.peerKey?.split('.')[0]} (service api)`)
    })
})

describe('hopwire http without --share', () => {
    it('prints that it is local only and has no peer key', async () => {
        const dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-local-test-'))
        const lines: string[] = []
        const tunnel = await startHttpTunnel({
            port: 3000,
            listenPort: 0,
            inspectPort: null,
            dataDir: dir,
            serviceName: 'default',
            print: (line) => lines.push(line),
        })

        try {
            expect(lines[0]).toBe(MODE_LOCAL)
            expect(tunnel.peerKey).toBeNull()
            expect(lines.join('\n')).not.toContain('Peer key')
            expect(lines.join('\n')).not.toContain('Notice')
        } finally {
            await tunnel.close()
            await rm(dir, { recursive: true, force: true })
        }
    })
})
