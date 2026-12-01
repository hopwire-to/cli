// @vitest-environment jsdom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import type {
    CapturedExchange,
    CapturedWsMessages,
    ExchangeRecord,
    InspectorStatus,
    ReplayOverrides,
} from '@hopwire/protocol'
import ExchangeDetail from '../../src/components/ExchangeDetail.vue'
import { ApiError } from '../../src/lib/api'
import { textToBase64 } from '../../src/lib/body'
import { logItems } from '../../src/lib/log-entries'
import { exchange, record, status } from '../fixtures'
import { JSON_BODY, binary, handshake, truncated, wsBlocks } from './fixtures'

type Replay = (record: ExchangeRecord, overrides?: ReplayOverrides) => Promise<CapturedExchange>

function mountDetail(
    shown: ExchangeRecord,
    options: {
        status?: InspectorStatus | null
        replay?: Replay
        originalLoaded?: boolean
        wsBlocks?: CapturedWsMessages[] | null
    } = {}
) {
    const replay = vi.fn<Replay>(
        options.replay ?? (() => Promise.resolve(exchange({ path: '/replayed', source: 'replay' })))
    )
    const wrapper = mount(ExchangeDetail, {
        props: {
            record: shown,
            status: options.status === undefined ? status() : options.status,
            originalLoaded: options.originalLoaded ?? false,
            replay,
            wsBlocks: options.wsBlocks ?? null,
        },
    })
    return { wrapper, replay }
}

function button(wrapper: VueWrapper, label: string) {
    const found = wrapper.findAll('button').find((candidate) => candidate.text() === label)
    if (found === undefined) {
        throw new Error(`No button "${label}"`)
    }
    return found
}

const panel = (wrapper: VueWrapper) => wrapper.get('[role="tabpanel"]')

/** An exchange with a JSON request and a text response */
function withBodies(): CapturedExchange {
    const base = exchange({ path: '/orders' })
    return {
        ...base,
        request: {
            ...base.request,
            headers: [
                ['Content-Type', 'application/json'],
                ['X-Request', 'one'],
            ],
            bodyBase64: JSON_BODY,
        },
        response: {
            ...base.response,
            status: 201,
            headers: [['X-Response', 'two']],
            bodyBase64: textToBase64('created'),
        },
    }
}

describe('ExchangeDetail', () => {
    describe('tabs', () => {
        it('opens on the request with its headers and the JSON body formatted', () => {
            const { wrapper } = mountDetail(record(0, withBodies()))

            expect(wrapper.get('#tab-request').attributes('aria-selected')).toBe('true')
            expect(wrapper.get('#tab-response').attributes('aria-selected')).toBe('false')
            expect(panel(wrapper).text()).toContain('X-Request')
            expect(panel(wrapper).text()).not.toContain('X-Response')
            expect(panel(wrapper).get('pre').text()).toBe('{\n  "ok": true,\n  "n": 1\n}')
            expect(panel(wrapper).text()).toContain('JSON, 17 B')
        })

        it('shows the response headers and body on the response tab', async () => {
            const { wrapper } = mountDetail(record(0, withBodies()))

            await wrapper.get('#tab-response').trigger('click')

            expect(wrapper.get('#tab-response').attributes('aria-selected')).toBe('true')
            expect(panel(wrapper).attributes('aria-labelledby')).toBe('tab-response')
            expect(panel(wrapper).text()).toContain('X-Response')
            expect(panel(wrapper).text()).not.toContain('X-Request')
            expect(panel(wrapper).get('pre').text()).toBe('created')
            expect(panel(wrapper).text()).toContain('Text, 7 B')
        })

        it('says when a message has no headers and no body', async () => {
            const { wrapper } = mountDetail(record(0, exchange()))

            await wrapper.get('#tab-response').trigger('click')

            expect(panel(wrapper).text()).toContain('No headers.')
            expect(panel(wrapper).text()).toContain('No body.')
        })
    })

    describe('truncated body', () => {
        it('notes that the log keeps only part of the body and that the whole one was forwarded', () => {
            const { wrapper } = mountDetail(record(0, truncated('{"partial":')))

            const note = panel(wrapper).get('[role="note"]')
            expect(note.text()).toContain('Truncated: the log keeps only the first 11 B of this body.')
            expect(note.text()).toContain('The full body was forwarded.')
        })

        it('has no such note for a body that was kept whole', () => {
            const { wrapper } = mountDetail(record(0, withBodies()))

            expect(panel(wrapper).find('[role="note"]').exists()).toBe(false)
        })

        it('blocks Replay and leaves Edit & Replay, which warns that only the first part is in the log', async () => {
            const { wrapper, replay } = mountDetail(record(0, truncated('first part')))

            expect(button(wrapper, 'Replay').attributes('disabled')).toBeDefined()
            expect(wrapper.text()).toContain('The stored body was truncated. Use Edit & Replay to supply the body.')

            await button(wrapper, 'Edit & Replay').trigger('click')
            expect(wrapper.text()).toContain('The log holds only the first part of this body.')
            expect((wrapper.get('#replay-body').element as HTMLTextAreaElement).value).toBe('first part')

            await wrapper.get('#replay-body').setValue('the whole body')
            await wrapper.get('form').trigger('submit')
            expect(replay).toHaveBeenCalledWith(
                expect.objectContaining({ origin: 'own', index: 0 }),
                expect.objectContaining({ bodyBase64: textToBase64('the whole body') })
            )
        })

        it('blocks both buttons for a truncated binary body', () => {
            const { wrapper } = mountDetail(record(0, binary(true)))

            expect(button(wrapper, 'Replay').attributes('disabled')).toBeDefined()
            expect(button(wrapper, 'Edit & Replay').attributes('disabled')).toBeDefined()
            expect(wrapper.text()).toContain('The stored body is binary and was truncated')
        })
    })

    describe('Replay', () => {
        it('sends the stored request without changes, then shows the new exchange on its response tab', async () => {
            const original = withBodies()
            const result = exchange({ path: '/orders', source: 'replay', replayOf: original.id, timestamp: 9_000 })
            const { wrapper, replay } = mountDetail(record(0, original), { replay: () => Promise.resolve(result) })

            expect(wrapper.text()).toContain('Goes to')
            expect(wrapper.text()).toContain('http://127.0.0.1:3000')

            await button(wrapper, 'Replay').trigger('click')
            await flushPromises()

            expect(replay).toHaveBeenCalledWith(record(0, original), undefined)
            expect(wrapper.emitted('select')).toEqual([[result.id]])
            expect(wrapper.get('#tab-response').attributes('aria-selected')).toBe('true')
        })

        it('shows that it is sending and cannot be pressed twice', async () => {
            let finish: (value: CapturedExchange) => void = () => undefined
            const pending = new Promise<CapturedExchange>((resolve) => (finish = resolve))
            const { wrapper, replay } = mountDetail(record(0, withBodies()), { replay: () => pending })

            await button(wrapper, 'Replay').trigger('click')

            const sending = button(wrapper, 'Sending')
            expect(sending.attributes('disabled')).toBeDefined()
            expect(sending.attributes('aria-busy')).toBe('true')
            expect(button(wrapper, 'Edit & Replay').attributes('disabled')).toBeDefined()
            await sending.trigger('click')
            expect(replay).toHaveBeenCalledTimes(1)

            finish(exchange({ source: 'replay' }))
            await flushPromises()
            expect(button(wrapper, 'Replay').attributes('disabled')).toBeUndefined()
        })

        it('shows the sentence of the API when the replay fails', async () => {
            const { wrapper } = mountDetail(record(0, withBodies()), {
                replay: () =>
                    Promise.reject(
                        new ApiError(409, 'no_replay_target', 'There is no replay target for this exchange')
                    ),
            })

            await button(wrapper, 'Replay').trigger('click')
            await flushPromises()

            expect(wrapper.get('[role="alert"]').text()).toBe('There is no replay target for this exchange')
            expect(wrapper.emitted('select')).toBeUndefined()
        })

        it('is blocked with the reason when the service is not part of this tunnel', () => {
            const { wrapper } = mountDetail(record(0, exchange({ serviceName: 'gone' })))

            expect(button(wrapper, 'Replay').attributes('disabled')).toBeDefined()
            expect(button(wrapper, 'Edit & Replay').attributes('disabled')).toBeDefined()
            expect(wrapper.get('[role="note"]').text()).toBe(
                'The service "gone" is not part of this tunnel, so there is nothing to replay to.'
            )
        })

        it('links to the exchange it replays once that one is loaded', async () => {
            const replayed = exchange({ source: 'replay', replayOf: 'original-id-1234' })

            expect(mountDetail(record(1, replayed)).wrapper.find('dd button').exists()).toBe(false)

            const { wrapper } = mountDetail(record(1, replayed), { originalLoaded: true })
            const link = wrapper.get('dd button')
            expect(link.text()).toBe('original')
            await link.trigger('click')
            expect(wrapper.emitted('select')).toEqual([['original-id-1234']])
        })
    })

    describe('Edit & Replay', () => {
        it('starts from the stored request and sends what the form holds', async () => {
            const original = withBodies()
            const { wrapper, replay } = mountDetail(record(0, original))

            await button(wrapper, 'Edit & Replay').trigger('click')

            expect((wrapper.get('#replay-method').element as HTMLSelectElement).value).toBe('POST')
            expect((wrapper.get('#replay-path').element as HTMLInputElement).value).toBe('/orders')
            expect((wrapper.get('#replay-body').element as HTMLTextAreaElement).value).toBe('{"ok":true,"n":1}')
            expect(wrapper.find('[role="tablist"]').exists()).toBe(false)

            await wrapper.get('#replay-method').setValue('PUT')
            await wrapper.get('#replay-path').setValue('/orders/2')
            await wrapper.get('[aria-label="Header 2 value"]').setValue('changed')
            await button(wrapper, 'Add header').trigger('click')
            await wrapper.get('[aria-label="Header 3 name"]').setValue('X-Added')
            await wrapper.get('[aria-label="Header 3 value"]').setValue('yes')
            await wrapper.get('[aria-label="Remove header Content-Type"]').trigger('click')
            await button(wrapper, 'Format JSON').trigger('click')
            expect((wrapper.get('#replay-body').element as HTMLTextAreaElement).value).toBe(
                '{\n  "ok": true,\n  "n": 1\n}'
            )
            await wrapper.get('form').trigger('submit')
            await flushPromises()

            expect(replay).toHaveBeenCalledWith(record(0, original), {
                method: 'PUT',
                path: '/orders/2',
                headers: [
                    ['X-Request', 'changed'],
                    ['X-Added', 'yes'],
                ],
                bodyBase64: textToBase64('{\n  "ok": true,\n  "n": 1\n}'),
            })
            // Back to the tabs with the new exchange
            expect(wrapper.find('form').exists()).toBe(false)
            expect(wrapper.get('#tab-response').attributes('aria-selected')).toBe('true')
        })

        it('sends nothing while the form is invalid and says why', async () => {
            const { wrapper, replay } = mountDetail(record(0, withBodies()))

            await button(wrapper, 'Edit & Replay').trigger('click')
            await wrapper.get('#replay-path').setValue('no-slash')
            await wrapper.get('form').trigger('submit')

            expect(wrapper.get('[role="alert"]').text()).toBe('The path must start with / and must not contain spaces.')
            expect(replay).not.toHaveBeenCalled()
        })

        it('keeps the form and shows the answer of a failed replay in it', async () => {
            const { wrapper } = mountDetail(record(0, withBodies()), {
                replay: () =>
                    Promise.reject(
                        new ApiError(400, 'invalid_request', 'A header has a name or value that cannot be sent')
                    ),
            })

            await button(wrapper, 'Edit & Replay').trigger('click')
            await wrapper.get('form').trigger('submit')
            await flushPromises()

            expect(wrapper.find('form').exists()).toBe(true)
            expect(wrapper.get('[role="alert"]').text()).toBe('A header has a name or value that cannot be sent')
        })

        it('goes back to the tabs on Cancel without sending', async () => {
            const { wrapper, replay } = mountDetail(record(0, withBodies()))

            await button(wrapper, 'Edit & Replay').trigger('click')
            await button(wrapper, 'Cancel').trigger('click')

            expect(wrapper.find('form').exists()).toBe(false)
            expect(wrapper.find('[role="tablist"]').exists()).toBe(true)
            expect(replay).not.toHaveBeenCalled()
        })

        it('closes when another exchange is selected', async () => {
            const { wrapper } = mountDetail(record(0, withBodies()))

            await button(wrapper, 'Edit & Replay').trigger('click')
            await wrapper.setProps({ record: record(1, exchange({ path: '/other', timestamp: 5_000 })) })

            expect(wrapper.find('form').exists()).toBe(false)
            expect(wrapper.get('h2').text()).toBe('/other')
        })

        it('sends a binary body as stored and says it cannot be edited', async () => {
            const original = binary(false)
            const { wrapper, replay } = mountDetail(record(0, original))

            await button(wrapper, 'Edit & Replay').trigger('click')
            expect(wrapper.find('#replay-body').exists()).toBe(false)
            expect(wrapper.text()).toContain('The body is binary and cannot be edited here. It is sent as captured.')

            await wrapper.get('form').trigger('submit')
            expect(replay.mock.calls[0]?.[1]).not.toHaveProperty('bodyBase64')
        })
    })

    describe('WebSocket handshake', () => {
        it('asks for its messages and shows them in the Messages tab, with the close', async () => {
            const { wrapper } = mountDetail(record(1, handshake()), { wsBlocks: wsBlocks() })
            expect(wrapper.emitted('load-messages')).toHaveLength(1)

            await wrapper.get('#tab-messages').trigger('click')
            const items = panel(wrapper).findAll('li')
            expect(items).toHaveLength(5)
            expect(items[0]?.text()).toContain('Service → client')
            expect(items[0]?.text()).toContain('"hello": 1')
            expect(items[1]?.text()).toContain('Client → service')
            expect(items[1]?.text()).toContain('+20 ms')
            expect(items[3]?.text()).toContain('00 01 ff')
            expect(panel(wrapper).text()).toContain('Closed by the client with code 4001 and reason "done".')
            expect(panel(wrapper).text()).toContain('2 messages were not captured')

            await wrapper.get('#ws-direction').setValue('in')
            expect(panel(wrapper).findAll('li')).toHaveLength(2)
            await wrapper.get('#ws-direction').setValue('')
            await wrapper.get('#ws-filter').setValue('PING')
            expect(panel(wrapper).findAll('li')).toHaveLength(2)
        })

        it('waits for the messages before Replay, then replays the handshake as it was recorded', async () => {
            const replayed = { ...handshake(), id: 'replayed', source: 'replay' as const }
            const { wrapper, replay } = mountDetail(record(1, handshake()), {
                replay: () => Promise.resolve(replayed),
            })
            expect(button(wrapper, 'Replay').attributes('disabled')).toBeDefined()
            expect(wrapper.get('[role="note"]').text()).toBe('The messages of this WebSocket are still loading.')

            await wrapper.setProps({ wsBlocks: wsBlocks() })
            expect(button(wrapper, 'Replay').attributes('disabled')).toBeUndefined()
            await button(wrapper, 'Replay').trigger('click')
            await flushPromises()
            expect(replay.mock.calls[0]?.[1]).toBeUndefined()
            expect(wrapper.emitted('select')).toEqual([['replayed']])
        })

        it('refuses Replay for a client message captured in part, and edits the client messages', async () => {
            const { wrapper, replay } = mountDetail(record(1, handshake()), {
                wsBlocks: wsBlocks({ truncatedIn: true }),
            })
            expect(button(wrapper, 'Replay').attributes('disabled')).toBeDefined()
            expect(wrapper.get('[role="note"]').text()).toBe(
                'A client message was captured only in part. Use Edit & Replay to replace or remove it.'
            )

            await button(wrapper, 'Edit & Replay').trigger('click')
            const form = wrapper.get('form')
            expect(form.text()).toContain('The log holds only the first part of this message.')
            expect(form.text()).toContain('Binary, 3 B. It cannot be edited here and is sent as captured.')
            await form.get('textarea').setValue('replaced')
            await button(wrapper, 'Add text message').trigger('click')
            await form.findAll('textarea')[1]?.setValue('added')
            await form.get('[aria-label="Move message 3 up"]').trigger('click')
            await form.get('input[value="fast"]').setValue(true)
            await form.trigger('submit')

            const overrides = replay.mock.calls[0]?.[1]
            expect(overrides).toMatchObject({ path: '/socket', timing: 'fast' })
            expect(overrides?.messages).toEqual([
                { binary: false, dataBase64: textToBase64('replaced'), atMs: 20 },
                { binary: false, dataBase64: textToBase64('added') },
                { binary: true, dataBase64: 'AAH/', atMs: 40 },
            ])
        })

        it('still shows the headers of both sides of the handshake', async () => {
            const { wrapper } = mountDetail(record(1, handshake()))

            expect(panel(wrapper).text()).toContain('websocket')
            await wrapper.get('#tab-response').trigger('click')
            expect(panel(wrapper).text()).toContain('Upgrade')
        })
    })

    describe('watch mode', () => {
        const watching = (replayTarget: string | null) =>
            status({ watching: true, replayTarget, services: [], logKey: 'b'.repeat(64) })

        it('marks an exchange of the watched log as remote and replays it to the replay target', async () => {
            const theirs = exchange({ path: '/theirs', source: 'p2p_peer', serviceName: 'their-api' })
            const { wrapper, replay } = mountDetail(record(3, theirs, 'remote'), {
                status: watching('http://127.0.0.1:5000'),
            })

            expect(wrapper.text()).toContain('Origin')
            expect(wrapper.text()).toContain('remote log')
            expect(wrapper.text()).toContain('peer')
            expect(wrapper.text()).toContain('http://127.0.0.1:5000')

            await button(wrapper, 'Replay').trigger('click')
            expect(replay).toHaveBeenCalledWith(record(3, theirs, 'remote'), undefined)
        })

        it('blocks both buttons without a replay target and says how to set one', () => {
            const { wrapper } = mountDetail(record(3, exchange({ source: 'p2p_peer' }), 'remote'), {
                status: watching(null),
            })

            expect(button(wrapper, 'Replay').attributes('disabled')).toBeDefined()
            expect(button(wrapper, 'Edit & Replay').attributes('disabled')).toBeDefined()
            expect(wrapper.get('[role="note"]').text()).toContain('--replay-target <url>')
        })

        it('shows no origin line for an exchange of the own log', () => {
            const { wrapper } = mountDetail(record(0, exchange({ source: 'replay' })), {
                status: watching('http://127.0.0.1:5000'),
            })

            expect(wrapper.text()).not.toContain('remote log')
        })
    })
})

describe('the Logs tab of an exchange (phase 15)', () => {
    const items = (exchangeId: string, ambiguous = false) =>
        logItems([
            {
                origin: 'own',
                block: {
                    kind: 'log_entries',
                    serviceName: 'api',
                    source: 'laravel',
                    seq: 0,
                    entries: [
                        {
                            readAt: 1_000,
                            text: '[x] local.ERROR: boom\n#0 /app/vendor/a.php(1): x()\n#1 /app/app/Hook.php(9): y()',
                            length: 70,
                            truncated: false,
                            exchangeIds: ambiguous ? [exchangeId, 'other-1', 'other-2'] : [exchangeId],
                            ambiguous,
                        },
                    ],
                },
            },
        ])

    function mountWithLogs(shown: ExchangeRecord, logs: ReturnType<typeof items>) {
        return mount(ExchangeDetail, {
            props: { record: shown, status: status(), originalLoaded: false, replay: vi.fn<Replay>(), logs },
        })
    }

    it('shows a Logs tab with the count only when the exchange has entries, and asks for them', async () => {
        const plain = record(0, exchange({ path: '/ok' }))
        const without = mountWithLogs(plain, [])
        expect(without.findAll('[role="tab"]').map((tab) => tab.text())).toEqual(['request', 'response'])
        expect(without.emitted('load-logs')).toHaveLength(1)

        const withLogs = mountWithLogs(plain, items(plain.exchange.id))
        expect(withLogs.findAll('[role="tab"]').map((tab) => tab.text())).toEqual(['request', 'response', 'Logs 1'])
        // A success opens on the request
        expect(withLogs.get('[aria-selected="true"]').text()).toBe('request')
        await button(withLogs, 'Logs 1').trigger('click')
        expect(panel(withLogs).text()).toContain('local.ERROR: boom')
        expect(panel(withLogs).text()).toContain('Error')
    })

    it('opens a server error on its entries, and says when other requests were in flight', async () => {
        const failed = record(0, exchange({ path: '/fail', response: { ...exchange().response, status: 500 } }))
        const wrapper = mountWithLogs(failed, [])
        await wrapper.setProps({ logs: items(failed.exchange.id, true) })
        await flushPromises()
        expect(wrapper.get('[aria-selected="true"]').text()).toBe('Logs 1')
        expect(panel(wrapper).text()).toContain('also linked to 2 other requests')
        // The application frame is emphasised, the library frame is not
        const lines = panel(wrapper).findAll('pre span')
        expect(lines[1]?.classes()).not.toContain('text-ink')
        expect(lines[2]?.classes()).toContain('text-ink')
    })
})
