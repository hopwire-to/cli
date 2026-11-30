import type { WebSocket } from 'ws'
import {
    WS_BATCH_INTERVAL_MS,
    WS_BATCH_MAX_BYTES,
    WS_BATCH_MAX_MESSAGES,
    WS_MESSAGES_KIND,
    WS_MESSAGE_CAPTURE_LIMIT_BYTES,
    WS_SESSION_CAPTURE_LIMIT_BYTES,
    WS_SESSION_CAPTURE_LIMIT_MESSAGES,
    closeReason,
    type CapturedExchange,
    type CapturedWsClose,
    type CapturedWsMessage,
    type CapturedWsMessages,
    type WsClosedBy,
    type WsDirection,
} from '@hopwire/protocol'
import { onceClosed } from './websocket.js'

/**
 * Records the messages of one WebSocket (phase 11, spec decision 135) on the socket to the local service, the one
 * place every message passes whichever plane the client came from. What the service sends is seen on the socket
 * itself; what the client sends is reported by whoever sends it on (`inbound`). Messages are written to the log in
 * batches after the 101 exchange, and a last batch carries the close. Recording copies at most the capture limit of a
 * message and never holds one back.
 */
export interface WsCapture {
    /** A message of the client, on its way to the local service; called right before it is sent there */
    inbound(data: Buffer, binary: boolean): void
    /**
     * Who is ending the WebSocket, said by whoever closes the socket to the local service. The first word counts;
     * without one a close is the service's.
     */
    closingBy(by: WsClosedBy): void
    /** Settles once the last batch is in the log or was given up. Never rejects. */
    readonly finished: Promise<void>
}

/** A WebSocket whose messages are not recorded (--no-ws-capture, capture.websocket false). */
export const NO_WS_CAPTURE: WsCapture = {
    inbound() {},
    closingBy() {},
    finished: Promise.resolve(),
}

export interface WsCaptureLimits {
    messageBytes: number
    sessionBytes: number
    sessionMessages: number
    batchIntervalMs: number
    batchBytes: number
    batchMessages: number
}

export const WS_CAPTURE_LIMITS: WsCaptureLimits = {
    messageBytes: WS_MESSAGE_CAPTURE_LIMIT_BYTES,
    sessionBytes: WS_SESSION_CAPTURE_LIMIT_BYTES,
    sessionMessages: WS_SESSION_CAPTURE_LIMIT_MESSAGES,
    batchIntervalMs: WS_BATCH_INTERVAL_MS,
    batchBytes: WS_BATCH_MAX_BYTES,
    batchMessages: WS_BATCH_MAX_MESSAGES,
}

export interface WsCaptureOptions {
    /** The socket to the local service, open; its listeners are attached here before anybody resumes it */
    socket: WebSocket
    /** Id of the 101 exchange */
    exchangeId: string
    /** Settles once the 101 exchange is in the log, with null when it is not: then nothing is written */
    handshake: Promise<CapturedExchange | null>
    append: (block: CapturedWsMessages) => Promise<void>
    onLogError?: (error: unknown) => void
    limits?: WsCaptureLimits
}

export function captureWebSocket(options: WsCaptureOptions): WsCapture {
    const { socket, exchangeId } = options
    const limits = options.limits ?? WS_CAPTURE_LIMITS
    const startedAt = performance.now()

    let waiting: CapturedWsMessage[] = []
    let waitingBytes = 0
    let seq = 0
    let capturedBytes = 0
    let capturedMessages = 0
    let omittedMessages = 0
    let omittedBytes = 0
    let closedBy: WsClosedBy | null = null
    let timer: NodeJS.Timeout | null = null
    let ended = false

    // Batches are written one after the other and only once the 101 exchange is in the log
    let logged = false
    let writing: Promise<void> = options.handshake.then(
        (exchange) => {
            logged = exchange !== null
        },
        () => {}
    )

    const write = (close?: CapturedWsClose): void => {
        if (timer !== null) {
            clearTimeout(timer)
            timer = null
        }
        const block: CapturedWsMessages = {
            kind: WS_MESSAGES_KIND,
            exchangeId,
            seq,
            messages: waiting,
            ...(close === undefined ? {} : { close }),
        }
        seq += 1
        waiting = []
        waitingBytes = 0
        writing = writing.then(async () => {
            if (!logged) {
                return
            }
            try {
                await options.append(block)
            } catch (error) {
                options.onLogError?.(error)
            }
        })
    }

    const record = (direction: WsDirection, data: Buffer, binary: boolean): void => {
        if (ended) {
            return
        }
        const captured = Math.min(data.byteLength, limits.messageBytes)
        if (capturedMessages >= limits.sessionMessages || capturedBytes + captured > limits.sessionBytes) {
            // Past a limit of the session: still carried in full, only counted
            omittedMessages += 1
            omittedBytes += data.byteLength
            return
        }
        capturedMessages += 1
        capturedBytes += captured
        waiting.push({
            atMs: Math.round(performance.now() - startedAt),
            direction,
            binary,
            dataBase64: data.subarray(0, captured).toString('base64'),
            length: data.byteLength,
            truncated: captured < data.byteLength,
        })
        waitingBytes += captured
        if (waiting.length >= limits.batchMessages || waitingBytes >= limits.batchBytes) {
            write()
        } else if (timer === null) {
            timer = setTimeout(() => {
                timer = null
                if (waiting.length > 0) {
                    write()
                }
            }, limits.batchIntervalMs)
            timer.unref()
        }
    }

    socket.on('message', (data: Buffer, isBinary: boolean) => record('out', toBuffer(data), isBinary))

    let finish: () => void = () => {}
    const finished = new Promise<void>((resolve) => {
        finish = resolve
    })
    onceClosed(socket, (code, reason) => {
        ended = true
        write({
            code,
            reason: closeReason(reason),
            by: closedBy ?? 'service',
            omittedMessages,
            omittedBytes,
        })
        void writing.then(finish)
    })

    return {
        inbound(data, binary) {
            record('in', data, binary)
        },
        closingBy(by) {
            closedBy ??= by
        },
        finished,
    }
}

function toBuffer(data: Buffer | ArrayBuffer | Buffer[]): Buffer {
    if (Buffer.isBuffer(data)) {
        return data
    }
    return Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data)
}
