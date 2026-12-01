import type {
    CapturedExchange,
    CapturedWsMessages,
    ExchangeOrigin,
    ExchangeRecord,
    InspectorStatus,
    LogEntriesPage,
    ReplayOverrides,
    WsMessagesPage,
} from '@hopwire/protocol'

/** An answer of the inspector API that is not a success; `message` is the sentence the API sent. */
export class ApiError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        message: string
    ) {
        super(message)
    }
}

/**
 * The API lives under the page: the page is served at `/<access key>/` and the API at `/<access key>/api/`, so
 * every path here is relative and carries the key without the UI ever handling it.
 */
export const API_BASE = 'api/'

async function request<T>(path: string, init?: RequestInit): Promise<T> {
    let response: Response
    try {
        response = await fetch(path, init)
    } catch {
        throw new ApiError(0, 'unreachable', 'The tunnel does not answer. Is it still running?')
    }
    if (!response.ok) {
        const problem = (await response.json().catch(() => null)) as { error?: unknown; message?: unknown } | null
        throw new ApiError(
            response.status,
            typeof problem?.error === 'string' ? problem.error : 'unknown',
            typeof problem?.message === 'string' ? problem.message : `The inspector answered ${response.status}.`
        )
    }
    return (await response.json()) as T
}

export function fetchStatus(): Promise<InspectorStatus> {
    return request<InspectorStatus>(`${API_BASE}status`)
}

/** The newest records of one log, or the ones before an index of that log. */
export function fetchExchanges(options: {
    origin: ExchangeOrigin
    limit: number
    before?: number
}): Promise<ExchangeRecord[]> {
    const query = new URLSearchParams({ origin: options.origin, limit: String(options.limit) })
    if (options.before !== undefined) {
        query.set('before', String(options.before))
    }
    return request<ExchangeRecord[]>(`${API_BASE}exchanges?${query.toString()}`)
}

/** Every recorded message block of one WebSocket, page by page. */
export async function fetchWsMessages(origin: ExchangeOrigin, exchangeId: string): Promise<CapturedWsMessages[]> {
    const blocks: CapturedWsMessages[] = []
    let after: number | null = null
    for (;;) {
        const query = new URLSearchParams({ origin })
        if (after !== null) {
            query.set('after', String(after))
        }
        const page: WsMessagesPage = await request<WsMessagesPage>(
            `${API_BASE}ws-messages/${encodeURIComponent(exchangeId)}?${query.toString()}`
        )
        blocks.push(...page.blocks)
        const last = page.blocks.at(-1)
        if (!page.more || last === undefined) {
            return blocks
        }
        after = last.seq
    }
}

/** Log entries (phase 15): the ones linked to an exchange, or the newest of every log. */
export function fetchLogEntries(options: {
    exchangeId?: string
    origin?: ExchangeOrigin
    limit?: number
}): Promise<LogEntriesPage> {
    const query = new URLSearchParams()
    if (options.exchangeId !== undefined) {
        query.set('exchangeId', options.exchangeId)
    }
    if (options.origin !== undefined) {
        query.set('origin', options.origin)
    }
    if (options.limit !== undefined) {
        query.set('limit', String(options.limit))
    }
    return request<LogEntriesPage>(`${API_BASE}log-entries?${query.toString()}`)
}

/**
 * Sends the stored request of one block again; without overrides it goes out exactly as stored. The block is named
 * by its place in its log, so the request that is sent is the one that is shown, also when a log holds an id twice.
 */
export function replayExchange(
    record: Pick<ExchangeRecord, 'origin' | 'index' | 'exchange'>,
    overrides?: ReplayOverrides
): Promise<CapturedExchange> {
    const place = new URLSearchParams({ origin: record.origin, index: String(record.index) })
    return request<CapturedExchange>(
        `${API_BASE}replay/${encodeURIComponent(record.exchange.id)}?${place.toString()}`,
        {
            method: 'POST',
            ...(overrides === undefined
                ? {}
                : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(overrides) }),
        }
    )
}
