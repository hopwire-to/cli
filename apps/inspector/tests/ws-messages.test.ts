import { describe, expect, it } from 'vitest'
import { decodeReplayOverrides } from '@hopwire/protocol'
import { textToBase64 } from '../src/lib/body'
import {
    closedByLabel,
    describePayload,
    draftMessage,
    filterMessages,
    mergeBlocks,
    sessionKey,
    timeline,
    truncatedInReason,
    validateWsDraft,
    wsDraft,
    wsOverridesFromDraft,
} from '../src/lib/ws-messages'
import { wsBlocks } from './components/fixtures'

describe('recorded WebSocket messages', () => {
    it('merges blocks without duplicates in seq order and flattens them into one timeline', () => {
        const [first, second] = wsBlocks()
        const merged = mergeBlocks([second!], [first!, second!])
        expect(merged.map((block) => block.seq)).toEqual([0, 1])
        const { messages, close } = timeline(merged)
        expect(messages.map((message) => message.position)).toEqual([0, 1, 2, 3, 4])
        expect(close).toMatchObject({ code: 4001, by: 'client' })
        expect(timeline([first!]).close).toBeNull()
        expect(sessionKey('remote', 'abc')).toBe('remote:abc')
    })

    it('shows JSON formatted, text as text and binary as hex', () => {
        const json = { binary: false, dataBase64: textToBase64('{"a":1}'), truncated: false }
        expect(describePayload(json)).toMatchObject({ kind: 'json', formatted: '{\n  "a": 1\n}' })
        expect(describePayload({ ...json, dataBase64: textToBase64('hi') })).toEqual({ kind: 'text', text: 'hi' })
        expect(describePayload({ ...json, dataBase64: '' })).toEqual({ kind: 'text', text: '' })
        expect(describePayload({ binary: true, dataBase64: 'AAH/', truncated: false })).toEqual({
            kind: 'binary',
            hex: '00 01 ff',
            more: false,
        })
        const long = describePayload({ binary: true, dataBase64: btoa('x'.repeat(300)), truncated: false })
        expect(long).toMatchObject({ kind: 'binary', more: true })
    })

    it('filters by direction and by the text of text messages', () => {
        const { messages } = timeline(wsBlocks())
        expect(filterMessages(messages, { text: '', direction: 'out' })).toHaveLength(3)
        expect(filterMessages(messages, { text: 'PING', direction: '' }).map((m) => m.position)).toEqual([1, 2])
        expect(filterMessages(messages, { text: 'ff', direction: '' })).toEqual([])
    })

    it('names who closed and why a replay is refused', () => {
        expect(['client', 'service', 'hopwire'].map((by) => closedByLabel(by as 'client'))).toEqual([
            'the client',
            'the service',
            'Hopwire',
        ])
        expect(truncatedInReason(timeline(wsBlocks()).messages)).toBeNull()
        expect(truncatedInReason(timeline(wsBlocks({ truncatedIn: true })).messages)).toContain('only in part')
    })

    it('builds the Edit & Replay form from the client messages and sends what it holds', () => {
        const draft = wsDraft('/socket', [['Host', 'x']], timeline(wsBlocks()).messages)
        expect(draft.messages.map((message) => [message.binary, message.text, message.atMs])).toEqual([
            [false, 'ping one', 20],
            [true, '', 40],
        ])
        expect(draft.timing).toBe('recorded')
        draft.messages.push(draftMessage('new'))
        const overrides = wsOverridesFromDraft(draft)
        // What the form sends is what the API takes
        expect(decodeReplayOverrides(overrides)).toEqual(overrides)
        expect(overrides.messages?.[2]).toEqual({ binary: false, dataBase64: textToBase64('new') })
        expect(validateWsDraft(draft)).toBeNull()
        expect(validateWsDraft({ ...draft, path: 'no slash' })).toContain('must start with /')
        expect(validateWsDraft({ ...draft, headers: [{ name: 'bad name', value: '' }] })).toContain('header name')
        const cutBinary = { ...draft.messages[1]!, truncated: true }
        expect(validateWsDraft({ ...draft, messages: [cutBinary] })).toContain('Remove it')
    })
})
