import { describe, expect, it } from 'vitest'
import {
    BODY_CAPTURE_LIMIT_BYTES,
    CAPTURED_HEADERS_MAX_LENGTH,
    CAPTURED_ID_MAX_LENGTH,
    isBase64,
    isCapturedExchange,
    type CapturedExchange,
} from '../src/index.js'

function exchange(): CapturedExchange {
    return {
        id: '0b0e6f0c-6d0c-4a39-8a5c-0d6b4a3f6d11',
        timestamp: 1_764_000_000_000,
        serviceName: 'api',
        source: 'local',
        request: {
            method: 'POST',
            path: '/hooks?x=1',
            headers: [['content-type', 'application/json']],
            bodyBase64: 'e30=',
            bodyTruncated: false,
        },
        response: {
            status: 200,
            headers: [
                ['set-cookie', 'a=1'],
                ['set-cookie', 'b=2'],
            ],
            bodyBase64: '',
            bodyTruncated: false,
            durationMs: 3,
        },
    }
}

/** Base64 of a body of exactly the capture limit (zero bytes) */
const AT_CAPTURE_LIMIT = 'A'.repeat(4 * Math.ceil(BODY_CAPTURE_LIMIT_BYTES / 3))

/** A valid exchange with one part replaced; the result is deliberately not typed. */
function changed(change: (block: Record<string, Record<string, unknown>>) => void): unknown {
    const block = exchange() as unknown as Record<string, Record<string, unknown>>
    change(block)
    return block
}

describe('Base64 check', () => {
    it('accepts padded Base64 and nothing else', () => {
        expect(isBase64('')).toBe(true)
        expect(isBase64('e30=')).toBe(true)
        expect(isBase64('aGk=')).toBe(true)
        expect(isBase64('YQ==')).toBe(true)
        expect(isBase64('YWJj')).toBe(true)
        expect(isBase64('YQ')).toBe(false)
        expect(isBase64('Y===')).toBe(false)
        expect(isBase64('YQ==YQ==')).toBe(false)
        expect(isBase64('a b=')).toBe(false)
        expect(isBase64('e30=\n')).toBe(false)
        expect(isBase64('ab-_')).toBe(false)
    })

    it('checks a body at the capture limit without running out of stack', () => {
        const body = AT_CAPTURE_LIMIT
        expect(isBase64(body)).toBe(true)
        expect(isBase64(`${body.slice(0, -1)}*`)).toBe(false)
    })
})

describe('shape check of a block from a traffic log', () => {
    it('accepts an exchange as the interceptor writes it, with or without replayOf', () => {
        expect(isCapturedExchange(exchange())).toBe(true)
        expect(isCapturedExchange({ ...exchange(), source: 'replay', replayOf: 'some-id' })).toBe(true)
        // Marked by a sharer that allows agents (decision 140)
        expect(isCapturedExchange({ ...exchange(), agents: true })).toBe(true)
        expect(isCapturedExchange({ ...exchange(), source: 'p2p_peer' })).toBe(true)
    })

    it('accepts bodies up to the capture limit and nothing longer', () => {
        const atLimit = AT_CAPTURE_LIMIT
        expect(isCapturedExchange(changed((block) => (block.request!.bodyBase64 = atLimit)))).toBe(true)
        expect(isCapturedExchange(changed((block) => (block.response!.bodyBase64 = `${atLimit}AAAA`)))).toBe(false)
    })

    it.each([
        ['null', null],
        ['a string', 'GET /'],
        ['an array', [exchange()]],
        ['an object with an id only', { id: 'a3' }],
        ['an empty id', { ...exchange(), id: '' }],
        ['a timestamp that is not a number', { ...exchange(), timestamp: '1764000000000' }],
        ['a timestamp that is not finite', { ...exchange(), timestamp: Number.NaN }],
        ['a missing service name', { ...exchange(), serviceName: undefined }],
        ['an unknown source', { ...exchange(), source: 'teammate' }],
        ['a replayOf that is not a string', { ...exchange(), replayOf: 7 }],
        ['an agents mark that is not true', { ...exchange(), agents: false }],
        ['an agents mark that is a string', { ...exchange(), agents: 'yes' }],
        ['a missing request', { ...exchange(), request: undefined }],
        ['a response that is null', { ...exchange(), response: null }],
        ['a method that is not a string', changed((block) => (block.request!.method = 7))],
        ['a path that is not a string', changed((block) => (block.request!.path = null))],
        ['headers as a record', changed((block) => (block.request!.headers = { host: 'a' }))],
        ['a header pair with three entries', changed((block) => (block.response!.headers = [['a', 'b', 'c']]))],
        ['a request body that is not Base64', changed((block) => (block.request!.bodyBase64 = '<script>'))],
        ['a response body that is not a string', changed((block) => (block.response!.bodyBase64 = 12))],
        ['a truncation flag that is not a boolean', changed((block) => (block.request!.bodyTruncated = 'no'))],
        ['a status that is not a number', changed((block) => (block.response!.status = '200'))],
        ['a status outside of three digits', changed((block) => (block.response!.status = 99))],
        ['a status with a fraction', changed((block) => (block.response!.status = 200.5))],
        ['a negative duration', changed((block) => (block.response!.durationMs = -1))],
        ['a duration that is not a number', changed((block) => (block.response!.durationMs = '1ms'))],
        ['an id above the limit', { ...exchange(), id: 'i'.repeat(CAPTURED_ID_MAX_LENGTH + 1) }],
        ['a replayOf above the limit', { ...exchange(), replayOf: 'i'.repeat(CAPTURED_ID_MAX_LENGTH + 1) }],
        ['a service name above the limit', { ...exchange(), serviceName: 's'.repeat(256) }],
        ['a method above the limit', changed((block) => (block.request!.method = 'M'.repeat(65)))],
        ['a path above the limit', changed((block) => (block.request!.path = `/${'p'.repeat(64 * 1024)}`))],
        [
            'request headers above the limit',
            changed((block) => (block.request!.headers = [['x-big', 'v'.repeat(CAPTURED_HEADERS_MAX_LENGTH)]])),
        ],
        [
            'response headers above the limit in many small pairs',
            changed(
                (block) =>
                    (block.response!.headers = Array.from({ length: 1024 }, () => ['x', 'v'.repeat(1024)] as const))
            ),
        ],
    ])('rejects %s', (_label, block) => {
        expect(isCapturedExchange(block)).toBe(false)
    })

    it('accepts every field right at its limit', () => {
        const atLimits = {
            ...exchange(),
            id: 'i'.repeat(CAPTURED_ID_MAX_LENGTH),
            serviceName: 's'.repeat(255),
            source: 'replay',
            replayOf: 'r'.repeat(CAPTURED_ID_MAX_LENGTH),
            request: {
                ...exchange().request,
                method: 'M'.repeat(64),
                path: `/${'p'.repeat(64 * 1024 - 1)}`,
                headers: [['x-big', 'v'.repeat(CAPTURED_HEADERS_MAX_LENGTH - 5)]],
            },
        }
        expect(isCapturedExchange(atLimits)).toBe(true)
    })
})
