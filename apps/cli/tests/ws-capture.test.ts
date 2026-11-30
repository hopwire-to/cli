import { EventEmitter } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import { describe, expect, it } from 'vitest'
import type { WebSocket } from 'ws'
import { isCapturedWsMessages, type CapturedExchange, type CapturedWsMessages } from '@hopwire/protocol'
import { WS_CAPTURE_LIMITS, captureWebSocket, type WsCaptureLimits } from '../src/ws-capture.js'

/** A socket to the local service as far as the recorder sees it: messages and the close. */
class FakeSocket extends EventEmitter {
    fromService(data: Buffer | string, binary = false): void {
        this.emit('message', Buffer.from(data), binary)
    }
    closed(code: number, reason = ''): void {
        this.emit('close', code, Buffer.from(reason))
    }
}

const HANDSHAKE = { id: 'handshake-1' } as CapturedExchange

function recorder(limits: Partial<WsCaptureLimits> = {}, handshake: CapturedExchange | null = HANDSHAKE) {
    const socket = new FakeSocket()
    const blocks: CapturedWsMessages[] = []
    const capture = captureWebSocket({
        socket: socket as unknown as WebSocket,
        exchangeId: 'handshake-1',
        handshake: Promise.resolve(handshake),
        append: async (block) => {
            expect(isCapturedWsMessages(block)).toBe(true)
            blocks.push(block)
        },
        limits: { ...WS_CAPTURE_LIMITS, ...limits },
    })
    return { socket, blocks, capture }
}

describe('captureWebSocket', () => {
    it('records both directions in order and writes the close in the last batch', async () => {
        const { socket, blocks, capture } = recorder()
        capture.inbound(Buffer.from('hello'), false)
        socket.fromService('hello')
        capture.inbound(Buffer.from([1, 2, 3]), true)
        socket.fromService(Buffer.from([1, 2, 3]), true)
        capture.closingBy('client')
        socket.closed(4001, 'done')
        await capture.finished

        expect(blocks).toHaveLength(1)
        const [block] = blocks
        expect(block?.seq).toBe(0)
        expect(block?.messages.map((message) => [message.direction, message.binary, message.length])).toEqual([
            ['in', false, 5],
            ['out', false, 5],
            ['in', true, 3],
            ['out', true, 3],
        ])
        expect(Buffer.from(block?.messages[0]?.dataBase64 ?? '', 'base64').toString()).toBe('hello')
        expect(block?.close).toEqual({ code: 4001, reason: 'done', by: 'client', omittedMessages: 0, omittedBytes: 0 })
    })

    it('takes a close without a word as the service closing, and the first word only', async () => {
        const service = recorder()
        service.socket.closed(1000)
        await service.capture.finished
        expect(service.blocks[0]?.close?.by).toBe('service')

        const stopped = recorder()
        stopped.capture.closingBy('hopwire')
        stopped.capture.closingBy('client')
        stopped.socket.closed(1001, 'Hopwire stopped')
        await stopped.capture.finished
        expect(stopped.blocks[0]?.close).toMatchObject({ code: 1001, by: 'hopwire' })
    })

    it('writes a batch after the interval, at the message limit and at the byte limit', async () => {
        const timed = recorder({ batchIntervalMs: 20 })
        timed.socket.fromService('one')
        await sleep(60)
        expect(timed.blocks.map((block) => block.messages.length)).toEqual([1])

        const counted = recorder({ batchMessages: 3 })
        for (let message = 0; message < 7; message++) {
            counted.capture.inbound(Buffer.from(String(message)), false)
        }
        counted.socket.closed(1000)
        await counted.capture.finished
        expect(counted.blocks.map((block) => [block.seq, block.messages.length])).toEqual([
            [0, 3],
            [1, 3],
            [2, 1],
        ])

        const sized = recorder({ batchBytes: 10 })
        sized.socket.fromService('x'.repeat(6))
        sized.socket.fromService('x'.repeat(6))
        sized.socket.fromService('x')
        sized.socket.closed(1000)
        await sized.capture.finished
        expect(sized.blocks.map((block) => block.messages.length)).toEqual([2, 1])
    })

    it('captures a long message up to the limit and keeps its full length', async () => {
        const { socket, blocks, capture } = recorder()
        capture.inbound(Buffer.alloc(204_800, 0x61), false)
        socket.closed(1000)
        await capture.finished
        const [message] = blocks[0]?.messages ?? []
        expect(message).toMatchObject({ length: 204_800, truncated: true })
        expect(Buffer.from(message?.dataBase64 ?? '', 'base64').byteLength).toBe(65_536)
    })

    it('only counts the messages past the session limits', async () => {
        const byCount = recorder({ sessionMessages: 10_000 })
        for (let message = 0; message < 10_001; message++) {
            byCount.capture.inbound(Buffer.from('m'), false)
        }
        byCount.socket.closed(1000)
        await byCount.capture.finished
        const recorded = byCount.blocks.reduce((count, block) => count + block.messages.length, 0)
        expect(recorded).toBe(10_000)
        expect(byCount.blocks.at(-1)?.close).toMatchObject({ omittedMessages: 1, omittedBytes: 1 })

        const byBytes = recorder({ sessionBytes: 10 })
        byBytes.socket.fromService('x'.repeat(8))
        byBytes.socket.fromService('x'.repeat(8))
        byBytes.socket.fromService('xx')
        byBytes.socket.closed(1000)
        await byBytes.capture.finished
        expect(byBytes.blocks.flatMap((block) => block.messages).map((message) => message.length)).toEqual([8, 2])
        expect(byBytes.blocks.at(-1)?.close).toMatchObject({ omittedMessages: 1, omittedBytes: 8 })
    })

    it('writes nothing when the handshake did not reach the log', async () => {
        const { socket, blocks, capture } = recorder({}, null)
        socket.fromService('lost')
        socket.closed(1000)
        await capture.finished
        expect(blocks).toEqual([])
    })
})
