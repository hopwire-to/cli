// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
    CapturedExchange,
    CapturedWsMessages,
    ExchangeRecord,
    InspectorStatus,
    LogEntriesRecord,
} from '@hopwire/protocol'
import App from '../../src/App.vue'
import { exchange, record, status } from '../fixtures'
import { handshake, wsBlocks } from './fixtures'

/*
 * The whole page against a fake inspector API and event stream: what it asks for, what the list shows, and what
 * the detail of a selected row offers. The page is served at /<access key>/ (audit finding 8), so every request
 * it makes must be relative to the page: an absolute /api/... would leave the key out and be refused.
 */

class FakeEventSource {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSED = 2
    static urls: string[] = []

    readyState = FakeEventSource.CONNECTING
    private readonly listeners = new Map<string, Array<() => void>>()

    constructor(url: string) {
        FakeEventSource.urls.push(url)
        // The stream opens right away, which starts the first load
        queueMicrotask(() => {
            this.readyState = FakeEventSource.OPEN
            for (const listener of this.listeners.get('open') ?? []) {
                listener()
            }
        })
    }

    addEventListener(type: string, listener: () => void): void {
        this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener])
    }

    close(): void {
        this.readyState = FakeEventSource.CLOSED
    }
}

interface Call {
    url: string
    method: string
}

function inspectorApi(options: {
    status: InspectorStatus
    own: ExchangeRecord[]
    remote?: ExchangeRecord[]
    replayed?: CapturedExchange
    wsBlocks?: CapturedWsMessages[]
    logs?: LogEntriesRecord[]
}) {
    const calls: Call[] = []
    vi.stubGlobal('fetch', (input: string, init?: RequestInit): Promise<Response> => {
        calls.push({ url: input, method: init?.method ?? 'GET' })
        if (input === 'api/status') {
            return Promise.resolve(Response.json(options.status))
        }
        if (input.startsWith('api/exchanges?')) {
            const origin = new URLSearchParams(input.split('?')[1]).get('origin')
            return Promise.resolve(Response.json(origin === 'remote' ? (options.remote ?? []) : options.own))
        }
        if (input.startsWith('api/log-entries?') && options.logs !== undefined) {
            const exchangeId = new URLSearchParams(input.split('?')[1]).get('exchangeId')
            const blocks = options.logs
                .map((record) => ({
                    ...record,
                    block: {
                        ...record.block,
                        entries: record.block.entries.filter(
                            (entry) => exchangeId === null || entry.exchangeIds.includes(exchangeId)
                        ),
                    },
                }))
                .filter((record) => record.block.entries.length > 0)
            return Promise.resolve(Response.json({ blocks, more: false }))
        }
        if (input.startsWith('api/ws-messages/')) {
            return Promise.resolve(Response.json({ blocks: options.wsBlocks ?? [], more: false }))
        }
        if (input.startsWith('api/replay/') && options.replayed !== undefined) {
            return Promise.resolve(Response.json(options.replayed))
        }
        return Promise.resolve(Response.json({ error: 'not_found', message: 'No such route' }, { status: 404 }))
    })
    return calls
}

async function mountApp() {
    const wrapper = mount(App, { attachTo: document.body })
    await flushPromises()
    return wrapper
}

function row(wrapper: Awaited<ReturnType<typeof mountApp>>, path: string) {
    const found = wrapper.findAll('li button').find((candidate) => candidate.text().includes(path))
    if (found === undefined) {
        throw new Error(`No row for ${path}`)
    }
    return found
}

function button(wrapper: Awaited<ReturnType<typeof mountApp>>, label: string) {
    const found = wrapper.findAll('button').find((candidate) => candidate.text() === label)
    if (found === undefined) {
        throw new Error(`No button "${label}"`)
    }
    return found
}

describe('the inspector page', () => {
    beforeEach(() => {
        FakeEventSource.urls = []
        vi.stubGlobal('EventSource', FakeEventSource)
    })

    afterEach(() => {
        vi.unstubAllGlobals()
        document.body.innerHTML = ''
    })

    it('asks the API and the stream relative to the page, so the access key in its path is kept', async () => {
        const plain = exchange({ path: '/hooks' })
        const replayed = exchange({ path: '/hooks', source: 'replay', replayOf: plain.id, timestamp: 9_000 })
        const calls = inspectorApi({ status: status(), own: [record(0, plain)], replayed })
        const wrapper = await mountApp()

        await row(wrapper, '/hooks').trigger('click')
        await button(wrapper, 'Replay').trigger('click')
        await flushPromises()

        expect(FakeEventSource.urls).toEqual(['api/stream'])
        expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
            'GET api/status',
            'GET api/exchanges?origin=own&limit=100',
            'GET api/log-entries?limit=500',
            `GET api/log-entries?exchangeId=${encodeURIComponent(plain.id)}&origin=own`,
            `POST api/replay/${encodeURIComponent(plain.id)}?origin=own&index=0`,
            'GET api/status',
            'GET api/exchanges?origin=own&limit=100',
            'GET api/log-entries?limit=500',
            `GET api/log-entries?exchangeId=${encodeURIComponent(plain.id)}&origin=own`,
        ])
        for (const call of calls) {
            expect(call.url.startsWith('/')).toBe(false)
        }
        wrapper.unmount()
    })

    it('opens the log pane from the status bar and selects the request an entry is linked to (phase 15)', async () => {
        const first = exchange({ path: '/first' })
        const second = exchange({ path: '/second', timestamp: 2_000 })
        const entry = (text: string, id: string) => ({
            readAt: 1_000,
            text,
            length: text.length,
            truncated: false,
            exchangeIds: [id],
            ambiguous: false,
        })
        inspectorApi({
            status: status(),
            own: [record(0, first), record(1, second)],
            logs: [
                {
                    origin: 'own',
                    block: {
                        kind: 'log_entries',
                        serviceName: 'api',
                        source: 'laravel',
                        seq: 0,
                        entries: [
                            entry('[x] local.INFO: for the first', first.id),
                            entry('[x] local.ERROR: second', second.id),
                        ],
                    },
                },
            ],
        })
        const wrapper = await mountApp()

        await button(wrapper, 'Logs 2').trigger('click')
        const pane = wrapper.get('#log-pane')
        expect(pane.text()).toContain('for the first')
        await pane.get('#log-level').setValue('error')
        expect(pane.text()).not.toContain('for the first')
        await pane.find('li').trigger('click')
        await flushPromises()
        expect(wrapper.get('[aria-label="Request details"]').text()).toContain('/second')
        expect(wrapper.findAll('[role="tab"]').map((tab) => tab.text())).toContain('Logs 1')
        await button(wrapper, 'Hide logs').trigger('click')
        expect(wrapper.find('#log-pane').exists()).toBe(false)
        wrapper.unmount()
    })

    it('lists a WebSocket handshake with its ws tag, loads its messages and offers its replay', async () => {
        const shake = handshake()
        const calls = inspectorApi({
            status: status(),
            own: [record(1, shake), record(0, exchange({ path: '/plain' }))],
            wsBlocks: wsBlocks(),
        })
        const wrapper = await mountApp()

        expect(wrapper.text()).toContain('Select a request to see its headers and body.')
        const socket = row(wrapper, '/socket')
        expect(socket.findAll('span').some((span) => span.text() === 'ws')).toBe(true)

        await socket.trigger('click')
        await flushPromises()

        expect(calls.map((call) => call.url)).toContain(`api/ws-messages/${encodeURIComponent(shake.id)}?origin=own`)
        expect(button(wrapper, 'Replay').attributes('disabled')).toBeUndefined()
        expect(button(wrapper, 'Edit & Replay').attributes('disabled')).toBeUndefined()
        await wrapper.get('#tab-messages').trigger('click')
        expect(wrapper.get('[role="tabpanel"]').findAll('li')).toHaveLength(5)

        await row(wrapper, '/plain').trigger('click')
        expect(button(wrapper, 'Replay').attributes('disabled')).toBeUndefined()
        wrapper.unmount()
    })

    it('shows both logs while watching, with the remote tag on the teammate rows', async () => {
        const calls = inspectorApi({
            status: status({ watching: true, services: [], replayTarget: 'http://127.0.0.1:5000' }),
            own: [record(0, exchange({ path: '/mine', source: 'replay', timestamp: 3_000 }))],
            remote: [record(0, exchange({ path: '/theirs', source: 'p2p_peer' }), 'remote')],
        })
        const wrapper = await mountApp()

        expect(calls.map((call) => call.url)).toContain('api/exchanges?origin=remote&limit=100')
        expect(wrapper.text()).toContain('Watching a shared log')
        expect(row(wrapper, '/theirs').text()).toContain('remote')
        expect(row(wrapper, '/mine').text()).not.toContain('remote')

        await row(wrapper, '/theirs').trigger('click')
        expect(wrapper.text()).toContain('remote log')
        wrapper.unmount()
    })

    it('shows and replays the row that was clicked when a watched log holds one id twice', async () => {
        // Security audit of 2026-11-28: the writer of a log chooses its ids. With one id on two blocks the page
        // showed one request and the replay sent the other
        const harmless = exchange({ path: '/health', source: 'p2p_peer', timestamp: 5_000 })
        const other = {
            ...exchange({ path: '/admin/delete-all', source: 'p2p_peer', timestamp: 1_000 }),
            id: harmless.id,
        }
        const replayed = exchange({ path: '/admin/delete-all', source: 'replay', timestamp: 9_000 })
        const calls = inspectorApi({
            status: status({ watching: true, services: [], replayTarget: 'http://127.0.0.1:5000' }),
            own: [],
            remote: [record(0, harmless, 'remote'), record(1, other, 'remote')],
            replayed,
        })
        const wrapper = await mountApp()

        await row(wrapper, '/health').trigger('click')
        expect(wrapper.get('[aria-label="Request details"]').text()).toContain('/health')
        expect(row(wrapper, '/health').attributes('aria-current')).toBe('true')
        expect(row(wrapper, '/admin/delete-all').attributes('aria-current')).toBeUndefined()

        await row(wrapper, '/admin/delete-all').trigger('click')
        expect(wrapper.get('[aria-label="Request details"]').text()).toContain('/admin/delete-all')
        expect(row(wrapper, '/health').attributes('aria-current')).toBeUndefined()

        await button(wrapper, 'Replay').trigger('click')
        await flushPromises()
        expect(calls.filter((call) => call.method === 'POST').map((call) => call.url)).toEqual([
            `api/replay/${encodeURIComponent(harmless.id)}?origin=remote&index=1`,
        ])
        wrapper.unmount()
    })

    it('shows the sentence of the inspector when it refuses the page, for example without the key', async () => {
        vi.stubGlobal('fetch', () =>
            Promise.resolve(
                Response.json(
                    {
                        error: 'forbidden_key',
                        message:
                            'Open the inspector at the address hopwire printed: it carries the access key of this run',
                    },
                    { status: 403 }
                )
            )
        )
        const wrapper = await mountApp()

        expect(wrapper.get('[role="alert"]').text()).toBe(
            'Open the inspector at the address hopwire printed: it carries the access key of this run'
        )
        wrapper.unmount()
    })
})
