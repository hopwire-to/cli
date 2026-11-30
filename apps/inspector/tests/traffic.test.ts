import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ExchangeRecord } from '@hopwire/protocol'
import { createTraffic } from '../src/composables/useTraffic'
import { STREAM_CLOSED_MESSAGE, STREAM_LABELS, streamStateAfterError, streamWaiting } from '../src/lib/stream'
import { exchange, record, status } from './fixtures'

/*
 * The loading animations of the inspector follow two values of the traffic: `stream` (the small mark in the
 * status bar and the drawing of the empty state loop while `streamWaiting`) and `connecting` (the drawing of
 * the connecting state). These tests drive the traffic with a stream and an API under their control and
 * hold both to what is really on its way.
 */

type Listener = (event: { data?: string }) => void

/** The event stream of the browser, as far as the traffic uses it */
class FakeEventSource {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSED = 2
    static last: FakeEventSource | null = null

    readyState: number = FakeEventSource.CONNECTING
    private readonly listeners = new Map<string, Listener[]>()

    constructor(readonly url: string) {
        FakeEventSource.last = this
    }

    addEventListener(type: string, listener: Listener): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
    }

    close(): void {
        this.readyState = FakeEventSource.CLOSED
    }

    private emit(type: string, event: { data?: string } = {}): void {
        for (const listener of this.listeners.get(type) ?? []) {
            listener(event)
        }
    }

    open(): void {
        this.readyState = FakeEventSource.OPEN
        this.emit('open')
    }

    /** The connection dropped; the browser is about to try again */
    drop(): void {
        this.readyState = FakeEventSource.CONNECTING
        this.emit('error')
    }

    /** The answer was not an event stream (another status, another type): the browser gives up */
    refuse(): void {
        this.readyState = FakeEventSource.CLOSED
        this.emit('error')
    }

    deliver(value: ExchangeRecord): void {
        this.emit('exchange', { data: JSON.stringify(value) })
    }
}

type Answer = { status: number; body: unknown } | 'unreachable'

/** The inspector API: what `api/status` and `api/exchanges` (relative to the page) answer next */
function api(answers: { status: Answer; exchanges: Answer }) {
    vi.stubGlobal('fetch', (input: string): Promise<Response> => {
        const answer = input.startsWith('api/status') ? answers.status : answers.exchanges
        if (answer === 'unreachable') {
            return Promise.reject(new TypeError('fetch failed'))
        }
        return Promise.resolve(Response.json(answer.body, { status: answer.status }))
    })
    return answers
}

const ok = (body: unknown): Answer => ({ status: 200, body })
const broken: Answer = { status: 500, body: { error: 'internal', message: 'The log could not be read.' } }

function started() {
    const traffic = createTraffic()
    traffic.start()
    const stream = FakeEventSource.last as FakeEventSource
    return { traffic, stream }
}

/** Lets the load that an open stream started run to its end */
const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

describe('what the stream indicator shows', () => {
    it('loops a loading mark only while the stream is on its way', () => {
        expect(streamWaiting('connecting')).toBe(true)
        expect(streamWaiting('reconnecting')).toBe(true)
        expect(streamWaiting('live')).toBe(false)
        expect(streamWaiting('closed')).toBe(false)
    })

    it('names each state', () => {
        expect(STREAM_LABELS).toEqual({
            connecting: 'Connecting',
            live: 'Live',
            reconnecting: 'Reconnecting',
            closed: 'Disconnected',
        })
    })

    it('tells a gap the browser bridges from the end, and a first attempt from a later one', () => {
        expect(streamStateAfterError(false, false)).toBe('connecting')
        expect(streamStateAfterError(false, true)).toBe('reconnecting')
        expect(streamStateAfterError(true, false)).toBe('closed')
        expect(streamStateAfterError(true, true)).toBe('closed')
    })
})

describe('traffic of the inspector', () => {
    let answers: { status: Answer; exchanges: Answer }

    beforeEach(() => {
        FakeEventSource.last = null
        vi.stubGlobal('EventSource', FakeEventSource)
        answers = api({ status: ok(status()), exchanges: ok([]) })
    })

    afterEach(() => {
        vi.unstubAllGlobals()
    })

    it('is connecting, not reconnecting, before the stream was open for the first time', () => {
        const { traffic, stream } = started()

        expect(stream.url).toBe('api/stream')
        expect(traffic.stream.value).toBe('connecting')
        expect(traffic.connecting.value).toBe(true)
        expect(traffic.problem.value).toBeNull()

        // a first attempt that failed and is repeated by the browser is still the first connection
        stream.drop()
        expect(traffic.stream.value).toBe('connecting')
        expect(traffic.connecting.value).toBe(true)
    })

    it('is live and no longer connecting once the stream is open and status and list have arrived', async () => {
        const { traffic, stream } = started()

        stream.open()
        expect(traffic.stream.value).toBe('live')
        expect(traffic.connecting.value).toBe(true)

        await settled()
        expect(traffic.loaded.value).toBe(true)
        expect(traffic.connecting.value).toBe(false)
        expect(traffic.status.value).toEqual(status())
        expect(traffic.problem.value).toBeNull()
    })

    it.each([
        ['an error answer', broken, 'The log could not be read.'],
        ['no answer', 'unreachable' as const, 'The tunnel does not answer. Is it still running?'],
    ])('stops connecting the moment the first load fails with %s', async (_name, answer, message) => {
        answers.status = answer
        const { traffic, stream } = started()

        stream.open()
        await settled()

        // the stream is open, but nothing is loading any more: no loader may loop on
        expect(traffic.stream.value).toBe('live')
        expect(streamWaiting(traffic.stream.value)).toBe(false)
        expect(traffic.loaded.value).toBe(false)
        expect(traffic.status.value).toBeNull()
        expect(traffic.problem.value).toBe(message)
        expect(traffic.connecting.value).toBe(false)
    })

    it('stops connecting when the list fails although the status arrived', async () => {
        answers.exchanges = broken
        const { traffic, stream } = started()

        stream.open()
        await settled()

        expect(traffic.status.value).toBeNull()
        expect(traffic.connecting.value).toBe(false)
        expect(traffic.problem.value).toBe('The log could not be read.')
    })

    it('connects again with the next opening of the stream after a failed load', async () => {
        answers.status = broken
        const { traffic, stream } = started()
        stream.open()
        await settled()
        expect(traffic.connecting.value).toBe(false)

        stream.drop()
        expect(traffic.stream.value).toBe('reconnecting')
        // the stream is on its way, the load is not: only the stream indicator shows a loader
        expect(traffic.connecting.value).toBe(false)

        answers.status = ok(status())
        stream.open()
        // the new attempt is under way: the old answer is gone and the view connects again
        expect(traffic.problem.value).toBeNull()
        expect(traffic.connecting.value).toBe(true)

        await settled()
        expect(traffic.loaded.value).toBe(true)
        expect(traffic.connecting.value).toBe(false)
        expect(traffic.stream.value).toBe('live')
    })

    it('is reconnecting while the browser bridges a gap, and live again after it', async () => {
        const { traffic, stream } = started()
        stream.open()
        await settled()

        stream.drop()
        expect(traffic.stream.value).toBe('reconnecting')
        expect(streamWaiting(traffic.stream.value)).toBe(true)
        expect(traffic.problem.value).toBeNull()
        // what was loaded stays on screen
        expect(traffic.connecting.value).toBe(false)

        stream.open()
        expect(traffic.stream.value).toBe('live')
    })

    it('is closed, with a sentence that says so, when the browser gives the stream up before it was open', () => {
        const { traffic, stream } = started()

        stream.refuse()

        expect(traffic.stream.value).toBe('closed')
        expect(streamWaiting(traffic.stream.value)).toBe(false)
        expect(traffic.connecting.value).toBe(false)
        expect(traffic.problem.value).toBe(STREAM_CLOSED_MESSAGE)
    })

    it('is closed, not reconnecting, when the browser gives the stream up after it was open', async () => {
        const { traffic, stream } = started()
        stream.open()
        await settled()

        stream.refuse()

        expect(traffic.stream.value).toBe('closed')
        expect(streamWaiting(traffic.stream.value)).toBe(false)
        expect(traffic.problem.value).toBe(STREAM_CLOSED_MESSAGE)
        // the list that was loaded stays
        expect(traffic.loaded.value).toBe(true)
    })

    it('keeps the answer of a failed load in front of the sentence about the closed stream', async () => {
        answers.status = broken
        const { traffic, stream } = started()
        stream.open()
        await settled()

        stream.refuse()

        expect(traffic.problem.value).toBe('The log could not be read.')
        expect(traffic.connecting.value).toBe(false)
    })

    it('adds what the stream delivers and closes the stream when it is stopped', async () => {
        const { traffic, stream } = started()
        stream.open()
        await settled()

        const arrived = record(0, exchange({ path: '/live', timestamp: 5 }))
        stream.deliver(arrived)
        expect(traffic.records.value).toEqual([arrived])

        traffic.stop()
        expect(stream.readyState).toBe(FakeEventSource.CLOSED)
        expect(traffic.stream.value).toBe('closed')
    })
})
