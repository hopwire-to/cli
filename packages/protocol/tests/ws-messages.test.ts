import { describe, expect, it } from 'vitest'
import {
    ProtocolError,
    WS_BATCH_MAX_MESSAGES,
    WS_MESSAGE_CAPTURE_LIMIT_BYTES,
    base64DecodedLength,
    decodeReplayOverrides,
    isCapturedExchange,
    isCapturedWsMessages,
    type CapturedWsMessages,
} from '../src/index.js'

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/** Padded Base64 of bytes, or of the bytes of an ASCII text; this package has no Node types. */
function base64(input: string | number[]): string {
    const bytes = typeof input === 'string' ? [...input].map((character) => character.charCodeAt(0)) : input
    let out = ''
    for (let at = 0; at < bytes.length; at += 3) {
        const [a = 0, b = 0, c = 0] = bytes.slice(at, at + 3)
        const triple = (a << 16) | (b << 8) | c
        const left = bytes.length - at
        out += ALPHABET[(triple >> 18) & 63]
        out += ALPHABET[(triple >> 12) & 63]
        out += left > 1 ? ALPHABET[(triple >> 6) & 63] : '='
        out += left > 2 ? ALPHABET[triple & 63] : '='
    }
    return out
}

/** Base64 of `count` bytes of one value */
function filled(count: number, value = 0): string {
    return base64(new Array<number>(count).fill(value))
}

function block(overrides: Partial<CapturedWsMessages> = {}): CapturedWsMessages {
    return {
        kind: 'ws_messages',
        exchangeId: '1b4e28ba-2fa1-11d2-883f-0016d3cca427',
        seq: 0,
        messages: [
            {
                atMs: 3,
                direction: 'in',
                binary: false,
                dataBase64: base64('hello'),
                length: 5,
                truncated: false,
            },
            {
                atMs: 4.5,
                direction: 'out',
                binary: true,
                dataBase64: base64([1, 2, 3]),
                length: 3,
                truncated: false,
            },
        ],
        ...overrides,
    }
}

describe('isCapturedWsMessages', () => {
    it('takes a batch with and without a close', () => {
        expect(isCapturedWsMessages(block())).toBe(true)
        expect(
            isCapturedWsMessages(
                block({
                    messages: [],
                    close: { code: 4001, reason: 'done', by: 'client', omittedMessages: 0, omittedBytes: 0 },
                })
            )
        ).toBe(true)
    })

    it('is not an exchange, and an exchange is not a batch', () => {
        expect(isCapturedExchange(block())).toBe(false)
        expect(isCapturedWsMessages({ ...block(), kind: undefined })).toBe(false)
    })

    it('takes a truncated message whose captured part is shorter than its length', () => {
        const captured = filled(WS_MESSAGE_CAPTURE_LIMIT_BYTES, 0x61)
        const message = { atMs: 0, direction: 'in' as const, binary: false, dataBase64: captured }
        expect(isCapturedWsMessages(block({ messages: [{ ...message, length: 204_800, truncated: true }] }))).toBe(true)
        // A payload that does not fit its length or flag
        expect(
            isCapturedWsMessages(
                block({ messages: [{ ...message, length: WS_MESSAGE_CAPTURE_LIMIT_BYTES, truncated: true }] })
            )
        ).toBe(false)
        expect(isCapturedWsMessages(block({ messages: [{ ...message, length: 204_800, truncated: false }] }))).toBe(
            false
        )
    })

    it('refuses what a changed client could write', () => {
        const tooLong = filled(WS_MESSAGE_CAPTURE_LIMIT_BYTES + 1)
        const [first] = block().messages
        const cases: unknown[] = [
            null,
            [],
            block({ exchangeId: '' }),
            block({ exchangeId: 'x'.repeat(129) }),
            block({ seq: -1 }),
            block({ seq: 1.5 }),
            { ...block(), messages: 'none' },
            block({ messages: Array.from({ length: WS_BATCH_MAX_MESSAGES + 1 }, () => first!) }),
            block({ messages: [{ ...first!, direction: 'sideways' as 'in' }] }),
            block({ messages: [{ ...first!, atMs: -1 }] }),
            block({ messages: [{ ...first!, dataBase64: 'not base64' }] }),
            block({ messages: [{ ...first!, dataBase64: tooLong, length: WS_MESSAGE_CAPTURE_LIMIT_BYTES + 1 }] }),
            block({
                close: { code: 1000, reason: 'x'.repeat(124), by: 'client', omittedMessages: 0, omittedBytes: 0 },
            }),
            block({ close: { code: 1000, reason: '', by: 'edge' as 'client', omittedMessages: 0, omittedBytes: 0 } }),
            block({ close: { code: 1000, reason: '', by: 'client', omittedMessages: -1, omittedBytes: 0 } }),
        ]
        for (const value of cases) {
            expect(isCapturedWsMessages(value)).toBe(false)
        }
    })

    it('bounds the payload of one block', () => {
        const full = filled(WS_MESSAGE_CAPTURE_LIMIT_BYTES)
        const message = {
            atMs: 0,
            direction: 'out' as const,
            binary: true,
            dataBase64: full,
            length: WS_MESSAGE_CAPTURE_LIMIT_BYTES,
            truncated: false,
        }
        expect(isCapturedWsMessages(block({ messages: [message, message] }))).toBe(true)
        expect(isCapturedWsMessages(block({ messages: [message, message, message] }))).toBe(false)
    })
})

describe('base64DecodedLength', () => {
    it('counts the padding', () => {
        for (const bytes of [0, 1, 2, 3, 4, 5]) {
            expect(base64DecodedLength(filled(bytes))).toBe(bytes)
        }
    })
})

describe('decodeReplayOverrides for a WebSocket', () => {
    it('takes messages and timing', () => {
        expect(
            decodeReplayOverrides({
                path: '/socket',
                messages: [{ binary: false, dataBase64: base64('hi') }],
                timing: 'fast',
            })
        ).toEqual({ path: '/socket', messages: [{ binary: false, dataBase64: 'aGk=' }], timing: 'fast' })
    })

    it('refuses malformed messages and timings', () => {
        for (const value of [
            { messages: 'hi' },
            { messages: [{ binary: 'no', dataBase64: '' }] },
            { messages: [{ binary: false }] },
            { messages: [{ binary: false, dataBase64: '', extra: 1 }] },
            { messages: [{ binary: false, dataBase64: filled(1024 * 1024 + 1) }] },
            { timing: 'slow' },
        ]) {
            expect(() => decodeReplayOverrides(value)).toThrow(ProtocolError)
        }
    })
})
