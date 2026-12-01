import { describe, expect, it } from 'vitest'
import {
    LOG_BATCH_MAX_ENTRIES,
    LOG_ENTRY_CAPTURE_LIMIT_BYTES,
    LOG_ENTRY_MAX_EXCHANGES,
    isCapturedExchange,
    isCapturedLogEntries,
    isCapturedWsMessages,
    logEntryLevel,
    utf8Length,
    type CapturedLogEntries,
    type CapturedLogEntry,
} from '../src/index.js'

function entry(overrides: Partial<CapturedLogEntry> = {}): CapturedLogEntry {
    const text = overrides.text ?? '[2026-11-30 12:00:00] local.ERROR: boom'
    return {
        readAt: 1_764_504_000_000,
        text,
        length: utf8Length(text),
        truncated: false,
        exchangeIds: ['4b1c2e9a-0000-4000-8000-000000000001'],
        ambiguous: false,
        ...overrides,
    }
}

function block(overrides: Partial<CapturedLogEntries> = {}): CapturedLogEntries {
    return {
        kind: 'log_entries',
        serviceName: 'api',
        source: 'laravel',
        seq: 0,
        entries: [entry()],
        ...overrides,
    }
}

describe('isCapturedLogEntries', () => {
    it('accepts a batch as the CLI writes it', () => {
        expect(isCapturedLogEntries(block())).toBe(true)
        expect(isCapturedLogEntries(block({ omitted: { entries: 3, bytes: 120 }, agents: true }))).toBe(true)
        expect(isCapturedLogEntries(block({ entries: [], omitted: { entries: 1, bytes: 1 } }))).toBe(true)
    })

    it('is neither an exchange nor recorded messages, and they are not log entries', () => {
        expect(isCapturedExchange(block())).toBe(false)
        expect(isCapturedWsMessages(block())).toBe(false)
        expect(isCapturedLogEntries({ kind: 'ws_messages', exchangeId: 'x', seq: 0, messages: [] })).toBe(false)
    })

    it('refuses blocks a changed client could write', () => {
        expect(isCapturedLogEntries(null)).toBe(false)
        expect(isCapturedLogEntries([])).toBe(false)
        expect(isCapturedLogEntries(block({ source: '' }))).toBe(false)
        expect(isCapturedLogEntries(block({ source: 'x'.repeat(256) }))).toBe(false)
        expect(isCapturedLogEntries(block({ serviceName: 'x'.repeat(256) }))).toBe(false)
        expect(isCapturedLogEntries(block({ seq: -1 }))).toBe(false)
        expect(isCapturedLogEntries({ ...block(), agents: false })).toBe(false)
        expect(isCapturedLogEntries({ ...block(), omitted: { entries: -1, bytes: 0 } })).toBe(false)
        expect(
            isCapturedLogEntries(block({ entries: Array.from({ length: LOG_BATCH_MAX_ENTRIES + 1 }, () => entry()) }))
        ).toBe(false)
    })

    it('checks every entry: text against its length and flag, the ids, the time', () => {
        expect(isCapturedLogEntries(block({ entries: [entry({ length: 5 })] }))).toBe(false)
        expect(isCapturedLogEntries(block({ entries: [entry({ truncated: true })] }))).toBe(false)
        expect(isCapturedLogEntries(block({ entries: [entry({ text: 'abc', length: 10, truncated: true })] }))).toBe(
            true
        )
        expect(isCapturedLogEntries(block({ entries: [entry({ readAt: Number.NaN })] }))).toBe(false)
        expect(isCapturedLogEntries(block({ entries: [entry({ exchangeIds: [''] })] }))).toBe(false)
        expect(isCapturedLogEntries(block({ entries: [entry({ exchangeIds: ['x'.repeat(129)] })] }))).toBe(false)
        const many = Array.from({ length: LOG_ENTRY_MAX_EXCHANGES + 1 }, (_, index) => `id-${index}`)
        expect(isCapturedLogEntries(block({ entries: [entry({ exchangeIds: many, ambiguous: true })] }))).toBe(false)
        const long = 'é'.repeat(LOG_ENTRY_CAPTURE_LIMIT_BYTES / 2 + 1)
        expect(isCapturedLogEntries(block({ entries: [entry({ text: long, length: 1e6, truncated: true })] }))).toBe(
            false
        )
    })

    it('bounds the text of one block', () => {
        const text = 'x'.repeat(LOG_ENTRY_CAPTURE_LIMIT_BYTES)
        const entries = Array.from({ length: 6 }, () => entry({ text, length: text.length }))
        expect(isCapturedLogEntries(block({ entries }))).toBe(false)
        expect(isCapturedLogEntries(block({ entries: entries.slice(0, 5) }))).toBe(true)
    })
})

describe('utf8Length', () => {
    it('counts UTF-8 bytes', () => {
        expect(utf8Length('')).toBe(0)
        expect(utf8Length('abc')).toBe(3)
        expect(utf8Length('é')).toBe(2)
        expect(utf8Length('€')).toBe(3)
        expect(utf8Length('😀')).toBe(4)
        expect(utf8Length('\ud800')).toBe(3)
    })
})

describe('logEntryLevel', () => {
    it('reads the common shapes', () => {
        expect(logEntryLevel('[2026-11-30 12:00:00] local.ERROR: boom\n#0 /app/x.php')).toBe('error')
        expect(logEntryLevel('[2026-11-30 12:00:00] production.WARNING: slow')).toBe('warning')
        expect(logEntryLevel('[2026-11-30 12:00:00] local.INFO: hello')).toBe('info')
        expect(logEntryLevel('{"level":"error","msg":"x"}')).toBe('error')
        expect(logEntryLevel('{"severity":"debug"}')).toBe('debug')
        expect(logEntryLevel('2026-11-30T12:00:00Z WARN something')).toBe('warning')
        expect(logEntryLevel('just a line')).toBeNull()
    })
})
