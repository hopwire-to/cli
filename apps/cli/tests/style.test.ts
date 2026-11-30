import { describe, expect, it } from 'vitest'
import { decorate, wantsColor } from '../src/style.js'

const ESC = '\u001b['

describe('colour for a terminal', () => {
    it('is on for a terminal only, and off with NO_COLOR or a dumb terminal', () => {
        expect(wantsColor({ isTTY: true }, {})).toBe(true)
        expect(wantsColor({ isTTY: false }, {})).toBe(false)
        expect(wantsColor({}, {})).toBe(false)
        expect(wantsColor({ isTTY: true }, { NO_COLOR: '1' })).toBe(false)
        expect(wantsColor({ isTTY: true }, { NO_COLOR: '' })).toBe(true)
        expect(wantsColor({ isTTY: true }, { TERM: 'dumb' })).toBe(false)
    })

    it('marks the label of a line of facts and leaves the text of the line as it is', () => {
        expect(decorate('Forwarding   http://127.0.0.1:4041 -> http://127.0.0.1:3000')).toBe(
            `${ESC}1mForwarding   ${ESC}0mhttp://127.0.0.1:4041 -> http://127.0.0.1:3000`
        )
        expect(decorate('Public URL   https://demo.hwr.sh')).toBe(
            `${ESC}1mPublic URL   ${ESC}0m${ESC}36mhttps://demo.hwr.sh${ESC}0m`
        )
        expect(decorate('Notice       The shared log')).toBe(`${ESC}1;33mNotice       ${ESC}0mThe shared log`)
    })

    it('colours the status of an exchange by its class', () => {
        expect(decorate('GET     /hooks  200  12ms')).toBe(`GET     /hooks  ${ESC}32m200${ESC}0m${ESC}2m  12ms${ESC}0m`)
        expect(decorate('api  POST    /x  502  3ms')).toContain(`${ESC}31m502${ESC}0m`)
        expect(decorate('GET     /x  404  3ms')).toContain(`${ESC}33m404${ESC}0m`)
    })

    it('marks the heading of the next steps and what is meant to be copied', () => {
        expect(decorate('Next steps')).toBe(`${ESC}1mNext steps${ESC}0m`)
        expect(decorate('      hopwire connect abc --port 4141')).toBe(
            `${ESC}36m      hopwire connect abc --port 4141${ESC}0m`
        )
    })

    it('leaves every other line alone', () => {
        for (const line of [
            '',
            '  Send requests to http://127.0.0.1:4041.',
            '{"jsonrpc":"2.0","id":1}',
            'a'.repeat(64),
        ]) {
            expect(decorate(line)).toBe(line)
        }
    })
})
