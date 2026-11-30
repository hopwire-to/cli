import { randomUUID } from 'node:crypto'
import { chmod, mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import Corestore from 'corestore'
import type Hypercore from 'hypercore'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CapturedExchange, CapturedWsMessages } from '@hopwire/protocol'
import { ExchangeLog, InvalidBlockError, WS_MESSAGES_PAGE_BLOCKS, type RemoteLogLimits } from '../src/log.js'

function batch(exchangeId: string, seq: number, text: string, close = false): CapturedWsMessages {
    return {
        kind: 'ws_messages',
        exchangeId,
        seq,
        messages: [
            {
                atMs: seq,
                direction: 'in',
                binary: false,
                dataBase64: Buffer.from(text).toString('base64'),
                length: Buffer.byteLength(text),
                truncated: false,
            },
        ],
        ...(close
            ? { close: { code: 1000, reason: '', by: 'client' as const, omittedMessages: 0, omittedBytes: 0 } }
            : {}),
    }
}

function exchange(requestPath: string): CapturedExchange {
    return {
        id: randomUUID(),
        timestamp: Date.now(),
        serviceName: 'api',
        source: 'local',
        request: { method: 'GET', path: requestPath, headers: [], bodyBase64: '', bodyTruncated: false },
        response: { status: 200, headers: [], bodyBase64: '', bodyTruncated: false, durationMs: 1 },
    }
}

/** Resolves once `count` blocks were delivered to a subscription. */
function collect(log: ExchangeLog, count: number): { done: Promise<Array<[number, string]>>; stop: () => void } {
    const received: Array<[number, string]> = []
    let stop = (): void => {}
    const done = new Promise<Array<[number, string]>>((resolve) => {
        stop = log.subscribe((index, block) => {
            received.push([index, block.request.path])
            if (received.length === count) {
                resolve(received)
            }
        })
    })
    return { done, stop }
}

describe('traffic log', () => {
    let dir: string
    let log: ExchangeLog

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-log-test-'))
        log = await ExchangeLog.open(path.join(dir, 'store'))
    })

    afterEach(async () => {
        await log.close()
        await rm(dir, { recursive: true, force: true })
    })

    it('writes an exchange that is still being appended when the log is closed', async () => {
        const appended = Promise.all([log.append(exchange('/one')), log.append(exchange('/two'))])

        await log.close()

        await expect(appended).resolves.toBeDefined()
        log = await ExchangeLog.open(path.join(dir, 'store'))
        expect((await log.recent(10)).map((block) => block.request.path)).toEqual(['/one', '/two'])
    })

    it('delivers blocks appended after subscribing, in log order, until the subscription ends', async () => {
        await log.append(exchange('/before'))
        const first = collect(log, 3)

        await log.append(exchange('/one'))
        await Promise.all([log.append(exchange('/two')), log.append(exchange('/three'))])

        const received = await first.done
        expect(received.map(([index]) => index)).toEqual([1, 2, 3])
        expect(received[0]).toEqual([1, '/one'])
        expect(received.map(([, requestPath]) => requestPath).sort()).toEqual(['/one', '/three', '/two'])

        first.stop()
        const second = collect(log, 1)
        await log.append(exchange('/four'))

        expect(await second.done).toEqual([[4, '/four']])
        expect(received).toHaveLength(3)
    })

    it('finds an exchange by id, whether it was appended before or after the first lookup', async () => {
        const blocks = [exchange('/a'), exchange('/b'), exchange('/c')]
        for (const block of blocks) {
            await log.append(block)
        }

        expect(await log.find(blocks[2]?.id ?? '')).toEqual({ index: 2, exchange: blocks[2] })
        expect(await log.find(blocks[0]?.id ?? '')).toEqual({ index: 0, exchange: blocks[0] })
        expect(await log.find('missing')).toBeNull()

        const later = exchange('/d')
        await log.append(later)
        expect(await log.find(later.id)).toEqual({ index: 3, exchange: later })
        expect(await log.find(blocks[1]?.id ?? '')).toEqual({ index: 1, exchange: blocks[1] })
    })

    it('finds an exchange in a log that was reopened', async () => {
        const block = exchange('/kept')
        await log.append(block)
        await log.append(exchange('/newer'))
        await log.close()

        log = await ExchangeLog.open(path.join(dir, 'store'))

        expect(await log.find(block.id)).toEqual({ index: 0, exchange: block })
    })

    it('answers lookups that run at the same time with the block each one asked for', async () => {
        const blocks = Array.from({ length: 6 }, (_, index) => exchange(`/${index}`))
        for (const block of blocks) {
            await log.append(block)
        }

        // The first lookups index the blocks appended since the log was opened
        const found = await Promise.all(blocks.map((block) => log.find(block.id)))
        expect(found).toEqual(blocks.map((block, index) => ({ index, exchange: block })))

        // After a restart the index is built backwards from the end of the log
        await log.close()
        log = await ExchangeLog.open(path.join(dir, 'store'))
        const [missing, ...again] = await Promise.all([
            log.find('missing'),
            ...blocks.map((block) => log.find(block.id)),
        ])

        expect(missing).toBeNull()
        expect(again).toEqual(blocks.map((block, index) => ({ index, exchange: block })))
        expect(await log.find(blocks[3]?.id ?? '')).toEqual({ index: 3, exchange: blocks[3] })
    })

    it.skipIf(process.platform === 'win32')('keeps the store readable for its owner only', async () => {
        const mode = async (target: string): Promise<number> => (await stat(target)).mode & 0o777

        expect(await mode(path.join(dir, 'store'))).toBe(0o700)

        // Directories created on the way to the store get the same mode
        const nested = await ExchangeLog.open(path.join(dir, 'home', 'store'))
        await nested.close()
        expect(await mode(path.join(dir, 'home'))).toBe(0o700)
        expect(await mode(path.join(dir, 'home', 'store'))).toBe(0o700)

        // A store left open by an earlier version is closed again on the next start
        await log.close()
        await chmod(path.join(dir, 'store'), 0o755)
        log = await ExchangeLog.open(path.join(dir, 'store'))
        expect(await mode(path.join(dir, 'store'))).toBe(0o700)
    })

    it('fails to open a store another log holds and leaves that one working', async () => {
        await expect(ExchangeLog.open(path.join(dir, 'store'))).rejects.toThrow()

        await log.append(exchange('/still-writable'))
        expect(log.length).toBe(1)
    })

    it('leaves out blocks of its own log that a newer CLI wrote, also after it was reopened', async () => {
        const first = exchange('/first')
        const last = exchange('/last')
        // What a CLI with WebSocket recording writes next to the handshake (spec decision 135)
        const messages = { kind: 'ws_messages', exchangeId: first.id, seq: 0, messages: [] }
        const live = collect(log, 2)

        await log.append(first)
        await log.appendBlock(messages)
        await log.appendBlock({ kind: 'from_the_future' })
        await log.append(last)

        // The subscription goes on after the blocks it does not know
        expect(await live.done).toEqual([
            [0, '/first'],
            [3, '/last'],
        ])
        live.stop()

        for (const reopened of [false, true]) {
            if (reopened) {
                await log.close()
                log = await ExchangeLog.open(path.join(dir, 'store'))
            }
            expect(log.length).toBe(4)
            expect(await log.get(0)).toEqual(first)
            await expect(log.get(1)).rejects.toBeInstanceOf(InvalidBlockError)
            await expect(log.get(2)).rejects.toBeInstanceOf(InvalidBlockError)
            expect((await log.recent(10)).map((block) => block.request.path)).toEqual(['/first', '/last'])
            // Lookups walk past them in both directions
            expect(await log.find(last.id)).toEqual({ index: 3, exchange: last })
            expect(await log.find(first.id)).toEqual({ index: 0, exchange: first })
            // The blocks stay as they were written, for the CLI that wrote them
            expect(await log.block(1)).toEqual(messages)
        }
    })

    it('finds the blocks of recorded messages of a WebSocket between other blocks, in pages, also after a reopen', async () => {
        const handshake = exchange('/socket')
        const other = exchange('/other')
        const live: Array<[number, number]> = []
        const stop = log.subscribeWsMessages((index, block) => live.push([index, block.seq]))

        await log.append(handshake)
        await log.append(batch(handshake.id, 0, 'a'))
        await log.append(other)
        await log.append(batch(other.id, 0, 'not this one'))
        await log.append(batch(handshake.id, 1, 'b'))
        for (let seq = 2; seq < WS_MESSAGES_PAGE_BLOCKS + 5; seq++) {
            await log.append(batch(handshake.id, seq, String(seq), seq === WS_MESSAGES_PAGE_BLOCKS + 4))
        }
        // After the close nothing more belongs to it
        await log.append(batch(handshake.id, 99, 'late'))

        await expect.poll(() => live.length).toBe(WS_MESSAGES_PAGE_BLOCKS + 7)
        stop()
        expect(live.slice(0, 3)).toEqual([
            [1, 0],
            [3, 0],
            [4, 1],
        ])

        for (const reopened of [false, true]) {
            if (reopened) {
                await log.close()
                log = await ExchangeLog.open(path.join(dir, 'store'))
            }
            // The list and the lookups skip them
            await expect(log.get(1)).rejects.toBeInstanceOf(InvalidBlockError)
            expect(await log.find(other.id)).toEqual({ index: 2, exchange: other })

            const first = await log.wsMessages(handshake.id, 0)
            expect(first.more).toBe(true)
            expect(first.blocks.map((block) => block.seq)).toEqual(
                Array.from({ length: WS_MESSAGES_PAGE_BLOCKS }, (_, seq) => seq)
            )
            const rest = await log.wsMessages(handshake.id, 0, WS_MESSAGES_PAGE_BLOCKS - 1)
            expect(rest.more).toBe(false)
            expect(rest.blocks.map((block) => block.seq)).toEqual([50, 51, 52, 53, 54])
            expect(rest.blocks.at(-1)?.close).toBeDefined()
            expect((await log.wsMessages(other.id, 2)).blocks.map((block) => block.seq)).toEqual([0])
        }
    })

    describe('opened by key in another Corestore', () => {
        let reader: ExchangeLog
        let remote: ExchangeLog
        let pipes: Array<{ destroy(): void }>

        /** Replication over an in-process stream pair: no socket, no DHT */
        function connect(): void {
            const outgoing = log.store.replicate(true)
            const incoming = reader.store.replicate(false)
            outgoing.pipe(incoming).pipe(outgoing)
            outgoing.on('error', () => {})
            incoming.on('error', () => {})
            pipes = [outgoing, incoming]
        }

        function disconnect(): void {
            for (const pipe of pipes) {
                pipe.destroy()
            }
        }

        beforeEach(async () => {
            reader = await ExchangeLog.open(path.join(dir, 'reader-store'))
            remote = await reader.openRemote(log.key)
            connect()
        })

        afterEach(async () => {
            await remote.close()
            await reader.close()
        })

        it('is read-only, has the same key and a log of its own next to it', () => {
            expect(remote.key).toBe(log.key)
            expect(remote.discoveryKey).toEqual(log.discoveryKey)
            expect(remote.writable).toBe(false)
            expect(log.writable).toBe(true)
            expect(reader.writable).toBe(true)
            expect(reader.key).not.toBe(log.key)
        })

        it('receives new blocks live through replication of the store', async () => {
            const live = collect(remote, 2)
            const blocks = [exchange('/remote-one'), exchange('/remote-two')]

            await log.append(blocks[0] as CapturedExchange)
            await log.append(blocks[1] as CapturedExchange)

            expect(await live.done).toEqual([
                [0, '/remote-one'],
                [1, '/remote-two'],
            ])
            expect(remote.length).toBe(2)
            expect(await remote.get(1)).toEqual(blocks[1])
            expect(await remote.find(blocks[0]?.id ?? '')).toEqual({ index: 0, exchange: blocks[0] })
        })

        it("finds the recorded messages of a WebSocket in a teammate's log and delivers them live", async () => {
            const handshake = exchange('/socket')
            const live: number[] = []
            const stop = remote.subscribeWsMessages((_index, block) => live.push(block.seq))
            await log.append(handshake)
            await log.append(batch(handshake.id, 0, 'hello'))
            await log.append(batch(handshake.id, 1, 'bye', true))

            await expect.poll(() => live).toEqual([0, 1])
            stop()
            const found = await remote.find(handshake.id)
            expect(found?.index).toBe(0)
            const slice = await remote.wsMessages(handshake.id, 0)
            expect(slice.blocks.map((block) => block.seq)).toEqual([0, 1])
        })

        it('rejects a key that is not 64 hexadecimal characters', async () => {
            await expect(reader.openRemote('abc')).rejects.toThrow('64 hexadecimal characters')
        })

        it('looks an id up in the blocks that are on this machine, newest first, without waiting for the others', async () => {
            const blocks = Array.from({ length: 5 }, (_, index) => exchange(`/${index}`))
            for (const block of blocks) {
                await log.append(block)
            }
            // Only the two newest blocks were fetched when the teammate went away
            expect(await remote.get(4)).toEqual(blocks[4])
            expect(await remote.get(3)).toEqual(blocks[3])
            expect(remote.length).toBe(5)
            disconnect()

            const started = Date.now()
            expect(await remote.find(blocks[4]?.id ?? '')).toEqual({ index: 4, exchange: blocks[4] })
            expect(await remote.find(blocks[3]?.id ?? '')).toEqual({ index: 3, exchange: blocks[3] })
            // Blocks 0 to 2 never arrived: not found, and no read waited for them
            expect(await remote.find(blocks[0]?.id ?? '')).toBeNull()
            expect(await remote.find('missing')).toBeNull()
            expect(Date.now() - started).toBeLessThan(2_000)

            // The teammate is back and the block arrived: the same lookup finds it now
            connect()
            expect(await remote.get(0)).toEqual(blocks[0])
            expect(await remote.find(blocks[0]?.id ?? '')).toEqual({ index: 0, exchange: blocks[0] })
            expect(await remote.find(blocks[4]?.id ?? '')).toEqual({ index: 4, exchange: blocks[4] })
        })
    })

    describe('opened by key within limits', () => {
        let reader: ExchangeLog
        let remotes: ExchangeLog[]

        /** A copy of `log` in another store, replicated in-process */
        async function copy(limits: RemoteLogLimits = {}): Promise<ExchangeLog> {
            const remote = await reader.openRemote(log.key, limits)
            remotes.push(remote)
            const outgoing = log.store.replicate(true)
            const incoming = reader.store.replicate(false)
            outgoing.pipe(incoming).pipe(outgoing)
            outgoing.on('error', () => {})
            incoming.on('error', () => {})
            return remote
        }

        /** Whether the block is on this machine, without waiting for it */
        const stored = (remote: ExchangeLog, index: number): Promise<boolean> =>
            remote.get(index, { wait: false }).then(
                () => true,
                () => false
            )

        beforeEach(async () => {
            reader = await ExchangeLog.open(path.join(dir, 'reader-store'))
            remotes = []
        })

        afterEach(async () => {
            for (const remote of remotes) {
                await remote.close()
            }
            await reader.close()
        })

        it('fetches the newest thousand blocks ahead and the older ones only when they are read', async () => {
            const blocks = Array.from({ length: 1_050 }, (_, index) => exchange(`/${index}`))
            for (const block of blocks) {
                await log.append(block)
            }
            const remote = await copy()

            await remote.follow()
            await expect.poll(() => stored(remote, 1_049), { timeout: 10_000 }).toBe(true)
            await expect.poll(() => stored(remote, 50), { timeout: 10_000 }).toBe(true)
            // A moment for anything else that would arrive
            await sleep(300)
            expect(await stored(remote, 49)).toBe(false)
            expect(await stored(remote, 0)).toBe(false)

            // Read, an older block is fetched; and what is appended from now on is fetched ahead as well
            expect(await remote.get(0)).toEqual(blocks[0])
            const later = exchange('/later')
            await log.append(later)
            await expect.poll(() => stored(remote, 1_050), { timeout: 10_000 }).toBe(true)
        })

        it('stops following a log once a run has downloaded its budget', async () => {
            const remote = await copy({ budgetBytes: 64 * 1024 })
            const delivered: string[] = []
            remote.subscribe((_index, block) => delivered.push(block.request.path))
            await log.append(exchange('/first'))
            await remote.follow()
            await expect.poll(() => delivered).toEqual(['/first'])

            // Blocks of about 8 KiB: the budget is through after a few of them
            let exhausted = false
            void remote.exhausted.then(() => {
                exhausted = true
            })
            for (let index = 0; index < 40 && !exhausted; index++) {
                await log.append({
                    ...exchange(`/big-${index}`),
                    request: { ...exchange('/').request, path: `/${'b'.repeat(8 * 1024)}` },
                })
                await sleep(20)
            }
            await expect.poll(() => exhausted, { timeout: 10_000 }).toBe(true)

            // Nothing is fetched or delivered any more, however much the writer appends
            const deliveredThen = delivered.length
            const lengthThen = log.length
            for (let index = 0; index < 5; index++) {
                await log.append(exchange(`/after-${index}`))
            }
            await expect.poll(() => remote.length).toBe(lengthThen + 5)
            await sleep(300)
            expect(delivered).toHaveLength(deliveredThen)
            expect(deliveredThen).toBeLessThan(40)
            expect(await stored(remote, lengthThen + 4)).toBe(false)
        })

        it("walks no further back than its lookup limit in a teammate's log", async () => {
            const blocks = Array.from({ length: 6 }, (_, index) => exchange(`/${index}`))
            for (const block of blocks) {
                await log.append(block)
            }
            const remote = await copy({ lookupBlocks: 3 })
            for (let index = 0; index < blocks.length; index++) {
                expect(await remote.get(index)).toEqual(blocks[index])
            }

            // The three newest blocks are found, the older ones are not looked at
            expect(await remote.find(blocks[5]?.id ?? '')).toEqual({ index: 5, exchange: blocks[5] })
            expect(await remote.find(blocks[3]?.id ?? '')).toEqual({ index: 3, exchange: blocks[3] })
            expect(await remote.find(blocks[2]?.id ?? '')).toBeNull()
            // This machine's own log is its own: every block is looked at
            expect(await log.find(blocks[0]?.id ?? '')).toEqual({ index: 0, exchange: blocks[0] })
        })
    })

    describe('next to a log whose writer runs a changed client', () => {
        let writerStore: Corestore
        let writer: Hypercore<string>
        let reader: ExchangeLog
        let remote: ExchangeLog

        beforeEach(async () => {
            // The writer puts any text into the blocks of its log; our own client only ever writes exchanges
            writerStore = new Corestore(path.join(dir, 'changed-store'))
            writer = writerStore.get<string>({ name: 'traffic', valueEncoding: 'utf-8' })
            await writer.ready()

            reader = await ExchangeLog.open(path.join(dir, 'reader-store'))
            remote = await reader.openRemote(writer.key.toString('hex'))

            const outgoing = writerStore.replicate(true)
            const incoming = reader.store.replicate(false)
            outgoing.pipe(incoming).pipe(outgoing)
            outgoing.on('error', () => {})
            incoming.on('error', () => {})
        })

        afterEach(async () => {
            await remote.close()
            await reader.close()
            await writerStore.close()
        })

        it('leaves out every block that is not a captured exchange and keeps working with the others', async () => {
            const first = exchange('/first')
            const last = exchange('/last')
            const badBody = { ...exchange('/bad-body'), response: { ...first.response, bodyBase64: '<script>' } }
            const live = collect(remote, 2)

            await writer.append(JSON.stringify(first))
            await writer.append('this is not JSON {')
            await writer.append('null')
            await writer.append('{"id":"a3"}')
            await writer.append(JSON.stringify(badBody))
            await writer.append(JSON.stringify(last))

            // The subscription goes on after the blocks it cannot use
            expect(await live.done).toEqual([
                [0, '/first'],
                [5, '/last'],
            ])

            expect(await remote.get(0)).toEqual(first)
            await expect(remote.get(1)).rejects.toThrow()
            await expect(remote.get(2)).rejects.toBeInstanceOf(InvalidBlockError)
            await expect(remote.get(3)).rejects.toBeInstanceOf(InvalidBlockError)
            await expect(remote.get(4)).rejects.toBeInstanceOf(InvalidBlockError)

            // A block found unusable is not read again: no wait, no second download
            const started = Date.now()
            await expect(remote.get(1, { wait: false })).rejects.toBeInstanceOf(InvalidBlockError)
            await expect(remote.get(3)).rejects.toBeInstanceOf(InvalidBlockError)
            expect(Date.now() - started).toBeLessThan(1_000)

            // Lookups walk past them in both directions
            expect(await remote.find(first.id)).toEqual({ index: 0, exchange: first })
            expect(await remote.find(last.id)).toEqual({ index: 5, exchange: last })
            expect(await remote.find('a3')).toBeNull()
            expect(await remote.find(badBody.id)).toBeNull()

            const later = exchange('/later')
            await writer.append('[]')
            await writer.append(JSON.stringify(later))
            await expect.poll(() => remote.length).toBe(8)
            // The length arrives before the block: a lookup only looks at blocks on this machine, so it waits for it.
            // Without this the lookup raced the subscription that fetches block 7 and could find nothing
            expect(await remote.get(7)).toEqual(later)
            expect(await remote.find(later.id)).toEqual({ index: 7, exchange: later })
        })
    })
})
