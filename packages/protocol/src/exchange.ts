import { BODY_CAPTURE_LIMIT_BYTES } from './constants.js'
import { isHeaderList, type HeaderList } from './headers.js'

/**
 * Where a request entered the interceptor. `local` is the CLI's own loopback
 * listener; the other three are the planes from the spec.
 */
export const EXCHANGE_SOURCES = ['public_edge', 'p2p_peer', 'replay', 'local'] as const

export type ExchangeSource = (typeof EXCHANGE_SOURCES)[number]

/** One completed HTTP exchange, stored as one JSON block in the Hypercore traffic log. */
export interface CapturedExchange {
    /** UUID */
    id: string
    /** Epoch milliseconds at which the request arrived */
    timestamp: number
    serviceName: string
    source: ExchangeSource
    /** Id of the exchange a replay was made from; only set when the source is `replay` */
    replayOf?: string
    /**
     * Set by a sharer started with --allow-agents (spec decision 140): a teammate's coding agent may read this
     * exchange (hopwire watch --agent). Never false: absent means not allowed. CLIs before 0.1.5 ignore it
     */
    agents?: true
    request: {
        method: string
        /** Path including the query string */
        path: string
        headers: HeaderList
        /** At most BODY_CAPTURE_LIMIT_BYTES of the body */
        bodyBase64: string
        /** True when the body was longer than the captured part */
        bodyTruncated: boolean
    }
    response: {
        status: number
        headers: HeaderList
        bodyBase64: string
        bodyTruncated: boolean
        durationMs: number
    }
}

/** Padded Base64 as the log and the frames carry it. Written without a repeated group, so megabytes are checked in linear time. */
export function isBase64(value: string): boolean {
    return value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value)
}

/** Longest `bodyBase64` an exchange can carry: the capture limit after encoding. */
const BODY_BASE64_MAX_LENGTH = 4 * Math.ceil(BODY_CAPTURE_LIMIT_BYTES / 3)

/**
 * Upper bounds of the other fields of a block from a teammate's log, in UTF-16 code units. They lie far above what
 * the interceptor writes (a UUID, a service name of at most 255 bytes, what an HTTP parser takes as a request head)
 * and keep a changed client from putting megabytes into the fields a watcher indexes and lists.
 */
export const CAPTURED_ID_MAX_LENGTH = 128
export const CAPTURED_SERVICE_NAME_MAX_LENGTH = 255
export const CAPTURED_METHOD_MAX_LENGTH = 64
export const CAPTURED_PATH_MAX_LENGTH = 64 * 1024
/** Names and values of all headers of one side together */
export const CAPTURED_HEADERS_MAX_LENGTH = 1024 * 1024

/**
 * Whether a value read from a traffic log has the shape of a CapturedExchange.
 * A log replicated from a teammate is written by another machine, so every
 * block of it is checked before it is listed, printed or replayed.
 */
export function isCapturedExchange(value: unknown): value is CapturedExchange {
    if (!isRecord(value)) {
        return false
    }
    const { id, timestamp, serviceName, source, replayOf, agents, request, response } = value
    return (
        typeof id === 'string' &&
        id !== '' &&
        id.length <= CAPTURED_ID_MAX_LENGTH &&
        typeof timestamp === 'number' &&
        Number.isFinite(timestamp) &&
        typeof serviceName === 'string' &&
        serviceName.length <= CAPTURED_SERVICE_NAME_MAX_LENGTH &&
        EXCHANGE_SOURCES.some((known) => known === source) &&
        (replayOf === undefined || (typeof replayOf === 'string' && replayOf.length <= CAPTURED_ID_MAX_LENGTH)) &&
        (agents === undefined || agents === true) &&
        isRecord(request) &&
        typeof request.method === 'string' &&
        request.method.length <= CAPTURED_METHOD_MAX_LENGTH &&
        typeof request.path === 'string' &&
        request.path.length <= CAPTURED_PATH_MAX_LENGTH &&
        isCapturedBody(request) &&
        isRecord(response) &&
        typeof response.status === 'number' &&
        Number.isInteger(response.status) &&
        response.status >= 100 &&
        response.status <= 999 &&
        typeof response.durationMs === 'number' &&
        Number.isFinite(response.durationMs) &&
        response.durationMs >= 0 &&
        isCapturedBody(response)
    )
}

function isCapturedBody(part: Record<string, unknown>): boolean {
    return (
        isHeaderList(part.headers) &&
        part.headers.reduce((length, [name, value]) => length + name.length + value.length, 0) <=
            CAPTURED_HEADERS_MAX_LENGTH &&
        typeof part.bodyBase64 === 'string' &&
        part.bodyBase64.length <= BODY_BASE64_MAX_LENGTH &&
        isBase64(part.bodyBase64) &&
        typeof part.bodyTruncated === 'boolean'
    )
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}
