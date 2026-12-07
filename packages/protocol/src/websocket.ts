import type { CapturedExchange } from './exchange.js'
import { getHeaderValues, withoutHopByHopHeaders, type HeaderList } from './headers.js'

/**
 * WebSocket passthrough. A client's upgrade enters like a request and is
 * answered by the local service: with 101, and the connection then carries
 * messages both ways until one side closes it, or with any other status, which
 * the client gets as an ordinary response. Every hop speaks its own WebSocket
 * handshake (key, version, extensions); what travels from end to end is the
 * path, the other request headers, the subprotocols offered and the one
 * chosen, text and binary messages, and the close code and reason.
 */

/** Client WebSocket connections one public tunnel carries at a time unless the edge is configured otherwise. */
export const WEBSOCKETS_PER_TUNNEL = 50

/** Of those, the ones one client address may hold at a time (open 49), unless the edge is configured otherwise. */
export const WEBSOCKETS_PER_CLIENT = 10

/** A public WebSocket with no message in either direction for this long is closed with 1001 (open 49). */
export const WEBSOCKET_IDLE_MS = 10 * 60 * 1000

/** Largest WebSocket message that is passed through. A longer one ends its connection with code 1009. */
export const WS_MESSAGE_MAX_BYTES = 1024 * 1024

/**
 * Bytes of one WebSocket connection that may wait for a receiver that does not keep up. Where the sender can be
 * held back it is; where it cannot (a public client, the edge), the connection is closed with code 1013 beyond this.
 */
export const WS_BUFFER_LIMIT_BYTES = 4 * 1024 * 1024

/**
 * What one message counts against WS_BUFFER_LIMIT_BYTES on top of its payload: about what its frame and its place in
 * a send queue cost a hop. Without it empty or one-byte messages would count as nothing and could pile up without end.
 */
export const WS_MESSAGE_OVERHEAD_BYTES = 256

/**
 * What a message of a public client counts while it waits for the local service. The edge adds it for every message
 * it sends to the CLI, and the CLI reports the same count in ws_ack once the local service took the message.
 */
export function webSocketMessageCost(payloadBytes: number): number {
    return payloadBytes + WS_MESSAGE_OVERHEAD_BYTES
}

/** A close frame carries at most this many bytes of reason (UTF-8). */
export const WS_CLOSE_REASON_MAX_BYTES = 123

/** The close codes the tunnel itself uses or has to tell apart. */
export const WS_CLOSE = {
    normal: 1000,
    /** The tunnel went away under the connection: the CLI stopped, or its socket to the edge was lost or replaced */
    goingAway: 1001,
    /** Reported for a close frame without a code; never sent */
    noStatus: 1005,
    /** Reported for a connection that ended without a close frame; never sent */
    abnormal: 1006,
    /** The plan's daily in-flight time is used up; the connection is closed by the edge */
    policyViolation: 1008,
    messageTooBig: 1009,
    /** The tunnel could not carry the connection on (a malformed frame) */
    internalError: 1011,
    /** A receiver did not keep up and the buffer for it is full */
    tryAgainLater: 1013,
} as const

/** Whether a request asks for a WebSocket: a GET with `Upgrade: websocket`. Other upgrades are not passed through. */
export function isWebSocketUpgrade(method: string, headers: HeaderList): boolean {
    return (
        method.toUpperCase() === 'GET' &&
        getHeaderValues(headers, 'upgrade').some((value) =>
            value.split(',').some((token) => token.trim().toLowerCase() === 'websocket')
        )
    )
}

/** The subprotocols a client offers, in its order. */
export function offeredSubprotocols(headers: HeaderList): string[] {
    return getHeaderValues(headers, 'sec-websocket-protocol')
        .flatMap((value) => value.split(','))
        .map((name) => name.trim())
        .filter((name) => name !== '')
}

/** Headers that belong to the WebSocket handshake of one hop. Each hop makes its own. */
const HANDSHAKE_HEADERS = [
    'sec-websocket-key',
    'sec-websocket-version',
    'sec-websocket-extensions',
    'sec-websocket-protocol',
    'sec-websocket-accept',
]

/**
 * What of the headers of a handshake goes on to the next hop: everything but the hop-by-hop headers and the ones of
 * the handshake itself. For a request that is Host, Origin, cookies, Authorization and the like; for a 101 it is
 * what the service set next to its handshake, such as Set-Cookie.
 */
export function withoutHandshakeHeaders(headers: HeaderList): HeaderList {
    return withoutHopByHopHeaders(headers, [...HANDSHAKE_HEADERS, 'expect', 'content-length'])
}

/** Whether an endpoint may put this code into a close frame. 1005 and 1006 only describe a close. */
export function isSendableCloseCode(code: number): boolean {
    return (
        Number.isInteger(code) &&
        ((code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) ||
            (code >= 3000 && code <= 4999))
    )
}

/** Bytes a text takes as UTF-8. */
export function utf8ByteLength(text: string): number {
    let bytes = 0
    for (const character of text) {
        const point = character.codePointAt(0) ?? 0
        bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4
    }
    return bytes
}

/** A close reason cut to what a close frame can carry, without splitting a character. */
export function closeReason(reason: string): string {
    let cut = ''
    let bytes = 0
    for (const character of reason) {
        bytes += utf8ByteLength(character)
        if (bytes > WS_CLOSE_REASON_MAX_BYTES) {
            break
        }
        cut += character
    }
    return cut
}

/**
 * Whether an exchange is the opening handshake of a WebSocket: the local service answered 101. Its messages follow in
 * blocks of recorded messages (ws-messages.ts) unless the CLI that wrote the log did not record them.
 */
export function isWebSocketHandshake(exchange: CapturedExchange): boolean {
    return exchange.response.status === 101
}
