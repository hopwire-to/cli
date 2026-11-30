// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import StatusBar from '../../src/components/StatusBar.vue'
import { status } from '../fixtures'

describe('StatusBar', () => {
    it('tags watch mode and names the replay target of the watch', () => {
        const wrapper = mount(StatusBar, {
            props: {
                status: status({ watching: true, services: [], replayTarget: 'http://127.0.0.1:5000' }),
                stream: 'live',
            },
        })

        expect(wrapper.text()).toContain('Watching a shared log')
        expect(wrapper.text()).toContain('Private mode')
        expect(wrapper.text()).toContain('http://127.0.0.1:5000')
        expect(wrapper.get('[role="status"]').text()).toBe('Live')
    })

    it('says how to set a replay target when the watch has none', () => {
        const wrapper = mount(StatusBar, {
            props: { status: status({ watching: true, services: [], replayTarget: null }), stream: 'live' },
        })

        expect(wrapper.text()).toContain('none: start hopwire watch with --replay-target <url>')
    })

    it('has no watch tag for a tunnel of its own', () => {
        const wrapper = mount(StatusBar, { props: { status: status(), stream: 'reconnecting' } })

        expect(wrapper.text()).not.toContain('Watching a shared log')
        expect(wrapper.get('[role="status"]').text()).toBe('Reconnecting')
    })

    it('shows public mode, the public URL and the peer key with copy buttons', () => {
        const wrapper = mount(StatusBar, {
            props: {
                status: status({
                    mode: 'public',
                    publicUrls: ['https://demo.hwr.sh'],
                    peerKey: 'c'.repeat(64),
                }),
                stream: 'live',
            },
        })

        expect(wrapper.text()).toContain('Public mode')
        expect(wrapper.text()).toContain('https://demo.hwr.sh')
        expect(wrapper.find('[aria-label="Copy public URL"]').exists()).toBe(true)
        expect(wrapper.find('[aria-label="Copy peer key"]').exists()).toBe(true)
        expect(wrapper.find('[aria-label="Copy log key"]').exists()).toBe(true)
    })
})
