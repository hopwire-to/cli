import { describe, expect, it } from 'vitest'
import type { LogEntriesRecord } from '@hopwire/protocol'
import { filterLogItems, itemsOf, logItems, logLines, mergeLogItems, omittedOf } from '../src/lib/log-entries'

export function logRecord(
    texts: string[],
    options: { exchangeIds?: string[]; origin?: 'own' | 'remote'; seq?: number; readAt?: number } = {}
): LogEntriesRecord {
    return {
        origin: options.origin ?? 'own',
        block: {
            kind: 'log_entries',
            serviceName: 'api',
            source: 'laravel',
            seq: options.seq ?? 0,
            entries: texts.map((text, index) => ({
                readAt: (options.readAt ?? 1_000) + index,
                text,
                length: text.length,
                truncated: false,
                exchangeIds: options.exchangeIds ?? [],
                ambiguous: (options.exchangeIds?.length ?? 0) > 1,
            })),
        },
    }
}

describe('log entries in the inspector', () => {
    it('flattens records into items with their level, and merges them once each in time order', () => {
        const first = logItems([logRecord(['[x] local.ERROR: boom', 'plain'], { readAt: 2_000 })])
        expect(first.map((item) => item.level)).toEqual(['error', null])
        const earlier = logItems([logRecord(['[x] local.INFO: hi'], { readAt: 1_000, seq: 1 })])
        const merged = mergeLogItems(first, [...earlier, ...first])
        expect(merged.map((item) => item.entry.text)).toEqual(['[x] local.INFO: hi', '[x] local.ERROR: boom', 'plain'])
        expect(mergeLogItems(merged, first)).toBe(merged)
        expect(mergeLogItems(merged, [], 2)).toBe(merged)
        expect(mergeLogItems([], merged, 2).map((item) => item.entry.text)).toEqual(['[x] local.ERROR: boom', 'plain'])
    })

    it('keeps one item per entry when an answer for one exchange holds only part of a batch', () => {
        const full = logRecord(['[x] local.INFO: a', '[x] local.ERROR: b'], { readAt: 1_000 })
        full.block.entries.forEach((entry) => (entry.readAt = 1_000))
        const part = { ...full, block: { ...full.block, entries: [full.block.entries[1]!] } }
        expect(mergeLogItems(logItems([full]), logItems([part]))).toHaveLength(2)
    })

    it('finds the items of an exchange in its own log, and filters by text, file and level', () => {
        const items = logItems([
            logRecord(['[x] local.ERROR: a'], { exchangeIds: ['e1'] }),
            logRecord(['[x] local.INFO: b'], { exchangeIds: ['e1'], origin: 'remote', readAt: 5_000 }),
        ])
        expect(itemsOf(items, 'own', 'e1')).toHaveLength(1)
        expect(itemsOf(items, 'remote', 'e1')).toHaveLength(1)
        expect(filterLogItems(items, { text: ' B ', source: '', level: '' })).toHaveLength(1)
        expect(filterLogItems(items, { text: '', source: 'other', level: '' })).toHaveLength(0)
        expect(filterLogItems(items, { text: '', source: '', level: 'error' })).toHaveLength(1)
    })

    it('marks stack frames of the application, not of libraries', () => {
        expect(
            logLines(
                'boom\n#0 /app/vendor/x.php(1): a()\n#1 /app/app/Http/Hook.php(2): b()\n    at handler (/srv/node_modules/x.js:1)'
            ).map((line) => line.appFrame)
        ).toEqual([false, false, true, false])
    })

    it('sums what the limits left out', () => {
        const record = logRecord([])
        record.block.omitted = { entries: 4, bytes: 100 }
        expect(omittedOf([record, record])).toEqual({ entries: 8, bytes: 200 })
    })
})
