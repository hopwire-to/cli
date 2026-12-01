import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { CapturedExchange } from '@hopwire/protocol'
import { checkSignature, type SignedProvider, type WebhookSecret } from '../src/signature.js'

const SECRET = 'whsec_test_EXAMPLE'
const BODY = '{"type":"invoice.paid"}'
const NOW = 1_764_000_000_000
const T = Math.floor(NOW / 1000) - 60

function request(headers: Array<[string, string]>, body = BODY, bodyTruncated = false): CapturedExchange {
    return {
        id: 'id',
        timestamp: NOW,
        serviceName: 'api',
        source: 'public_edge',
        request: {
            method: 'POST',
            path: '/hooks',
            headers,
            bodyBase64: Buffer.from(body).toString('base64'),
            bodyTruncated,
        },
        response: { status: 200, headers: [], bodyBase64: '', bodyTruncated: false, durationMs: 1 },
    }
}

const hex = (secret: string | Buffer, data: string): string => createHmac('sha256', secret).update(data).digest('hex')
const b64 = (secret: string | Buffer, data: string): string =>
    createHmac('sha256', secret).update(data).digest('base64')

function secret(provider: SignedProvider, value = SECRET): WebhookSecret[] {
    return [{ provider, secret: value, variable: `${provider.toUpperCase()}_SECRET` }]
}

/** The signed headers of each provider, made with SECRET over BODY. */
const SIGNED: Record<SignedProvider, () => Array<[string, string]>> = {
    stripe: () => [['Stripe-Signature', `t=${T},v1=${hex(SECRET, `${T}.${BODY}`)}`]],
    github: () => [['X-Hub-Signature-256', `sha256=${hex(SECRET, BODY)}`]],
    gitlab: () => [['X-Gitlab-Token', SECRET]],
    shopify: () => [['X-Shopify-Hmac-Sha256', b64(SECRET, BODY)]],
    slack: () => [
        ['X-Slack-Request-Timestamp', String(T)],
        ['X-Slack-Signature', `v0=${hex(SECRET, `v0:${T}:${BODY}`)}`],
    ],
    svix: () => {
        const key = Buffer.from('c2VjcmV0LWtleQ==', 'base64')
        return [
            ['svix-id', 'msg_1'],
            ['svix-timestamp', String(T)],
            ['svix-signature', `v1,${b64(key, `msg_1.${T}.${BODY}`)}`],
        ]
    },
    paddle: () => [['Paddle-Signature', `ts=${T};h1=${hex(SECRET, `${T}:${BODY}`)}`]],
    linear: () => [['Linear-Signature', hex(SECRET, BODY)]],
}

describe('the signature of a webhook', () => {
    it.each(Object.keys(SIGNED) as SignedProvider[])('is valid for %s with the right secret', (provider) => {
        const value = provider === 'svix' ? 'whsec_c2VjcmV0LWtleQ==' : SECRET
        const check = checkSignature(request(SIGNED[provider]()), secret(provider, value), NOW)
        expect(check).toMatchObject({ result: 'valid', provider, variable: `${provider.toUpperCase()}_SECRET` })
    })

    it.each(Object.keys(SIGNED) as SignedProvider[])('is wrong for %s with another secret', (provider) => {
        const check = checkSignature(request(SIGNED[provider]()), secret(provider, 'whsec_b3RoZXI='), NOW)
        expect(check).toMatchObject({ result: 'invalid', provider })
    })

    it('is wrong when the body changed after signing', () => {
        const check = checkSignature(request(SIGNED.stripe(), '{"type":"invoice.paid" }'), secret('stripe'), NOW)
        expect(check?.result).toBe('invalid')
    })

    it('tells how long ago a timestamped signature was made', () => {
        const fresh = checkSignature(request(SIGNED.stripe()), secret('stripe'), NOW)
        expect(fresh).toMatchObject({ result: 'valid', ageMs: 60_000 })
        const github = checkSignature(request(SIGNED.github()), secret('github'), NOW)
        expect(github).toMatchObject({ result: 'valid', ageMs: null })
    })

    it('is not checked when the capture cut the body', () => {
        const check = checkSignature(request(SIGNED.stripe(), BODY, true), secret('stripe'), NOW)
        expect(check).toMatchObject({ result: 'unchecked' })
    })

    it('names a malformed header', () => {
        const check = checkSignature(request([['Stripe-Signature', 'nonsense']]), secret('stripe'), NOW)
        expect(check).toMatchObject({
            result: 'invalid',
            reason: 'the Stripe-Signature header has no t= and v1= parts',
        })
    })

    it('is none for a request without a signature of a provider that has a secret', () => {
        expect(checkSignature(request(SIGNED.github()), secret('stripe'), NOW)).toBeNull()
        expect(checkSignature(request([]), secret('stripe'), NOW)).toBeNull()
    })

    it('never puts the secret into a reason', () => {
        for (const provider of Object.keys(SIGNED) as SignedProvider[]) {
            const check = checkSignature(request(SIGNED[provider]()), secret(provider, 'whsec_b3RoZXI='), NOW)
            expect(JSON.stringify(check)).not.toContain('whsec_b3RoZXI=')
        }
    })
})
