import {
    getHeader,
    isWebSocketHandshake,
    type CapturedExchange,
    type ExchangeRecord,
    type ExchangeSource,
} from '@hopwire/protocol'
import { redactPath } from './redact.js'

/** One side of an exchange without its headers and body: what a list shows. */
export interface PartSummary {
    contentType: string | null
    /** Bytes of the captured body */
    bytes: number
    /** The body was longer than what was captured */
    truncated: boolean
}

/**
 * An exchange as `GET /api/summaries` lists it and `hopwire mcp` shows it: no headers, no bodies, and the path with
 * sensitive query values redacted.
 */
export interface ExchangeSummary {
    id: string
    index: number
    /** Epoch milliseconds at which the request arrived */
    timestamp: number
    serviceName: string
    source: ExchangeSource
    replayOf: string | null
    method: string
    path: string
    status: number
    durationMs: number
    /** A WebSocket handshake (status 101); its messages are read with hopwire_get_ws_messages */
    websocket: boolean
    request: PartSummary
    response: PartSummary
}

export function summarize({ index, exchange }: Pick<ExchangeRecord, 'index' | 'exchange'>): ExchangeSummary {
    const { request, response } = exchange
    return {
        id: exchange.id,
        index,
        timestamp: exchange.timestamp,
        serviceName: exchange.serviceName,
        source: exchange.source,
        replayOf: exchange.replayOf ?? null,
        method: request.method,
        path: redactPath(request.path),
        status: response.status,
        durationMs: response.durationMs,
        websocket: isWebSocketHandshake(exchange),
        request: partSummary(request),
        response: partSummary(response),
    }
}

function partSummary(part: CapturedExchange['request'] | CapturedExchange['response']): PartSummary {
    return {
        contentType: getHeader(part.headers, 'content-type') ?? null,
        bytes: base64Bytes(part.bodyBase64),
        truncated: part.bodyTruncated,
    }
}

/** Bytes a padded Base64 string decodes to, without decoding it. */
export function base64Bytes(value: string): number {
    const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
    return (value.length / 4) * 3 - padding
}
