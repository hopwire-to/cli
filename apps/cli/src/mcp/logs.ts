import { logEntryLevel, type CapturedLogEntry, type LogEntriesRecord, type LogLevel } from '@hopwire/protocol'
import { redactLogText } from '../agent/redact.js'
import { printable } from '../output.js'
import { safeText } from './body.js'
import { summarizeError, type ErrorSummary } from './error-summary.js'

/**
 * Log entries as `hopwire mcp` shows them (phase 15, decision 144): redacted before anything else looks at them, so a
 * filter or a summary never reads a value the agent is not shown.
 */

export interface ShownLogEntry {
    source: string
    service: string
    /** own: this machine; remote: the teammate whose log is watched */
    origin: 'own' | 'remote'
    readAt: string
    level: LogLevel | null
    /** Redacted, at most maxChars */
    text: string
    totalChars: number
    /** True when the shown text stops before totalChars */
    more: boolean
    /** True when the entry was longer than the 16 KiB a log entry is captured with */
    truncatedAtCapture: boolean
    /** Ids of the exchanges the entry is linked to */
    exchangeIds: string[]
    /** True when it was written while several requests were in flight */
    ambiguous: boolean
}

/** One entry with its text redacted, from a record of the inspector API. */
export function redactedEntries(
    records: LogEntriesRecord[]
): Array<{ record: LogEntriesRecord; entry: CapturedLogEntry; text: string }> {
    return records.flatMap((record) =>
        record.block.entries.map((entry) => ({ record, entry, text: safeText(redactLogText(entry.text)) }))
    )
}

export function showLogEntry(
    { record, entry, text }: { record: LogEntriesRecord; entry: CapturedLogEntry; text: string },
    maxChars: number
): ShownLogEntry {
    return {
        source: printable(record.block.source),
        service: printable(record.block.serviceName),
        origin: record.origin,
        readAt: new Date(entry.readAt).toISOString(),
        level: logEntryLevel(entry.text),
        text: text.slice(0, maxChars),
        totalChars: text.length,
        more: text.length > maxChars,
        truncatedAtCapture: entry.truncated,
        exchangeIds: entry.exchangeIds.slice(0, 8),
        ambiguous: entry.ambiguous,
    }
}

/** What hopwire_get_exchange says about the log entries of an exchange: how many, and the first error among them. */
export interface LogsSummary {
    count: number
    /** True when they were written while other requests were in flight too */
    ambiguous: boolean
    firstError: (ErrorSummary & { source: string; firstLine: string }) | null
}

export function summarizeLogs(records: LogEntriesRecord[]): LogsSummary {
    const entries = redactedEntries(records)
    const error = entries.find(({ entry }) => logEntryLevel(entry.text) === 'error')
    let firstError: LogsSummary['firstError'] = null
    if (error !== undefined) {
        const summary = summarizeError(error.text, 'text/plain') ?? {
            format: 'text' as const,
            exception: null,
            message: null,
            location: null,
            appFrames: [],
            totalFrames: 0,
        }
        const firstLine = error.text.split('\n', 1)[0] ?? ''
        firstError = {
            ...summary,
            source: printable(error.record.block.source),
            firstLine: firstLine.length > 600 ? `${firstLine.slice(0, 600)}…` : firstLine,
        }
    }
    return { count: entries.length, ambiguous: entries.some(({ entry }) => entry.ambiguous), firstError }
}
