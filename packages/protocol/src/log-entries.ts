import { CAPTURED_ID_MAX_LENGTH, CAPTURED_SERVICE_NAME_MAX_LENGTH } from './exchange.js'

/**
 * Application log entries (phase 15, spec decision 144). A service may name log files; the CLI follows them from the
 * moment it starts and writes their new entries into a traffic log as blocks of their own kind, each a batch of
 * entries of one file, linked to the exchanges that were in flight when an entry was read. Older CLIs skip the kind.
 */

/** Text of one entry that is copied into the log; the rest is flagged as truncated. */
export const LOG_ENTRY_CAPTURE_LIMIT_BYTES = 16 * 1024
/** Captured text of one file in one run after which its entries are only counted. */
export const LOG_SOURCE_CAPTURE_LIMIT_BYTES = 10 * 1024 * 1024
/** Entries of one file per second after which the rest of that second is only counted. */
export const LOG_ENTRIES_PER_SECOND = 200
/** A batch is written this long after its first entry at the latest. */
export const LOG_BATCH_INTERVAL_MS = 250
/** A batch is written as soon as this much captured text waits. */
export const LOG_BATCH_MAX_BYTES = 64 * 1024
/** A batch is written as soon as this many entries wait. */
export const LOG_BATCH_MAX_ENTRIES = 500
/** An entry is closed when its file had no new bytes for this long. */
export const LOG_ENTRY_IDLE_MS = 250
/** An entry read this long after an exchange ended is still linked to it (handlers that write after the response). */
export const LOG_LINK_GRACE_MS = 250
/** Exchanges one entry is linked to at most. */
export const LOG_ENTRY_MAX_EXCHANGES = 64
/** Longest name of a followed file (`source`), in UTF-16 code units. */
export const LOG_SOURCE_NAME_MAX_LENGTH = 255
/** The header `capture.logRequestId` adds to every forwarded request (decision 144). */
export const EXCHANGE_ID_HEADER = 'X-Hopwire-Exchange-Id'

/** The `kind` of a block of log entries. An exchange has no `kind`. */
export const LOG_ENTRIES_KIND = 'log_entries'

export interface CapturedLogEntry {
    /** When the CLI read the entry's first line, ms since the epoch */
    readAt: number
    /** At most LOG_ENTRY_CAPTURE_LIMIT_BYTES of the entry as UTF-8; bytes that are not UTF-8 became U+FFFD */
    text: string
    /** Full length of the entry in UTF-8 bytes */
    length: number
    /** True when only the first LOG_ENTRY_CAPTURE_LIMIT_BYTES are captured */
    truncated: boolean
    /** Ids of the exchanges the entry is linked to: the ones in flight when it was read, or the one its text names */
    exchangeIds: string[]
    /** True when more than one exchange was in flight */
    ambiguous: boolean
}

/** One block of entries of one followed file. */
export interface CapturedLogEntries {
    kind: typeof LOG_ENTRIES_KIND
    /** Service the file belongs to */
    serviceName: string
    /** Name of the file within the service; never its path */
    source: string
    /** Position of this batch within the source in this run, from 0 */
    seq: number
    entries: CapturedLogEntry[]
    /** Entries and bytes left out by the limits since the last batch */
    omitted?: { entries: number; bytes: number }
    /** Decision 140: a teammate's coding agent may read this batch (--share-logs with --allow-agents) */
    agents?: true
}

/** Level of an entry as the common shapes write it (`local.ERROR:`, `"level":"error"`); for display only. */
export type LogLevel = 'debug' | 'info' | 'warning' | 'error'

const LEVELS: ReadonlyArray<[RegExp, LogLevel]> = [
    [/^(emergency|alert|critical|crit|error|err|fatal)$/i, 'error'],
    [/^(warning|warn)$/i, 'warning'],
    [/^(notice|info)$/i, 'info'],
    [/^(debug|trace)$/i, 'debug'],
]

/** The level of an entry, read from its first line; null when it names none. */
export function logEntryLevel(text: string): LogLevel | null {
    const firstLine = text.slice(0, 2048).split('\n', 1)[0] ?? ''
    const word =
        /\.(EMERGENCY|ALERT|CRITICAL|ERROR|WARNING|NOTICE|INFO|DEBUG):/.exec(firstLine)?.[1] ??
        /"(?:level|level_name|severity)"\s*:\s*"([A-Za-z]+)"/.exec(firstLine)?.[1] ??
        /^\S*\s*\[?\b(FATAL|ERROR|ERR|WARN|WARNING|INFO|DEBUG|TRACE)\b\]?/.exec(
            firstLine.replace(/^\[[^\]]*\]\s*/, '')
        )?.[1]
    if (word === undefined) {
        return null
    }
    for (const [pattern, level] of LEVELS) {
        if (pattern.test(word)) {
            return level
        }
    }
    return null
}

/** Text one block may hold: a batch is written once LOG_BATCH_MAX_BYTES wait, so the entry that crossed adds one more limit. */
const BLOCK_TEXT_MAX_BYTES = LOG_BATCH_MAX_BYTES + LOG_ENTRY_CAPTURE_LIMIT_BYTES

/**
 * Whether a block read from a traffic log is a batch of log entries. A teammate's log is written by another machine,
 * so its blocks are checked like exchanges: shape, bounded lengths and text that fits its length and truncation flag.
 */
export function isCapturedLogEntries(value: unknown): value is CapturedLogEntries {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false
    }
    const { kind, serviceName, source, seq, entries, omitted, agents } = value as Record<string, unknown>
    if (
        kind !== LOG_ENTRIES_KIND ||
        typeof serviceName !== 'string' ||
        serviceName.length > CAPTURED_SERVICE_NAME_MAX_LENGTH ||
        typeof source !== 'string' ||
        source === '' ||
        source.length > LOG_SOURCE_NAME_MAX_LENGTH ||
        !isCount(seq) ||
        !Array.isArray(entries) ||
        entries.length > LOG_BATCH_MAX_ENTRIES ||
        (agents !== undefined && agents !== true) ||
        (omitted !== undefined && !isOmitted(omitted))
    ) {
        return false
    }
    let text = 0
    for (const entry of entries as unknown[]) {
        if (!isCapturedLogEntry(entry)) {
            return false
        }
        text += utf8Length(entry.text)
    }
    return text <= BLOCK_TEXT_MAX_BYTES
}

function isCapturedLogEntry(value: unknown): value is CapturedLogEntry {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false
    }
    const { readAt, text, length, truncated, exchangeIds, ambiguous } = value as Record<string, unknown>
    if (
        typeof readAt !== 'number' ||
        !Number.isFinite(readAt) ||
        readAt < 0 ||
        typeof text !== 'string' ||
        // A code unit is at least one byte: the cheap check first
        text.length > LOG_ENTRY_CAPTURE_LIMIT_BYTES ||
        !isCount(length) ||
        typeof truncated !== 'boolean' ||
        typeof ambiguous !== 'boolean' ||
        !Array.isArray(exchangeIds) ||
        exchangeIds.length > LOG_ENTRY_MAX_EXCHANGES ||
        !exchangeIds.every((id) => typeof id === 'string' && id !== '' && id.length <= CAPTURED_ID_MAX_LENGTH)
    ) {
        return false
    }
    const captured = utf8Length(text)
    if (captured > LOG_ENTRY_CAPTURE_LIMIT_BYTES) {
        return false
    }
    return truncated ? captured < length : captured === length
}

/** Bytes of a string as UTF-8, without encoding it; a lone surrogate counts as U+FFFD (3 bytes), as encoding writes it. */
export function utf8Length(text: string): number {
    let bytes = 0
    for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index)
        if (code < 0x80) {
            bytes += 1
        } else if (code < 0x800) {
            bytes += 2
        } else if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
            const next = text.charCodeAt(index + 1)
            if (next >= 0xdc00 && next <= 0xdfff) {
                bytes += 4
                index += 1
            } else {
                bytes += 3
            }
        } else {
            bytes += 3
        }
    }
    return bytes
}

function isOmitted(value: unknown): boolean {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        return false
    }
    const { entries, bytes } = value as Record<string, unknown>
    return isCount(entries) && isCount(bytes)
}

function isCount(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
