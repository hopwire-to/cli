import { Duplex } from 'node:stream'
import type { NoiseStream } from 'hyperdht'
import {
    P2P_FLOW_WINDOW_BYTES,
    decodeP2pFlowMessage,
    encodeP2pFlowMessage,
    type P2pFlowMessage,
} from '@hopwire/protocol'

/** How often a sender that waits for room asks the peer for its read count again. */
const FLOW_PROBE_INTERVAL_MS = 1_000
/**
 * How long a write may wait without any progress towards the peer before the stream is given up: the peer reports no
 * read (a full window waits unread on its side) or the stream takes nothing. Without it a peer that stops reading
 * holds the stream, and whatever feeds it (a request to the local service), for ever.
 */
export const WRITE_STALL_TIMEOUT_MS = 60_000

export interface FlowOptions {
    /** Most bytes that may be unread on the other side before a write waits; the protocol's window unless a test sets it */
    windowBytes?: number
    /** Pause between two probes of a sender that waits for room */
    probeIntervalMs?: number
    /** How long a write may make no progress before the stream is destroyed; WRITE_STALL_TIMEOUT_MS unless a test sets it */
    stallTimeoutMs?: number
}

/** A Duplex that says when a consumer took something out of its read buffer. */
class CountingDuplex extends Duplex {
    onConsumed: () => void = () => {}

    override read(size?: number): unknown {
        const chunk: unknown = super.read(size)
        this.onConsumed()
        return chunk
    }
}

/**
 * Wraps a HyperDHT stream (streamx) into a Node Duplex, so it can be piped to
 * a TCP socket and handed to an http.Server as a connection. An error of the
 * stream never goes unhandled; whoever cares about it listens for `error` or
 * `close`.
 *
 * Backpressure works in both directions and from end to end. A HyperDHT
 * stream has none of its own towards the peer: pausing it only stops it
 * locally while the peer keeps sending. So both sides run the flow control of
 * the protocol package: each reports how many bytes its consumer has read
 * (datagrams next to the stream), and a write waits while a full window is
 * unread on the other side. What arrives is handed to the Duplex at once and
 * waits there for the consumer, so at most one window per stream is held in
 * memory; a peer that sends more than the window allows is cut off.
 */
export function toNodeDuplex(stream: NoiseStream, flow: FlowOptions = {}): Duplex {
    const windowBytes = flow.windowBytes ?? P2P_FLOW_WINDOW_BYTES
    const reportStep = Math.max(1, Math.floor(windowBytes / 4))
    let ended = false

    /** Bytes that arrived from the peer, and the read count the peer was told last */
    let received = 0
    let reported = 0
    /** Bytes written to the peer, and how many of them the peer says its consumer has read */
    let sent = 0
    let peerRead = 0
    /** The write that waits for room on the other side */
    let waiting: (() => void) | null = null
    let probing: NodeJS.Timeout | undefined
    /** Runs while a write waits; every bit of progress starts it anew */
    let stalling: NodeJS.Timeout | undefined
    const stallTimeoutMs = flow.stallTimeoutMs ?? WRITE_STALL_TIMEOUT_MS
    const awaitProgress = (): void => {
        clearTimeout(stalling)
        stalling = setTimeout(() => {
            duplex.destroy(new Error('The peer took nothing of what was sent for too long'))
        }, stallTimeoutMs)
    }

    const tell = (message: P2pFlowMessage): void => {
        stream.trySend(Buffer.from(encodeP2pFlowMessage(message)))
    }
    const reportRead = (always: boolean): void => {
        const read = received - duplex.readableLength
        if (read - reported >= reportStep || (always && read > reported)) {
            reported = read
            tell({ read })
        } else if (always) {
            tell({ read: reported })
        }
    }

    const duplex = new CountingDuplex({
        read(): void {
            // Nothing to ask for: what arrives is pushed at once, and the window is what holds the peer back
        },
        write(chunk: Buffer, _encoding, callback): void {
            let offset = 0
            // Sends as much of the chunk as the window has room for, and the rest when the peer has read on
            const next = (): void => {
                awaitProgress()
                const room = windowBytes - (sent - peerRead)
                if (room <= 0) {
                    waiting = next
                    // The report that makes room can get lost on the way, so it is asked for until it arrives
                    probing = setInterval(() => tell({ probe: true }), flow.probeIntervalMs ?? FLOW_PROBE_INTERVAL_MS)
                    return
                }
                const part = chunk.subarray(offset, offset + room)
                offset += part.byteLength
                sent += part.byteLength
                const then =
                    offset < chunk.byteLength
                        ? next
                        : (): void => {
                              clearTimeout(stalling)
                              callback()
                          }
                if (stream.write(part)) {
                    then()
                } else {
                    stream.once('drain', then)
                }
            }
            next()
        },
        final(callback): void {
            // Finished only when the stream took everything, so nothing written last is cut off
            stream.once('finish', () => callback())
            stream.end()
        },
        destroy(error, callback): void {
            clearInterval(probing)
            clearTimeout(stalling)
            waiting = null
            // After a clean end in both directions the stream closes by itself once everything is flushed
            if (error !== null || !ended || !duplex.writableFinished) {
                stream.destroy(error ?? undefined)
            }
            callback(error)
        },
    })
    duplex.onConsumed = () => reportRead(false)

    stream.on('data', (chunk: Buffer) => {
        received += chunk.byteLength
        duplex.push(chunk)
        if (duplex.readableLength > windowBytes) {
            duplex.destroy(new Error('The peer sent more than the flow control window allows'))
            return
        }
        // A consumer that listens for `data` may have taken the chunk right away, without a call of `read`
        reportRead(false)
    })
    stream.on('message', (datagram: Buffer) => {
        let message: P2pFlowMessage
        try {
            message = decodeP2pFlowMessage(datagram.toString('utf8'))
        } catch {
            return
        }
        if ('probe' in message) {
            reportRead(true)
            return
        }
        // Datagrams arrive in any order; a count beyond what was written is not a count of this stream
        if (message.read <= peerRead || message.read > sent) {
            return
        }
        peerRead = message.read
        if (waiting !== null && sent - peerRead < windowBytes) {
            const send = waiting
            waiting = null
            clearInterval(probing)
            send()
        }
    })
    stream.on('end', () => {
        ended = true
        duplex.push(null)
    })
    stream.on('error', (error: Error) => duplex.destroy(error))
    stream.on('close', () => {
        if (!ended || duplex.readableEnded) {
            duplex.destroy()
            return
        }
        // The peer ended cleanly: what it sent is still read to its end before the wrapper goes away
        duplex.once('end', () => duplex.destroy())
    })
    duplex.on('error', () => {})

    return duplex
}

/** Why `readLine` gave up; `code` tells a slow peer from a wrong one. */
export class LineError extends Error {
    constructor(readonly code: 'timeout' | 'too_long' | 'closed') {
        super(`No line was read (${code})`)
    }
}

/**
 * Reads one line terminated by `\n` from the start of a stream and leaves
 * everything after it in the stream: it takes byte by byte and never more
 * than the line, so the read count of the flow control stays exact. Rejects
 * with LineError when the line (newline included) exceeds `maxBytes`, the
 * stream closes first or the line does not arrive in time, and with the
 * stream's own error when it fails.
 */
export function readLine(stream: Duplex, maxBytes: number, timeoutMs: number): Promise<string> {
    return new Promise((resolve, reject) => {
        const line = Buffer.alloc(maxBytes)
        let length = 0

        const done = (settle: () => void): void => {
            clearTimeout(timer)
            stream.off('readable', onReadable)
            stream.off('end', onClosed)
            stream.off('close', onClosed)
            stream.off('error', onError)
            settle()
        }
        const onClosed = (): void => done(() => reject(new LineError('closed')))
        const onError = (error: Error): void => done(() => reject(error))
        const onReadable = (): void => {
            for (;;) {
                const byte = (stream.read(1) as Buffer | null)?.[0]
                if (byte === undefined) {
                    return
                }
                if (byte === 0x0a) {
                    done(() => resolve(line.subarray(0, length).toString('utf8')))
                    return
                }
                line[length] = byte
                length += 1
                if (length >= maxBytes) {
                    done(() => reject(new LineError('too_long')))
                    return
                }
            }
        }
        const timer = setTimeout(() => done(() => reject(new LineError('timeout'))), timeoutMs)

        stream.on('readable', onReadable)
        stream.on('end', onClosed)
        stream.on('close', onClosed)
        stream.on('error', onError)
        onReadable()
    })
}
