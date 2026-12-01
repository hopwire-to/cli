import { describe, expect, it } from 'vitest'
import {
    REDACTION_MARKER,
    isRedactedHeader,
    redactHeaders,
    redactJson,
    redactLogText,
    redactPath,
    redactUrlEncoded,
    redacted,
} from '../src/agent/redact.js'

describe('redaction for agents', () => {
    it('shows the length of a value and nothing of it', () => {
        expect(redacted('sk_test_EXAMPLE')).toBe('[redacted, 15 chars]')
        expect(redacted('sk_test_EXAMPLE').startsWith(REDACTION_MARKER)).toBe(true)
    })

    it('redacts credential and signature headers and keeps the scheme of authorization', () => {
        expect(
            redactHeaders([
                ['Authorization', 'Bearer sk_test_EXAMPLE'],
                ['Cookie', 'session=abc'],
                ['Set-Cookie', 'a=b'],
                ['Stripe-Signature', 't=1,v1=abc'],
                ['X-Hub-Signature-256', 'sha256=abc'],
                ['X-Api-Key', 'key'],
                ['X-Session-Id', 'id'],
                ['Content-Type', 'application/json'],
                ['Proxy-Authorization', 'Basic ZGVtbzpkZW1v'],
            ])
        ).toEqual([
            ['Authorization', 'Bearer [redacted, 15 chars]'],
            ['Cookie', '[redacted, 11 chars]'],
            ['Set-Cookie', '[redacted, 3 chars]'],
            ['Stripe-Signature', 't=1,v1=[redacted, 3 chars]'],
            ['X-Hub-Signature-256', 'sha256=[redacted, 3 chars]'],
            ['X-Api-Key', '[redacted, 3 chars]'],
            ['X-Session-Id', '[redacted, 2 chars]'],
            ['Content-Type', 'application/json'],
            ['Proxy-Authorization', 'Basic [redacted, 12 chars]'],
        ])
        expect(isRedactedHeader('content-length')).toBe(false)
    })

    it('keeps the timestamp of a signature header and redacts every other part', () => {
        expect(
            redactHeaders([
                ['stripe-signature', 't=1764490817,v1=abcdef,v0=0123'],
                ['x-signature', 'timestamp=1764490817, sig=secret'],
                // A time part that is not digits only is redacted like the rest
                ['x-signature', 't=1764490817abc,v1=x'],
                // Another form is redacted as a whole
                ['svix-signature', 'v1,c2lnbmF0dXJl'],
                ['x-signature', 'plainhex'],
                ['x-signature', ''],
            ])
        ).toEqual([
            ['stripe-signature', 't=1764490817,v1=[redacted, 6 chars],v0=[redacted, 4 chars]'],
            ['x-signature', 'timestamp=1764490817, sig=[redacted, 6 chars]'],
            ['x-signature', 't=[redacted, 13 chars],v1=[redacted, 1 chars]'],
            ['svix-signature', '[redacted, 15 chars]'],
            ['x-signature', '[redacted, 8 chars]'],
            ['x-signature', '[redacted, 0 chars]'],
        ])
    })

    it('redacts HMAC and sig headers of providers whose names say neither signature nor token', () => {
        expect(
            redactHeaders([
                ['X-Shopify-Hmac-SHA256', 'u7axUn+ZEDHeici6AV8gn26/Wl2inmBlDRMn04IOTJ0='],
                ['PAYPAL-TRANSMISSION-SIG', 'c2FtcGxl'],
                ['PAYPAL-TRANSMISSION-ID', '00000000-0000-0000-0000-sample000001'],
                ['X-Signal', 'on'],
            ])
        ).toEqual([
            ['X-Shopify-Hmac-SHA256', '[redacted, 44 chars]'],
            ['PAYPAL-TRANSMISSION-SIG', '[redacted, 8 chars]'],
            ['PAYPAL-TRANSMISSION-ID', '00000000-0000-0000-0000-sample000001'],
            ['X-Signal', 'on'],
        ])
        expect(redactPath('/auth/install?shop=a.myshopify.com&hmac=abc&timestamp=1764490817')).toBe(
            '/auth/install?shop=a.myshopify.com&hmac=[redacted, 3 chars]&timestamp=1764490817'
        )
    })

    it('keeps the timestamp of a semicolon-separated signature and of a timestamp header of its own', () => {
        expect(
            redactHeaders([
                ['Paddle-Signature', 'ts=1764490817;h1=abcdef'],
                ['X-Signature-Ed25519', 'a1b2c3'],
                ['X-Signature-Timestamp', '1764490817'],
                // A timestamp header that is not digits only is redacted like the rest
                ['X-Signature-Timestamp', '1764490817; secret'],
            ])
        ).toEqual([
            ['Paddle-Signature', 'ts=1764490817;h1=[redacted, 6 chars]'],
            ['X-Signature-Ed25519', '[redacted, 6 chars]'],
            ['X-Signature-Timestamp', '1764490817'],
            ['X-Signature-Timestamp', '[redacted, 18 chars]'],
        ])
    })

    it('redacts an authorization header without a scheme as a whole', () => {
        expect(redactHeaders([['authorization', 'opaque']])).toEqual([['authorization', '[redacted, 6 chars]']])
    })

    it('redacts sensitive query values and keeps the rest as written', () => {
        expect(redactPath('/hooks')).toBe('/hooks')
        expect(redactPath('/cb?code=1&access_token=abc&card%5Bnumber%5D=4242&x')).toBe(
            '/cb?code=1&access_token=[redacted, 3 chars]&card%5Bnumber%5D=[redacted, 4 chars]&x'
        )
        expect(redactUrlEncoded('user=a&password=p+w')).toBe('user=a&password=[redacted, 3 chars]')
    })

    it('redacts JSON values under sensitive keys at any depth', () => {
        const input: unknown = JSON.parse(
            '{"user":"a","password":"hunter2","card":{"number":"4242"},"items":[{"api_key":"k","n":1}],"__proto__":{"x":1}}'
        )
        const output = redactJson(input) as Record<string, unknown>
        expect(output).toEqual(
            JSON.parse(
                '{"user":"a","password":"[redacted, 7 chars]","card":"[redacted, 17 chars]","items":[{"api_key":"[redacted, 1 chars]","n":1}],"__proto__":{"x":1}}'
            )
        )
        // The key stays a key and does not become the prototype
        expect(Object.getPrototypeOf(output)).toBe(Object.prototype)
        expect(JSON.stringify(output)).toContain('"__proto__":{"x":1}')
    })
})

describe('redactLogText (phase 15)', () => {
    it('redacts key=value, key: value, JSON keys, auth schemes and known key shapes', () => {
        const shown = redactLogText(
            [
                'login password=hunter2 user=ann',
                'token: "abc def" next',
                'Authorization: Bearer abcdefghijklmnop',
                'Basic dXNlcjpwYXNzd29yZA==',
                '{"api_key":"k-123","amount":5}',
                'keys sk_live_abcdef123456 ghp_abcdefghijklmnopqrstuvwxyz AKIAABCDEFGHIJKLMNOP',
                'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJlX2hlcmU',
            ].join('\n')
        )
        for (const secret of [
            'hunter2',
            'abc def',
            'abcdefghijklmnop',
            'dXNlcjpwYXNzd29yZA',
            'k-123',
            'sk_live_',
            'ghp_',
            'AKIA',
            'eyJhbG',
        ]) {
            expect(shown).not.toContain(secret)
        }
        expect(shown).toContain('password=[redacted, 7 chars] user=ann')
        expect(shown).toContain('token: "[redacted, 7 chars]" next')
        expect(shown).toContain('Authorization: Bearer [redacted, 16 chars]')
        expect(shown).toContain('"amount":5')
    })

    it('leaves ordinary text alone', () => {
        const text = '[2026-11-30 12:00:00] local.INFO: order 42 shipped to Berlin {"items":3}'
        expect(redactLogText(text)).toBe(text)
    })
})
