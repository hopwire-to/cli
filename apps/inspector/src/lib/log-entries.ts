import {
    logEntryLevel,
    type CapturedLogEntry,
    type ExchangeOrigin,
    type LogEntriesRecord,
    type LogLevel,
} from '@hopwire/protocol'

/**
 * Log entries of the local service as the inspector shows them (phase 15): one item per entry, in the order they
 * were read, from the initial load and the event stream together.
 */
export interface LogItem {
    /** Unique among the items: origin, file, batch, time read and the start of the text */
    key: string
    origin: ExchangeOrigin
    serviceName: string
    source: string
    entry: CapturedLogEntry
    level: LogLevel | null
}

/** Entries the inspector keeps at most; the oldest go first. */
export const LOG_ITEMS_MAX = 2000

export function logItems(records: LogEntriesRecord[]): LogItem[] {
    return records.flatMap(({ origin, block }) =>
        block.entries.map((entry) => ({
            // Not the place in the batch: an answer for one exchange holds only some of a batch's entries
            key: `${origin}:${block.serviceName}:${block.source}:${block.seq}:${entry.readAt}:${entry.length}:${entry.text.slice(0, 200)}`,
            origin,
            serviceName: block.serviceName,
            source: block.source,
            entry,
            level: logEntryLevel(entry.text),
        }))
    )
}

/** The items of both lists, each once, oldest first, at most `max`. */
export function mergeLogItems(known: LogItem[], incoming: LogItem[], max = LOG_ITEMS_MAX): LogItem[] {
    const byKey = new Map(known.map((item) => [item.key, item]))
    let added = false
    for (const item of incoming) {
        if (!byKey.has(item.key)) {
            byKey.set(item.key, item)
            added = true
        }
    }
    if (!added) {
        return known
    }
    const merged = [...byKey.values()].sort((a, b) => a.entry.readAt - b.entry.readAt)
    return merged.length > max ? merged.slice(merged.length - max) : merged
}

/** Entries and bytes the limits left out, over all records. */
export function omittedOf(records: LogEntriesRecord[]): { entries: number; bytes: number } {
    return records.reduce(
        (sum, { block }) => ({
            entries: sum.entries + (block.omitted?.entries ?? 0),
            bytes: sum.bytes + (block.omitted?.bytes ?? 0),
        }),
        { entries: 0, bytes: 0 }
    )
}

/** The items linked to one exchange of one log. */
export function itemsOf(items: LogItem[], origin: ExchangeOrigin, exchangeId: string): LogItem[] {
    return items.filter((item) => item.origin === origin && item.entry.exchangeIds.includes(exchangeId))
}

export interface LogFilter {
    text: string
    source: string
    level: LogLevel | ''
}

export function filterLogItems(items: LogItem[], filter: LogFilter): LogItem[] {
    const text = filter.text.trim().toLowerCase()
    return items.filter(
        (item) =>
            (filter.source === '' || item.source === filter.source) &&
            (filter.level === '' || item.level === filter.level) &&
            (text === '' || item.entry.text.toLowerCase().includes(text))
    )
}

/** A line of an entry, and whether it is a stack frame of the application (outside vendor and node_modules). */
export interface LogLine {
    text: string
    appFrame: boolean
}

const FRAME = /^\s*(#\d+\s|at\s)/
const LIBRARY = /[/\\](vendor|node_modules|site-packages)[/\\]/

export function logLines(text: string): LogLine[] {
    return text.split('\n').map((line) => ({ text: line, appFrame: FRAME.test(line) && !LIBRARY.test(line) }))
}

export const LEVEL_LABELS: Record<LogLevel, string> = {
    error: 'Error',
    warning: 'Warning',
    info: 'Info',
    debug: 'Debug',
}
