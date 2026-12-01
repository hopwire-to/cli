import { describe, expect, it } from 'vitest'
import type { CapturedExchange } from '@hopwire/protocol'
import { recogniseWebhook } from '../src/webhook.js'

function request(headers: Array<[string, string]>, body: unknown = null, bodyTruncated = false): CapturedExchange {
    return {
        id: 'id',
        timestamp: 1,
        serviceName: 'api',
        source: 'public_edge',
        request: {
            method: 'POST',
            path: '/hooks',
            headers,
            bodyBase64:
                body === null
                    ? ''
                    : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)).toString('base64'),
            bodyTruncated,
        },
        response: { status: 200, headers: [], bodyBase64: '', bodyTruncated: false, durationMs: 1 },
    }
}

describe('the webhook a request is', () => {
    it.each([
        ['stripe', [['Stripe-Signature', 't=1,v1=x']], { type: 'invoice.paid' }, 'invoice.paid'],
        ['github', [['X-GitHub-Event', 'pull_request']], { action: 'opened' }, 'pull_request.opened'],
        ['github', [['X-GitHub-Event', 'push']], { ref: 'main' }, 'push'],
        ['gitlab', [['X-Gitlab-Event', 'Merge Request Hook']], null, 'Merge Request Hook'],
        ['shopify', [['X-Shopify-Topic', 'orders/create']], null, 'orders/create'],
        [
            'slack',
            [['X-Slack-Signature', 'v0=x']],
            { type: 'event_callback', event: { type: 'app_mention' } },
            'app_mention',
        ],
        ['slack', [['X-Slack-Signature', 'v0=x']], { type: 'url_verification' }, 'url_verification'],
        ['linear', [['Linear-Signature', 'x']], { type: 'Issue', action: 'create' }, 'Issue.create'],
        ['paddle', [['Paddle-Signature', 'ts=1;h1=x']], { event_type: 'subscription.created' }, 'subscription.created'],
        [
            'paypal',
            [['PayPal-Transmission-Id', 'x']],
            { event_type: 'PAYMENT.CAPTURE.COMPLETED' },
            'PAYMENT.CAPTURE.COMPLETED',
        ],
        ['svix', [['svix-id', 'msg_1']], { type: 'user.created' }, 'user.created'],
        ['twilio', [['X-Twilio-Signature', 'x']], null, null],
    ] as const)('is %s from its header', (provider, headers, body, event) => {
        expect(
            recogniseWebhook(
                request(
                    headers.map(([name, value]) => [name, value]),
                    body
                )
            )
        ).toEqual({
            provider,
            event,
        })
    })

    it('is none for a request without a provider header', () => {
        expect(recogniseWebhook(request([['content-type', 'application/json']], { type: 'x' }))).toBeNull()
    })

    it('names the provider alone when the body cannot be read', () => {
        const stripe: Array<[string, string]> = [['stripe-signature', 'x']]
        expect(recogniseWebhook(request(stripe, '{"type": "cut'))).toEqual({ provider: 'stripe', event: null })
        expect(recogniseWebhook(request(stripe, { type: 'a' }, true))).toEqual({ provider: 'stripe', event: null })
        expect(recogniseWebhook(request(stripe, ['type']))).toEqual({ provider: 'stripe', event: null })
        expect(recogniseWebhook(request(stripe, { type: 42 }))).toEqual({ provider: 'stripe', event: null })
        const big = { type: 'a', padding: 'x'.repeat(300 * 1024) }
        expect(recogniseWebhook(request(stripe, big))).toEqual({ provider: 'stripe', event: null })
    })

    it('keeps a long event name short', () => {
        const event = recogniseWebhook(request([['stripe-signature', 'x']], { type: 'x'.repeat(100) }))?.event
        expect(event).toHaveLength(48)
    })
})
