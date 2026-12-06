import http from 'node:http'
import {
    INSPECTOR_HEARTBEAT_INTERVAL_MS,
    ProtocolError,
    decodeReplayOverrides,
    getHeader,
    isWebSocketHandshake,
    type CapturedExchange,
    type CapturedWsMessage,
    type ExchangeOrigin,
    type ExchangeRecord,
    type HeaderList,
    type InspectorStatus,
    type LogEntriesPage,
    type LogEntriesRecord,
    type LogLevel,
    type ReplayOverrides,
    type WsMessagesPage,
    type WsMessagesRecord,
} from '@hopwire/protocol'
import { isRedactedHeader } from './agent/redact.js'
import { summarize, type ExchangeSummary } from './agent/summary.js'
import type { Interceptor } from './interceptor.js'
import { InvalidBlockError, type ExchangeLog, type LogEntriesQuery, type LogEntriesSlice } from './log.js'
import { WsReplays, recordedInMessages, type WsReplayTimings } from './ws-replay.js'
import { buildWebhook, sendProblem } from './samples.js'
import { isSignedProvider, type WebhookSecret } from './signature.js'

/**
 * The inspector API: every route under /api, for the inspector on 127.0.0.1 and for the agent socket of a tunnel
 * with the agent socket (on by default). Neither listener's guards live here: the inspector checks Host, access key and Origin
 * before it hands a request on, the agent socket is protected by the file system.
 */

/** What the API reads of a log: the whole ExchangeLog, or a view of it (`agentsOnly`). */
export type ReadableLog = Pick<
    ExchangeLog,
    | 'length'
    | 'get'
    | 'find'
    | 'subscribe'
    | 'wsMessages'
    | 'subscribeWsMessages'
    | 'logEntries'
    | 'subscribeLogEntries'
>

/**
 * This machine's own log together with its core of log entries that are not shared (phase 15): everything is read
 * from the log, and log entries from both, merged by time.
 */
export function withLocalLogs(log: ReadableLog, local: ReadableLog | null): ReadableLog {
    if (local === null) {
        return log
    }
    return {
        get length() {
            return log.length
        },
        get: (index, options) => log.get(index, options),
        find: (id) => log.find(id),
        subscribe: (listener) => log.subscribe(listener),
        wsMessages: (exchangeId, handshakeIndex, afterSeq) => log.wsMessages(exchangeId, handshakeIndex, afterSeq),
        subscribeWsMessages: (listener) => log.subscribeWsMessages(listener),
        async logEntries(query) {
            const [shared, unshared] = await Promise.all([log.logEntries(query), local.logEntries(query)])
            return mergeLogSlices([shared, unshared], query.limit)
        },
        subscribeLogEntries(listener) {
            const endShared = log.subscribeLogEntries(listener)
            const endLocal = local.subscribeLogEntries(listener)
            return () => {
                endShared()
                endLocal()
            }
        },
    }
}

/** Several answers of `logEntries` as one: blocks by the time of their first entry, the newest `limit` entries kept. */
export function mergeLogSlices(slices: LogEntriesSlice[], limit: number): LogEntriesSlice {
    const merged = newestRecords(
        slices.flatMap((slice) => slice.blocks.map((block): LogEntriesRecord => ({ origin: 'own', block }))),
        limit
    )
    return {
        blocks: merged.records.map((record) => record.block),
        more: merged.more || slices.some((slice) => slice.more),
    }
}

/** Records of log entries sorted by the time of their first entry, cut to the newest `limit` entries. */
function newestRecords(records: LogEntriesRecord[], limit: number): { records: LogEntriesRecord[]; more: boolean } {
    const sorted = [...records].sort((a, b) => (a.block.entries[0]?.readAt ?? 0) - (b.block.entries[0]?.readAt ?? 0))
    let more = false
    let count = sorted.reduce((sum, record) => sum + record.block.entries.length, 0)
    while (count > limit && sorted.length > 0) {
        const oldest = sorted[0]
        if (oldest === undefined) {
            break
        }
        const over = count - limit
        if (oldest.block.entries.length <= over) {
            sorted.shift()
            count -= oldest.block.entries.length
        } else {
            sorted[0] = { ...oldest, block: { ...oldest.block, entries: oldest.block.entries.slice(over) } }
            count = limit
        }
        more = true
    }
    return { records: sorted, more }
}

/** A log the inspector shows. `own` is written by this CLI, `remote` is replicated from a teammate. */
export interface LogSource {
    origin: ExchangeOrigin
    log: ReadableLog
}

/**
 * A teammate's log as their coding agents may see it (spec decision 140): only the exchanges the sharer marked with
 * agents: true, and the recorded messages of a WebSocket whose handshake is marked. Any other block is left out as a
 * block that is not an exchange is, so no route can list, find or replay it; the browser inspector reads the log
 * itself.
 */
export function agentsOnly(log: ReadableLog): ReadableLog {
    /** Handshakes seen marked or not, so the messages that follow them are sorted without a lookup */
    const marked = new Map<string, boolean>()
    const isMarked = async (exchangeId: string): Promise<boolean> => {
        const known = marked.get(exchangeId)
        if (known !== undefined) {
            return known
        }
        const found = await log.find(exchangeId).catch(() => null)
        return found?.exchange.agents === true
    }
    return {
        get length() {
            return log.length
        },
        async get(index, options) {
            const exchange = await log.get(index, options)
            if (exchange.agents !== true) {
                throw new InvalidBlockError(index)
            }
            return exchange
        },
        async find(id) {
            const found = await log.find(id)
            return found?.exchange.agents === true ? found : null
        },
        subscribe(listener) {
            return log.subscribe((index, exchange) => {
                if (exchange.agents === true) {
                    listener(index, exchange)
                }
            })
        },
        async wsMessages(exchangeId, handshakeIndex, afterSeq) {
            const handshake = await log.get(handshakeIndex, { wait: false }).catch(() => null)
            if (handshake === null || handshake.id !== exchangeId || handshake.agents !== true) {
                return { blocks: [], more: false }
            }
            return log.wsMessages(exchangeId, handshakeIndex, afterSeq)
        },
        async logEntries(query) {
            const slice = await log.logEntries(query)
            return { blocks: slice.blocks.filter((block) => block.agents === true), more: slice.more }
        },
        subscribeLogEntries(listener) {
            return log.subscribeLogEntries((block) => {
                if (block.agents === true) {
                    listener(block)
                }
            })
        },
        subscribeWsMessages(listener) {
            const endExchanges = log.subscribe((_index, exchange) => {
                if (isWebSocketHandshake(exchange)) {
                    marked.set(exchange.id, exchange.agents === true)
                }
            })
            const endMessages = log.subscribeWsMessages((index, block) => {
                void isMarked(block.exchangeId).then((allowed) => {
                    if (allowed) {
                        listener(index, block)
                    }
                })
            })
            return () => {
                endExchanges()
                endMessages()
            }
        },
    }
}

export interface InspectorApiOptions {
    sources: LogSource[]
    status: () => InspectorStatus
    /** The interceptor a replay of this exchange runs through, or null when there is no replay target for it. */
    replayThrough: (exchange: CapturedExchange) => Interceptor | null
    heartbeatIntervalMs?: number
    /** Bodies (as Base64) one answer of the exchange list carries per log at most; a test passes a small value */
    listBodyBudgetBytes?: number
    /** Gaps and linger of a WebSocket replay; a test passes short ones */
    webSocketReplayTimings?: WsReplayTimings
    /** The services a test webhook can be sent to (POST /api/send); absent where there are none (hopwire watch) */
    send?: SendTargets
}

/** The services of a tunnel as POST /api/send needs them. */
export interface SendTargets {
    /** The names of the services, in the order of the tunnel */
    services(): string[]
    /** The interceptor of a service, which records what it forwards */
    through(service: string): Interceptor | null
    /** The signing secrets the service was started with (--webhook-secret, services.<name>.webhooks) */
    secrets(service: string): readonly WebhookSecret[]
}

/** The answer of POST /api/send: the recorded exchange, and the variable whose secret signed it, if one did. */
export interface SentWebhook {
    exchange: CapturedExchange
    signedWith: string | null
}

export interface InspectorApi {
    /** Answers one request whose path was /api/<route...>; rejects with ApiError for an answer that is not a success */
    handle(req: http.IncomingMessage, res: http.ServerResponse, route: string[], query: string): Promise<void>
    /** Ends the subscriptions, the heartbeat and every open event stream */
    close(): void
}

/** An answer of the API that is not a success: HTTP status, a stable code and one sentence. */
export class ApiError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        message: string,
        readonly headers: Record<string, string> = {}
    ) {
        super(message)
    }
}

const DEFAULT_LIMIT = 100
const MAX_LIMIT = 500
/**
 * Blocks one page of the exchange list reads beyond `limit` at most, to step over the blocks of recorded WebSocket
 * messages: a page counts exchanges, and a chatty WebSocket can write many blocks between two of them.
 */
const LIST_EXTRA_SCAN_BLOCKS = 20_000
/**
 * Bodies (as Base64) one answer of the exchange list carries per log at most. With the capture limit of 2 MB an
 * exchange holds up to 5.6 MB of them, so a page of 100 could be more than half a gigabyte in one JSON string.
 */
const LIST_BODY_BUDGET_BYTES = 16 * 1024 * 1024
/** Blocks the list reads at once */
const LIST_READ_BATCH = 16
/** Largest replay request the API reads; the captured part of a body is far below it. */
const REPLAY_REQUEST_LIMIT_BYTES = 16 * 1024 * 1024
/** A stream client that is this far behind is dropped; it reconnects and reloads the list. */
const STREAM_BACKLOG_LIMIT_BYTES = 64 * 1024 * 1024

/** Summaries: default and largest page, and how many blocks one answer reads at most */
const SUMMARY_DEFAULT_LIMIT = 10
const SUMMARY_MAX_LIMIT = 50
const SUMMARY_DEFAULT_SCAN = 500
const SUMMARY_MAX_SCAN = 5000
/**
 * Blocks are appended when the answer is complete, so an older request can lie above a newer one. A scan with
 * `since` stops at the first block that arrived this long before it, instead of reading to the scan cap.
 */
const SINCE_SLACK_MS = 5 * 60 * 1000

/**
 * On every answer: no content sniffing, no other site may embed or load what the inspector serves, and the
 * address (which carries the access key) never goes out in a Referer.
 */
export const BASE_HEADERS = {
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'same-origin',
    'referrer-policy': 'no-referrer',
}

const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const REQUEST_PATH = /^\/[!-ÿ]*$/

export function createInspectorApi(options: InspectorApiOptions): InspectorApi {
    const streams = new Set<http.ServerResponse>()
    const replays = new WsReplays(options.webSocketReplayTimings)

    function openStream(req: http.IncomingMessage, res: http.ServerResponse): void {
        req.socket.setNoDelay(true)
        res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-store',
            ...BASE_HEADERS,
        })
        res.write(': connected\n\n')
        streams.add(res)
        res.once('close', () => streams.delete(res))
    }

    function broadcast(chunk: string): void {
        for (const stream of streams) {
            if (stream.writableLength > STREAM_BACKLOG_LIMIT_BYTES) {
                stream.destroy()
                continue
            }
            stream.write(chunk)
        }
    }

    const unsubscribe = options.sources.flatMap(({ origin, log }) => [
        log.subscribe((index, exchange) => {
            const record: ExchangeRecord = { index, origin, exchange }
            broadcast(`event: exchange\ndata: ${JSON.stringify(record)}\n\n`)
        }),
        log.subscribeWsMessages((index, block) => {
            const record: WsMessagesRecord = { index, origin, block }
            broadcast(`event: ws_messages\ndata: ${JSON.stringify(record)}\n\n`)
        }),
        log.subscribeLogEntries((block) => {
            const record: LogEntriesRecord = { origin, block }
            broadcast(`event: log_entries\ndata: ${JSON.stringify(record)}\n\n`)
        }),
    ])
    const heartbeat = setInterval(
        () => broadcast(': heartbeat\n\n'),
        options.heartbeatIntervalMs ?? INSPECTOR_HEARTBEAT_INTERVAL_MS
    )
    heartbeat.unref()
    let closed = false

    return {
        async handle(req, res, route, query): Promise<void> {
            const method = req.method ?? 'GET'
            const [first = '', second, ...more] = route
            const params = new URLSearchParams(query)
            if (route.length === 1 && first === 'status') {
                only(method, 'GET')
                sendJson(res, 200, options.status())
            } else if (route.length === 1 && first === 'exchanges') {
                only(method, 'GET')
                sendJson(
                    res,
                    200,
                    await listExchanges(options.sources, params, options.listBodyBudgetBytes ?? LIST_BODY_BUDGET_BYTES)
                )
            } else if (first === 'exchanges' && second !== undefined && second !== '' && more.length === 0) {
                only(method, 'GET')
                sendJson(res, 200, await exchangeById(options.sources, second))
            } else if (route.length === 1 && first === 'summaries') {
                only(method, 'GET')
                sendJson(res, 200, await listSummaries(options.sources, params))
            } else if (route.length === 1 && first === 'stream') {
                only(method, 'GET')
                if (closed) {
                    throw new ApiError(503, 'closing', 'The tunnel is stopping')
                }
                openStream(req, res)
            } else if (first === 'ws-messages' && second !== undefined && second !== '' && more.length === 0) {
                only(method, 'GET')
                sendJson(res, 200, await wsMessagesOf(options.sources, second, params))
            } else if (route.length === 1 && first === 'log-entries') {
                only(method, 'GET')
                sendJson(res, 200, await logEntriesOf(options.sources, params))
            } else if (route.length === 1 && first === 'send') {
                only(method, 'POST')
                sendJson(res, 200, await sendTestWebhook(options, req))
            } else if (first === 'replay' && second !== undefined && second !== '' && more.length === 0) {
                only(method, 'POST')
                sendJson(res, 200, await replay(options, replays, second, req, params))
            } else {
                throw new ApiError(404, 'not_found', 'The inspector API has no such route')
            }
        },
        close(): void {
            closed = true
            clearInterval(heartbeat)
            replays.stop()
            for (const end of unsubscribe) {
                end()
            }
            for (const stream of streams) {
                stream.end()
            }
        },
    }
}

/** Answers a failed request: an ApiError with its status and code, anything else as 500. */
export function sendError(res: http.ServerResponse, error: unknown, what = 'The inspector'): void {
    if (res.headersSent) {
        res.destroy()
        return
    }
    if (error instanceof ApiError) {
        sendJson(res, error.status, { error: error.code, message: error.message }, error.headers)
        return
    }
    sendJson(res, 500, { error: 'internal_error', message: `${what} could not answer the request` })
}

function only(method: string, allowed: 'GET' | 'POST'): void {
    if (method !== allowed) {
        throw new ApiError(405, 'method_not_allowed', `Only ${allowed} is allowed here`, { allow: allowed })
    }
}

export function sendJson(
    res: http.ServerResponse,
    status: number,
    payload: unknown,
    headers: Record<string, string> = {}
): void {
    const body = Buffer.from(JSON.stringify(payload))
    res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': body.byteLength,
        'cache-control': 'no-store',
        ...BASE_HEADERS,
        ...headers,
    })
    res.end(body)
}

/**
 * `GET /api/exchanges`: the newest records, newest first. Without `origin`
 * every source is listed; with it only that log, which is what makes `before`
 * exact when the inspector shows two logs. An answer carries at most
 * `bodyBudgetBytes` of bodies per log (but always one exchange), so a page of
 * large exchanges is shorter than `limit`; the next `before` continues it.
 */
async function listExchanges(
    sources: LogSource[],
    query: URLSearchParams,
    bodyBudgetBytes: number
): Promise<ExchangeRecord[]> {
    const limit = integerParameter(query, 'limit', 1, MAX_LIMIT) ?? DEFAULT_LIMIT
    const before = integerParameter(query, 'before', 0, Number.MAX_SAFE_INTEGER)
    const only = originParameter(query)

    const records: ExchangeRecord[] = []
    for (const source of sources) {
        if (only !== undefined && source.origin !== only) {
            continue
        }
        const end = before === undefined ? source.log.length : Math.min(before, source.log.length)
        records.push(...(await newestBelow(source, end, limit, bodyBudgetBytes)))
    }

    records.sort((a, b) => b.exchange.timestamp - a.exchange.timestamp || b.index - a.index)
    return records.slice(0, limit)
}

/**
 * The exchanges of one log below `end`, newest first: up to `limit`, and no more than fill the budget for bodies. They
 * are read a few at a time, so a page of large exchanges is never in memory as a whole, and the run has no gap a
 * later page would have to fill: paging goes on below its lowest index.
 */
async function newestBelow(
    source: LogSource,
    end: number,
    limit: number,
    bodyBudgetBytes: number
): Promise<ExchangeRecord[]> {
    const records: ExchangeRecord[] = []
    // A page counts exchanges: blocks of recorded WebSocket messages between them are stepped over, within a bound
    const floor = Math.max(0, end - limit - LIST_EXTRA_SCAN_BLOCKS)
    let bodyBytes = 0
    const reader = batchReader(source)

    for (let top = end; top > floor && records.length < limit && bodyBytes < bodyBudgetBytes; top -= LIST_READ_BATCH) {
        for (const record of await reader(top, Math.max(floor, top - LIST_READ_BATCH))) {
            if (record === null) {
                continue
            }
            if (bodyBytes >= bodyBudgetBytes || records.length >= limit) {
                break
            }
            records.push(record)
            const { request, response } = record.exchange
            bodyBytes += request.bodyBase64.length + response.bodyBase64.length
        }
    }
    return records
}

/**
 * Reads the blocks from `top - 1` down to `bottom` of one log at once, newest first. A block that is no captured
 * exchange, and a block of a teammate's log that cannot be read, is null; one that did not arrive (the teammate is offline) is waited for once per reader, not
 * per batch.
 */
function batchReader({
    origin,
    log,
}: LogSource): (top: number, bottom: number) => Promise<Array<ExchangeRecord | null>> {
    let wait = true
    return (top, bottom) => {
        const patient = wait
        return Promise.all(
            Array.from({ length: top - bottom }, (_, offset) => top - 1 - offset).map((index) =>
                log.get(index, { wait: patient }).then(
                    (exchange): ExchangeRecord => ({ index, origin, exchange }),
                    (error: unknown) => {
                        // A block that is no exchange is left out of either log: in the own one a newer CLI may have
                        // written it (spec decision 135)
                        if (origin !== 'remote') {
                            if (error instanceof InvalidBlockError) {
                                return null
                            }
                            throw error
                        }
                        // Left out; a block that is not a captured exchange says nothing about the ones still to come
                        wait &&= error instanceof InvalidBlockError
                        return null
                    }
                )
            )
        )
    }
}

/** `GET /api/exchanges/<id>`: one record, from whichever log holds it. */
async function exchangeById(sources: LogSource[], id: string): Promise<ExchangeRecord> {
    for (const { origin, log } of sources) {
        const found = await log.find(id)
        if (found !== null) {
            return { index: found.index, origin, exchange: found.exchange }
        }
    }
    throw new ApiError(404, 'unknown_exchange', 'No exchange with this id is in the log')
}

/** Answer of `GET /api/summaries`. */
export interface SummaryPage {
    /** Newest first */
    items: ExchangeSummary[]
    /** The `before` that continues the search below what was read, null when the log has nothing older */
    nextBefore: number | null
    /** Blocks read for this answer */
    scanned: number
}

interface SummaryFilter {
    method?: string
    status?: number | { class: number }
    service?: string
    source?: string
    pathContains?: string
    header?: string
    headerValue?: string
    since?: number
}

const STATUS = /^(?:([1-5])xx|([1-9]\d\d))$/
const SOURCES = new Set(['local', 'p2p_peer', 'public_edge', 'replay'])

/**
 * `GET /api/summaries`: the newest exchanges of one log (`origin`, default own) that match every filter given,
 * without headers or bodies, read newest first in batches up to `scan` blocks. The path is matched as it is shown,
 * with sensitive query values redacted, and a header value is only matched for a header that is not redacted: a
 * filter must not let anyone guess a secret one character after the other.
 */
async function listSummaries(sources: LogSource[], query: URLSearchParams): Promise<SummaryPage> {
    const limit = integerParameter(query, 'limit', 1, SUMMARY_MAX_LIMIT) ?? SUMMARY_DEFAULT_LIMIT
    const scan = integerParameter(query, 'scan', 1, SUMMARY_MAX_SCAN) ?? SUMMARY_DEFAULT_SCAN
    const before = integerParameter(query, 'before', 0, Number.MAX_SAFE_INTEGER)
    const origin = originParameter(query) ?? 'own'
    const filter = summaryFilter(query)

    const source = sources.find((candidate) => candidate.origin === origin)
    if (source === undefined) {
        return { items: [], nextBefore: null, scanned: 0 }
    }
    const end = before === undefined ? source.log.length : Math.min(before, source.log.length)
    const floor = Math.max(0, end - scan)
    const reader = batchReader(source)
    const items: ExchangeSummary[] = []
    let lowest = end

    scanning: for (let top = end; top > floor; top -= LIST_READ_BATCH) {
        const batch = await reader(top, Math.max(floor, top - LIST_READ_BATCH))
        for (const [offset, record] of batch.entries()) {
            lowest = top - 1 - offset
            if (record === null) {
                continue
            }
            if (filter.since !== undefined && record.exchange.timestamp < filter.since - SINCE_SLACK_MS) {
                return { items, nextBefore: null, scanned: end - lowest }
            }
            if (matches(record.exchange, filter)) {
                items.push(summarize(record))
                if (items.length >= limit) {
                    break scanning
                }
            }
        }
    }
    return { items, nextBefore: lowest > 0 ? lowest : null, scanned: end - lowest }
}

function summaryFilter(query: URLSearchParams): SummaryFilter {
    const filter: SummaryFilter = {}
    const text = (name: string): string | undefined => {
        const value = query.get(name)
        if (value === null) {
            return undefined
        }
        if (value === '' || value.length > 1024) {
            throw new ApiError(400, 'invalid_request', `${name} must be between 1 and 1024 characters`)
        }
        return value
    }

    filter.method = text('method')?.toUpperCase()
    const status = text('status')
    if (status !== undefined) {
        const match = STATUS.exec(status.toLowerCase())
        if (match === null) {
            throw new ApiError(
                400,
                'invalid_request',
                'status must be a status code such as 500 or a class such as 5xx'
            )
        }
        filter.status = match[1] !== undefined ? { class: Number(match[1]) } : Number(match[2])
    }
    filter.service = text('service')
    filter.source = text('source')
    if (filter.source !== undefined && !SOURCES.has(filter.source)) {
        throw new ApiError(400, 'invalid_request', 'source must be local, p2p_peer, public_edge or replay')
    }
    filter.pathContains = text('pathContains')
    filter.header = text('header')?.toLowerCase()
    filter.headerValue = text('headerValue')
    if (filter.headerValue !== undefined) {
        if (filter.header === undefined) {
            throw new ApiError(400, 'invalid_request', 'headerValue needs header')
        }
        if (isRedactedHeader(filter.header)) {
            throw new ApiError(
                400,
                'invalid_request',
                `The values of ${filter.header} are redacted and cannot be searched; filter by the header name alone`
            )
        }
    }
    filter.since = integerParameter(query, 'since', 0, Number.MAX_SAFE_INTEGER)
    return filter
}

function matches(exchange: CapturedExchange, filter: SummaryFilter): boolean {
    const { request, response } = exchange
    if (filter.method !== undefined && request.method.toUpperCase() !== filter.method) {
        return false
    }
    if (typeof filter.status === 'number' && response.status !== filter.status) {
        return false
    }
    if (typeof filter.status === 'object' && Math.floor(response.status / 100) !== filter.status.class) {
        return false
    }
    if (filter.service !== undefined && exchange.serviceName !== filter.service) {
        return false
    }
    if (filter.source !== undefined && exchange.source !== filter.source) {
        return false
    }
    if (filter.since !== undefined && exchange.timestamp < filter.since) {
        return false
    }
    if (filter.pathContains !== undefined && !summarize({ index: 0, exchange }).path.includes(filter.pathContains)) {
        return false
    }
    if (filter.header !== undefined) {
        const value = getHeader(request.headers, filter.header)
        if (value === undefined) {
            return false
        }
        if (filter.headerValue !== undefined && !value.toLowerCase().includes(filter.headerValue.toLowerCase())) {
            return false
        }
    }
    return true
}

function originParameter(query: URLSearchParams): ExchangeOrigin | undefined {
    const raw = query.get('origin')
    if (raw === null) {
        return undefined
    }
    if (raw !== 'own' && raw !== 'remote') {
        throw new ApiError(400, 'invalid_request', 'origin must be own or remote')
    }
    return raw
}

function integerParameter(query: URLSearchParams, name: string, min: number, max: number): number | undefined {
    const raw = query.get(name)
    if (raw === null) {
        return undefined
    }
    const value = Number(raw)
    if (!/^\d+$/.test(raw) || value < min || value > max) {
        throw new ApiError(400, 'invalid_request', `${name} must be a whole number between ${min} and ${max}`)
    }
    return value
}

/**
 * `POST /api/replay/:id`: sends a stored request again, with optional changes, and answers with the new exchange.
 * With `origin` and `index` the request is the one of that block, and the replay is refused when the block does not
 * carry this id: an id is chosen by whoever wrote the log, so a teammate's log can hold it more than once, and the
 * caller names the block it was shown instead of leaving the choice to the lookup.
 */
async function replay(
    options: InspectorApiOptions,
    replays: WsReplays,
    id: string,
    req: http.IncomingMessage,
    query: URLSearchParams
): Promise<CapturedExchange> {
    const overrides = await readOverrides(req)

    const origin = originParameter(query)
    const index = integerParameter(query, 'index', 0, Number.MAX_SAFE_INTEGER)
    if ((origin === undefined) !== (index === undefined)) {
        throw new ApiError(400, 'invalid_request', 'origin and index have to be given together')
    }
    const found =
        origin === undefined || index === undefined
            ? await findExchange(options.sources, id)
            : await exchangeAt(options.sources, origin, index, id)
    if (found === null) {
        throw new ApiError(404, 'unknown_exchange', 'No exchange with this id is in the log')
    }
    const original = found.exchange
    const handshake = isWebSocketHandshake(original)
    if (handshake && (overrides.method !== undefined || overrides.bodyBase64 !== undefined)) {
        throw new ApiError(
            400,
            'invalid_request',
            'A WebSocket is replayed with path, headers, messages and timing; method and bodyBase64 do not apply'
        )
    }
    if (!handshake && (overrides.messages !== undefined || overrides.timing !== undefined)) {
        throw new ApiError(400, 'invalid_request', 'messages and timing only apply to the handshake of a WebSocket')
    }

    const interceptor = options.replayThrough(original)
    if (interceptor === null) {
        throw new ApiError(409, 'no_replay_target', 'There is no replay target for this exchange')
    }
    if (handshake) {
        return replayWebSocket(replays, interceptor, found, overrides)
    }

    const stored = original.request
    if (overrides.bodyBase64 === undefined && stored.bodyTruncated) {
        throw new ApiError(
            422,
            'body_truncated',
            'The stored body was truncated; supply a body with Edit & Replay to send this request'
        )
    }

    const method = (overrides.method ?? stored.method).toUpperCase()
    const requestPath = overrides.path ?? stored.path
    const body = Buffer.from(overrides.bodyBase64 ?? stored.bodyBase64, 'base64')
    const headers = replayHeaders(overrides.headers ?? stored.headers, body)
    assertSendable(method, requestPath, headers)

    const response = await interceptor.forward({
        method,
        path: requestPath,
        headers,
        body: body.byteLength > 0 ? single(body) : null,
        source: 'replay',
        replayOf: id,
    })
    // Nobody waits for the answer itself: reading it to the end is what puts the exchange into the log
    for await (const chunk of response.body) {
        void chunk
    }

    const exchange = await response.completed
    if (exchange === null) {
        throw new ApiError(500, 'log_failed', 'The replay was sent but could not be written to the traffic log')
    }
    return exchange
}

/**
 * `POST /api/send`: a test webhook as the provider would send it (hopwire send, the agent tool hopwire_send_webhook),
 * sent through the interceptor of a service, so it is recorded like any request. It is signed with the secret the
 * service was started with for that provider, which never leaves this process; without one it goes out unsigned.
 * The body: `provider`, `path`, and optionally `event`, `service` (needed with several services) and `bodyBase64`.
 */
async function sendTestWebhook(options: InspectorApiOptions, req: http.IncomingMessage): Promise<SentWebhook> {
    const request = await readJsonObject(req, 'send request')
    const text = (name: string, required: boolean): string | null => {
        const value = request[name]
        if (value === undefined || value === null) {
            if (required) {
                throw new ApiError(400, 'invalid_request', `${name} is required`)
            }
            return null
        }
        if (typeof value !== 'string' || value === '') {
            throw new ApiError(400, 'invalid_request', `${name} must be a text that is not empty`)
        }
        return value
    }
    for (const name of Object.keys(request)) {
        if (!['provider', 'event', 'path', 'service', 'bodyBase64'].includes(name)) {
            throw new ApiError(400, 'invalid_request', `${name} is not a field of a send request`)
        }
    }
    const provider = text('provider', true) ?? ''
    const event = text('event', false)
    const requestPath = text('path', true) ?? ''
    const bodyBase64 = text('bodyBase64', false)
    if (bodyBase64 !== null && !/^[A-Za-z0-9+/]*={0,2}$/.test(bodyBase64)) {
        throw new ApiError(400, 'invalid_request', 'bodyBase64 must be Base64')
    }
    const problem = sendProblem(provider, event, bodyBase64 !== null, {
        command: 'hopwire_send_webhook',
        body: 'a body of your own',
    })
    if (problem !== null || !isSignedProvider(provider)) {
        throw new ApiError(400, 'invalid_request', problem ?? 'unknown provider')
    }

    const targets = options.send
    const services = targets?.services() ?? []
    if (targets === undefined || services.length === 0) {
        throw new ApiError(409, 'no_send_target', 'This process has no service of its own to send a webhook to')
    }
    const named = text('service', false)
    if (named === null && services.length > 1) {
        throw new ApiError(400, 'invalid_request', `Name the service: ${services.join(', ')}`)
    }
    const service = named ?? services[0] ?? ''
    const interceptor = services.includes(service) ? targets.through(service) : null
    if (interceptor === null) {
        throw new ApiError(
            404,
            'unknown_service',
            `There is no service ${service}; the services are ${services.join(', ')}`
        )
    }

    const secret = targets.secrets(service).find((entry) => entry.provider === provider)
    const built = buildWebhook(
        provider,
        event,
        bodyBase64 === null ? null : Buffer.from(bodyBase64, 'base64'),
        secret,
        Math.floor(Date.now() / 1000)
    )
    const headers = replayHeaders(built.headers, built.body)
    assertSendable('POST', requestPath, headers)

    const response = await interceptor.forward({
        method: 'POST',
        path: requestPath,
        headers,
        body: built.body.byteLength > 0 ? single(built.body) : null,
        source: 'local',
    })
    // Reading the answer to the end is what puts the exchange into the log
    for await (const chunk of response.body) {
        void chunk
    }
    const exchange = await response.completed
    if (exchange === null) {
        throw new ApiError(500, 'log_failed', 'The webhook was sent but could not be written to the traffic log')
    }
    return { exchange, signedWith: secret?.variable ?? null }
}

/** A JSON object in the body of a request to the API, at most REPLAY_REQUEST_LIMIT_BYTES. */
async function readJsonObject(req: http.IncomingMessage, what: string): Promise<Record<string, unknown>> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.byteLength
        if (size <= REPLAY_REQUEST_LIMIT_BYTES) {
            chunks.push(chunk)
        }
    }
    if (size > REPLAY_REQUEST_LIMIT_BYTES) {
        throw new ApiError(413, 'request_too_large', `The ${what} is too large`)
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
        throw new ApiError(400, 'invalid_json', `The ${what} is not valid JSON`)
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new ApiError(400, 'invalid_request', `The ${what} must be a JSON object`)
    }
    return parsed as Record<string, unknown>
}

async function readOverrides(req: http.IncomingMessage): Promise<ReplayOverrides> {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.byteLength
        // Past the limit the rest is read and dropped, so the client gets the answer instead of a broken connection
        if (size <= REPLAY_REQUEST_LIMIT_BYTES) {
            chunks.push(chunk)
        }
    }
    if (size > REPLAY_REQUEST_LIMIT_BYTES) {
        throw new ApiError(413, 'request_too_large', 'The replay request is too large')
    }
    if (size === 0) {
        return {}
    }

    let parsed: unknown
    try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
        throw new ApiError(400, 'invalid_json', 'The replay request is not valid JSON')
    }
    try {
        return decodeReplayOverrides(parsed)
    } catch (error) {
        throw new ApiError(400, 'invalid_request', error instanceof ProtocolError ? error.message : 'Invalid request')
    }
}

/** An exchange and the place of its block. */
interface Located {
    exchange: CapturedExchange
    log: ReadableLog
    index: number
}

/** The exchange of one block, when that block carries the id the caller was shown; refused with 409 otherwise. */
async function exchangeAt(
    sources: LogSource[],
    origin: ExchangeOrigin,
    index: number,
    id: string
): Promise<Located | null> {
    const source = sources.find((candidate) => candidate.origin === origin)
    if (source === undefined || index >= source.log.length) {
        return null
    }
    const exchange = await source.log.get(index, { wait: false }).catch(() => null)
    if (exchange === null) {
        return null
    }
    if (exchange.id !== id) {
        throw new ApiError(
            409,
            'exchange_mismatch',
            'The log holds another exchange at this place than the one that was shown; nothing was sent'
        )
    }
    return { exchange, log: source.log, index }
}

async function findExchange(sources: LogSource[], id: string): Promise<Located | null> {
    for (const { log } of sources) {
        const found = await log.find(id)
        if (found !== null) {
            return { exchange: found.exchange, log, index: found.index }
        }
    }
    return null
}

/** Every recorded message of one WebSocket, page by page. */
async function allMessages({ exchange, log, index }: Located): Promise<CapturedWsMessage[]> {
    const messages: CapturedWsMessage[] = []
    let after = -1
    for (;;) {
        const page = await log.wsMessages(exchange.id, index, after)
        for (const block of page.blocks) {
            messages.push(...block.messages)
            after = block.seq
        }
        if (!page.more || page.blocks.length === 0) {
            return messages
        }
    }
}

/**
 * The replay of a WebSocket handshake: a new WebSocket with the recorded (or edited) path, headers and client
 * messages. Answers with the new 101 exchange once the handshake is done; the messages follow on the stream.
 */
async function replayWebSocket(
    replays: WsReplays,
    interceptor: Interceptor,
    found: Located,
    overrides: ReplayOverrides
): Promise<CapturedExchange> {
    const stored = found.exchange.request
    let messages = overrides.messages
    if (messages === undefined) {
        const recorded = (await allMessages(found)).filter((message) => message.direction === 'in')
        if (recorded.some((message) => message.truncated)) {
            throw new ApiError(
                409,
                'message_truncated',
                'A message was captured only in part; replace or remove it with Edit & Replay to send this WebSocket'
            )
        }
        messages = recordedInMessages(recorded)
    }
    const requestPath = overrides.path ?? stored.path
    const headers = overrides.headers ?? stored.headers
    assertSendable('GET', requestPath, headers)

    const exchange = await replays.start({
        interceptor,
        replayOf: found.exchange.id,
        path: requestPath,
        headers,
        messages,
        timing: overrides.timing ?? 'recorded',
    })
    if (exchange === null) {
        throw new ApiError(500, 'log_failed', 'The replay was sent but could not be written to the traffic log')
    }
    return exchange
}

/**
 * `GET /api/ws-messages/<exchangeId>`: the blocks of recorded messages of one WebSocket after `after` (a seq), from
 * the log `origin` names or the first log that holds the handshake.
 */
async function wsMessagesOf(sources: LogSource[], id: string, query: URLSearchParams): Promise<WsMessagesPage> {
    const origin = originParameter(query)
    const after = integerParameter(query, 'after', 0, Number.MAX_SAFE_INTEGER)
    for (const source of sources) {
        if (origin !== undefined && source.origin !== origin) {
            continue
        }
        const found = await source.log.find(id)
        if (found !== null && isWebSocketHandshake(found.exchange)) {
            return source.log.wsMessages(id, found.index, after ?? -1)
        }
    }
    throw new ApiError(404, 'not_found', 'No WebSocket handshake with this id is in the log')
}

const LOG_ENTRIES_DEFAULT_LIMIT = 200
const LOG_ENTRIES_MAX_LIMIT = 1000
/** Entries linked to one exchange one answer holds at most */
const LOG_ENTRIES_PER_EXCHANGE_LIMIT = 2000
const LOG_LEVELS: readonly LogLevel[] = ['debug', 'info', 'warning', 'error']

/**
 * `GET /api/log-entries` (phase 15): with `exchangeId` the entries linked to that exchange, from the log that holds
 * it; otherwise the newest entries of every log (or the one `origin` names), filtered by `since`, `source`, `level`
 * and `contains`, up to `limit`. Oldest first.
 */
async function logEntriesOf(sources: LogSource[], query: URLSearchParams): Promise<LogEntriesPage> {
    const origin = originParameter(query)
    const text = (name: string, max: number): string | undefined => {
        const value = query.get(name)
        if (value === null) {
            return undefined
        }
        if (value === '' || value.length > max) {
            throw new ApiError(400, 'invalid_request', `${name} must be between 1 and ${max} characters`)
        }
        return value
    }
    const exchangeId = text('exchangeId', 128)
    const level = text('level', 16)
    if (level !== undefined && !LOG_LEVELS.some((known) => known === level)) {
        throw new ApiError(400, 'invalid_request', 'level must be debug, info, warning or error')
    }

    if (exchangeId !== undefined) {
        for (const source of sources) {
            if (origin !== undefined && source.origin !== origin) {
                continue
            }
            const found = await source.log.find(exchangeId)
            if (found !== null) {
                const slice = await source.log.logEntries({
                    exchange: found.exchange,
                    limit: LOG_ENTRIES_PER_EXCHANGE_LIMIT,
                })
                return { blocks: slice.blocks.map((block) => ({ origin: source.origin, block })), more: slice.more }
            }
        }
        throw new ApiError(404, 'unknown_exchange', 'No exchange with this id is in the log')
    }

    const filter: LogEntriesQuery = {
        limit: integerParameter(query, 'limit', 1, LOG_ENTRIES_MAX_LIMIT) ?? LOG_ENTRIES_DEFAULT_LIMIT,
        since: integerParameter(query, 'since', 0, Number.MAX_SAFE_INTEGER),
        source: text('source', 255),
        level: level as LogLevel | undefined,
        contains: text('contains', 1024),
    }
    const records: LogEntriesRecord[] = []
    let more = false
    for (const source of sources) {
        if (origin !== undefined && source.origin !== origin) {
            continue
        }
        const slice = await source.log.logEntries(filter)
        more ||= slice.more
        records.push(...slice.blocks.map((block) => ({ origin: source.origin, block })))
    }
    // The newest `limit` entries of all logs together
    const merged = newestRecords(records, filter.limit)
    return { blocks: merged.records, more: more || merged.more }
}

/** The body of a replay is known in full, so Content-Length is set to what is really sent. */
function replayHeaders(headers: HeaderList, body: Buffer): HeaderList {
    const hadLength = headers.some(([name]) => name.toLowerCase() === 'content-length')
    const result = headers.filter(([name]) => name.toLowerCase() !== 'content-length')
    if (hadLength || body.byteLength > 0) {
        result.push(['content-length', String(body.byteLength)])
    }
    return result
}

/** Refuses what Node's HTTP client would not send, so a bad edit is an error and not a logged 502. */
function assertSendable(method: string, requestPath: string, headers: HeaderList): void {
    if (!HTTP_TOKEN.test(method) || method === 'CONNECT') {
        throw new ApiError(400, 'invalid_request', 'The method is not one that can be replayed')
    }
    if (!REQUEST_PATH.test(requestPath)) {
        throw new ApiError(400, 'invalid_request', 'The path must start with / and must not contain spaces')
    }
    for (const [name, value] of headers) {
        try {
            http.validateHeaderName(name)
            http.validateHeaderValue(name, value)
        } catch {
            throw new ApiError(400, 'invalid_request', 'A header has a name or value that cannot be sent')
        }
    }
}

async function* single(body: Buffer): AsyncGenerator<Buffer> {
    yield body
}
