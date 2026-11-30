import type { CapturedExchange, CapturedWsMessages } from '@hopwire/protocol'
import { bytesToBase64, textToBase64 } from '../../src/lib/body'
import { exchange } from '../fixtures'

/** The opening handshake of a WebSocket as the log holds it: a GET answered with 101 */
export function handshake(): CapturedExchange {
    const base = exchange({ path: '/socket', timestamp: 2_000 })
    return {
        ...base,
        request: {
            ...base.request,
            method: 'GET',
            headers: [
                ['Host', '127.0.0.1:4041'],
                ['Connection', 'Upgrade'],
                ['Upgrade', 'websocket'],
            ],
        },
        response: {
            ...base.response,
            status: 101,
            headers: [
                ['Connection', 'Upgrade'],
                ['Upgrade', 'websocket'],
            ],
        },
    }
}

/** An exchange whose request body the log kept only in part */
export function truncated(body: string): CapturedExchange {
    const base = exchange({ path: '/upload', body })
    return { ...base, request: { ...base.request, bodyTruncated: true } }
}

/** An exchange with a binary request body */
export function binary(truncatedBody: boolean): CapturedExchange {
    const base = exchange({ path: '/image' })
    return {
        ...base,
        request: {
            ...base.request,
            headers: [['Content-Type', 'application/octet-stream']],
            bodyBase64: bytesToBase64(new Uint8Array([0, 255, 1, 254, 0, 0, 7])),
            bodyTruncated: truncatedBody,
        },
    }
}

export const JSON_BODY = textToBase64('{"ok":true,"n":1}')

/** The recorded messages of the handshake above: a greeting, a text and a binary message both ways, the close */
export function wsBlocks(options: { truncatedIn?: boolean } = {}): CapturedWsMessages[] {
    const text = (atMs: number, direction: 'in' | 'out', value: string) => ({
        atMs,
        direction,
        binary: false,
        dataBase64: textToBase64(value),
        length: new TextEncoder().encode(value).length,
        truncated: false,
    })
    const bytes = (atMs: number, direction: 'in' | 'out') => ({
        atMs,
        direction,
        binary: true,
        dataBase64: bytesToBase64(new Uint8Array([0, 1, 255])),
        length: 3,
        truncated: false,
    })
    const big = options.truncatedIn === true
    return [
        {
            kind: 'ws_messages',
            exchangeId: 'handshake',
            seq: 0,
            messages: [
                text(1, 'out', '{"hello":1}'),
                big
                    ? { ...text(20, 'in', 'a'.repeat(10)), length: 204_800, truncated: true }
                    : text(20, 'in', 'ping one'),
            ],
        },
        {
            kind: 'ws_messages',
            exchangeId: 'handshake',
            seq: 1,
            messages: [text(21, 'out', 'ping one'), bytes(40, 'in'), bytes(41, 'out')],
            close: { code: 4001, reason: 'done', by: 'client', omittedMessages: 2, omittedBytes: 10 },
        },
    ]
}
