import { isHeaderList, type HeaderList } from './headers.js'
import { USAGE_METERS, decodeMeteredSnapshot, type MeteredSnapshot, type UsageMeter } from './plan.js'
import { WS_CLOSE_REASON_MAX_BYTES, utf8ByteLength } from './websocket.js'

/**
 * Frames on the WebSocket between the edge (the tunnel object of a subdomain) and the CLI.
 * One socket carries many concurrent HTTP requests; `reqId` (UUID) ties the
 * frames of one request and its response together.
 *
 * Flow control: a WebSocket has no window per request, and neither side can
 * stop the other from sending. So the receiver of a body reports how many
 * bytes its consumer has taken (`http_response_ack` from the edge for the
 * public client, `http_request_ack` from the CLI for the local service), and
 * a sender waits while FLOW_WINDOW_BYTES are unacknowledged. The counts are
 * totals since the start of the body, in bytes before Base64.
 *
 * Token renewal: the claim on a subdomain lasts as long as the token it was
 * made with, and the edge closes the socket with 4001 when that token
 * expires. A CLI that can get a new token sends it ahead of that moment
 * (`token_renew`); the edge checks it like the token of a connect request
 * and, when it allows the subdomain, lets the socket live as long as the new
 * token and says for how long that is (`token_renewed`). A token the edge
 * does not accept gets no answer, and the socket ends with the old one.
 * These two frames belong to the socket, not to a request: they carry no
 * reqId.
 *
 * WebSocket passthrough: a public client's upgrade travels as `ws_open`, with
 * a reqId like a request. The CLI opens a WebSocket to the local service and
 * answers `ws_accept` once the service answered 101; from then on the reqId
 * names the connection and both sides send `ws_message` and, once, `ws_close`
 * for it. A service that answers anything else, or cannot be reached, is
 * answered the way a request is: with the `http_response_*` frames, so the
 * client gets that status before any upgrade. An upgrade the edge gave up
 * before it was answered is taken back with `http_request_cancel`.
 *
 * A message travels in pieces of at most CHUNK_SIZE_BYTES; `first` and `final`
 * mark its ends, and the pieces of one message are not mixed with other
 * frames of its connection. Neither side can hold a public client back, so
 * the edge counts what it sent for a connection and the CLI reports what the
 * local service took (`ws_ack`, the count since its last report); a
 * connection with more than WS_BUFFER_LIMIT_BYTES on the way is closed. Both
 * count a message as its payload plus WS_MESSAGE_OVERHEAD_BYTES
 * (`webSocketMessageCost`), so empty messages fill the buffer as well.
 */

/** One piece of a WebSocket message, in either direction. */
export interface WsMessageFrame {
    type: 'ws_message'
    reqId: string
    /** False for a text message; its pieces are UTF-8 and may split a character */
    binary: boolean
    dataBase64: string
    first: boolean
    final: boolean
}

/**
 * The connection was closed on the sender's side, with the code and reason of its close frame. 1005 stands for a
 * close frame without a code and 1006 for a connection that ended without one; the receiver closes its end the same
 * way as far as it can.
 */
export interface WsCloseFrame {
    type: 'ws_close'
    reqId: string
    code: number
    reason: string
}

export type EdgeToCliMessage =
    | {
          type: 'http_request_start'
          reqId: string
          method: string
          path: string
          headers: HeaderList
          hasBody: boolean
      }
    | { type: 'http_request_chunk'; reqId: string; chunkBase64: string }
    | { type: 'http_request_end'; reqId: string }
    /** The public client has taken this many bytes of the response body so far */
    | { type: 'http_response_ack'; reqId: string; bytes: number }
    /** The edge gave the request up (the client went away, or it timed out); it takes no more frames for it */
    | { type: 'http_request_cancel'; reqId: string }
    /** The token sent with `token_renew` was accepted: the socket now lasts this many milliseconds from now */
    | { type: 'token_renewed'; expiresInMs: number }
    /** A public client asks for a WebSocket; `headers` are the request's, with Upgrade and the handshake headers */
    | { type: 'ws_open'; reqId: string; path: string; headers: HeaderList }
    | WsMessageFrame
    | WsCloseFrame
    /**
     * The organisation of the tunnel has used a daily limit of its plan: public requests are answered 429 until
     * 00:00 UTC, which is `resetsInMs` from now. Sent once per meter and day
     */
    | LimitReachedFrame
    /**
     * The organisation's metered usage this month changed (sent at most once a minute while it draws from its
     * monthly budget). Belongs to the socket, like token_renewed
     */
    | MeteredUsageFrame

/**
 * See EdgeToCliMessage. `meter` is `cap` when the organisation reached its metered usage cap for the month: what is
 * beyond the daily limits is answered 429, and the daily limits come back at 00:00 UTC, `resetsInMs` from now.
 * Sent once per meter and day, the cap once per month and tunnel.
 */
export interface LimitReachedFrame {
    type: 'limit_reached'
    meter: UsageMeter | 'cap'
    resetsInMs: number
    /** With `cap`: what is used up is a signup credit, not a cap the owner set */
    credit?: true
}

/** See EdgeToCliMessage. */
export interface MeteredUsageFrame extends MeteredSnapshot {
    type: 'metered_usage'
}

export type CliToEdgeMessage =
    | { type: 'http_response_start'; reqId: string; status: number; headers: HeaderList }
    | { type: 'http_response_chunk'; reqId: string; chunkBase64: string }
    | { type: 'http_response_end'; reqId: string }
    | { type: 'http_response_error'; reqId: string; status: number; message: string }
    /** The local service has taken this many bytes of the request body so far */
    | { type: 'http_request_ack'; reqId: string; bytes: number }
    /** A newer token for the subdomain of this socket, sent before the one in use expires */
    | { type: 'token_renew'; token: string }
    /**
     * The local service answered the upgrade with 101. `protocol` is the subprotocol it chose, null for none;
     * `headers` are what it set next to its handshake (Set-Cookie and the like), for the 101 the client gets
     */
    | { type: 'ws_accept'; reqId: string; protocol: string | null; headers: HeaderList }
    | WsMessageFrame
    | WsCloseFrame
    /** The local service has taken this many more bytes of the connection's messages since the last report */
    | { type: 'ws_ack'; reqId: string; bytes: number }

/** A frame that is not valid JSON or does not match the protocol. */
export class ProtocolError extends Error {
    constructor(message: string) {
        super(message)
        this.name = 'ProtocolError'
    }
}

export function encodeMessage(message: EdgeToCliMessage | CliToEdgeMessage): string {
    return JSON.stringify(message)
}

export function decodeEdgeToCliMessage(text: string): EdgeToCliMessage {
    const frame = parseFrame(text)
    if (frame.type === 'token_renewed') {
        return { type: 'token_renewed', expiresInMs: durationField(frame, 'expiresInMs') }
    }
    if (frame.type === 'limit_reached') {
        const meter = frame.meter
        if (typeof meter !== 'string' || !([...USAGE_METERS, 'cap'] as readonly string[]).includes(meter)) {
            throw new ProtocolError('Frame field meter must be requests, bytes, inflight or cap')
        }
        return {
            type: 'limit_reached',
            meter: meter as UsageMeter | 'cap',
            resetsInMs: durationField(frame, 'resetsInMs'),
            ...(frame.credit === true ? { credit: true as const } : {}),
        }
    }
    if (frame.type === 'metered_usage') {
        const metered = decodeMeteredSnapshot(frame)
        if (metered === null) {
            throw new ProtocolError('Frame metered_usage needs month, currency, costMinor, capMinor and capped')
        }
        return { type: 'metered_usage', ...metered }
    }
    const reqId = stringField(frame, 'reqId')

    switch (frame.type) {
        case 'http_request_start':
            return {
                type: 'http_request_start',
                reqId,
                method: stringField(frame, 'method'),
                path: stringField(frame, 'path'),
                headers: headersField(frame),
                hasBody: booleanField(frame, 'hasBody'),
            }
        case 'http_request_chunk':
            return { type: 'http_request_chunk', reqId, chunkBase64: stringField(frame, 'chunkBase64') }
        case 'http_request_end':
            return { type: 'http_request_end', reqId }
        case 'http_response_ack':
            return { type: 'http_response_ack', reqId, bytes: byteCountField(frame) }
        case 'http_request_cancel':
            return { type: 'http_request_cancel', reqId }
        case 'ws_open':
            return { type: 'ws_open', reqId, path: stringField(frame, 'path'), headers: headersField(frame) }
        case 'ws_message':
            return wsMessageFrame(frame, reqId)
        case 'ws_close':
            return wsCloseFrame(frame, reqId)
        default:
            throw new ProtocolError('Unknown edge frame type')
    }
}

export function decodeCliToEdgeMessage(text: string): CliToEdgeMessage {
    const frame = parseFrame(text)
    if (frame.type === 'token_renew') {
        return { type: 'token_renew', token: stringField(frame, 'token') }
    }
    const reqId = stringField(frame, 'reqId')

    switch (frame.type) {
        case 'http_response_start':
            return {
                type: 'http_response_start',
                reqId,
                status: statusField(frame),
                headers: headersField(frame),
            }
        case 'http_response_chunk':
            return { type: 'http_response_chunk', reqId, chunkBase64: stringField(frame, 'chunkBase64') }
        case 'http_response_end':
            return { type: 'http_response_end', reqId }
        case 'http_response_error':
            return {
                type: 'http_response_error',
                reqId,
                status: statusField(frame),
                message: stringField(frame, 'message'),
            }
        case 'http_request_ack':
            return { type: 'http_request_ack', reqId, bytes: byteCountField(frame) }
        case 'ws_accept':
            return { type: 'ws_accept', reqId, protocol: subprotocolField(frame), headers: headersField(frame) }
        case 'ws_message':
            return wsMessageFrame(frame, reqId)
        case 'ws_close':
            return wsCloseFrame(frame, reqId)
        case 'ws_ack':
            return { type: 'ws_ack', reqId, bytes: byteCountField(frame) }
        default:
            throw new ProtocolError('Unknown CLI frame type')
    }
}

type Frame = Record<string, unknown>

function parseFrame(text: string): Frame {
    let parsed: unknown
    try {
        parsed = JSON.parse(text)
    } catch {
        throw new ProtocolError('Frame is not valid JSON')
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new ProtocolError('Frame is not an object')
    }
    return parsed as Frame
}

function stringField(frame: Frame, name: string): string {
    const value = frame[name]
    if (typeof value !== 'string') {
        throw new ProtocolError(`Frame field ${name} must be a string`)
    }
    return value
}

function booleanField(frame: Frame, name: string): boolean {
    const value = frame[name]
    if (typeof value !== 'boolean') {
        throw new ProtocolError(`Frame field ${name} must be a boolean`)
    }
    return value
}

function statusField(frame: Frame): number {
    const value = frame.status
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 100 || value > 599) {
        throw new ProtocolError('Frame field status must be an HTTP status code')
    }
    return value
}

function byteCountField(frame: Frame): number {
    const value = frame.bytes
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new ProtocolError('Frame field bytes must be a byte count')
    }
    return value
}

function durationField(frame: Frame, name: string): number {
    const value = frame[name]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new ProtocolError(`Frame field ${name} must be a number of milliseconds`)
    }
    return value
}

function wsMessageFrame(frame: Frame, reqId: string): WsMessageFrame {
    return {
        type: 'ws_message',
        reqId,
        binary: booleanField(frame, 'binary'),
        dataBase64: stringField(frame, 'dataBase64'),
        first: booleanField(frame, 'first'),
        final: booleanField(frame, 'final'),
    }
}

function wsCloseFrame(frame: Frame, reqId: string): WsCloseFrame {
    const code = frame.code
    if (typeof code !== 'number' || !Number.isInteger(code) || code < 1000 || code > 4999) {
        throw new ProtocolError('Frame field code must be a WebSocket close code')
    }
    const reason = stringField(frame, 'reason')
    if (utf8ByteLength(reason) > WS_CLOSE_REASON_MAX_BYTES) {
        throw new ProtocolError('Frame field reason is longer than a close frame can carry')
    }
    return { type: 'ws_close', reqId, code, reason }
}

/** A subprotocol is an HTTP token; null says that the service chose none. */
function subprotocolField(frame: Frame): string | null {
    const value = frame.protocol
    if (value === null) {
        return null
    }
    if (typeof value !== 'string' || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(value)) {
        throw new ProtocolError('Frame field protocol must be a subprotocol name or null')
    }
    return value
}

function headersField(frame: Frame): HeaderList {
    const value = frame.headers
    if (!isHeaderList(value)) {
        throw new ProtocolError('Frame field headers must be a list of [name, value] pairs')
    }
    return value
}
