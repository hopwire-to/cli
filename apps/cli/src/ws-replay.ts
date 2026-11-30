import { setTimeout as sleep } from 'node:timers/promises'
import { WebSocket } from 'ws'
import {
    WS_CLOSE,
    WS_REPLAY_GAP_CAP_MS,
    WS_REPLAY_LINGER_MS,
    type CapturedExchange,
    type CapturedWsMessage,
    type HeaderList,
    type WsReplayMessage,
    type WsReplayTiming,
} from '@hopwire/protocol'
import type { Interceptor } from './interceptor.js'
import type { WsCapture } from './ws-capture.js'

/**
 * Replay of a WebSocket (phase 11, spec decision 135): a scripted client, not a deterministic replay. It opens a new
 * WebSocket to the local service through the interceptor (source replay), sends the client's messages in order,
 * keeps the socket open a while for the answers and closes it with 1000. Its handshake is a new 101 exchange and its
 * messages, the service's answers included, are recorded like any others.
 */
export interface WsReplayRequest {
    interceptor: Interceptor
    /** Id of the 101 exchange that is replayed */
    replayOf: string
    path: string
    headers: HeaderList
    messages: WsReplayMessage[]
    timing: WsReplayTiming
}

export interface WsReplayTimings {
    gapCapMs: number
    lingerMs: number
}

const TIMINGS: WsReplayTimings = { gapCapMs: WS_REPLAY_GAP_CAP_MS, lingerMs: WS_REPLAY_LINGER_MS }

/** The recorded client messages of a WebSocket as a replay sends them. */
export function recordedInMessages(messages: CapturedWsMessage[]): WsReplayMessage[] {
    return messages
        .filter((message) => message.direction === 'in')
        .map(({ binary, dataBase64, atMs }) => ({ binary, dataBase64, atMs }))
}

/** The replays of WebSockets that are still running, so a tunnel that stops can end them. */
export class WsReplays {
    private readonly running = new Map<WebSocket, WsCapture>()
    private stopped = false

    constructor(private readonly timings: WsReplayTimings = TIMINGS) {}

    /**
     * Opens the WebSocket and resolves with its handshake as soon as it is in the log: the 101 exchange, or the
     * exchange of the answer when the service refused the upgrade or cannot be reached (a 502). Null when the
     * exchange could not be written to the log. The messages follow on their own.
     */
    async start(request: WsReplayRequest): Promise<CapturedExchange | null> {
        const outcome = await request.interceptor.upgrade({
            path: request.path,
            headers: request.headers,
            source: 'replay',
            replayOf: request.replayOf,
        })
        if (!outcome.accepted) {
            // Read to its end, which is what puts the answer into the log
            for await (const chunk of outcome.response.body) {
                void chunk
            }
            return outcome.response.completed
        }

        const { socket, capture } = outcome
        if (this.stopped) {
            capture.closingBy('hopwire')
            socket.close(WS_CLOSE.goingAway, 'Hopwire stopped')
            return outcome.completed
        }
        this.running.set(socket, capture)
        socket.once('close', () => this.running.delete(socket))
        // The service's answers are recorded by the capture; nobody else reads them
        socket.resume()
        void this.script(socket, capture, request.messages, request.timing)
        return outcome.completed
    }

    /** Ends every replay that still runs, with 1001. */
    stop(): void {
        this.stopped = true
        for (const [socket, capture] of this.running) {
            capture.closingBy('hopwire')
            if (socket.readyState === WebSocket.OPEN) {
                socket.close(WS_CLOSE.goingAway, 'Hopwire stopped')
            } else {
                socket.terminate()
            }
        }
        this.running.clear()
    }

    private async script(
        socket: WebSocket,
        capture: WsCapture,
        messages: WsReplayMessage[],
        timing: WsReplayTiming
    ): Promise<void> {
        const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()))
        const open = (): boolean => socket.readyState === WebSocket.OPEN
        /** Waits, and says whether the socket is still open afterwards */
        const pause = async (ms: number): Promise<boolean> => {
            if (ms > 0) {
                const controller = new AbortController()
                await Promise.race([closed, sleep(ms, undefined, { signal: controller.signal }).catch(() => {})])
                controller.abort()
            }
            return open()
        }

        let previousAt = 0
        for (const message of messages) {
            let gap = 0
            if (timing === 'recorded' && message.atMs !== undefined) {
                gap = Math.min(this.timings.gapCapMs, Math.max(0, message.atMs - previousAt))
                previousAt = message.atMs
            }
            if (!(await pause(gap))) {
                return
            }
            const data = Buffer.from(message.dataBase64, 'base64')
            capture.inbound(data, message.binary)
            socket.send(data, { binary: message.binary })
        }
        if (!(await pause(this.timings.lingerMs))) {
            return
        }
        capture.closingBy('client')
        socket.close(WS_CLOSE.normal)
    }
}
