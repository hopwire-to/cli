import { describe, expect, it } from 'vitest'
import type { CapturedExchange } from '@hopwire/protocol'
import { LiveFeed } from '../src/live.js'
import { TerminalScreen, terminalLook } from '../src/terminal.js'

/** What a person sees: the text without colours, links or cursor moves. */
function visible(text: string): string {
    // eslint-disable-next-line no-control-regex
    return text.replace(/\u001b\]8;;[^\u001b]*\u001b\\/g, '').replace(/\u001b\[[\d;?]*[A-Za-z]/g, '')
}

let ids = 0
function exchange(status = 200, overrides: Partial<CapturedExchange> = {}, durationMs = 10): CapturedExchange {
    ids += 1
    return {
        id: `ex-${ids}`,
        timestamp: 0,
        serviceName: 'api',
        source: 'local',
        request: { method: 'POST', path: `/hooks/${ids}`, headers: [], bodyBase64: '', bodyTruncated: false },
        response: { status, headers: [], bodyBase64: 'b2s=', bodyTruncated: false, durationMs },
        ...overrides,
    }
}

function feed(columns = 120) {
    const written: string[] = []
    let now = 100_000
    const screen = new TerminalScreen({ look: terminalLook({}), width: () => columns, version: '1', shortcuts: true })
    const live = new LiveFeed(
        screen,
        { write: (text: string) => written.push(text) },
        () => columns,
        () => now
    )
    return {
        live,
        written,
        advance: (ms: number) => {
            now += ms
        },
        /** The status line as last drawn */
        footer: () => visible(written.at(-1)?.split('\n').at(-1) ?? ''),
    }
}

describe('the live feed', () => {
    it('writes lines plainly until the tunnel runs, then keeps a status line under them', () => {
        const { live, written, footer } = feed()
        live.write('Mode         private (x)')
        expect(written).toEqual(['Mode         private (x)\n'])

        live.start()
        live.exchange(exchange())
        const last = written.at(-1) ?? ''
        // The old status line is erased, the row written, the new status line drawn without a newline
        expect(last.startsWith('\r\u001b[2K')).toBe(true)
        expect(visible(last)).toContain('/hooks/')
        expect(footer()).toContain('1 request')
        live.stop()
        expect(written.at(-1)).toBe('\r\u001b[2K')
    })

    it('counts requests, errors, median and slowest, and leaves replays out', () => {
        const { live, footer } = feed(200)
        live.start()
        live.exchange(exchange(200, {}, 10))
        live.exchange(exchange(404, {}, 20))
        live.exchange(exchange(502, {}, 3000))
        live.exchange(exchange(200, { source: 'replay' }, 1))

        const stats = live.stats()
        expect(stats).toMatchObject({ requests: 3, clientErrors: 1, serverErrors: 1, median: 20, slowest: 3000 })
        expect(footer()).toMatch(/3 requests {2}│ {2}1 × 4xx 1 × 5xx {2}│ {2}median 20 ms {2}slowest 3\.0 s/)
        live.stop()
    })

    it('lights the dot for a moment after a request, and fills the sparkline per 5 s', () => {
        const { live, advance } = feed()
        live.exchange(exchange())
        expect(live.stats().pulse).toBe(true)
        advance(1000)
        expect(live.stats().pulse).toBe(false)
        advance(5000)
        live.exchange(exchange())
        live.exchange(exchange())
        expect(live.stats().perBucket.slice(-2)).toEqual([1, 2])
        advance(60_000)
        expect(live.stats().perBucket.every((count) => count === 0)).toBe(true)
    })

    it('notes under a replay what changed against its original', () => {
        const { live, written } = feed()
        const original = exchange(500, {}, 1300)
        live.exchange(original)
        live.exchange(
            exchange(200, {
                source: 'replay',
                replayOf: original.id,
                response: { status: 200, headers: [], bodyBase64: 'bmV3', bodyTruncated: false, durationMs: 40 },
            })
        )
        expect(visible(written.at(-1) ?? '')).toMatch(
            /↳ replay of the request at \S+: 500 → 200, body changed, 1\.3 s → 40 ms/
        )
    })

    it('picks rows with the arrows, and follows the newest again past the last one', () => {
        const { live } = feed()
        const [first, second, third] = [exchange(), exchange(), exchange()]
        live.exchange(first)
        live.exchange(second)
        live.exchange(third)
        live.exchange(exchange(200, { source: 'replay', replayOf: third.id }))

        // Without a pick: the newest that came in, not the replay
        expect(live.target()?.id).toBe(third.id)
        live.move(-1)
        live.move(-1)
        expect(live.target()?.id).toBe(third.id)
        live.move(-1)
        live.move(-1)
        live.move(-1)
        expect(live.target()?.id).toBe(first.id)
        expect(live.stats().selected?.id).toBe(first.id)
        live.unpick()
        expect(live.stats().selected).toBeNull()
        live.move(-1)
        live.move(1)
        expect(live.stats().selected).toBeNull()
    })

    it('unfolds the picked row', () => {
        const { live, written } = feed()
        expect(live.details(true)).toBe(false)
        live.exchange(exchange(201))
        expect(live.details(true)).toBe(true)
        expect(visible(written.at(-1) ?? '')).toContain('Response 201')
    })

    it('reads the edge and the teammates from the lines of the command', () => {
        const { live } = feed()
        expect(live.stats()).toMatchObject({ edge: null, teammates: null })
        live.write('Public URL   https://a.hwr.sh')
        live.write('Peer key     abc')
        live.write('Peer         3f2a1b9c...9c1d is watching the log')
        live.write('Peer         77aa1b9c...0000 connected (hopwire connect)')
        expect(live.stats()).toMatchObject({ edge: true, teammates: 2 })
        live.write('Edge         connection lost; the public URL is offline, next attempt in 1.0 s')
        live.write('Peer         3f2a1b9c...9c1d stopped watching')
        expect(live.stats()).toMatchObject({ edge: false, teammates: 1 })
        live.write('Edge         connected again; the public URL is served')
        expect(live.stats().edge).toBe(true)
    })

    it('counts no teammates for hopwire watch, whose Peer key is its own', () => {
        const { live } = feed()
        live.write('Watching     abc (3 exchanges)')
        live.write('Peer key     def')
        expect(live.stats().teammates).toBeNull()
    })

    it('takes the status line away around what goes to standard error', () => {
        const { live, written } = feed()
        live.start()
        const before = written.length
        live.around(() => written.push('notice\n'))
        expect(written.slice(before)).toEqual(['\r\u001b[2K', 'notice\n', expect.stringContaining('requests')])
        live.stop()
    })
})
