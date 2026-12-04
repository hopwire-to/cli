import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import type http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import HyperDHT, { type NoiseStream } from 'hyperdht'
import createTestnet, { type Testnet } from 'hyperdht/testnet'
import Hyperswarm from 'hyperswarm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { P2P_FLOW_WINDOW_BYTES, P2P_PREFACE_MAX_BYTES, type CapturedExchange } from '@hopwire/protocol'
import { keyPairFromSeed, type KeyPair } from '../src/identity.js'
import { createInterceptor, type Interceptor } from '../src/interceptor.js'
import { ExchangeLog } from '../src/log.js'
import { LineError, readLine, toNodeDuplex, type FlowOptions } from '../src/p2p-stream.js'
import {
    PeerConnectError,
    createPeerConnector,
    joinLog,
    selectService,
    startSharing,
    type PeerEvent,
    type Sharing,
    type StreamLimits,
    type StreamTimeouts,
} from '../src/p2p.js'
import { close, createRecordingServer, listen, type SeenRequest } from './helpers.js'
import { startSocketService } from './websocket-helpers.js'

/** The secret of the sharer's connect key in these tests */
const SECRET = '0123456789abcdef0123456789abcdef'

function exchange(requestPath: string): CapturedExchange {
    return {
        id: `id-${requestPath}`,
        timestamp: Date.now(),
        serviceName: 'api',
        source: 'local',
        request: { method: 'GET', path: requestPath, headers: [], bodyBase64: '', bodyTruncated: false },
        response: { status: 200, headers: [], bodyBase64: '', bodyTruncated: false, durationMs: 1 },
    }
}

describe('service selection of a connect preface', () => {
    it('takes the only service for null and the named one otherwise', () => {
        expect(selectService(['api'], null)).toEqual({ name: 'api' })
        expect(selectService(['api'], 'api')).toEqual({ name: 'api' })
        expect(selectService(['api', 'web'], 'web')).toEqual({ name: 'web' })
    })

    it('answers with the error codes of the protocol', () => {
        expect(selectService(['api', 'web'], null)).toEqual({ error: 'service_required' })
        expect(selectService([], null)).toEqual({ error: 'service_required' })
        expect(selectService(['api'], 'web')).toEqual({ error: 'unknown_service' })
        expect(selectService([], 'web')).toEqual({ error: 'unknown_service' })
    })
})

describe('P2P engine on a local testnet', { timeout: 60_000 }, () => {
    let testnet: Testnet
    let dir: string
    let log: ExchangeLog
    let identity: KeyPair
    let services: Map<string, Interceptor>
    let servers: http.Server[]
    let seen: Record<string, SeenRequest[]>
    let sharing: Sharing | null
    let client: HyperDHT
    let cleanup: Array<() => Promise<void>>

    /** A raw stream to the sharer, as a peer that does not use `hopwire connect` would open it. */
    function rawStream(keyPair: KeyPair = keyPairFromSeed(Buffer.alloc(32, 9))) {
        const socket = toNodeDuplex(client.connect(identity.publicKey, { keyPair }))
        const chunks: Buffer[] = []
        socket.on('data', (chunk: Buffer) => chunks.push(chunk))
        const ended = new Promise<string>((resolve) => {
            socket.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
            socket.once('close', () => resolve(Buffer.concat(chunks).toString('utf8')))
        })
        return { socket, ended }
    }

    async function addService(name: string): Promise<void> {
        const recording = createRecordingServer()
        servers.push(recording.server)
        seen[name] = recording.seen
        const target = new URL(await listen(recording.server))
        services.set(name, createInterceptor({ target, serviceName: name, log }))
    }

    async function share(
        allow: string[] | null = null,
        timeouts?: Partial<StreamTimeouts>,
        limits?: Partial<StreamLimits>
    ): Promise<Sharing> {
        sharing = await startSharing({
            identity,
            log,
            services,
            allow,
            secret: SECRET,
            timeouts,
            limits,
            bootstrap: testnet.bootstrap,
        })
        return sharing
    }

    beforeAll(async () => {
        testnet = await createTestnet(3)
    })

    afterAll(async () => {
        await testnet.destroy()
    })

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-p2p-engine-test-'))
        log = await ExchangeLog.open(path.join(dir, 'store'))
        identity = keyPairFromSeed(Buffer.alloc(32, 1))
        services = new Map()
        servers = []
        seen = {}
        sharing = null
        client = new HyperDHT({ bootstrap: testnet.bootstrap })
        cleanup = []
        await addService('api')
    })

    afterEach(async () => {
        for (const step of cleanup.reverse()) {
            await step()
        }
        await client.destroy()
        await sharing?.close()
        await log.close()
        for (const server of servers) {
            await close(server)
        }
        await rm(dir, { recursive: true, force: true })
    })

    it('answers bad_preface to a stream that starts with something else and ends it', async () => {
        await share()
        const { socket, ended } = rawStream()

        socket.write('GET / HTTP/1.1\r\nHost: example\r\n\r\n')

        expect(await ended).toBe('{"error":"bad_preface"}\n')
        expect(seen.api).toHaveLength(0)
        expect(log.length).toBe(0)
    })

    it('answers bad_preface to a first line above the limit', async () => {
        await share()
        const { socket, ended } = rawStream()

        socket.write(`{"v":1,"service":"${'a'.repeat(P2P_PREFACE_MAX_BYTES)}"}\n`)

        expect(await ended).toBe('{"error":"bad_preface"}\n')
    })

    it('answers service_required and unknown_service when the preface does not select one service', async () => {
        await addService('web')
        await share()

        const unnamed = rawStream()
        unnamed.socket.write('{"v":1,"service":null,"secret":"0123456789abcdef0123456789abcdef"}\n')
        expect(await unnamed.ended).toBe('{"error":"service_required"}\n')

        const unknown = rawStream()
        unknown.socket.write('{"v":1,"service":"billing","secret":"0123456789abcdef0123456789abcdef"}\n')
        expect(await unknown.ended).toBe('{"error":"unknown_service"}\n')

        const connector = createPeerConnector({
            secret: SECRET,
            identity: keyPairFromSeed(Buffer.alloc(32, 2)),
            peerKey: identity.publicKey.toString('hex'),
            service: null,
            bootstrap: testnet.bootstrap,
        })
        cleanup.push(() => connector.close())
        await expect(connector.open()).rejects.toEqual(new PeerConnectError('service_required'))
    })

    it('treats everything after the accepted preface as HTTP for the selected service', async () => {
        await addService('web')
        await share()
        const { socket, ended } = rawStream()

        // Preface and request in one write: what follows the first line must not be lost
        socket.write(
            '{"v":1,"service":"web","secret":"0123456789abcdef0123456789abcdef"}\nPOST /hooks?x=1 HTTP/1.1\r\nHost: web.local\r\nContent-Length: 2\r\nConnection: close\r\n\r\nhi'
        )
        const answer = await ended

        expect(answer.startsWith('{"ok":true}\nHTTP/1.1 200 OK\r\n')).toBe(true)
        expect(seen.web).toHaveLength(1)
        expect(seen.web?.[0]).toMatchObject({ method: 'POST', path: '/hooks?x=1', body: 'hi' })
        // The Host header reaches the service as the peer sent it
        expect(seen.web?.[0]?.headers.host).toBe('web.local')
        expect(seen.api).toHaveLength(0)

        await expect.poll(() => log.length).toBe(1)
        expect(await log.get(0)).toMatchObject({
            serviceName: 'web',
            source: 'p2p_peer',
            request: { method: 'POST', path: '/hooks?x=1' },
            response: { status: 200 },
        })
    })

    it('serves several requests on one stream and ends the stream when the sharer stops', async () => {
        const started = await share()
        const { socket, ended } = rawStream()

        socket.write(
            '{"v":1,"service":null,"secret":"0123456789abcdef0123456789abcdef"}\nGET /one HTTP/1.1\r\nHost: a\r\n\r\n'
        )
        await expect.poll(() => seen.api?.length).toBe(1)
        socket.write('GET /two HTTP/1.1\r\nHost: a\r\n\r\n')
        await expect.poll(() => seen.api?.length).toBe(2)

        await started.close()
        sharing = null

        expect((await ended).match(/HTTP\/1\.1 200 OK/g)).toHaveLength(2)
        expect(seen.api?.map((request) => request.path)).toEqual(['/one', '/two'])

        // Nobody answers on the key any more
        const connector = createPeerConnector({
            secret: SECRET,
            identity: keyPairFromSeed(Buffer.alloc(32, 2)),
            peerKey: identity.publicKey.toString('hex'),
            service: null,
            bootstrap: testnet.bootstrap,
        })
        cleanup.push(() => connector.close())
        await expect(connector.open()).rejects.toBeInstanceOf(PeerConnectError)
    })

    it('answers wrong_secret to a preface without the secret or with another one (spec decision 158)', async () => {
        await share()

        const missing = rawStream()
        missing.socket.write('{"v":1,"service":null}\nGET / HTTP/1.1\r\nHost: a\r\n\r\n')
        expect(await missing.ended).toBe('{"error":"wrong_secret"}\n')

        const other = rawStream()
        other.socket.write(`{"v":1,"service":null,"secret":"${'f'.repeat(32)}"}\nGET / HTTP/1.1\r\nHost: a\r\n\r\n`)
        expect(await other.ended).toBe('{"error":"wrong_secret"}\n')
        expect(seen.api).toHaveLength(0)

        const connect = (secret: string | null) => {
            const connector = createPeerConnector({
                secret,
                identity: keyPairFromSeed(Buffer.alloc(32, 2)),
                peerKey: identity.publicKey.toString('hex'),
                service: null,
                bootstrap: testnet.bootstrap,
            })
            cleanup.push(() => connector.close())
            return connector.open()
        }
        await expect(connect(null)).rejects.toEqual(new PeerConnectError('wrong_secret'))
        await expect(connect('0'.repeat(32))).rejects.toEqual(new PeerConnectError('wrong_secret'))
        expect((await connect(SECRET)).destroyed).toBe(false)
    })

    it('prints the connect key as the public key and the secret joined by a dot', async () => {
        const started = await share()
        expect(started.peerKey).toBe(identity.publicKey.toString('hex'))
        expect(started.connectKey).toBe(`${identity.publicKey.toString('hex')}.${SECRET}`)
    })

    it('enforces the allowlist in the firewall: a refused key never gets a stream', async () => {
        const friend = keyPairFromSeed(Buffer.alloc(32, 2))
        const stranger = keyPairFromSeed(Buffer.alloc(32, 3))
        await share([friend.publicKey.toString('hex')])

        const open = (keyPair: KeyPair) => {
            const connector = createPeerConnector({
                // No secret: the list already names who gets in (spec decision 158)
                secret: null,
                identity: keyPair,
                peerKey: identity.publicKey.toString('hex'),
                service: null,
                bootstrap: testnet.bootstrap,
            })
            cleanup.push(() => connector.close())
            return connector.open()
        }

        await expect(open(stranger)).rejects.toEqual(new PeerConnectError('PEER_CONNECTION_FAILED'))
        const accepted = await open(friend)
        expect(accepted.destroyed).toBe(false)
    })

    it('with a list that changes: asks per key, and closes what a key had open when it leaves the list', async () => {
        const friend = keyPairFromSeed(Buffer.alloc(32, 2))
        const stranger = keyPairFromSeed(Buffer.alloc(32, 3))
        const friendKey = friend.publicKey.toString('hex')
        const list = new Set<string>()
        const asked: string[] = []
        const listeners: Array<() => void> = []
        await log.append(exchange('/shared'))
        sharing = await startSharing({
            secret: SECRET,
            identity,
            log,
            services,
            allow: null,
            admission: {
                has: (key) => list.has(key),
                // The friend is registered by the time the list is fetched for its knock
                admits: async (key) => {
                    asked.push(key)
                    await sleep(20)
                    if (key === friendKey) {
                        list.add(key)
                    }
                    return list.has(key)
                },
                onChange: (listener) => listeners.push(listener),
            },
            bootstrap: testnet.bootstrap,
        })

        const open = (keyPair: KeyPair) => {
            const connector = createPeerConnector({
                // No secret: the list already names who gets in (spec decision 158)
                secret: null,
                identity: keyPair,
                peerKey: identity.publicKey.toString('hex'),
                service: null,
                bootstrap: testnet.bootstrap,
            })
            cleanup.push(() => connector.close())
            return connector.open()
        }
        const watch = async (keyPair: KeyPair, name: string) => {
            const store = await ExchangeLog.open(path.join(dir, name))
            cleanup.push(() => store.close())
            const copy = await store.openRemote(log.key)
            cleanup.push(() => copy.close())
            const joined = await joinLog({ identity: keyPair, log: copy, bootstrap: testnet.bootstrap })
            cleanup.push(() => joined.close())
            await copy.follow()
            return { copy, joined }
        }

        await expect(open(stranger)).rejects.toEqual(new PeerConnectError('PEER_CONNECTION_FAILED'))
        const stream = await open(friend)
        expect(asked).toEqual([stranger.publicKey.toString('hex'), friendKey])

        // A watcher that is not on the list gets a connection that is closed before anything is replicated
        const outsider = await watch(stranger, 'outsider-store')
        expect(outsider.copy.length).toBe(0)
        await expect.poll(() => outsider.joined.connected()).toBe(false)
        const member = await watch(friend, 'member-store')
        expect(member.copy.length).toBe(1)
        expect(member.joined.connected()).toBe(true)

        list.delete(friendKey)
        // Cut off by the sharer: the stream ends with a reset
        stream.on('error', () => {})
        const closed = new Promise((resolve) => stream.once('close', resolve))
        for (const listener of listeners) {
            listener()
        }
        await closed
        await log.append(exchange('/after'))
        await sleep(300)
        expect(member.copy.length).toBe(1)
    })

    it('closes a stream that sends nothing, or only half a request head, after the accepted preface', async () => {
        await share(null, { requestHeadMs: 400 })

        const silent = rawStream()
        silent.socket.write('{"v":1,"service":null,"secret":"0123456789abcdef0123456789abcdef"}\n')
        const half = rawStream()
        half.socket.write(
            '{"v":1,"service":null,"secret":"0123456789abcdef0123456789abcdef"}\nGET /never-finished HTTP/1.1\r\nHost: a\r\nX-Slow: '
        )

        const started = Date.now()
        expect(await silent.ended).toBe('{"ok":true}\n')
        expect(await half.ended).toBe('{"ok":true}\n')
        expect(Date.now() - started).toBeGreaterThanOrEqual(300)
        expect(Date.now() - started).toBeLessThan(5_000)
        expect(seen.api).toHaveLength(0)
    })

    it('closes a stream that stays idle after a request, and never one that waits for its answer', async () => {
        // A service that takes longer for its answer than a stream may take for a request head
        const slow = (await import('node:http')).createServer((_req, res) => {
            setTimeout(() => res.end('late answer'), 1_200)
        })
        servers.push(slow)
        services.set('slow', createInterceptor({ target: new URL(await listen(slow)), serviceName: 'slow', log }))
        await share(null, { requestHeadMs: 400 })

        const waiting = rawStream()
        waiting.socket.write(
            '{"v":1,"service":"slow","secret":"0123456789abcdef0123456789abcdef"}\nGET /slow HTTP/1.1\r\nHost: a\r\n\r\n'
        )
        const idle = rawStream()
        idle.socket.write(
            '{"v":1,"service":"api","secret":"0123456789abcdef0123456789abcdef"}\nGET /quick HTTP/1.1\r\nHost: a\r\n\r\n'
        )

        // The answered stream is kept for a next request, then closed by the sharer
        const started = Date.now()
        expect(await idle.ended).toMatch(/^\{"ok":true\}\nHTTP\/1\.1 200 OK\r\n/)
        expect(Date.now() - started).toBeGreaterThanOrEqual(300)

        // The slow answer arrives in full although it took three times as long; only then the idle limit runs
        const answer = await waiting.ended
        expect(answer).toMatch(/^\{"ok":true\}\nHTTP\/1\.1 200 OK\r\n/)
        expect(answer.endsWith('late answer')).toBe(true)
        expect(seen.api?.map((request) => request.path)).toEqual(['/quick'])
    })

    it('never closes a stream that became a WebSocket, however long it is silent', async () => {
        const socketService = await startSocketService()
        cleanup.push(() => socketService.close())
        services.set('ws', createInterceptor({ target: new URL(socketService.url), serviceName: 'ws', log }))
        await share(null, { requestHeadMs: 300 })

        const { socket } = rawStream()
        let received = Buffer.alloc(0)
        socket.on('data', (chunk: Buffer) => {
            received = Buffer.concat([received, chunk])
        })
        socket.write(
            '{"v":1,"service":"ws","secret":"0123456789abcdef0123456789abcdef"}\nGET /echo HTTP/1.1\r\nHost: a\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
                'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'
        )
        const seen = await socketService.socket(0)
        // The service has its socket a moment before the 101 has travelled back over the stream
        await expect
            .poll(() => received.toString('latin1'))
            .toMatch(/^\{"ok":true\}\nHTTP\/1\.1 101 Switching Protocols\r\n/)

        // Four times as long as a stream may take for a request head
        await sleep(1_200)
        expect(socket.destroyed).toBe(false)
        expect(seen.closed).toBeNull()
        // And it still carries: a text frame of the service arrives as its two header bytes and the text
        seen.socket.send('late')
        await expect.poll(() => received.subarray(-6).toString('latin1')).toBe('\x81\x04late')
        socket.destroy()
        await expect.poll(() => seen.closed?.code).toBe(1006)
    })

    it('holds no more streams than its limits, in total and per key, and takes new ones when others close', async () => {
        await share(null, undefined, { total: 3, perPeer: 2 })
        const [ada, bob, eve] = [7, 8, 10].map((seed) => keyPairFromSeed(Buffer.alloc(32, seed))) as [
            KeyPair,
            KeyPair,
            KeyPair,
        ]
        /** A stream that sends its preface and stays; resolves with the first answer line of the sharer */
        const open = async (keyPair: KeyPair) => {
            const stream = rawStream(keyPair)
            stream.socket.write('{"v":1,"service":null,"secret":"0123456789abcdef0123456789abcdef"}\n')
            const answer = await readLine(stream.socket, 64, 10_000)
            return { ...stream, answer }
        }

        const adaFirst = await open(ada)
        const adaSecond = await open(ada)
        expect([adaFirst.answer, adaSecond.answer]).toEqual(['{"ok":true}', '{"ok":true}'])
        // A third stream of the same key is one too many for that key
        const adaThird = await open(ada)
        expect(adaThird.answer).toBe('{"error":"busy"}')
        expect(await adaThird.ended).toBe('{"error":"busy"}\n')

        // Another key still gets in, up to the total
        expect((await open(bob)).answer).toBe('{"ok":true}')
        expect((await open(eve)).answer).toBe('{"error":"busy"}')

        // The streams that were refused are not counted; one that closes makes room again
        adaFirst.socket.destroy()
        await expect.poll(async () => (await open(eve)).answer, { timeout: 10_000 }).toBe('{"ok":true}')
        // And what is accepted is served as before
        adaSecond.socket.write('GET /after HTTP/1.1\r\nHost: a\r\nConnection: close\r\n\r\n')
        expect(await adaSecond.ended).toMatch(/^\{"ok":true\}\nHTTP\/1\.1 200 OK\r\n/)
        expect(seen.api?.map((request) => request.path)).toEqual(['/after'])
    })

    it('reports busy to hopwire connect in words of its own', async () => {
        await share(null, undefined, { total: 0 })
        const connector = createPeerConnector({
            secret: SECRET,
            identity: keyPairFromSeed(Buffer.alloc(32, 2)),
            peerKey: identity.publicKey.toString('hex'),
            service: null,
            bootstrap: testnet.bootstrap,
        })
        cleanup.push(() => connector.close())
        await expect(connector.open()).rejects.toEqual(new PeerConnectError('busy'))
    })

    it('throws away what a peer sends on a stream refused as busy instead of holding it', async () => {
        await share(null, undefined, { total: 0 })
        const { socket, ended } = rawStream()

        // Twice the window: a sharer that held it would leave the writer waiting for room, or cut the stream off
        const written = new Promise<Error | null>((resolve) => {
            socket.write(Buffer.alloc(2 * P2P_FLOW_WINDOW_BYTES, 1), (error) => resolve(error ?? null))
        })
        // Through well before the refused stream is dropped
        const outcome = await Promise.race([written, sleep(4_000).then(() => 'still waiting')])
        expect(outcome).toBeNull()
        expect(socket.destroyed).toBe(false)
        expect(await ended).toBe('{"error":"busy"}\n')
    })

    it('closes a stream whose request body does not arrive in time', async () => {
        await share(null, { requestMs: 400 })
        const { socket, ended } = rawStream()

        socket.write(
            '{"v":1,"service":null,"secret":"0123456789abcdef0123456789abcdef"}\nPOST /upload HTTP/1.1\r\nHost: a\r\nContent-Length: 100\r\n\r\nonly the start'
        )

        const started = Date.now()
        expect(await ended).toBe('{"ok":true}\n')
        expect(Date.now() - started).toBeLessThan(5_000)
        expect(seen.api).toHaveLength(0)
    })

    it('reports teammates who start and stop watching the log, and who connect to a service', async () => {
        const events: PeerEvent[] = []
        sharing = await startSharing({
            secret: SECRET,
            identity,
            log,
            services,
            allow: null,
            bootstrap: testnet.bootstrap,
            onPeerEvent: (event) => events.push(event),
        })

        // hopwire connect: one stream with a request
        const caller = keyPairFromSeed(Buffer.alloc(32, 9))
        const { socket, ended } = rawStream(caller)
        socket.write(
            '{"v":1,"service":"api","secret":"0123456789abcdef0123456789abcdef"}\nGET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'
        )
        await ended
        await expect.poll(() => events).toContainEqual({ type: 'connected', key: caller.publicKey.toString('hex') })

        // hopwire watch: a replication connection, then gone again
        const watcherKey = keyPairFromSeed(Buffer.alloc(32, 6))
        const watcher = await ExchangeLog.open(path.join(dir, 'watcher-store'))
        cleanup.push(() => watcher.close())
        const copy = await watcher.openRemote(log.key)
        cleanup.push(() => copy.close())
        const joined = await joinLog({ identity: watcherKey, log: copy, bootstrap: testnet.bootstrap })
        const watching = { type: 'watching', key: watcherKey.publicKey.toString('hex') }
        await expect.poll(() => events, { timeout: 20_000 }).toContainEqual(watching)
        await joined.close()
        await expect
            .poll(() => events, { timeout: 20_000 })
            .toContainEqual({ type: 'stopped_watching', key: watcherKey.publicKey.toString('hex') })
        // A key is reported once while it is there, not once per connection
        expect(events.filter((event) => event.type === 'watching')).toHaveLength(1)
    })

    it('offers only the shared log on a replication connection, not the other logs in the same store', async () => {
        // The sharer's store also holds the log of a third party it watched earlier
        const third = await ExchangeLog.open(path.join(dir, 'third-store'))
        cleanup.push(() => third.close())
        await third.append(exchange('/third-party'))
        const thirdSharing = await startSharing({
            secret: SECRET,
            identity: keyPairFromSeed(Buffer.alloc(32, 4)),
            log: third,
            services: new Map(),
            allow: null,
            bootstrap: testnet.bootstrap,
        })
        const copyOfThird = await log.openRemote(third.key)
        cleanup.push(() => copyOfThird.close())
        const joined = await joinLog({ identity, log: copyOfThird, bootstrap: testnet.bootstrap })
        await copyOfThird.follow()
        expect(await copyOfThird.get(0)).toMatchObject({ request: { path: '/third-party' } })
        await joined.close()
        await thirdSharing.close()

        await log.append(exchange('/shared'))
        await share()

        // A watcher that asks for both logs on its connection to the sharer
        const watcher = await ExchangeLog.open(path.join(dir, 'watcher-store'))
        cleanup.push(() => watcher.close())
        const shared = await watcher.openRemote(log.key)
        const notShared = await watcher.openRemote(third.key)
        cleanup.push(() => shared.close())
        cleanup.push(() => notShared.close())

        const swarm = new Hyperswarm({ keyPair: keyPairFromSeed(Buffer.alloc(32, 5)), bootstrap: testnet.bootstrap })
        cleanup.push(() => swarm.destroy())
        swarm.on('connection', (connection: NoiseStream) => {
            connection.on('error', () => {})
            shared.replicate(connection)
            notShared.replicate(connection)
        })
        swarm.join(log.discoveryKey, { server: false, client: true })
        await swarm.flush()
        expect(swarm.connections.size).toBe(1)

        await shared.follow()
        expect(await shared.get(0)).toMatchObject({ request: { path: '/shared' } })
        await sleep(500)
        expect(notShared.length).toBe(0)
        await expect(notShared.get(0)).rejects.toThrow()
    })
})

describe('line reader of the connect preface', () => {
    it('gives up on a stream that sends nothing in time', async () => {
        const testnet = await createTestnet(3)
        const server = new HyperDHT({ bootstrap: testnet.bootstrap })
        const client = new HyperDHT({ bootstrap: testnet.bootstrap })
        const keyPair = keyPairFromSeed(Buffer.alloc(32, 6))

        try {
            const listening = server.createServer({}, (stream) => stream.on('error', () => {}))
            await listening.listen(keyPair)
            const socket = toNodeDuplex(client.connect(keyPair.publicKey))

            await expect(readLine(socket, 1024, 300)).rejects.toEqual(new LineError('timeout'))
            socket.destroy()
        } finally {
            await client.destroy()
            await server.destroy()
            await testnet.destroy()
        }
    }, 30_000)
})

describe('flow control of a connect stream', { timeout: 60_000 }, () => {
    const CHUNK = 64 * 1024
    let testnet: Testnet
    let server: HyperDHT
    let client: HyperDHT
    let streams: NoiseStream[]

    /** One stream between two DHT nodes: `near` is the connecting end, `far` the accepting one. */
    async function pair(
        flow: FlowOptions,
        nearFlow: FlowOptions = flow
    ): Promise<{ near: Duplex; far: Duplex; farStream: NoiseStream }> {
        const keyPair = keyPairFromSeed(randomBytes(32))
        let accept: (stream: NoiseStream) => void = () => {}
        const accepted = new Promise<NoiseStream>((resolve) => {
            accept = resolve
        })
        await server.createServer({}, (stream) => accept(stream)).listen(keyPair)
        const nearStream = client.connect(keyPair.publicKey)
        const near = toNodeDuplex(nearStream, nearFlow)
        // Something has to be written for the stream to open on the accepting side
        near.write('hello\n')
        const farStream = await accepted
        streams.push(nearStream, farStream)
        const far = toNodeDuplex(farStream, flow)
        expect(await readLine(far, 64, 10_000)).toBe('hello')
        return { near, far, farStream }
    }

    /** Writes the data in chunks as a well-behaved writer does: it waits for `drain` when `write` says so. */
    function writeAll(target: Duplex, data: Buffer): { taken: () => number; done: Promise<void> } {
        let taken = 0
        const done = (async () => {
            for (let offset = 0; offset < data.byteLength; offset += CHUNK) {
                const chunk = data.subarray(offset, offset + CHUNK)
                const more = target.write(chunk, () => {
                    taken += chunk.byteLength
                })
                if (!more) {
                    await once(target, 'drain')
                }
            }
            target.end()
        })()
        return { taken: () => taken, done }
    }

    /** Reads to the end with events: an async iterator would destroy the stream, and with it the writing side, when it is through. */
    function readAll(source: Duplex): Promise<Buffer> {
        return new Promise((resolve, reject) => {
            const chunks: Buffer[] = []
            source.on('data', (chunk: Buffer) => chunks.push(chunk))
            source.once('end', () => resolve(Buffer.concat(chunks)))
            source.once('close', () => reject(new Error('The stream closed before its end')))
        })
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

    const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex')

    beforeAll(async () => {
        testnet = await createTestnet(3)
        server = new HyperDHT({ bootstrap: testnet.bootstrap })
        client = new HyperDHT({ bootstrap: testnet.bootstrap })
    })

    afterAll(async () => {
        await client.destroy()
        await server.destroy()
        await testnet.destroy()
    })

    beforeEach(() => {
        streams = []
    })

    afterEach(() => {
        for (const stream of streams) {
            stream.destroy()
        }
    })

    it('makes a writer wait while the reader on the other side does not read, and loses nothing', async () => {
        const windowBytes = 256 * 1024
        const { near, far } = await pair({ windowBytes, probeIntervalMs: 100 })
        const data = randomBytes(8 * 1024 * 1024)

        // Nobody reads on the far side: without flow control all 8 MB would cross and pile up there
        const writing = writeAll(near, data)
        const taken = await settled(writing.taken, 500)
        // The writer got rid of one window and not a byte more; all of it waits on the far side for its reader
        expect(taken).toBeLessThanOrEqual(windowBytes)
        expect(taken).toBeGreaterThanOrEqual(windowBytes - CHUNK)
        expect(far.readableLength).toBeLessThanOrEqual(windowBytes)
        expect(far.readableLength).toBeGreaterThanOrEqual(windowBytes - CHUNK)

        const [arrived] = await Promise.all([readAll(far), writing.done])
        expect(arrived.byteLength).toBe(data.byteLength)
        expect(sha256(arrived)).toBe(sha256(data))
    })

    it('gets going again by asking when the reports of the reader are lost on the way', async () => {
        const { near, far, farStream } = await pair({ windowBytes: 128 * 1024, probeIntervalMs: 50 })
        const data = randomBytes(1024 * 1024)

        // The first reports of the reading side never arrive; the writer only gets on by probing
        const send = farStream.trySend.bind(farStream)
        let lost = 0
        farStream.trySend = (message) => {
            if (lost < 3) {
                lost += 1
                return
            }
            send(message)
        }

        const writing = writeAll(near, data)
        const [arrived] = await Promise.all([readAll(far), writing.done])

        expect(lost).toBe(3)
        expect(sha256(arrived)).toBe(sha256(data))
    })

    it('carries data in both directions at once with a small window', async () => {
        const { near, far } = await pair({ windowBytes: 96 * 1024, probeIntervalMs: 100 })
        const there = randomBytes(2 * 1024 * 1024)
        const back = randomBytes(2 * 1024 * 1024)

        const [arrivedFar, arrivedNear] = await Promise.all([
            readAll(far),
            readAll(near),
            writeAll(near, there).done,
            writeAll(far, back).done,
        ])

        expect(sha256(arrivedFar)).toBe(sha256(there))
        expect(sha256(arrivedNear)).toBe(sha256(back))
    })

    it('cuts off a peer that sends more than the window allows instead of holding it all in memory', async () => {
        // The near side behaves as if the window were endless, as a changed client could
        const windowBytes = 128 * 1024
        const { near, far } = await pair({ windowBytes }, { windowBytes: Number.MAX_SAFE_INTEGER })
        const closed = (side: Duplex): Promise<void> => new Promise((resolve) => side.once('close', resolve))
        const farClosed = closed(far)
        const nearClosed = closed(near)

        const writing = writeAll(near, randomBytes(4 * 1024 * 1024))
        writing.done.catch(() => {})
        await farClosed

        expect(far.destroyed).toBe(true)
        // Not more than the window and the packet that went over it
        expect(far.readableLength).toBeLessThanOrEqual(windowBytes + CHUNK)
        await nearClosed
        expect(writing.taken()).toBeLessThan(4 * 1024 * 1024)
    })

    it('gives a stream up when the peer takes nothing of what waits for it, and never one that keeps reading', async () => {
        const { near, far } = await pair({ windowBytes: 64 * 1024, probeIntervalMs: 50, stallTimeoutMs: 400 })
        const closed = new Promise<Error | undefined>((resolve) => {
            near.once('error', resolve)
            near.once('close', () => resolve(undefined))
        })

        // A peer that never reads: one window crosses, the rest waits, and nothing moves any more
        const started = Date.now()
        const writing = writeAll(near, randomBytes(1024 * 1024))
        writing.done.catch(() => {})
        const reason = await Promise.race([closed, sleep(10_000).then(() => 'still open' as const)])

        expect(reason).toBeInstanceOf(Error)
        expect((reason as Error).message).toBe('The peer took nothing of what was sent for too long')
        expect(Date.now() - started).toBeGreaterThanOrEqual(350)
        expect(near.destroyed).toBe(true)
        expect(far.readableLength).toBeLessThanOrEqual(64 * 1024)

        // A reader that is slower than the limit per window, but always reads on, keeps its stream
        const slow = await pair({ windowBytes: 64 * 1024, probeIntervalMs: 50, stallTimeoutMs: 400 })
        const data = randomBytes(512 * 1024)
        const slowWriting = writeAll(slow.near, data)
        const chunks: Buffer[] = []
        const reading = (async () => {
            for (;;) {
                await sleep(100)
                const chunk = slow.far.read() as Buffer | null
                if (chunk !== null) {
                    chunks.push(chunk)
                }
                if (slow.far.readableEnded || Buffer.concat(chunks).byteLength >= data.byteLength) {
                    return
                }
            }
        })()
        await Promise.all([slowWriting.done, reading])
        expect(sha256(Buffer.concat(chunks))).toBe(sha256(data))
        expect(slow.near.destroyed).toBe(false)
    })

    it('ignores datagrams that are not flow messages and counts that go backwards or beyond what was written', async () => {
        const { near, far, farStream } = await pair({ windowBytes: 64 * 1024, probeIntervalMs: 50 })
        const data = randomBytes(512 * 1024)

        const writing = writeAll(near, data)
        await settled(writing.taken, 300)
        const before = writing.taken()

        // A peer that claims to have read far more than was written does not open the window
        for (const text of ['not json', '{"read":-5}', '{"read":999999999999}', '{"read":0}', '[]']) {
            farStream.trySend(Buffer.from(text))
        }
        await sleep(300)
        expect(writing.taken()).toBe(before)

        const [arrived] = await Promise.all([readAll(far), writing.done])
        expect(sha256(arrived)).toBe(sha256(data))
    })
})
