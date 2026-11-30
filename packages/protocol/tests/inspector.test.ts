import { describe, expect, it } from 'vitest'
import { ProtocolError, decodeReplayOverrides } from '../src/index.js'

describe('replay overrides', () => {
    it('accepts an empty object and every field', () => {
        expect(decodeReplayOverrides({})).toEqual({})
        expect(
            decodeReplayOverrides({
                method: 'PUT',
                path: '/hooks?x=1',
                headers: [
                    ['content-type', 'application/json'],
                    ['x-a', '1'],
                ],
                bodyBase64: 'e30=',
            })
        ).toEqual({
            method: 'PUT',
            path: '/hooks?x=1',
            headers: [
                ['content-type', 'application/json'],
                ['x-a', '1'],
            ],
            bodyBase64: 'e30=',
        })
        expect(decodeReplayOverrides({ bodyBase64: '' })).toEqual({ bodyBase64: '' })
    })

    it.each([
        ['an array', []],
        ['null', null],
        ['a string', 'replay'],
        ['an unknown field', { body: 'x' }],
        ['an empty method', { method: '' }],
        ['a method that is not a string', { method: 1 }],
        ['a path without a leading slash', { path: 'hooks' }],
        ['headers as a record', { headers: { a: 'b' } }],
        ['a body that is not Base64', { bodyBase64: 'not base64!' }],
        ['a Base64 body with broken padding', { bodyBase64: 'e30' }],
    ])('rejects %s', (_label, value) => {
        expect(() => decodeReplayOverrides(value)).toThrow(ProtocolError)
    })
})
