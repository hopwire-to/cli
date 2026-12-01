import { isBase64, type CapturedExchange } from './exchange.js'
import { ProtocolError } from './frames.js'
import { isHeaderList, type HeaderList } from './headers.js'
import type { CapturedLogEntries } from './log-entries.js'
import { WS_MESSAGE_MAX_BYTES } from './websocket.js'
import { WS_SESSION_CAPTURE_LIMIT_MESSAGES, base64DecodedLength, type CapturedWsMessages } from './ws-messages.js'

/** `own` is the log this CLI writes; `remote` is a teammate's log that `hopwire watch` replicates. */
export type ExchangeOrigin = 'own' | 'remote'

/** One block of a traffic log as the inspector API and its event stream hand it out. */
export interface ExchangeRecord {
    /** Position of the block in its log */
    index: number
    origin: ExchangeOrigin
    exchange: CapturedExchange
}

/** A block of recorded WebSocket messages as the event stream hands it out (event `ws_messages`). */
export interface WsMessagesRecord {
    /** Position of the block in its log */
    index: number
    origin: ExchangeOrigin
    block: CapturedWsMessages
}

/** Answer of `GET /api/ws-messages/:exchangeId`: the blocks of one WebSocket in seq order. */
export interface WsMessagesPage {
    blocks: CapturedWsMessages[]
    /** True when more blocks follow; ask again with after set to the seq of the last one */
    more: boolean
}

/**
 * A block of log entries as the event stream hands it out (event `log_entries`) and `GET /api/log-entries` answers
 * it (phase 15). It has no index: the entries of a log that is not shared live in a core of their own.
 */
export interface LogEntriesRecord {
    origin: ExchangeOrigin
    block: CapturedLogEntries
}

/**
 * Answer of `GET /api/log-entries`, oldest first. With `exchangeId` each block holds only the entries linked to that
 * exchange; otherwise the newest entries up to `limit`, filtered by `since`, `source` and `contains`.
 */
export interface LogEntriesPage {
    blocks: LogEntriesRecord[]
    /** True when older entries matched than this answer holds */
    more: boolean
}

export type HopwireMode = 'private' | 'public'

export interface InspectorService {
    name: string
    /** Origin of the local service, for example http://127.0.0.1:3000 */
    target: string
    /** Loopback entry point of the service, null when this CLI has none (watch mode) */
    entryUrl: string | null
}

/** Answer of `GET /api/status`. */
export interface InspectorStatus {
    mode: HopwireMode
    services: InspectorService[]
    /**
     * Where replays go, or null when there is no replay target. With several
     * services every exchange is replayed to the target of its own service.
     */
    replayTarget: string | null
    /** Public key of the traffic log shown, as hex */
    logKey: string
    /** Public key of this machine, null while it has no identity */
    peerKey: string | null
    publicUrls: string[]
    /** True when the inspector shows a teammate's log (`hopwire watch`) */
    watching: boolean
}

/** A message a replay of a WebSocket sends to the local service. */
export interface WsReplayMessage {
    binary: boolean
    dataBase64: string
    /**
     * When the recorded message was sent, in milliseconds since the 101: recorded timing keeps the gap to the message
     * before it. A message without it (one added in Edit & Replay) follows the one before it at once
     */
    atMs?: number
}

/** recorded keeps the recorded gaps between the messages (each capped), fast sends them one after the other. */
export type WsReplayTiming = 'recorded' | 'fast'

/**
 * Body of `POST /api/replay/:id`. Omitted fields are taken from the stored exchange. method and bodyBase64 belong to
 * a request, messages and timing to the handshake of a WebSocket (phase 11); path and headers to both.
 */
export interface ReplayOverrides {
    method?: string
    /** Path including the query string */
    path?: string
    headers?: HeaderList
    bodyBase64?: string
    /** The messages sent to the service in place of the recorded in messages */
    messages?: WsReplayMessage[]
    timing?: WsReplayTiming
}

const REPLAY_FIELDS = new Set(['method', 'path', 'headers', 'bodyBase64', 'messages', 'timing'])

/** Checks the shape of a replay request body. Throws ProtocolError naming the offending field. */
export function decodeReplayOverrides(value: unknown): ReplayOverrides {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new ProtocolError('The replay request must be a JSON object')
    }
    const input = value as Record<string, unknown>
    for (const name of Object.keys(input)) {
        if (!REPLAY_FIELDS.has(name)) {
            throw new ProtocolError(`Unknown replay field ${name}`)
        }
    }

    const overrides: ReplayOverrides = {}
    if (input.method !== undefined) {
        if (typeof input.method !== 'string' || input.method === '') {
            throw new ProtocolError('Replay field method must be a non-empty string')
        }
        overrides.method = input.method
    }
    if (input.path !== undefined) {
        if (typeof input.path !== 'string' || !input.path.startsWith('/')) {
            throw new ProtocolError('Replay field path must be a string that starts with /')
        }
        overrides.path = input.path
    }
    if (input.headers !== undefined) {
        if (!isHeaderList(input.headers)) {
            throw new ProtocolError('Replay field headers must be a list of [name, value] pairs')
        }
        overrides.headers = input.headers
    }
    if (input.bodyBase64 !== undefined) {
        if (typeof input.bodyBase64 !== 'string' || !isBase64(input.bodyBase64)) {
            throw new ProtocolError('Replay field bodyBase64 must be Base64')
        }
        overrides.bodyBase64 = input.bodyBase64
    }
    if (input.messages !== undefined) {
        overrides.messages = decodeReplayMessages(input.messages)
    }
    if (input.timing !== undefined) {
        if (input.timing !== 'recorded' && input.timing !== 'fast') {
            throw new ProtocolError('Replay field timing must be recorded or fast')
        }
        overrides.timing = input.timing
    }
    return overrides
}

function decodeReplayMessages(value: unknown): WsReplayMessage[] {
    if (!Array.isArray(value) || value.length > WS_SESSION_CAPTURE_LIMIT_MESSAGES) {
        throw new ProtocolError(
            `Replay field messages must be a list of at most ${WS_SESSION_CAPTURE_LIMIT_MESSAGES} messages`
        )
    }
    return value.map((message: unknown, position) => {
        if (typeof message !== 'object' || message === null || Array.isArray(message)) {
            throw new ProtocolError(`Replay message ${position} must be an object with binary and dataBase64`)
        }
        const { binary, dataBase64, atMs, ...rest } = message as Record<string, unknown>
        if (
            Object.keys(rest).length > 0 ||
            (atMs !== undefined && (typeof atMs !== 'number' || !Number.isFinite(atMs) || atMs < 0)) ||
            typeof binary !== 'boolean' ||
            typeof dataBase64 !== 'string' ||
            !isBase64(dataBase64) ||
            base64DecodedLength(dataBase64) > WS_MESSAGE_MAX_BYTES
        ) {
            throw new ProtocolError(
                `Replay message ${position} must have binary (true or false) and dataBase64 (Base64, at most 1 MiB)`
            )
        }
        return typeof atMs === 'number' ? { binary, dataBase64, atMs } : { binary, dataBase64 }
    })
}
