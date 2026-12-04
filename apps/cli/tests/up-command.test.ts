import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import createTestnet, { type Testnet } from 'hyperdht/testnet'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CapturedExchange, ExchangeRecord, InspectorStatus } from '@hopwire/protocol'
import { UsageError, run } from '../src/cli.js'
import { startConnect } from '../src/commands/connect.js'
import { startUp, type RunningUp, type UpCommandOptions } from '../src/commands/up.js'
import { ConfigError, parseConfig } from '../src/config.js'
import { HopwireError } from '../src/errors.js'
import { MODE_LOCAL, MODE_P2P } from '../src/output.js'
import { close, listedExchanges, listen, openEventStream } from './helpers.js'

/** A local service that says which one it is and what it was asked. */
function namedService(name: string): http.Server {
    return http.createServer((req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify({ service: name, path: req.url, body: Buffer.concat(chunks).toString('utf8') }))
        })
    })
}

/** Whether something accepts connections on a loopback port. */
function listening(url: string): Promise<boolean> {
    return new Promise((resolve) => {
        const socket = net.connect(Number(new URL(url).port), '127.0.0.1')
        socket.once('connect', () => {
            socket.destroy()
            resolve(true)
        })
        socket.once('error', () => resolve(false))
    })
}

describe('hopwire up', { timeout: 60_000 }, () => {
    let dir: string
    let ui: string
    let web: http.Server
    let api: http.Server
    let webUrl: string
    let apiUrl: string
    let lines: string[]
    let running: Array<{ close(): Promise<void> }>

    /** A hopwire.yaml for the two local services; `extra` is appended at the top level. */
    function yaml(extra = '', apiSettings = ''): string {
        return `
version: 1
inspector:
    port: 0
${extra}
services:
    web:
        local: ${webUrl}
    api:
        local: ${apiUrl}
${apiSettings}
`
    }

    async function up(text: string, options: Partial<UpCommandOptions> = {}): Promise<RunningUp> {
        const tunnel = await startUp({
            config: parseConfig(text),
            configFile: path.join(dir, 'hopwire.yaml'),
            dataDir: path.join(dir, 'data'),
            print: (line) => lines.push(line),
            inspectorFiles: ui,
            entryPort: 0,
            ...options,
        })
        running.push(tunnel)
        return tunnel
    }

    const io = (env: NodeJS.ProcessEnv = {}) => ({
        print: (line: string) => lines.push(line),
        env: { HOPWIRE_HOME: path.join(dir, 'data'), ...env },
        cwd: dir,
    })

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-up-test-'))
        ui = path.join(dir, 'ui')
        await mkdir(ui)
        await writeFile(path.join(ui, 'index.html'), '<!doctype html><title>Hopwire Inspector</title>')
        web = namedService('web')
        api = namedService('api')
        webUrl = await listen(web)
        apiUrl = await listen(api)
        lines = []
        running = []
    })

    afterEach(async () => {
        for (const one of running.reverse()) {
            await one.close()
        }
        await close(web)
        await close(api)
        await rm(dir, { recursive: true, force: true })
    })

    it('serves every service of the file on its own entry point, into one log and one inspector', async () => {
        const tunnel = await up(yaml())
        const [first, second] = tunnel.services
        const stream = await openEventStream(`${tunnel.inspectorUrl}/api/stream`)

        try {
            expect(tunnel.services.map((service) => service.name)).toEqual(['web', 'api'])
            expect(first?.url).not.toBe(second?.url)

            const fromWeb = await fetch(`${first?.url}/pages?n=1`).then((response) => response.json())
            const fromApi = await fetch(`${second?.url}/v1/items`, { method: 'POST', body: '{"n":2}' }).then(
                (response) => response.json()
            )
            expect(fromWeb).toEqual({ service: 'web', path: '/pages?n=1', body: '' })
            expect(fromApi).toEqual({ service: 'api', path: '/v1/items', body: '{"n":2}' })

            // Both exchanges arrive on the one event stream, each under the name of its service
            const live = [
                JSON.parse((await stream.nextEvent()).data) as ExchangeRecord,
                JSON.parse((await stream.nextEvent()).data) as ExchangeRecord,
            ]
            expect(live.map((record) => [record.index, record.exchange.serviceName, record.exchange.source])).toEqual([
                [0, 'web', 'local'],
                [1, 'api', 'local'],
            ])

            const status = (await fetch(`${tunnel.inspectorUrl}/api/status`).then((r) => r.json())) as InspectorStatus
            expect(status).toEqual({
                mode: 'private',
                services: [
                    { name: 'web', target: webUrl, entryUrl: first?.url },
                    { name: 'api', target: apiUrl, entryUrl: second?.url },
                ],
                // Several services: every exchange is replayed to the target of its own service
                replayTarget: null,
                logKey: tunnel.logKey,
                peerKey: null,
                publicUrls: [],
                watching: false,
            })
        } finally {
            stream.close()
        }
    })

    it('replays an exchange to the local target of its own service', async () => {
        const tunnel = await up(yaml())
        const [, second] = tunnel.services
        await fetch(`${second?.url}/v1/items`, { method: 'POST', body: 'first' }).then((r) => r.arrayBuffer())
        const [record] = await listedExchanges(tunnel.inspectorUrl, 1)

        const replayed = await fetch(`${tunnel.inspectorUrl}/api/replay/${record?.exchange.id}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ bodyBase64: Buffer.from('again').toString('base64') }),
        })

        expect(replayed.status).toBe(200)
        const exchange = (await replayed.json()) as CapturedExchange
        expect(exchange).toMatchObject({ serviceName: 'api', source: 'replay', replayOf: record?.exchange.id })
        // Answered by the api service, not by the first service of the file
        expect(JSON.parse(Buffer.from(exchange.response.bodyBase64, 'base64').toString())).toEqual({
            service: 'api',
            path: '/v1/items',
            body: 'again',
        })
    })

    it('prints the file, then mode and entry point of every service, the log and the inspector', async () => {
        const tunnel = await up(yaml())
        const [first, second] = tunnel.services

        // The lines of facts, up to the empty line before the next steps
        expect(lines.slice(0, lines.indexOf(''))).toEqual([
            `Config       ${path.join(dir, 'hopwire.yaml')} (2 services)`,
            'Service      web',
            MODE_LOCAL,
            `Forwarding   ${first?.url} -> ${webUrl}`,
            'Service      api',
            MODE_LOCAL,
            `Forwarding   ${second?.url} -> ${apiUrl}`,
            `Traffic log  ${tunnel.logKey} (0 exchanges)`,
            `Inspector    ${tunnel.inspectorUrl}`,
            `Agent        ${path.join(dir, 'data', 'run', 'agent.sock')} (a coding agent on this machine can read this traffic and replay it to the local service of each exchange; --no-agent or agent: false in hopwire.yaml turns it off)`,
        ])
        expect(lines.slice(lines.indexOf(''))).toEqual([
            '',
            'Next steps',
            '  Send requests to the entry points on the Forwarding lines instead of to the services themselves.',
            '  Only this machine can reach them. p2p.share: true in hopwire.yaml lets a teammate in, public: true on a service gives a public HTTPS URL.',
            '  Open the Inspector address above in your browser to read, edit and replay every request. Keep it to yourself.',
            '  Guide: https://hopwire.to/docs/getting-started',
            '',
            'Requests appear below as they arrive: method, path, status, duration. Press Ctrl+C to stop.',
        ])
        // Nothing is shared: no identity, only the store and the record of the running tunnel
        expect((await readdir(path.join(dir, 'data'))).sort()).toEqual(['holder.json', 'run', 'store'])
    })

    it('prints one line per exchange with the name of its service', async () => {
        const tunnel = await up(yaml())
        lines = []

        await fetch(`${tunnel.services[0]?.url}/a`).then((r) => r.arrayBuffer())
        await fetch(`${tunnel.services[1]?.url}/b`, { method: 'POST', body: 'x' }).then((r) => r.arrayBuffer())
        await expect.poll(() => lines.length).toBe(2)

        expect(lines[0]).toMatch(/^web {2}GET {5}\/a {2}200 {2}\d+ms$/)
        expect(lines[1]).toMatch(/^api {2}POST {4}\/b {2}200 {2}\d+ms$/)
    })

    it('needs no service name in the lines and has a replay target when the file has one service', async () => {
        const tunnel = await up(`
version: 1
inspector: { port: 0 }
services:
    only: { local: '${webUrl}' }
`)
        expect(lines[0]).toContain('(1 service)')
        lines = []

        await fetch(`${tunnel.services[0]?.url}/a`).then((r) => r.arrayBuffer())
        await expect.poll(() => lines.length).toBe(1)
        const status = (await fetch(`${tunnel.inspectorUrl}/api/status`).then((r) => r.json())) as InspectorStatus

        expect(lines[0]).toMatch(/^GET {5}\/a {2}200 {2}\d+ms$/)
        expect(status.replayTarget).toBe(webUrl)
    })

    /**
     * A loopback port that is free and whose successor is free as well. Taken from below the range the system
     * hands out by itself, so the test files that run next to this one cannot take either in the meantime.
     */
    async function twoFreePorts(): Promise<number> {
        const free = (port: number): Promise<boolean> =>
            new Promise((resolve) => {
                const probe = net.createServer()
                probe.once('error', () => resolve(false))
                probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)))
            })
        for (let attempt = 0; attempt < 50; attempt++) {
            const port = 20_000 + Math.floor(Math.random() * 10_000)
            if ((await free(port)) && (await free(port + 1))) {
                return port
            }
        }
        throw new Error('Found no two free neighbouring ports')
    }

    it('counts the entry ports up from the first, in the order of the file', async () => {
        const base = await twoFreePorts()

        const tunnel = await up(yaml(), { entryPort: base })

        expect(tunnel.services.map((service) => service.url)).toEqual([
            `http://127.0.0.1:${base}`,
            `http://127.0.0.1:${base + 1}`,
        ])
    })

    it('leaves the port of the inspector out when it counts the entry ports up', async () => {
        const base = await twoFreePorts()

        // The second service would get the port the file gives the inspector, which is bound last
        const tunnel = await up(yaml().replace('port: 0', `port: ${base + 1}`), { entryPort: base })

        expect(new URL(tunnel.inspectorUrl ?? '').origin).toBe(`http://127.0.0.1:${base + 1}`)
        expect(tunnel.services[0]?.url).toBe(`http://127.0.0.1:${base}`)
        expect(tunnel.services[1]?.url).not.toBe(`http://127.0.0.1:${base + 1}`)
        expect(await fetch(`${tunnel.services[1]?.url}/x`).then((r) => r.json())).toMatchObject({ service: 'api' })
        expect(await fetch(`${tunnel.inspectorUrl}/api/status`).then((r) => r.status)).toBe(200)
    })

    it('takes a free port for an entry point whose port is in use, and says where it listens', async () => {
        const holder = http.createServer()
        const base = Number(new URL(await listen(holder)).port)

        try {
            const tunnel = await up(yaml(), { entryPort: base })
            const [first] = tunnel.services

            expect(first?.url).not.toBe(`http://127.0.0.1:${base}`)
            expect(lines).toContain(`Forwarding   ${first?.url} -> ${webUrl}`)
            expect(await fetch(`${first?.url}/x`).then((r) => r.json())).toMatchObject({ service: 'web' })
        } finally {
            await close(holder)
        }
    })

    it('leaves nothing listening after close, with an inspector stream still open', async () => {
        const tunnel = await up(yaml())
        const urls = [...tunnel.services.map((service) => service.url), tunnel.inspectorUrl]
        const stream = await openEventStream(`${tunnel.inspectorUrl}/api/stream`)
        expect(await Promise.all(urls.map(listening))).toEqual([true, true, true])

        const started = Date.now()
        await tunnel.close()

        expect(Date.now() - started).toBeLessThan(2000)
        expect(await Promise.all(urls.map(listening))).toEqual([false, false, false])
        stream.close()

        // The data directory is free again: a second start from the same directory works
        const again = await up(yaml())
        expect(again.logKey).toBe(tunnel.logKey)
    })

    it('says which key of the file changes the inspector port when it is in use, and leaves nothing running', async () => {
        const holder = http.createServer()
        const port = new URL(await listen(holder)).port

        try {
            const starting = up(yaml().replace('port: 0', `port: ${port}`))

            await expect(starting).rejects.toThrow(
                `Port ${port} for the inspector is already in use; choose another one with inspector.port in hopwire.yaml.`
            )
            // The entry points and the store of the failed start are closed: the next start gets the directory
            await expect(up(yaml())).resolves.toMatchObject({ kind: 'up' })
        } finally {
            await close(holder)
        }
    })

    describe('with p2p.share', () => {
        let testnet: Testnet

        beforeEach(async () => {
            testnet = await createTestnet(3)
        })

        afterEach(async () => {
            for (const one of running.splice(0).reverse()) {
                await one.close()
            }
            await testnet.destroy()
        })

        it('lets a teammate reach each service by its name, and logs the request as p2p_peer', async () => {
            const tunnel = await up(yaml('p2p:\n    share: true'), { bootstrap: testnet.bootstrap })
            expect(tunnel.peerKey).toMatch(/^[0-9a-f]{64}\.[0-9a-f]{32}$/)

            const connect = async (service: string | null) => {
                const connected = await startConnect({
                    peerKey: tunnel.peerKey ?? '',
                    port: 0,
                    service,
                    dataDir: path.join(dir, 'teammate'),
                    print: () => {},
                    bootstrap: testnet.bootstrap,
                })
                running.push(connected)
                return connected
            }

            const toApi = await connect('api')
            const toWeb = await connect('web')
            expect(await fetch(`${toApi.url}/v1`).then((r) => r.json())).toMatchObject({ service: 'api', path: '/v1' })
            expect(await fetch(`${toWeb.url}/home`).then((r) => r.json())).toMatchObject({ service: 'web' })

            // Two services: a teammate has to say which one
            await expect(connect(null)).rejects.toThrow('The peer runs several services; choose one with --service')
            await expect(connect('nope')).rejects.toThrow(/has no service named "nope".*hopwire\.yaml/)

            const records = await listedExchanges(tunnel.inspectorUrl, 2)
            expect(records.map((record) => [record.exchange.serviceName, record.exchange.source]).sort()).toEqual([
                ['api', 'p2p_peer'],
                ['web', 'p2p_peer'],
            ])
        })

        it('prints the private mode with its claim for every service, the peer key and the notice', async () => {
            const tunnel = await up(yaml('p2p:\n    share: true'), { bootstrap: testnet.bootstrap })

            expect(lines.filter((line) => line === MODE_P2P)).toHaveLength(2)
            expect(MODE_P2P).toContain(
                'no account, no servers of ours, end-to-end encrypted between you and the teammates you choose'
            )
            expect(lines).toContain(`Peer key     ${tunnel.peerKey}`)
            const notice = lines.find((line) => line.startsWith('Notice'))
            expect(notice).toContain('headers and bodies as captured, including credentials')
            expect(notice).toContain('restrict both with p2p.allow in hopwire.yaml')
        })

        it('refuses a teammate whose key is not in p2p.allow', async () => {
            const allowed = 'c'.repeat(64)
            const tunnel = await up(yaml(`p2p:\n    share: true\n    allow: ['${allowed}']`), {
                bootstrap: testnet.bootstrap,
            })

            const refused = startConnect({
                peerKey: tunnel.peerKey ?? '',
                port: 0,
                service: 'api',
                dataDir: path.join(dir, 'teammate'),
                print: () => {},
                bootstrap: testnet.bootstrap,
            })

            await expect(refused).rejects.toBeInstanceOf(HopwireError)
            expect(lines.find((line) => line.startsWith('Notice'))).toContain('Only the one allowed key')
        })
    })

    describe('from the command line', () => {
        it('reads hopwire.yaml from the working directory', async () => {
            await writeFile(path.join(dir, 'hopwire.yaml'), yaml())

            const tunnel = await run(['up'], io())
            if (tunnel?.kind !== 'up') {
                throw new Error('Expected a running hopwire up')
            }
            running.push(tunnel)

            expect(lines[0]).toBe(`Config       ${path.join(dir, 'hopwire.yaml')} (2 services)`)
            expect(await fetch(`${tunnel.services[1]?.url}/x`).then((r) => r.json())).toMatchObject({ service: 'api' })
        })

        it('turns the agent socket off with agent: false in the file, and --agent overrides the file', async () => {
            await writeFile(path.join(dir, 'hopwire.yaml'), yaml('agent: false'))
            const off = await run(['up'], io())
            if (off?.kind !== 'up') {
                throw new Error('Expected a running hopwire up')
            }
            running.push(off)
            expect(off.agentSocket).toBeNull()
            expect(lines.some((line) => line.startsWith('Agent'))).toBe(false)
            await off.close()

            const on = await run(['up', '--agent', '--force'], io())
            if (on?.kind !== 'up') {
                throw new Error('Expected a running hopwire up')
            }
            running.push(on)
            expect(on.agentSocket).toBe(path.join(dir, 'data', 'run', 'agent.sock'))
        })

        it('reads the file named with --config, relative to the working directory', async () => {
            await mkdir(path.join(dir, 'config'))
            await writeFile(path.join(dir, 'config', 'staging.yaml'), yaml())

            const tunnel = await run(['up', '--config', 'config/staging.yaml'], io())
            if (tunnel?.kind !== 'up') {
                throw new Error('Expected a running hopwire up')
            }
            running.push(tunnel)

            expect(lines[0]).toContain(path.join(dir, 'config', 'staging.yaml'))
        })

        it('aborts on an invalid file with the path of the offending field, before anything is started', async () => {
            await writeFile(path.join(dir, 'hopwire.yaml'), yaml().replace(apiUrl, 'http://192.168.0.10:8080'))

            const error = await run(['up'], io()).catch((caught: unknown) => caught)

            expect(error).toBeInstanceOf(ConfigError)
            // Exit code 1, not a usage error: the command line was fine
            expect(error).not.toBeInstanceOf(UsageError)
            expect((error as ConfigError).path).toBe('services.api.local')
            expect((error as ConfigError).message).toBe(
                'hopwire.yaml: services.api.local must be an http URL on this machine without a path, for example http://127.0.0.1:3000; Hopwire only forwards to loopback addresses.'
            )
            expect(lines).toEqual([])
            // Not even the data directory was created
            expect(await readdir(dir)).not.toContain('data')
        })

        it('names a file outside the working directory by its whole path', async () => {
            const outside = await mkdtemp(path.join(os.tmpdir(), 'hopwire-up-outside-'))
            const file = path.join(outside, 'other.yaml')
            await writeFile(file, 'version: 3\n')

            try {
                await expect(run(['up', '--config', file], io())).rejects.toThrow(`${file}: version must be 1`)
            } finally {
                await rm(outside, { recursive: true, force: true })
            }
        })

        it('says how to go on without a config file', async () => {
            await expect(run(['up'], io())).rejects.toThrow('There is no hopwire.yaml in this directory')
            await expect(run(['up', '--config', 'missing.yaml'], io())).rejects.toThrow(
                'The config file missing.yaml does not exist; check the path given to --config.'
            )
        })

        it('needs a token for a public service and does not read it otherwise', async () => {
            const file = path.join(dir, 'hopwire.yaml')
            await writeFile(file, yaml("edge:\n    url: 'ws://127.0.0.1:1'", '        public: true'))

            await expect(run(['up'], io())).rejects.toThrow(
                'A service in hopwire.yaml is public and needs a token: set controlPlane.url in the file to use your account (hopwire login), or set HOPWIRE_DEV_TOKEN to the dev token of a local edge'
            )
            // With a token the start gets as far as the edge, which is not there; the token is not in the sentence
            const failed = await run(['up'], io({ HOPWIRE_DEV_TOKEN: 'dev-token-EXAMPLE' })).catch((e: unknown) => e)
            expect((failed as Error).message).toMatch(/The edge at ws:\/\/127\.0\.0\.1:1 cannot be reached/)
            expect((failed as Error).message).not.toContain('dev-token-EXAMPLE')
            expect(lines).toEqual([])

            // No public service: an edge URL in the file and a missing token change nothing
            await writeFile(file, yaml("edge:\n    url: 'ws://127.0.0.1:1'"))
            const tunnel = await run(['up'], io())
            running.push(tunnel as RunningUp)
            expect(tunnel?.kind).toBe('up')
        })

        it('needs a login for a file with controlPlane.url, whatever dev token the environment holds', async () => {
            const file = path.join(dir, 'hopwire.yaml')
            await writeFile(
                file,
                yaml(
                    "edge:\n    url: 'ws://127.0.0.1:1'\ncontrolPlane:\n    url: 'http://127.0.0.1:8089'",
                    '        public: true'
                )
            )

            const error = await run(['up'], io({ HOPWIRE_DEV_TOKEN: 'dev-token-EXAMPLE' })).catch((e: unknown) => e)

            expect(error).toBeInstanceOf(ConfigError)
            expect((error as ConfigError).path).toBe('controlPlane.url')
            expect((error as ConfigError).message).toContain(
                'this machine is not logged in; run hopwire login --api http://127.0.0.1:8089 first.'
            )
            expect(lines).toEqual([])
        })

        it.each([
            ['a positional argument', ['up', 'hopwire.yaml']],
            ['an option of hopwire http', ['up', '--listen', '4041']],
            ['--public', ['up', '--public']],
            ['an empty --config', ['up', '--config', '']],
        ])('rejects %s as a usage error', async (_, argv) => {
            await expect(run(argv, io())).rejects.toBeInstanceOf(UsageError)
        })

        it('is part of the help', async () => {
            await run(['help', '--all'], io())

            expect(lines.join('\n')).toContain('hopwire up')
            expect(lines.join('\n')).toContain('--config <path>')
        })
    })
})
