// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import type { ExchangeRecord } from '@hopwire/protocol'
import ExchangeList from '../../src/components/ExchangeList.vue'
import { exchange, record } from '../fixtures'
import { handshake } from './fixtures'

function mountList(
    records: ExchangeRecord[],
    props: Partial<{ services: string[]; selectedKey: string | null; hasOlder: boolean; loadingOlder: boolean }> = {}
) {
    return mount(ExchangeList, {
        props: { records, services: ['api'], selectedKey: null, hasOlder: false, loadingOlder: false, ...props },
    })
}

const rows = (wrapper: ReturnType<typeof mountList>) => wrapper.findAll('li button[type="button"]')

describe('ExchangeList', () => {
    it('shows one row per exchange with method, path, status, duration and source, in the order given', () => {
        const second = exchange({ path: '/second', timestamp: 2_000 })
        second.response = { ...second.response, status: 404, durationMs: 1_500 }
        const first = exchange({ path: '/first' })
        first.request = { ...first.request, method: 'GET' }
        const wrapper = mountList([record(1, second), record(0, first)])

        const found = rows(wrapper)
        expect(found).toHaveLength(2)
        expect(found[0]?.text()).toContain('POST')
        expect(found[0]?.text()).toContain('/second')
        expect(found[0]?.text()).toContain('404')
        expect(found[0]?.text()).toContain('1.50 s')
        expect(found[0]?.text()).toContain('local')
        expect(found[1]?.text()).toContain('GET')
        expect(found[1]?.text()).toContain('/first')
        expect(found[1]?.text()).toContain('200')
        expect(found[1]?.text()).toContain('3 ms')
        expect(wrapper.text()).not.toContain('No requests yet.')
    })

    it('says that there are no requests yet when the list is empty', () => {
        expect(mountList([]).text()).toContain('No requests yet.')
    })

    it('emits the id of the row that is clicked and marks the selected row', async () => {
        const first = exchange({ path: '/first' })
        const second = exchange({ path: '/second', timestamp: 2_000 })
        const wrapper = mountList([record(1, second), record(0, first)], { selectedKey: 'own:0' })

        await rows(wrapper)[0]?.trigger('click')

        expect(wrapper.emitted('select')).toEqual([['own:1']])
        expect(rows(wrapper)[1]?.attributes('aria-current')).toBe('true')
        expect(rows(wrapper)[0]?.attributes('aria-current')).toBeUndefined()
    })

    it('filters by text and says when nothing matches', async () => {
        const wrapper = mountList([
            record(1, exchange({ path: '/orders', timestamp: 2_000 })),
            record(0, exchange({ path: '/hooks' })),
        ])

        await wrapper.find('#traffic-filter').setValue('orders')
        expect(rows(wrapper).map((row) => row.text())).toEqual([expect.stringContaining('/orders')])

        await wrapper.find('#traffic-filter').setValue('nothing-like-this')
        expect(rows(wrapper)).toHaveLength(0)
        expect(wrapper.text()).toContain('No request matches the filter.')
    })

    it('shows service names and the service filter only when there are several services', async () => {
        const records = [
            record(1, exchange({ path: '/a', serviceName: 'web', timestamp: 2_000 })),
            record(0, exchange({ path: '/b', serviceName: 'api' })),
        ]

        expect(mountList(records).find('#traffic-service').exists()).toBe(false)

        const wrapper = mountList(records, { services: ['api', 'web'] })
        expect(rows(wrapper)[0]?.text()).toContain('web')
        await wrapper.find('#traffic-service').setValue('api')
        expect(rows(wrapper).map((row) => row.text())).toEqual([expect.stringContaining('/b')])
    })

    it('tags exchanges of the watched log as remote and replays as replay', () => {
        const wrapper = mountList([
            record(0, exchange({ path: '/replayed', source: 'replay', timestamp: 2_000 }), 'own'),
            record(0, exchange({ path: '/theirs', source: 'p2p_peer' }), 'remote'),
        ])

        const [replayed, theirs] = rows(wrapper)
        expect(replayed?.text()).toContain('replay')
        expect(replayed?.text()).not.toContain('remote')
        expect(theirs?.text()).toContain('remote')
        expect(theirs?.text()).toContain('peer')
    })

    it('tags the opening handshake of a WebSocket as ws, and no other exchange', () => {
        const wrapper = mountList([record(1, handshake()), record(0, exchange({ path: '/plain' }))])

        const [socket, plain] = rows(wrapper)
        const tag = socket?.findAll('span').find((span) => span.text() === 'ws')
        expect(tag?.attributes('title')).toContain('WebSocket handshake')
        expect(socket?.text()).toContain('101')
        expect(plain?.findAll('span').some((span) => span.text() === 'ws')).toBe(false)
    })

    it('offers older requests and emits load-older, and shows that it is loading', async () => {
        const wrapper = mountList([record(0, exchange())], { hasOlder: true })

        const button = wrapper.findAll('button').find((candidate) => candidate.text() === 'Load older requests')
        await button?.trigger('click')
        expect(wrapper.emitted('load-older')).toHaveLength(1)

        await wrapper.setProps({ loadingOlder: true })
        const loading = wrapper.findAll('button').find((candidate) => candidate.text() === 'Loading')
        expect(loading?.attributes('disabled')).toBeDefined()

        expect(mountList([record(0, exchange())]).text()).not.toContain('Load older requests')
    })
})
