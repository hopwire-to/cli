import { describe, expect, it } from 'vitest'
import { ProtocolError, decodeRelayControl, encodeRelayControl, isRelayDialId, isRelayTopic } from '../src/index.js'

const TOPIC = 'ab'.repeat(32)
const DIAL = 'c0'.repeat(16)

describe('relay control messages', () => {
    it('round-trips a dial and a paired message', () => {
        expect(decodeRelayControl(encodeRelayControl({ type: 'dial', dial: DIAL, topic: TOPIC }))).toEqual({
            type: 'dial',
            dial: DIAL,
            topic: TOPIC,
        })
        expect(decodeRelayControl(encodeRelayControl({ type: 'paired' }))).toEqual({ type: 'paired' })
    })

    it.each([
        ['no JSON', 'dial'],
        ['an array', '[]'],
        ['an unknown type', '{"type":"hello"}'],
        ['a dial without a topic', `{"type":"dial","dial":"${DIAL}"}`],
        ['a dial id that is too short', `{"type":"dial","dial":"abc","topic":"${TOPIC}"}`],
        ['a topic in upper case', `{"type":"dial","dial":"${DIAL}","topic":"${TOPIC.toUpperCase()}"}`],
    ])('refuses %s', (_, text) => {
        expect(() => decodeRelayControl(text)).toThrow(ProtocolError)
    })

    it('takes topics and dial ids only in their one form', () => {
        expect(isRelayTopic(TOPIC)).toBe(true)
        expect(isRelayTopic(TOPIC.toUpperCase())).toBe(false)
        expect(isRelayTopic(TOPIC.slice(2))).toBe(false)
        expect(isRelayDialId(DIAL)).toBe(true)
        expect(isRelayDialId(`${DIAL}0`)).toBe(false)
    })
})
