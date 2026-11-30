import { describe, expect, it } from 'vitest'
import { base64ToBytes, bytesToBase64, describeBody, formatJson, textToBase64 } from '../src/lib/body'

describe('captured bodies', () => {
    it('round-trips text with characters outside ASCII through Base64', () => {
        const text = '{"name":"Zoë","note":"日本語 ✓"}'

        expect(new TextDecoder().decode(base64ToBytes(textToBase64(text)))).toBe(text)
        expect(textToBase64('{}')).toBe('e30=')
    })

    it('encodes bodies larger than one chunk', () => {
        const bytes = new Uint8Array(100_000).map((_, index) => index % 251)

        expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes)
    })

    it('shows JSON formatted and keeps the text as sent', () => {
        const body = describeBody(textToBase64('{"a":1,"b":[true,null]}'))

        expect(body).toEqual({
            kind: 'json',
            text: '{"a":1,"b":[true,null]}',
            formatted: '{\n  "a": 1,\n  "b": [\n    true,\n    null\n  ]\n}',
            bytes: 23,
        })
    })

    it('shows everything else that is UTF-8 as text', () => {
        expect(describeBody(textToBase64('a=1&b=2'))).toEqual({ kind: 'text', text: 'a=1&b=2', bytes: 7 })
        expect(describeBody(textToBase64('{"cut":'))).toMatchObject({ kind: 'text' })
        expect(describeBody(textToBase64('42'))).toMatchObject({ kind: 'text' })
    })

    it('gives a size for binary bodies and nothing for an empty one', () => {
        expect(describeBody(bytesToBase64(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00])))).toEqual({
            kind: 'binary',
            bytes: 5,
        })
        expect(describeBody(bytesToBase64(new Uint8Array([0x61, 0x00, 0x62])))).toEqual({ kind: 'binary', bytes: 3 })
        expect(describeBody('')).toEqual({ kind: 'empty' })
    })

    it('reads a truncated body that ends inside a multi-byte character as text', () => {
        const cut = new TextEncoder().encode('größe ✓').subarray(0, 9)

        expect(describeBody(bytesToBase64(cut), true)).toMatchObject({ kind: 'text', text: 'größe ' })
        expect(describeBody(bytesToBase64(cut), false)).toMatchObject({ kind: 'binary' })
    })

    it('formats JSON only when it parses', () => {
        expect(formatJson(' {"a":1} ')).toBe('{\n  "a": 1\n}')
        expect(formatJson('{a:1}')).toBeNull()
        expect(formatJson('')).toBeNull()
    })
})
