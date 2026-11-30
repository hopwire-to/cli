import { describe, expect, it } from 'vitest'
import {
    ProtocolError,
    decodeCliToEdgeMessage,
    decodeEdgeToCliMessage,
    encodeMessage,
    getHeader,
    getHeaderValues,
    headerListFromRaw,
    headerListToRaw,
    withoutHopByHopHeaders,
    type CliToEdgeMessage,
    type EdgeToCliMessage,
} from '../src/index.js'

describe('frames', () => {
    it('round-trips every edge frame', () => {
        const frames: EdgeToCliMessage[] = [
            {
                type: 'http_request_start',
                reqId: 'r1',
                method: 'POST',
                path: '/hooks?x=1',
                headers: [['content-type', 'application/json']],
                hasBody: true,
            },
            { type: 'http_request_chunk', reqId: 'r1', chunkBase64: 'e30=' },
            { type: 'http_request_end', reqId: 'r1' },
            { type: 'http_response_ack', reqId: 'r1', bytes: 262144 },
            { type: 'http_request_cancel', reqId: 'r1' },
            { type: 'token_renewed', expiresInMs: 300_000 },
        ]

        for (const frame of frames) {
            expect(decodeEdgeToCliMessage(encodeMessage(frame))).toEqual(frame)
        }
    })

    it('round-trips every CLI frame', () => {
        const frames: CliToEdgeMessage[] = [
            {
                type: 'http_response_start',
                reqId: 'r1',
                status: 201,
                headers: [
                    ['set-cookie', 'a=1'],
                    ['set-cookie', 'b=2'],
                ],
            },
            { type: 'http_response_chunk', reqId: 'r1', chunkBase64: 'e30=' },
            { type: 'http_response_end', reqId: 'r1' },
            { type: 'http_response_error', reqId: 'r1', status: 502, message: 'Local service unreachable' },
            { type: 'http_request_ack', reqId: 'r1', bytes: 0 },
            { type: 'token_renew', token: 'header.payload.signature' },
        ]

        for (const frame of frames) {
            expect(decodeCliToEdgeMessage(encodeMessage(frame))).toEqual(frame)
        }
    })

    it('drops fields that are not part of the frame', () => {
        const decoded = decodeEdgeToCliMessage('{"type":"http_request_end","reqId":"r1","extra":true}')

        expect(decoded).toEqual({ type: 'http_request_end', reqId: 'r1' })
    })

    it.each([
        ['not json', 'nope'],
        ['an array', '[]'],
        ['an unknown type', '{"type":"http_response_end","reqId":"r1"}'],
        ['a missing reqId', '{"type":"http_request_end"}'],
        [
            'headers as a record',
            '{"type":"http_request_start","reqId":"r1","method":"GET","path":"/","headers":{"a":"b"},"hasBody":false}',
        ],
    ])('rejects an edge frame that is %s', (_label, text) => {
        expect(() => decodeEdgeToCliMessage(text)).toThrow(ProtocolError)
    })

    it.each([
        ['a negative count', '-1'],
        ['a fraction', '1.5'],
        ['a string', '"1024"'],
        ['a count beyond safe integers', '1e300'],
        ['no count', 'null'],
    ])('rejects an acknowledgement with %s', (_label, bytes) => {
        expect(() => decodeEdgeToCliMessage(`{"type":"http_response_ack","reqId":"r1","bytes":${bytes}}`)).toThrow(
            ProtocolError
        )
        expect(() => decodeCliToEdgeMessage(`{"type":"http_request_ack","reqId":"r1","bytes":${bytes}}`)).toThrow(
            ProtocolError
        )
    })

    it('keeps the frames of each direction apart', () => {
        // An acknowledgement of the other direction is not a frame of this one
        expect(() => decodeEdgeToCliMessage('{"type":"http_request_ack","reqId":"r1","bytes":1}')).toThrow(
            ProtocolError
        )
        expect(() => decodeCliToEdgeMessage('{"type":"http_response_ack","reqId":"r1","bytes":1}')).toThrow(
            ProtocolError
        )
        expect(() => decodeCliToEdgeMessage('{"type":"http_request_cancel","reqId":"r1"}')).toThrow(ProtocolError)
        // The renewal of a token goes one way and its answer the other
        expect(() => decodeEdgeToCliMessage('{"type":"token_renew","reqId":"r1","token":"a.b.c"}')).toThrow(
            ProtocolError
        )
        expect(() => decodeCliToEdgeMessage('{"type":"token_renewed","reqId":"r1","expiresInMs":1}')).toThrow(
            ProtocolError
        )
    })

    it('takes the frames of a token renewal without a reqId, and drops one that was sent', () => {
        expect(decodeCliToEdgeMessage('{"type":"token_renew","token":"a.b.c","reqId":"r1"}')).toEqual({
            type: 'token_renew',
            token: 'a.b.c',
        })
        expect(decodeEdgeToCliMessage('{"type":"token_renewed","expiresInMs":0}')).toEqual({
            type: 'token_renewed',
            expiresInMs: 0,
        })
    })

    it.each([
        ['no token', '{"type":"token_renew"}'],
        ['a token that is no text', '{"type":"token_renew","token":42}'],
    ])('rejects a token renewal with %s', (_label, text) => {
        expect(() => decodeCliToEdgeMessage(text)).toThrow(ProtocolError)
    })

    it.each([
        ['no duration', '{"type":"token_renewed"}'],
        ['a negative duration', '{"type":"token_renewed","expiresInMs":-1}'],
        ['a fraction', '{"type":"token_renewed","expiresInMs":1.5}'],
        ['a duration as text', '{"type":"token_renewed","expiresInMs":"300000"}'],
    ])('rejects the answer to a token renewal with %s', (_label, text) => {
        expect(() => decodeEdgeToCliMessage(text)).toThrow(ProtocolError)
    })

    it('rejects a status outside the HTTP range', () => {
        const text = '{"type":"http_response_start","reqId":"r1","status":42,"headers":[]}'

        expect(() => decodeCliToEdgeMessage(text)).toThrow(ProtocolError)
    })
})

describe('headers', () => {
    it('keeps repeated headers and their order', () => {
        const raw = ['Set-Cookie', 'a=1', 'Content-Type', 'text/plain', 'Set-Cookie', 'b=2']
        const headers = headerListFromRaw(raw)

        expect(getHeaderValues(headers, 'set-cookie')).toEqual(['a=1', 'b=2'])
        expect(getHeader(headers, 'CONTENT-TYPE')).toBe('text/plain')
        expect(headerListToRaw(headers)).toEqual(raw)
    })

    it('removes hop-by-hop headers and the ones named in Connection', () => {
        const headers = withoutHopByHopHeaders(
            [
                ['Connection', 'keep-alive, X-Internal'],
                ['Keep-Alive', 'timeout=5'],
                ['Transfer-Encoding', 'chunked'],
                ['X-Internal', '1'],
                ['Expect', '100-continue'],
                ['Content-Type', 'text/plain'],
            ],
            ['expect']
        )

        expect(headers).toEqual([['Content-Type', 'text/plain']])
    })
})
