import { describe, expect, it } from 'vitest'
import {
    FLOW_ACK_BYTES,
    KEEPALIVE_PING,
    KEEPALIVE_PONG,
    ProtocolError,
    WEBSOCKETS_PER_CLIENT,
    WEBSOCKETS_PER_TUNNEL,
    WS_BUFFER_LIMIT_BYTES,
    WS_CLOSE,
    WS_CLOSE_REASON_MAX_BYTES,
    WS_MESSAGE_MAX_BYTES,
    WS_MESSAGE_OVERHEAD_BYTES,
    closeReason,
    decodeCliToEdgeMessage,
    decodeEdgeToCliMessage,
    encodeMessage,
    isCapturedExchange,
    isSendableCloseCode,
    isWebSocketHandshake,
    isWebSocketUpgrade,
    keepaliveTexts,
    offeredSubprotocols,
    utf8ByteLength,
    webSocketMessageCost,
    withoutHandshakeHeaders,
    withoutHopByHopHeaders,
    type CapturedExchange,
    type CliToEdgeMessage,
    type EdgeToCliMessage,
    type HeaderList,
} from '../src/index.js'

const clientHandshake: HeaderList = [
    ['Host', 'my-app.hopwire.test'],
    ['Upgrade', 'websocket'],
    ['Connection', 'keep-alive, Upgrade'],
    ['Keep-Alive', 'timeout=5'],
    ['Sec-WebSocket-Key', 'dGhlIHNhbXBsZSBub25jZQ=='],
    ['Sec-WebSocket-Version', '13'],
    ['Sec-WebSocket-Extensions', 'permessage-deflate; client_max_window_bits'],
    ['Sec-WebSocket-Protocol', 'graphql-ws, chosen'],
    ['Sec-WebSocket-Protocol', 'third'],
    ['Origin', 'https://app.example.test'],
    ['Cookie', 'a=1'],
    ['Cookie', 'b=2'],
    ['Authorization', 'Bearer x'],
]

describe('WebSocket frames', () => {
    it('round-trips the frames of the edge', () => {
        const frames: EdgeToCliMessage[] = [
            { type: 'ws_open', reqId: 'w1', path: '/chat?room=1', headers: clientHandshake },
            { type: 'ws_message', reqId: 'w1', binary: false, dataBase64: 'aGk=', first: true, final: true },
            { type: 'ws_message', reqId: 'w1', binary: true, dataBase64: '', first: true, final: false },
            { type: 'ws_close', reqId: 'w1', code: 4001, reason: 'client says bye' },
            { type: 'ws_close', reqId: 'w1', code: 1005, reason: '' },
        ]
        for (const frame of frames) {
            expect(decodeEdgeToCliMessage(encodeMessage(frame))).toEqual(frame)
        }
    })

    it('round-trips the frames of the CLI', () => {
        const frames: CliToEdgeMessage[] = [
            { type: 'ws_accept', reqId: 'w1', protocol: 'chosen', headers: [['Set-Cookie', 'ws=1']] },
            { type: 'ws_accept', reqId: 'w1', protocol: null, headers: [] },
            { type: 'ws_message', reqId: 'w1', binary: true, dataBase64: 'AAEC', first: false, final: true },
            { type: 'ws_close', reqId: 'w1', code: 1006, reason: '' },
            { type: 'ws_ack', reqId: 'w1', bytes: 262144 },
        ]
        for (const frame of frames) {
            expect(decodeCliToEdgeMessage(encodeMessage(frame))).toEqual(frame)
        }
    })

    it('keeps the frames of each direction apart', () => {
        expect(() => decodeCliToEdgeMessage('{"type":"ws_open","reqId":"w1","path":"/","headers":[]}')).toThrow(
            ProtocolError
        )
        expect(() => decodeEdgeToCliMessage('{"type":"ws_accept","reqId":"w1","protocol":null,"headers":[]}')).toThrow(
            ProtocolError
        )
        expect(() => decodeEdgeToCliMessage('{"type":"ws_ack","reqId":"w1","bytes":1}')).toThrow(ProtocolError)
    })

    it.each([
        ['no reqId', '{"type":"ws_message","binary":true,"dataBase64":"","first":true,"final":true}'],
        [
            'binary as text',
            '{"type":"ws_message","reqId":"w1","binary":"yes","dataBase64":"","first":true,"final":true}',
        ],
        [
            'data that is no text',
            '{"type":"ws_message","reqId":"w1","binary":true,"dataBase64":1,"first":true,"final":true}',
        ],
        ['no first', '{"type":"ws_message","reqId":"w1","binary":true,"dataBase64":"","final":true}'],
        ['no final', '{"type":"ws_message","reqId":"w1","binary":true,"dataBase64":"","first":true}'],
    ])('rejects a message frame with %s, in both directions', (_label, text) => {
        expect(() => decodeEdgeToCliMessage(text)).toThrow(ProtocolError)
        expect(() => decodeCliToEdgeMessage(text)).toThrow(ProtocolError)
    })

    it.each([
        ['no code', '{"type":"ws_close","reqId":"w1","reason":""}'],
        ['a code below 1000', '{"type":"ws_close","reqId":"w1","code":999,"reason":""}'],
        ['a code above 4999', '{"type":"ws_close","reqId":"w1","code":5000,"reason":""}'],
        ['a fraction as code', '{"type":"ws_close","reqId":"w1","code":1000.5,"reason":""}'],
        ['a code as text', '{"type":"ws_close","reqId":"w1","code":"1000","reason":""}'],
        ['no reason', '{"type":"ws_close","reqId":"w1","code":1000}'],
        [
            'a reason no close frame can carry',
            `{"type":"ws_close","reqId":"w1","code":1000,"reason":"${'x'.repeat(124)}"}`,
        ],
        ['a reason of too many bytes', `{"type":"ws_close","reqId":"w1","code":1000,"reason":"${'ö'.repeat(62)}"}`],
    ])('rejects a close frame with %s, in both directions', (_label, text) => {
        expect(() => decodeEdgeToCliMessage(text)).toThrow(ProtocolError)
        expect(() => decodeCliToEdgeMessage(text)).toThrow(ProtocolError)
    })

    it('takes a reason of exactly 123 bytes', () => {
        const frame = { type: 'ws_close', reqId: 'w1', code: 1000, reason: `${'ö'.repeat(61)}x` } as const
        expect(utf8ByteLength(frame.reason)).toBe(WS_CLOSE_REASON_MAX_BYTES)
        expect(decodeCliToEdgeMessage(encodeMessage(frame))).toEqual(frame)
    })

    it.each([
        ['no protocol field', '{"type":"ws_accept","reqId":"w1","headers":[]}'],
        ['an empty protocol', '{"type":"ws_accept","reqId":"w1","protocol":"","headers":[]}'],
        ['a protocol with a space', '{"type":"ws_accept","reqId":"w1","protocol":"a b","headers":[]}'],
        ['a protocol with a line break', '{"type":"ws_accept","reqId":"w1","protocol":"a\\r\\nx: y","headers":[]}'],
        ['a protocol list', '{"type":"ws_accept","reqId":"w1","protocol":"a,b","headers":[]}'],
        ['headers as a record', '{"type":"ws_accept","reqId":"w1","protocol":null,"headers":{}}'],
    ])('rejects an accept frame with %s', (_label, text) => {
        expect(() => decodeCliToEdgeMessage(text)).toThrow(ProtocolError)
    })

    it.each([
        ['no path', '{"type":"ws_open","reqId":"w1","headers":[]}'],
        ['no headers', '{"type":"ws_open","reqId":"w1","path":"/"}'],
    ])('rejects an open frame with %s', (_label, text) => {
        expect(() => decodeEdgeToCliMessage(text)).toThrow(ProtocolError)
    })

    it('rejects a report of bytes that is no byte count', () => {
        expect(() => decodeCliToEdgeMessage('{"type":"ws_ack","reqId":"w1","bytes":-1}')).toThrow(ProtocolError)
        expect(() => decodeCliToEdgeMessage('{"type":"ws_ack","reqId":"w1","bytes":"1"}')).toThrow(ProtocolError)
    })
})

describe('WebSocket handshake headers', () => {
    it('tells a request for a WebSocket from every other request', () => {
        expect(isWebSocketUpgrade('GET', clientHandshake)).toBe(true)
        expect(isWebSocketUpgrade('get', [['upgrade', 'WebSocket']])).toBe(true)
        expect(isWebSocketUpgrade('GET', [['Upgrade', 'h2c, websocket']])).toBe(true)
        expect(isWebSocketUpgrade('POST', clientHandshake)).toBe(false)
        expect(isWebSocketUpgrade('GET', [['Upgrade', 'h2c']])).toBe(false)
        expect(isWebSocketUpgrade('GET', [['Connection', 'Upgrade']])).toBe(false)
        expect(isWebSocketUpgrade('GET', [])).toBe(false)
    })

    it('reads the subprotocols a client offers from one or several headers, in order', () => {
        expect(offeredSubprotocols(clientHandshake)).toEqual(['graphql-ws', 'chosen', 'third'])
        expect(offeredSubprotocols([['sec-websocket-protocol', ' a ,, b ']])).toEqual(['a', 'b'])
        expect(offeredSubprotocols([['Origin', 'x']])).toEqual([])
    })

    it('keeps Upgrade and Connection of an upgrade request on its way, and nothing else that is hop-by-hop', () => {
        expect(withoutHopByHopHeaders(clientHandshake, [], true).map(([name]) => name)).toEqual([
            'Host',
            'Upgrade',
            'Connection',
            'Sec-WebSocket-Key',
            'Sec-WebSocket-Version',
            'Sec-WebSocket-Extensions',
            'Sec-WebSocket-Protocol',
            'Sec-WebSocket-Protocol',
            'Origin',
            'Cookie',
            'Cookie',
            'Authorization',
        ])
        // Without the switch an upgrade does not survive, as before
        expect(withoutHopByHopHeaders(clientHandshake).map(([name]) => name)).not.toContain('Upgrade')
    })

    it('passes on to the next hop what is not part of one hop or its handshake', () => {
        expect(withoutHandshakeHeaders(clientHandshake)).toEqual([
            ['Host', 'my-app.hopwire.test'],
            ['Origin', 'https://app.example.test'],
            ['Cookie', 'a=1'],
            ['Cookie', 'b=2'],
            ['Authorization', 'Bearer x'],
        ])
        expect(
            withoutHandshakeHeaders([
                ['Upgrade', 'websocket'],
                ['Connection', 'Upgrade'],
                ['Sec-WebSocket-Accept', 's3pPLMBiTxaQ9kYGzzhZRbK+xOo='],
                ['Sec-WebSocket-Protocol', 'chosen'],
                ['Set-Cookie', 'ws=1'],
                ['Content-Length', '0'],
            ])
        ).toEqual([['Set-Cookie', 'ws=1']])
    })
})

describe('WebSocket close codes and reasons', () => {
    it('knows the codes a close frame may carry', () => {
        for (const code of [1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014, 3000, 4001, 4999]) {
            expect(isSendableCloseCode(code)).toBe(true)
        }
        for (const code of [0, 999, 1004, 1005, 1006, 1015, 1016, 2999, 5000, 1000.5, Number.NaN]) {
            expect(isSendableCloseCode(code)).toBe(false)
        }
        expect(isSendableCloseCode(WS_CLOSE.goingAway)).toBe(true)
        expect(isSendableCloseCode(WS_CLOSE.tryAgainLater)).toBe(true)
        expect(isSendableCloseCode(WS_CLOSE.noStatus)).toBe(false)
        expect(isSendableCloseCode(WS_CLOSE.abnormal)).toBe(false)
    })

    it('counts the bytes of a text as UTF-8', () => {
        expect(utf8ByteLength('')).toBe(0)
        expect(utf8ByteLength('abc')).toBe(3)
        expect(utf8ByteLength('ö')).toBe(2)
        expect(utf8ByteLength('€')).toBe(3)
        expect(utf8ByteLength('😀')).toBe(4)
        expect(utf8ByteLength('a😀ö')).toBe(7)
    })

    it('cuts a reason to what a close frame can carry without splitting a character', () => {
        expect(closeReason('bye')).toBe('bye')
        expect(closeReason('x'.repeat(200))).toBe('x'.repeat(123))
        // 61 two-byte characters are 122 bytes; the next one would be 124
        expect(closeReason('ö'.repeat(100))).toBe('ö'.repeat(61))
        expect(closeReason(`${'x'.repeat(121)}😀`)).toBe('x'.repeat(121))
        expect(utf8ByteLength(closeReason('😀'.repeat(50)))).toBeLessThanOrEqual(WS_CLOSE_REASON_MAX_BYTES)
    })
})

describe('WebSocket in the log and on the socket of the CLI', () => {
    const handshake: CapturedExchange = {
        id: 'h1',
        timestamp: 1,
        serviceName: 'api',
        source: 'public_edge',
        request: { method: 'GET', path: '/chat', headers: clientHandshake, bodyBase64: '', bodyTruncated: false },
        response: {
            status: 101,
            headers: [['Upgrade', 'websocket']],
            bodyBase64: '',
            bodyTruncated: false,
            durationMs: 4,
        },
    }

    it('takes an exchange with status 101 for the handshake of a WebSocket, and it is a valid block of a log', () => {
        expect(isCapturedExchange(handshake)).toBe(true)
        expect(isWebSocketHandshake(handshake)).toBe(true)
        expect(isWebSocketHandshake({ ...handshake, response: { ...handshake.response, status: 200 } })).toBe(false)
        // An upgrade the service refused is an ordinary exchange
        expect(isWebSocketHandshake({ ...handshake, response: { ...handshake.response, status: 403 } })).toBe(false)
    })

    it('has 50 connections per tunnel, 10 of one client address, as the default limits', () => {
        expect([WEBSOCKETS_PER_TUNNEL, WEBSOCKETS_PER_CLIENT]).toEqual([50, 10])
    })

    it('counts every message against the buffer limit, an empty one too, and reports fit into the limit', () => {
        expect(webSocketMessageCost(0)).toBe(WS_MESSAGE_OVERHEAD_BYTES)
        expect(webSocketMessageCost(1000)).toBe(1000 + WS_MESSAGE_OVERHEAD_BYTES)
        // An empty message costs about what its frame takes on the socket of the CLI, not nothing
        const frame = encodeMessage({
            type: 'ws_message',
            reqId: '00000000-0000-4000-8000-000000000000',
            binary: true,
            dataBase64: '',
            first: true,
            final: true,
        })
        expect(WS_MESSAGE_OVERHEAD_BYTES).toBeGreaterThanOrEqual(frame.length)
        // The CLI reports every FLOW_ACK_BYTES: long before empty messages alone could fill the buffer
        expect(FLOW_ACK_BYTES * 2).toBeLessThanOrEqual(WS_BUFFER_LIMIT_BYTES)
        // And the largest message still fits with what it counts for
        expect(webSocketMessageCost(WS_MESSAGE_MAX_BYTES)).toBeLessThanOrEqual(WS_BUFFER_LIMIT_BYTES)
    })

    it('builds the keepalive texts from the value the edge names, and the bare ones without it', () => {
        expect(keepaliveTexts('abc-123')).toEqual({ ping: 'ping abc-123', pong: 'pong abc-123' })
        expect(keepaliveTexts(null)).toEqual({ ping: KEEPALIVE_PING, pong: KEEPALIVE_PONG })
    })
})
