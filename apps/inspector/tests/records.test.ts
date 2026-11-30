import { describe, expect, it } from 'vitest'
import {
    filterRecords,
    mergeRecords,
    oldestIndex,
    olderPages,
    recordKey,
    serviceNames,
    shownOrigins,
} from '../src/lib/records'
import { exchange, record } from './fixtures'

describe('record list', () => {
    const first = record(0, exchange({ path: '/one', timestamp: 100 }))
    const second = record(1, exchange({ path: '/two', timestamp: 200 }))
    const third = record(2, exchange({ path: '/three', timestamp: 300 }))

    it('keeps the list newest first and free of duplicates', () => {
        const merged = mergeRecords([second, first], [third, second])

        expect(merged.map((entry) => entry.index)).toEqual([2, 1, 0])
        expect(mergeRecords(merged, [first])).toEqual(merged)
    })

    it('orders blocks of the same millisecond by index', () => {
        const a = record(5, exchange({ path: '/a', timestamp: 500 }))
        const b = record(6, exchange({ path: '/b', timestamp: 500 }))

        expect(mergeRecords([a], [b]).map((entry) => entry.index)).toEqual([6, 5])
    })

    it('keeps blocks of the own and the remote log apart', () => {
        const remote = record(0, exchange({ path: '/remote', timestamp: 150 }), 'remote')

        expect(recordKey(remote)).not.toBe(recordKey(first))
        expect(mergeRecords([first], [remote]).map(recordKey)).toEqual(['remote:0', 'own:0'])
    })

    it('filters by words in method, path, status and source, and by service', () => {
        const records = [
            record(0, exchange({ path: '/hooks/stripe', timestamp: 1 })),
            record(1, {
                ...exchange({ path: '/hooks/github', timestamp: 2, serviceName: 'web', source: 'replay' }),
                response: { status: 502, headers: [], bodyBase64: '', bodyTruncated: false, durationMs: 1 },
            }),
        ]
        const paths = (text: string, service = ''): string[] =>
            filterRecords(records, { text, service }).map((entry) => entry.exchange.request.path)

        expect(paths('')).toEqual(['/hooks/stripe', '/hooks/github'])
        expect(paths('STRIPE')).toEqual(['/hooks/stripe'])
        expect(paths('post hooks')).toEqual(['/hooks/stripe', '/hooks/github'])
        expect(paths('502')).toEqual(['/hooks/github'])
        expect(paths('replay')).toEqual(['/hooks/github'])
        expect(paths('', 'web')).toEqual(['/hooks/github'])
        expect(paths('stripe', 'web')).toEqual([])
    })

    it('finds the handshakes of WebSockets by their tag', () => {
        const handshake = exchange({ path: '/chat' })
        handshake.request.method = 'GET'
        handshake.response.status = 101
        const refused = exchange({ path: '/chat-refused' })
        refused.response.status = 403
        const records = [record(2, handshake), record(1, refused), first]
        const paths = (text: string): string[] =>
            filterRecords(records, { text, service: '' }).map((entry) => entry.exchange.request.path)

        expect(paths('ws')).toEqual(['/chat'])
        expect(paths('101')).toEqual(['/chat'])
        expect(paths('ws chat')).toEqual(['/chat'])
        expect(paths('chat')).toEqual(['/chat', '/chat-refused'])
    })

    it('lists every service once and finds the oldest loaded index', () => {
        const records = [third, second, record(7, exchange({ path: '/x', serviceName: 'web' }))]

        expect(serviceNames(records, ['api'])).toEqual(['api', 'web'])
        expect(serviceNames([], ['api'])).toEqual(['api'])
        expect(oldestIndex(records, 'own')).toBe(1)
        expect(oldestIndex(records, 'remote')).toBeNull()
        expect(oldestIndex([], 'own')).toBeNull()
    })

    it('pages each log by its own index', () => {
        expect(shownOrigins(false)).toEqual(['own'])
        expect(shownOrigins(true)).toEqual(['remote', 'own'])

        // Everything of the own log is loaded, the remote one has older blocks
        const watching = [
            record(0, exchange({ path: '/replay', timestamp: 900 })),
            record(41, exchange({ path: '/b', timestamp: 800 }), 'remote'),
            record(40, exchange({ path: '/a', timestamp: 700 }), 'remote'),
        ]
        expect(olderPages(watching)).toEqual([{ origin: 'remote', before: 40 }])

        expect(olderPages([second, third])).toEqual([{ origin: 'own', before: 1 }])
        expect(olderPages([first, second])).toEqual([])
        expect(olderPages([])).toEqual([])

        const both = [record(3, exchange({ path: '/c' })), record(9, exchange({ path: '/d' }), 'remote')]
        expect(olderPages(both)).toEqual([
            { origin: 'remote', before: 9 },
            { origin: 'own', before: 3 },
        ])
    })
})
