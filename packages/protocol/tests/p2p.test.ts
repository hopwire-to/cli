import { describe, expect, it } from 'vitest'
import {
    P2P_PREFACE_MAX_BYTES,
    ProtocolError,
    decodeP2pFlowMessage,
    decodeP2pPreface,
    decodeP2pPrefaceReply,
    encodeP2pFlowMessage,
    encodeP2pPreface,
    encodeP2pPrefaceReply,
    isPublicKeyHex,
} from '../src/index.js'

describe('connect preface', () => {
    it('is one JSON line as the spec writes it', () => {
        expect(encodeP2pPreface(null)).toBe('{"v":1,"service":null}\n')
        expect(encodeP2pPreface('api')).toBe('{"v":1,"service":"api"}\n')
        expect(encodeP2pPrefaceReply({ ok: true })).toBe('{"ok":true}\n')
        expect(encodeP2pPrefaceReply({ error: 'unknown_service' })).toBe('{"error":"unknown_service"}\n')
    })

    it('reads back what it wrote, with or without the newline', () => {
        expect(decodeP2pPreface(encodeP2pPreface('api'))).toEqual({ v: 1, service: 'api' })
        expect(decodeP2pPreface('{"v":1,"service":null}')).toEqual({ v: 1, service: null })
        expect(decodeP2pPrefaceReply(encodeP2pPrefaceReply({ ok: true }))).toEqual({ ok: true })
        expect(decodeP2pPrefaceReply('{"error":"service_required"}')).toEqual({ error: 'service_required' })
        expect(decodeP2pPrefaceReply('{"error":"bad_preface"}\n')).toEqual({ error: 'bad_preface' })
    })

    it.each([
        ['text that is not JSON', 'GET / HTTP/1.1'],
        ['an array', '[1]'],
        ['another version', '{"v":2,"service":null}'],
        ['a missing version', '{"service":null}'],
        ['a missing service', '{"v":1}'],
        ['an empty service name', '{"v":1,"service":""}'],
        ['a service that is not a string', '{"v":1,"service":7}'],
        ['an unknown field', '{"v":1,"service":null,"token":"x"}'],
        ['a line above the limit', `{"v":1,"service":"${'a'.repeat(P2P_PREFACE_MAX_BYTES)}"}`],
    ])('rejects %s as a preface', (_label, text) => {
        expect(() => decodeP2pPreface(text)).toThrow(ProtocolError)
    })

    it.each([
        ['text that is not JSON', 'HTTP/1.1 200 OK'],
        ['ok that is not true', '{"ok":false}'],
        ['an unknown error code', '{"error":"teapot"}'],
        ['an empty object', '{}'],
    ])('rejects %s as an answer', (_label, text) => {
        expect(() => decodeP2pPrefaceReply(text)).toThrow(ProtocolError)
    })

    it('refuses to write a preface that would exceed the limit', () => {
        expect(() => encodeP2pPreface('a'.repeat(P2P_PREFACE_MAX_BYTES))).toThrow(ProtocolError)
        // Counted in bytes, not characters
        expect(() => encodeP2pPreface('ä'.repeat(600))).toThrow(ProtocolError)
        expect(encodeP2pPreface('a'.repeat(900)).length).toBeLessThanOrEqual(P2P_PREFACE_MAX_BYTES)
    })
})

describe('public keys', () => {
    it('are 64 hexadecimal characters in either case', () => {
        expect(isPublicKeyHex('a'.repeat(64))).toBe(true)
        expect(isPublicKeyHex('0123456789ABCDEF'.repeat(4))).toBe(true)
        expect(isPublicKeyHex('a'.repeat(63))).toBe(false)
        expect(isPublicKeyHex('g'.repeat(64))).toBe(false)
        expect(isPublicKeyHex(`${'a'.repeat(64)}\n`)).toBe(false)
    })
})

describe('flow messages of a connect stream', () => {
    it('carry a read count or a probe and read back what was written', () => {
        expect(encodeP2pFlowMessage({ read: 0 })).toBe('{"read":0}')
        expect(decodeP2pFlowMessage(encodeP2pFlowMessage({ read: 4_194_304 }))).toEqual({ read: 4_194_304 })
        expect(decodeP2pFlowMessage(encodeP2pFlowMessage({ probe: true }))).toEqual({ probe: true })
        expect(decodeP2pFlowMessage(encodeP2pFlowMessage({ read: Number.MAX_SAFE_INTEGER }))).toEqual({
            read: Number.MAX_SAFE_INTEGER,
        })
    })

    it.each([
        ['text that is not JSON', 'read 5'],
        ['an array', '[5]'],
        ['null', 'null'],
        ['an empty object', '{}'],
        ['a negative count', '{"read":-1}'],
        ['a count with a fraction', '{"read":1.5}'],
        ['a count that is a string', '{"read":"5"}'],
        ['a count beyond safe integers', '{"read":1e300}'],
        ['a probe that is not true', '{"probe":false}'],
        ['a message above the limit', `{"read":1,"padding":"${'a'.repeat(64)}"}`],
    ])('rejects %s', (_label, text) => {
        expect(() => decodeP2pFlowMessage(text)).toThrow(ProtocolError)
    })
})
