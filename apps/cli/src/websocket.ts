import { WebSocket } from 'ws'
import { FLOW_WINDOW_BYTES, WS_CLOSE, closeReason, isSendableCloseCode } from '@hopwire/protocol'

/**
 * What the pieces of the CLI that carry a WebSocket share: how one end is
 * closed the way the other one was, and how two sockets on this machine are
 * joined.
 */

/**
 * How long a socket may stay open after this side sent its close frame and the other side did not answer with its
 * own. Also what keeps a shutdown from waiting for a peer that is gone.
 */
export const WS_CLOSE_TIMEOUT_MS = 2_000

/** Unsent bytes at which the sender on the other side of a joined pair is held back, and the level it resumes at. */
const HIGH_WATER_BYTES = FLOW_WINDOW_BYTES
const LOW_WATER_BYTES = HIGH_WATER_BYTES / 2

/**
 * Closes a socket with the code and reason its other end was closed with. A close frame without a code (1005) is
 * answered with one without a code. A connection that ended without a close frame (1006), or with a code no close
 * frame may carry, is ended the same way here: dropped, so this end reports 1006 as well.
 */
export function closeLike(socket: WebSocket, code: number, reason: string): void {
    if (socket.readyState === WebSocket.CONNECTING) {
        socket.terminate()
        return
    }
    if (socket.readyState !== WebSocket.OPEN) {
        return
    }
    if (code === WS_CLOSE.noStatus) {
        socket.close()
    } else if (isSendableCloseCode(code)) {
        socket.close(code, closeReason(reason))
    } else {
        socket.terminate()
    }
}

/** What a joined pair reports about what it carries from one socket to the other. */
export interface JoinTap {
    /** A message of `from`, right before it is sent on the other socket */
    message?(from: WebSocket, data: Buffer, isBinary: boolean): void
    /** `from` closed, right before the other socket is closed like it */
    closed?(from: WebSocket): void
}

/**
 * Joins two open WebSockets on this machine: every text and binary message of one is sent on the other, unchanged,
 * and a close on one closes the other with the same code and reason. A side that sends faster than the other takes
 * is held back (its socket is not read while more than a window waits to be written), so nothing piles up here.
 */
export function joinWebSockets(a: WebSocket, b: WebSocket, tap: JoinTap = {}): void {
    carry(a, b, tap)
    carry(b, a, tap)
}

/**
 * The close code a socket ended itself with when what it received broke the protocol: a message above the limit
 * (1009), text that is not UTF-8 (1007), a malformed frame (1002). Such a socket reports its close as 1006, because
 * it stops reading before the peer's close frame arrives; null for any other error.
 */
export function closeCodeOfError(error: unknown): number | null {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
    if (typeof code !== 'string' || !code.startsWith('WS_ERR_')) {
        return null
    }
    if (code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH' || code === 'WS_ERR_UNSUPPORTED_DATA_PAYLOAD_LENGTH') {
        return WS_CLOSE.messageTooBig
    }
    return code === 'WS_ERR_INVALID_UTF8' ? 1007 : 1002
}

/**
 * Calls `onClose` once with the code and reason a socket ended with. A socket that ended itself over what it
 * received reports the code it sent instead of 1006.
 */
export function onceClosed(socket: WebSocket, onClose: (code: number, reason: string) => void): void {
    let ownCode: number | null = null
    // The close that follows an error is what is acted on
    socket.on('error', (error: Error) => {
        ownCode ??= closeCodeOfError(error)
    })
    socket.once('close', (code: number, reason: Buffer) => {
        if (code === WS_CLOSE.abnormal && ownCode !== null) {
            onClose(ownCode, '')
        } else {
            onClose(code, reason.toString('utf8'))
        }
    })
}

function carry(from: WebSocket, to: WebSocket, tap: JoinTap): void {
    from.on('message', (data: Buffer, isBinary: boolean) => {
        if (to.readyState !== WebSocket.OPEN) {
            return
        }
        tap.message?.(from, data, isBinary)
        to.send(data, { binary: isBinary }, () => {
            if (from.isPaused && to.bufferedAmount <= LOW_WATER_BYTES) {
                from.resume()
            }
        })
        if (to.bufferedAmount > HIGH_WATER_BYTES) {
            from.pause()
        }
    })
    onceClosed(from, (code, reason) => {
        tap.closed?.(from)
        closeLike(to, code, reason)
    })
    // A sender that was held back for this socket must still learn that the connection is over
    to.once('close', () => from.resume())
}
