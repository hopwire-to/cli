import { isWebSocketHandshake, type ExchangeOrigin, type ExchangeRecord } from '@hopwire/protocol'

/** Identifies a block across the logs the inspector shows. */
export function recordKey(record: ExchangeRecord): string {
    return `${record.origin}:${record.index}`
}

/** Adds records to the list without duplicates and returns it newest first. */
export function mergeRecords(
    existing: readonly ExchangeRecord[],
    incoming: readonly ExchangeRecord[]
): ExchangeRecord[] {
    const byKey = new Map<string, ExchangeRecord>()
    for (const record of existing) {
        byKey.set(recordKey(record), record)
    }
    for (const record of incoming) {
        byKey.set(recordKey(record), record)
    }
    return [...byKey.values()].sort((a, b) => b.exchange.timestamp - a.exchange.timestamp || b.index - a.index)
}

export interface RecordFilter {
    /** Matched against method, path, status and service name, ignoring case */
    text: string
    /** Empty for every service */
    service: string
}

export function filterRecords(records: readonly ExchangeRecord[], filter: RecordFilter): ExchangeRecord[] {
    const words = filter.text.toLowerCase().split(/\s+/).filter(Boolean)
    return records.filter(({ exchange }) => {
        if (filter.service !== '' && exchange.serviceName !== filter.service) {
            return false
        }
        // The tag of a WebSocket handshake can be filtered for like everything else the list shows
        const haystack =
            `${exchange.request.method} ${exchange.request.path} ${exchange.response.status} ${exchange.serviceName} ${exchange.source}${isWebSocketHandshake(exchange) ? ' ws' : ''}`.toLowerCase()
        return words.every((word) => haystack.includes(word))
    })
}

/** Every service name that occurs, sorted; the list shows names only when there are several. */
export function serviceNames(records: readonly ExchangeRecord[], configured: readonly string[]): string[] {
    return [...new Set([...configured, ...records.map((record) => record.exchange.serviceName)])].sort()
}

/** The logs an inspector shows: its own, and while watching the teammate's log before it. */
export function shownOrigins(watching: boolean): ExchangeOrigin[] {
    return watching ? ['remote', 'own'] : ['own']
}

/** Lowest index loaded so far of one log. Null when nothing of it is loaded. */
export function oldestIndex(records: readonly ExchangeRecord[], origin: ExchangeOrigin): number | null {
    return records.reduce<number | null>(
        (lowest, record) =>
            record.origin === origin && (lowest === null || record.index < lowest) ? record.index : lowest,
        null
    )
}

/**
 * The next older page of every log that has one: each log is paged by its
 * own index, so a log with few entries does not hide the older ones of the other.
 */
export function olderPages(records: readonly ExchangeRecord[]): Array<{ origin: ExchangeOrigin; before: number }> {
    const pages: Array<{ origin: ExchangeOrigin; before: number }> = []
    for (const origin of ['remote', 'own'] as const) {
        const before = oldestIndex(records, origin)
        if (before !== null && before > 0) {
            pages.push({ origin, before })
        }
    }
    return pages
}
