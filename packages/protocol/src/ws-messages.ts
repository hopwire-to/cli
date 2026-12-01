import { CAPTURED_ID_MAX_LENGTH, isBase64, type CapturedExchange } from './exchange.js'
import { WS_CLOSE_REASON_MAX_BYTES } from './websocket.js'
import type { CapturedLogEntries } from './log-entries.js'

/**
 * Recorded WebSocket messages (phase 11, spec decision 135). The handshake of a WebSocket stays one exchange with
 * status 101; its messages follow in the same traffic log as blocks of their own kind, each a batch of messages of
 * one WebSocket that names the id of its 101 exchange. The last batch carries the close.
 */

/** Payload of one message that is copied into the log; the rest is flagged as truncated. */
export const WS_MESSAGE_CAPTURE_LIMIT_BYTES = 64 * 1024
/** Captured payload of one WebSocket after which its messages are only counted. */
export const WS_SESSION_CAPTURE_LIMIT_BYTES = 2 * 1024 * 1024
/** Messages of one WebSocket after which they are only counted. */
export const WS_SESSION_CAPTURE_LIMIT_MESSAGES = 10_000
/** A batch is written this long after its first message at the latest. */
export const WS_BATCH_INTERVAL_MS = 250
/** A batch is written as soon as this much captured payload (before Base64) waits. */
export const WS_BATCH_MAX_BYTES = 64 * 1024
/** A batch is written as soon as this many messages wait. */
export const WS_BATCH_MAX_MESSAGES = 500
/** A replay with recorded timing waits at most this long between two messages. */
export const WS_REPLAY_GAP_CAP_MS = 5_000
/** A replay keeps its WebSocket open this long after the last message, for the answers. */
export const WS_REPLAY_LINGER_MS = 5_000

/** The `kind` of a block of recorded messages. An exchange has no `kind`. */
export const WS_MESSAGES_KIND = 'ws_messages'

/** `in` goes from the client to the local service, `out` from the local service to the client. */
export type WsDirection = 'in' | 'out'

/** Who ended a WebSocket: its client, the local service, or Hopwire itself (it stopped, or a limit was hit). */
export type WsClosedBy = 'client' | 'service' | 'hopwire'

export interface CapturedWsMessage {
    /** Milliseconds since the 101 */
    atMs: number
    direction: WsDirection
    binary: boolean
    /** At most WS_MESSAGE_CAPTURE_LIMIT_BYTES of the payload, text as its UTF-8 bytes */
    dataBase64: string
    /** Full length of the payload in bytes */
    length: number
    /** True when only the first WS_MESSAGE_CAPTURE_LIMIT_BYTES are captured */
    truncated: boolean
}

export interface CapturedWsClose {
    code: number
    reason: string
    by: WsClosedBy
    /** Messages past the session limits: carried, not captured */
    omittedMessages: number
    omittedBytes: number
}

/** One block of recorded messages of one WebSocket. */
export interface CapturedWsMessages {
    kind: typeof WS_MESSAGES_KIND
    /** Id of the 101 exchange of the WebSocket */
    exchangeId: string
    /** Position of this batch within its WebSocket, from 0 */
    seq: number
    messages: CapturedWsMessage[]
    /** Only on the last batch */
    close?: CapturedWsClose
}

/** What a block of a traffic log can be. */
export type LogBlock = CapturedExchange | CapturedWsMessages | CapturedLogEntries

const MESSAGE_BASE64_MAX_LENGTH = 4 * Math.ceil(WS_MESSAGE_CAPTURE_LIMIT_BYTES / 3)
/**
 * Captured payload one block may hold: a batch is written once WS_BATCH_MAX_BYTES wait, so the message that crossed
 * the line can add at most one more capture limit.
 */
const BLOCK_PAYLOAD_MAX_BYTES = WS_BATCH_MAX_BYTES + WS_MESSAGE_CAPTURE_LIMIT_BYTES
const WS_CLOSED_BY: readonly WsClosedBy[] = ['client', 'service', 'hopwire']

/** Bytes a padded Base64 text decodes to. */
export function base64DecodedLength(value: string): number {
    const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
    return (value.length / 4) * 3 - padding
}

/**
 * Whether a block read from a traffic log is a batch of recorded WebSocket messages. A teammate's log is written by
 * another machine, so its blocks are checked like exchanges: shape, bounded lengths and a payload that fits its
 * length and truncation flag.
 */
export function isCapturedWsMessages(value: unknown): value is CapturedWsMessages {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false
    }
    const { kind, exchangeId, seq, messages, close } = value as Record<string, unknown>
    if (
        kind !== WS_MESSAGES_KIND ||
        typeof exchangeId !== 'string' ||
        exchangeId === '' ||
        exchangeId.length > CAPTURED_ID_MAX_LENGTH ||
        !isCount(seq) ||
        !Array.isArray(messages) ||
        messages.length > WS_BATCH_MAX_MESSAGES
    ) {
        return false
    }
    let payload = 0
    for (const message of messages as unknown[]) {
        if (!isCapturedWsMessage(message)) {
            return false
        }
        payload += base64DecodedLength(message.dataBase64)
    }
    return payload <= BLOCK_PAYLOAD_MAX_BYTES && (close === undefined || isCapturedWsClose(close))
}

function isCapturedWsMessage(value: unknown): value is CapturedWsMessage {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false
    }
    const { atMs, direction, binary, dataBase64, length, truncated } = value as Record<string, unknown>
    if (
        typeof atMs !== 'number' ||
        !Number.isFinite(atMs) ||
        atMs < 0 ||
        (direction !== 'in' && direction !== 'out') ||
        typeof binary !== 'boolean' ||
        typeof dataBase64 !== 'string' ||
        dataBase64.length > MESSAGE_BASE64_MAX_LENGTH ||
        !isBase64(dataBase64) ||
        !isCount(length) ||
        typeof truncated !== 'boolean'
    ) {
        return false
    }
    const captured = base64DecodedLength(dataBase64)
    if (captured > WS_MESSAGE_CAPTURE_LIMIT_BYTES) {
        return false
    }
    return truncated ? captured < length : captured === length
}

function isCapturedWsClose(value: unknown): value is CapturedWsClose {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false
    }
    const { code, reason, by, omittedMessages, omittedBytes } = value as Record<string, unknown>
    return (
        isCount(code) &&
        code <= 4999 &&
        typeof reason === 'string' &&
        reason.length <= WS_CLOSE_REASON_MAX_BYTES &&
        WS_CLOSED_BY.some((known) => known === by) &&
        isCount(omittedMessages) &&
        isCount(omittedBytes)
    )
}

function isCount(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
