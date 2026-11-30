import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import createTestnet from 'hyperdht/testnet'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writeAccount } from '../src/account.js'
import { run } from '../src/cli.js'
import { FakeControlPlane, apiToken } from './control-plane.js'
import { close, createRecordingServer, listedExchanges, listen } from './helpers.js'

/**
 * Every HyperDHT node, every Hyperswarm and every WebSocket to the edge the code under test creates, counted by
 * wrapping the real classes.
 */
const created = vi.hoisted(() => ({ dht: 0, swarm: 0, edge: 0 }))
/** Every client of the control plane the code under test creates. */
const controlPlaneClients = vi.hoisted(() => ({ count: 0 }))

vi.mock('../src/control-plane-client.js', async (importOriginal) => {
    const original = await importOriginal<typeof import('../src/control-plane-client.js')>()
    return {
        ...original,
        createControlPlaneClient: (...parameters: Parameters<typeof original.createControlPlaneClient>) => {
            controlPlaneClients.count++
            return original.createControlPlaneClient(...parameters)
        },
    }
})

vi.mock('ws', async (importOriginal) => {
    const original = await importOriginal<typeof import('ws')>()
    return {
        ...original,
        WebSocket: class CountedWebSocket extends original.WebSocket {
            constructor(...parameters: ConstructorParameters<typeof original.WebSocket>) {
                super(...parameters)
                created.edge++
            }
        },
    }
})

vi.mock('hyperdht', async (importOriginal) => {
    const { default: HyperDHT } = await importOriginal<typeof import('hyperdht')>()
    return {
        default: class CountedDHT extends HyperDHT {
            constructor(options?: ConstructorParameters<typeof HyperDHT>[0]) {
                super(options)
                created.dht++
            }
        },
    }
})

vi.mock('hyperswarm', async (importOriginal) => {
    const { default: Hyperswarm } = await importOriginal<typeof import('hyperswarm')>()
    return {
        default: class CountedSwarm extends Hyperswarm {
            constructor(options?: ConstructorParameters<typeof Hyperswarm>[0]) {
                super(options)
                created.swarm++
            }
        },
    }
})

/**
 * The rule of private mode: without --share, --public, connect or watch the
 * CLI opens no network connection beyond loopback.
 */
describe('no network without --share, --public, connect or watch', { timeout: 60_000 }, () => {
    let dir: string
    let lines: string[]
    const io = (env: NodeJS.ProcessEnv = {}) => ({
        print: (line: string) => lines.push(line),
        env: { HOPWIRE_HOME: dir, ...env },
    })

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-no-network-test-'))
        lines = []
        created.dht = 0
        created.swarm = 0
        created.edge = 0
        controlPlaneClients.count = 0
    })

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true })
    })

    it('creates no DHT node and no swarm for hopwire http, its inspector and a replay', async () => {
        const { server, seen } = createRecordingServer()
        const port = new URL(await listen(server)).port
        // A bootstrap list, an edge URL and a token in the environment change nothing: they are only read for
        // --share, connect and watch, and for --public
        const tunnel = await run(
            ['http', port, '--listen', '0', '--inspect', '0'],
            io({
                HOPWIRE_DHT_BOOTSTRAP: 'x',
                HOPWIRE_EDGE_URL: 'ws://127.0.0.1:1',
                HOPWIRE_DEV_TOKEN: 'dev-token-EXAMPLE',
            })
        )

        try {
            if (tunnel?.kind !== 'http') {
                throw new Error('Expected a running hopwire http')
            }
            await fetch(`${tunnel.url}/hooks`, { method: 'POST', body: 'x' }).then((r) => r.arrayBuffer())
            const [record] = await listedExchanges(tunnel.inspectorUrl, 1)
            const replayed = await fetch(`${tunnel.inspectorUrl}/api/replay/${record?.exchange.id}`, { method: 'POST' })

            expect(replayed.status).toBe(200)
            expect(seen).toHaveLength(2)
            expect(created).toEqual({ dht: 0, swarm: 0, edge: 0 })
            // No identity either: nothing announces this machine (holder.json names the running tunnel)
            expect((await readdir(dir)).sort()).toEqual(['holder.json', 'run', 'store'])
        } finally {
            await tunnel?.close()
            await close(server)
        }
        expect(created).toEqual({ dht: 0, swarm: 0, edge: 0 })
    })

    it('creates none for hopwire up while no service is public and nothing is shared', async () => {
        const { server, seen } = createRecordingServer()
        const local = await listen(server)
        // An edge and a control plane in the file, and a token and a bootstrap list in the environment, change
        // nothing: they are only used for a public service and for p2p.share
        await writeFile(
            path.join(dir, 'hopwire.yaml'),
            `
version: 1
inspector: { port: 0 }
edge: { url: 'ws://127.0.0.1:1' }
controlPlane: { url: 'http://127.0.0.1:1' }
p2p: { share: false, allow: ['${'a'.repeat(64)}'] }
services:
    web: { local: '${local}' }
    api: { local: '${local}', subdomain: my-api, auth: { basic: 'demo:secret' } }
`
        )
        const tunnel = await run(['up'], {
            ...io({
                HOPWIRE_HOME: path.join(dir, 'data'),
                HOPWIRE_DHT_BOOTSTRAP: 'x',
                HOPWIRE_DEV_TOKEN: 'dev-token-EXAMPLE',
            }),
            cwd: dir,
        })

        try {
            if (tunnel?.kind !== 'up') {
                throw new Error('Expected a running hopwire up')
            }
            for (const service of tunnel.services) {
                await fetch(`${service.url}/hooks`, { method: 'POST', body: 'x' }).then((r) => r.arrayBuffer())
            }

            expect(seen).toHaveLength(2)
            expect(created).toEqual({ dht: 0, swarm: 0, edge: 0 })
            // No identity either: nothing announces this machine (holder.json names the running tunnel)
            expect((await readdir(path.join(dir, 'data'))).sort()).toEqual(['holder.json', 'run', 'store'])
        } finally {
            await tunnel?.close()
            await close(server)
        }
        expect(created).toEqual({ dht: 0, swarm: 0, edge: 0 })
    })

    it('creates none for hopwire http --agent and hopwire mcp, which talk over the agent socket only', async () => {
        const { server } = createRecordingServer()
        const port = new URL(await listen(server)).port
        const tunnel = await run(['http', port, '--listen', '0', '--no-inspect', '--agent'], io())
        const input = new PassThrough()
        const answers: string[] = []
        const mcp = await run(['mcp'], {
            print: (line: string) => answers.push(line),
            env: { HOPWIRE_HOME: dir, HOPWIRE_DHT_BOOTSTRAP: 'x', HOPWIRE_EDGE_URL: 'ws://127.0.0.1:1' },
            input: () => input,
        })
        try {
            input.write(
                `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'hopwire_status', arguments: {} } })}\n`
            )
            await vi.waitFor(() => expect(answers).toHaveLength(1))
            expect(answers[0]).toContain('\\"running\\": true')
            expect(created).toEqual({ dht: 0, swarm: 0, edge: 0 })
            expect(controlPlaneClients.count).toBe(0)
        } finally {
            await mcp?.close()
            await tunnel?.close()
            await close(server)
        }
    })

    it('creates none for hopwire id, the help and the version', async () => {
        await run(['id'], io())
        await run(['--help'], io())
        await run(['--version'], io())

        expect(lines[0]).toMatch(/^[0-9a-f]{64}$/)
        expect(created).toEqual({ dht: 0, swarm: 0, edge: 0 })
    })

    it('creates none for hopwire doctor, which only looks at this machine', async () => {
        expect(await run(['doctor'], io({ HOPWIRE_DHT_BOOTSTRAP: 'x' }))).toBeNull()

        expect(created).toEqual({ dht: 0, swarm: 0, edge: 0 })
        expect(controlPlaneClients.count).toBe(0)
    })

    it('creates none when the command line is refused', async () => {
        await expect(run(['http', '3000', '--allow', 'a'.repeat(64)], io())).rejects.toThrow()
        await expect(run(['watch', 'nope'], io())).rejects.toThrow()
        await expect(run(['connect', 'a'.repeat(64)], io())).rejects.toThrow()

        expect(created).toEqual({ dht: 0, swarm: 0, edge: 0 })
    })

    it('does count the node and the swarm that --share creates', async () => {
        const testnet = await createTestnet(3)
        const before = { ...created }
        const bootstrap = testnet.bootstrap.map(({ host, port }) => `${host}:${port}`).join(',')

        try {
            const tunnel = await run(
                ['http', '3000', '--listen', '0', '--no-inspect', '--share'],
                io({ HOPWIRE_DHT_BOOTSTRAP: bootstrap })
            )
            await tunnel?.close()

            // One node shared by the connect server and the swarm, and still nothing to the edge
            expect(created).toEqual({ dht: before.dht + 1, swarm: before.swarm + 1, edge: 0 })
        } finally {
            await testnet.destroy()
        }
    })

    it('does count the one socket that --public opens to the edge, and --share alone opens none', async () => {
        // Nothing listens on port 1: the attempt is counted, then the start fails
        const starting = run(
            ['http', '3000', '--listen', '0', '--no-inspect', '--public'],
            io({ HOPWIRE_EDGE_URL: 'ws://127.0.0.1:1', HOPWIRE_DEV_TOKEN: 'dev-token-EXAMPLE' })
        )

        await expect(starting).rejects.toThrow(/cannot be reached/)
        expect(created).toEqual({ dht: 0, swarm: 0, edge: 1 })
        // The dev token of a local edge needs no control plane
        expect(controlPlaneClients.count).toBe(0)
    })

    describe('with a login on this machine', () => {
        let controlPlane: FakeControlPlane
        const token = apiToken('nonetwork')

        beforeEach(async () => {
            controlPlane = new FakeControlPlane()
            controlPlane.account(token, 'ada@example.com', ['my-api'])
            await controlPlane.start()
            await writeAccount(dir, { apiToken: token, controlPlaneUrl: new URL(controlPlane.url) })
        })

        afterEach(async () => {
            await controlPlane.stop()
        })

        it('never contacts the control plane in private mode', async () => {
            const { server } = createRecordingServer()
            const local = await listen(server)
            const testnet = await createTestnet(3)
            const bootstrap = testnet.bootstrap.map(({ host, port }) => `${host}:${port}`).join(',')
            await writeFile(
                path.join(dir, 'hopwire.yaml'),
                `
version: 1
inspector: { port: 0 }
edge: { url: 'ws://127.0.0.1:1' }
controlPlane: { url: '${controlPlane.url}' }
p2p: { share: true }
services:
    web: { local: '${local}' }
    api: { local: '${local}', subdomain: my-api }
`
            )

            try {
                // Local only, shared over P2P, and every service of a file that names the control plane
                const plain = await run(['http', new URL(local).port, '--listen', '0', '--inspect', '0'], io())
                await plain?.close()
                const shared = await run(
                    ['http', new URL(local).port, '--listen', '0', '--no-inspect', '--share'],
                    io({ HOPWIRE_DHT_BOOTSTRAP: bootstrap })
                )
                await shared?.close()
                const up = await run(['up'], { ...io({ HOPWIRE_DHT_BOOTSTRAP: bootstrap }), cwd: dir })
                await up?.close()
                await run(['id'], io())
                await run(['--help'], io())

                expect(controlPlaneClients.count).toBe(0)
                expect(controlPlane.requests).toEqual([])
                expect(created.edge).toBe(0)
            } finally {
                await testnet.destroy()
                await close(server)
            }
        })

        it('does count the one client --team creates, which asks for the keys of the team before anything is shared', async () => {
            // The account of this test is on Pro: the control plane refuses, and no DHT node was created for it
            const starting = run(
                ['http', '3000', '--listen', '0', '--no-inspect', '--share', '--team'],
                io({ HOPWIRE_DHT_BOOTSTRAP: '127.0.0.1:1' })
            )

            await expect(starting).rejects.toThrow('(team_plan_required)')
            expect(controlPlaneClients.count).toBe(1)
            expect(controlPlane.requests.map(({ method, path: asked }) => `${method} ${asked}`)).toEqual([
                'POST /api/v1/team-keys',
            ])
            expect(created).toEqual({ dht: 0, swarm: 0, edge: 0 })
        })

        it('does count the one client --public creates, which asks for a connect token before the edge is tried', async () => {
            const starting = run(
                ['http', '3000', '--listen', '0', '--no-inspect', '--public', '--subdomain', 'my-api'],
                io({ HOPWIRE_EDGE_URL: 'ws://127.0.0.1:1' })
            )

            await expect(starting).rejects.toThrow(/The edge at ws:\/\/127\.0\.0\.1:1 cannot be reached/)
            expect(controlPlaneClients.count).toBe(1)
            // The account of this test is not bound to an edge yet: it asks its control plane which edge is its
            // own before the first token (security audit of 2026-11-28), then takes the named one as that names none
            expect(controlPlane.requests.map(({ method, path: asked }) => `${method} ${asked}`)).toEqual([
                'GET /api/v1/me',
                'POST /api/v1/connect-tokens',
            ])
            expect(created).toEqual({ dht: 0, swarm: 0, edge: 1 })
        })

        it('leaves the account alone when the dev token of a local edge is set', async () => {
            const starting = run(
                ['http', '3000', '--listen', '0', '--no-inspect', '--public'],
                io({ HOPWIRE_EDGE_URL: 'ws://127.0.0.1:1', HOPWIRE_DEV_TOKEN: 'dev-token-EXAMPLE' })
            )

            await expect(starting).rejects.toThrow(/cannot be reached/)
            expect(controlPlaneClients.count).toBe(0)
            expect(controlPlane.requests).toEqual([])
        })
    })
})
