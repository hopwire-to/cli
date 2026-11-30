import dgram from 'node:dgram'
import { once } from 'node:events'
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import net, { type AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { writeAccount } from '../src/account.js'
import { run } from '../src/cli.js'
import { ExchangeLog } from '../src/log.js'
import { superviseProcess, type ShutdownSignal } from '../src/supervisor.js'

/** Every HyperDHT node and every Hyperswarm the code under test creates, kept by wrapping the real classes. */
const created = vi.hoisted(() => ({
    dht: [] as Array<{ destroyed: boolean }>,
    swarm: [] as Array<{ destroyed: boolean }>,
}))

vi.mock('hyperdht', async (importOriginal) => {
    const { default: HyperDHT } = await importOriginal<typeof import('hyperdht')>()
    return {
        default: class KeptDHT extends HyperDHT {
            constructor(options?: ConstructorParameters<typeof HyperDHT>[0]) {
                super(options)
                created.dht.push(this)
            }
        },
    }
})

vi.mock('hyperswarm', async (importOriginal) => {
    const { default: Hyperswarm } = await importOriginal<typeof import('hyperswarm')>()
    return {
        default: class KeptSwarm extends Hyperswarm {
            constructor(options?: ConstructorParameters<typeof Hyperswarm>[0]) {
                super(options)
                created.swarm.push(this)
            }
        },
    }
})

/**
 * SIGINT and SIGTERM while a command is still starting: the command line as `bin.ts` runs it (`superviseProcess`
 * around `run`), with a stand-in for `process`. Each start is held where it waits for the network: an edge that
 * accepts the connection and never answers, and a DHT whose only bootstrap node (a UDP socket on 127.0.0.1) never
 * answers either. Nothing leaves loopback.
 */
describe('a signal while the command is still starting', { timeout: 30_000 }, () => {
    let dir: string
    let dataDir: string
    let lines: string[]
    let listeners: Record<ShutdownSignal, Array<() => void>>
    let exits: number[]
    let errors: string[]
    let exited: Promise<void>
    /** Stands in for the edge: takes the TCP connection and never says a word */
    let silentEdge: net.Server
    let edgeSockets: net.Socket[]
    /** Stands in for the DHT: takes the datagrams of the bootstrap and never answers */
    let silentDht: dgram.Socket
    let datagrams: number

    const edgeUrl = (): string => `ws://127.0.0.1:${(silentEdge.address() as AddressInfo).port}`
    const bootstrap = (): string => `127.0.0.1:${silentDht.address().port}`

    /** Runs a command line the way the binary does and resolves like it, without ever ending the test process. */
    function tunnel(argv: string[], env: NodeJS.ProcessEnv = {}): Promise<void> {
        let leave: () => void = () => {}
        exited = new Promise((resolve) => {
            leave = resolve
        })
        return superviseProcess(
            (signal) =>
                run(argv, {
                    print: (line) => lines.push(line),
                    env: { HOPWIRE_HOME: dataDir, ...env },
                    cwd: dir,
                    signal,
                }),
            {
                on: (signal, listener) => listeners[signal].push(listener),
                exit: (code) => {
                    exits.push(code)
                    leave()
                },
                error: (line) => errors.push(line),
            }
        )
    }

    function send(signal: ShutdownSignal): void {
        for (const listener of listeners[signal]) {
            listener()
        }
    }

    async function until(condition: () => boolean): Promise<void> {
        while (!condition()) {
            await new Promise((resolve) => setTimeout(resolve, 10))
        }
    }

    /** A loopback port nothing listens on right now. */
    async function freePort(): Promise<number> {
        const probe = net.createServer()
        probe.listen(0, '127.0.0.1')
        await once(probe, 'listening')
        const { port } = probe.address() as AddressInfo
        probe.close()
        await once(probe, 'close')
        return port
    }

    function listening(port: number): Promise<boolean> {
        return new Promise((resolve) => {
            const socket = net.connect(port, '127.0.0.1')
            socket.once('connect', () => {
                socket.destroy()
                resolve(true)
            })
            socket.once('error', () => resolve(false))
        })
    }

    /** The data directory is free again: its Corestore was closed, so another tunnel can open it. */
    async function expectStoreReleased(): Promise<void> {
        const log = await ExchangeLog.open(path.join(dataDir, 'store'))
        await log.close()
    }

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-startup-signal-test-'))
        dataDir = path.join(dir, 'data')
        lines = []
        listeners = { SIGINT: [], SIGTERM: [] }
        exits = []
        errors = []
        created.dht.length = 0
        created.swarm.length = 0

        edgeSockets = []
        silentEdge = net.createServer((socket) => {
            edgeSockets.push(socket)
            socket.on('error', () => {})
            socket.resume()
        })
        silentEdge.listen(0, '127.0.0.1')
        await once(silentEdge, 'listening')

        datagrams = 0
        silentDht = dgram.createSocket('udp4')
        silentDht.on('message', () => datagrams++)
        silentDht.bind(0, '127.0.0.1')
        await once(silentDht, 'listening')
    })

    afterEach(async () => {
        for (const socket of edgeSockets) {
            socket.destroy()
        }
        silentEdge.close()
        await once(silentEdge, 'close')
        silentDht.close()
        await once(silentDht, 'close')
        await rm(dir, { recursive: true, force: true })
    })

    it.each(['SIGINT', 'SIGTERM'] as const)(
        'hopwire http --public: %s while the edge has not answered closes the entry point and the store and exits 0',
        async (signal) => {
            const entryPort = await freePort()
            const running = tunnel(
                ['http', '3000', '--listen', String(entryPort), '--no-inspect', '--public', '--subdomain', 'my-app'],
                { HOPWIRE_EDGE_URL: edgeUrl(), HOPWIRE_DEV_TOKEN: 'dev-token-EXAMPLE' }
            )
            // The start now waits for the edge to answer the connect request, with everything before it running
            await until(() => edgeSockets.length === 1)
            expect(await listening(entryPort)).toBe(true)
            const edgeSocket = edgeSockets[0]
            const edgeClosed = edgeSocket === undefined ? Promise.resolve([]) : once(edgeSocket, 'close')

            send(signal)
            await exited
            await running

            expect(exits).toEqual([0])
            expect(errors).toEqual([])
            // Nothing was reported as running
            expect(lines).toEqual([])
            expect(await listening(entryPort)).toBe(false)
            // The attempt was given up, not left to its 15 s handshake timeout
            await edgeClosed
            await expectStoreReleased()
        }
    )

    it('hopwire up: SIGINT while a public service waits for the edge exits 0 with nothing left open', async () => {
        const file = path.join(dir, 'hopwire.yaml')
        await writeFile(
            file,
            `
version: 1
inspector:
    port: 0
edge:
    url: ${edgeUrl()}
services:
    web:
        local: http://127.0.0.1:3000
    api:
        local: http://127.0.0.1:3001
        public: true
        subdomain: my-api
`
        )
        const running = tunnel(['up'], { HOPWIRE_DEV_TOKEN: 'dev-token-EXAMPLE' })
        await until(() => edgeSockets.length === 1)
        const edgeSocket = edgeSockets[0]
        const edgeClosed = edgeSocket === undefined ? Promise.resolve([]) : once(edgeSocket, 'close')

        send('SIGINT')
        await exited
        await running

        expect(exits).toEqual([0])
        expect(errors).toEqual([])
        expect(lines).toEqual([])
        await edgeClosed
        await expectStoreReleased()
    })

    it.each(['SIGINT', 'SIGTERM'] as const)(
        'hopwire http --public: %s while the control plane has not answered the request for a connect token exits 0',
        async (signal) => {
            // A control plane that takes the connection and never answers; the edge is never reached
            const silentControlPlane = `http://127.0.0.1:${(silentEdge.address() as AddressInfo).port}`
            await writeAccount(dataDir, {
                apiToken: `hw_${'a'.repeat(40)}`,
                controlPlaneUrl: new URL(silentControlPlane),
            })
            const entryPort = await freePort()
            const running = tunnel(['http', '3000', '--listen', String(entryPort), '--no-inspect', '--public'], {
                HOPWIRE_EDGE_URL: 'ws://127.0.0.1:1',
            })
            await until(() => edgeSockets.length === 1)
            expect(await listening(entryPort)).toBe(true)
            const socket = edgeSockets[0]
            const requestClosed = socket === undefined ? Promise.resolve([]) : once(socket, 'close')

            send(signal)
            await exited
            await running

            expect(exits).toEqual([0])
            expect(errors).toEqual([])
            expect(lines).toEqual([])
            expect(await listening(entryPort)).toBe(false)
            // The request was given up, not left to its timeout
            await requestClosed
            await expectStoreReleased()
        }
    )

    it('hopwire login: SIGINT while the control plane has not answered exits 0 and stores nothing', async () => {
        const silentControlPlane = `http://127.0.0.1:${(silentEdge.address() as AddressInfo).port}`
        const running = tunnel(['login', '--api', silentControlPlane], { HOPWIRE_TOKEN: `hw_${'a'.repeat(40)}` })
        await until(() => edgeSockets.length === 1)

        send('SIGINT')
        await exited
        await running

        expect(exits).toEqual([0])
        expect(errors).toEqual([])
        expect(lines).toEqual([])
        await expect(readdir(dir)).resolves.toEqual([])
    })

    it('hopwire http --share: SIGINT while the DHT has not answered destroys node and swarm and exits 0', async () => {
        const entryPort = await freePort()
        const running = tunnel(['http', '3000', '--listen', String(entryPort), '--no-inspect', '--share'], {
            HOPWIRE_DHT_BOOTSTRAP: bootstrap(),
        })
        // The start now waits for the DHT
        await until(() => datagrams > 0)
        expect(await listening(entryPort)).toBe(true)

        send('SIGINT')
        await exited
        await running

        expect(exits).toEqual([0])
        expect(errors).toEqual([])
        expect(lines).toEqual([])
        expect(created.dht.map((node) => node.destroyed)).toEqual([true])
        expect(created.swarm.map((swarm) => swarm.destroyed)).toEqual([true])
        expect(await listening(entryPort)).toBe(false)
        await expectStoreReleased()
    })

    it('hopwire connect: SIGTERM while it looks for the peer destroys the DHT node and exits 0', async () => {
        const running = tunnel(['connect', 'ab'.repeat(32), '--port', '0'], { HOPWIRE_DHT_BOOTSTRAP: bootstrap() })
        await until(() => datagrams > 0)

        send('SIGTERM')
        await exited
        await running

        expect(exits).toEqual([0])
        expect(errors).toEqual([])
        expect(lines).toEqual([])
        expect(created.dht.map((node) => node.destroyed)).toEqual([true])
    })

    it('hopwire watch: SIGINT while it looks for the log destroys the swarm, closes the store and exits 0', async () => {
        const running = tunnel(['watch', 'cd'.repeat(32), '--inspect', '0'], { HOPWIRE_DHT_BOOTSTRAP: bootstrap() })
        await until(() => datagrams > 0)

        send('SIGINT')
        await exited
        await running

        expect(exits).toEqual([0])
        expect(errors).toEqual([])
        expect(lines).toEqual([])
        expect(created.swarm.map((swarm) => swarm.destroyed)).toEqual([true])
        await expectStoreReleased()
    })

    it('a second signal during the start exits at once with 130', async () => {
        const running = tunnel(['http', '3000', '--listen', '0', '--no-inspect', '--public'], {
            HOPWIRE_EDGE_URL: edgeUrl(),
            HOPWIRE_DEV_TOKEN: 'dev-token-EXAMPLE',
        })
        await until(() => edgeSockets.length === 1)

        send('SIGINT')
        send('SIGINT')

        // The first signal still closes everything; the exit did not wait for it
        expect(exits).toEqual([130])
        await running
        await expectStoreReleased()
    })

    it('a start that fails by itself still reports its own error', async () => {
        const occupied = net.createServer()
        occupied.listen(0, '127.0.0.1')
        await once(occupied, 'listening')
        const { port } = occupied.address() as AddressInfo

        try {
            await expect(tunnel(['http', '3000', '--listen', String(port), '--no-inspect'])).rejects.toThrow(
                `Port ${port} for the entry point is already in use; choose another one with --listen <port>.`
            )
            expect(exits).toEqual([])
        } finally {
            occupied.close()
            await once(occupied, 'close')
        }
    })
})
