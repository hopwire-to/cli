import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import {
    SIGNED_PROVIDERS,
    isSignedProvider,
    signHeaders,
    type SignedProvider,
    type WebhookSecret,
} from './signature.js'

/**
 * The sample events of hopwire send: short bodies with the fields a handler usually reads, not every field the
 * provider sends. Every call makes new ids, so a handler that drops duplicates takes each one as a new event, and
 * names that are plainly examples (example.com, example-org), so a sample is never taken for real data.
 */
export const SAMPLE_EVENTS = {
    stripe: ['payment_intent.succeeded', 'checkout.session.completed', 'invoice.paid'],
    github: ['ping', 'push'],
    shopify: ['orders/create'],
} as const satisfies Partial<Record<SignedProvider, readonly string[]>>

export type SampleProvider = keyof typeof SAMPLE_EVENTS

export function hasSamples(provider: SignedProvider): provider is SampleProvider {
    return provider in SAMPLE_EVENTS
}

export function isSampleEvent(provider: SampleProvider, event: string): boolean {
    return (SAMPLE_EVENTS[provider] as readonly string[]).includes(event)
}

/** Providers whose event name travels in a header, so the event must be named also with a body of one's own. */
export const EVENT_IN_HEADER: ReadonlySet<SignedProvider> = new Set(['github', 'shopify', 'gitlab'])

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

/** Letters and digits as the ids of Stripe and Svix carry them. */
function token(length: number): string {
    return [...randomBytes(length)].map((byte) => ALPHABET[byte % ALPHABET.length]).join('')
}

function hex(length: number): string {
    return randomBytes(Math.ceil(length / 2))
        .toString('hex')
        .slice(0, length)
}

/** A numeric id as Shopify writes them, below 2^53 so every JSON parser reads it exactly. */
function numericId(): number {
    return randomInt(1_000_000_000_000, 9_000_000_000_000)
}

/** The body of a sample event, as JSON text. */
export function sampleBody(provider: SampleProvider, event: string, nowSeconds: number): string {
    switch (provider) {
        case 'stripe':
            return JSON.stringify(stripeEvent(event, nowSeconds), null, 2)
        case 'github':
            return JSON.stringify(githubEvent(event, nowSeconds), null, 2)
        case 'shopify':
            return JSON.stringify(shopifyOrder(nowSeconds), null, 2)
    }
}

function stripeEvent(type: string, now: number): Record<string, unknown> {
    const customer = `cus_${token(14)}`
    const paymentIntent = `pi_${token(24)}`
    let object: Record<string, unknown>
    switch (type) {
        case 'checkout.session.completed':
            object = {
                id: `cs_test_${token(24)}`,
                object: 'checkout.session',
                mode: 'payment',
                status: 'complete',
                payment_status: 'paid',
                amount_total: 2000,
                currency: 'eur',
                customer,
                customer_details: { email: 'customer@example.com' },
                client_reference_id: null,
                payment_intent: paymentIntent,
                subscription: null,
                metadata: {},
                created: now,
                livemode: false,
            }
            break
        case 'invoice.paid':
            object = {
                id: `in_${token(24)}`,
                object: 'invoice',
                status: 'paid',
                customer,
                currency: 'eur',
                amount_due: 900,
                amount_paid: 900,
                billing_reason: 'subscription_cycle',
                parent: {
                    type: 'subscription_details',
                    subscription_details: { subscription: `sub_${token(24)}`, metadata: {} },
                },
                created: now,
                livemode: false,
            }
            break
        default:
            object = {
                id: paymentIntent,
                object: 'payment_intent',
                amount: 2000,
                amount_received: 2000,
                currency: 'eur',
                status: 'succeeded',
                customer,
                latest_charge: `ch_${token(24)}`,
                metadata: {},
                created: now,
                livemode: false,
            }
    }
    return {
        id: `evt_${token(24)}`,
        object: 'event',
        created: now,
        livemode: false,
        pending_webhooks: 1,
        request: { id: null, idempotency_key: null },
        type,
        data: { object },
    }
}

const REPOSITORY = {
    id: 1,
    name: 'example',
    full_name: 'example-org/example',
    private: true,
    default_branch: 'main',
    html_url: 'https://github.com/example-org/example',
}

const SENDER = { login: 'example-user', id: 1, type: 'User' }

function githubEvent(event: string, now: number): Record<string, unknown> {
    if (event === 'ping') {
        return {
            zen: 'Sent by hopwire send.',
            hook_id: 1,
            hook: {
                type: 'Repository',
                id: 1,
                name: 'web',
                active: true,
                events: ['push'],
                config: { content_type: 'json', insecure_ssl: '0' },
            },
            repository: REPOSITORY,
            sender: SENDER,
        }
    }
    const before = hex(40)
    const after = hex(40)
    const author = { name: 'Example User', email: 'user@example.com', username: 'example-user' }
    const commit = {
        id: after,
        tree_id: hex(40),
        distinct: true,
        message: 'Fix the webhook handler',
        timestamp: new Date(now * 1000).toISOString(),
        url: `https://github.com/example-org/example/commit/${after}`,
        author,
        committer: author,
        added: [],
        removed: [],
        modified: ['src/webhooks.ts'],
    }
    return {
        ref: 'refs/heads/main',
        before,
        after,
        created: false,
        deleted: false,
        forced: false,
        compare: `https://github.com/example-org/example/compare/${before.slice(0, 12)}...${after.slice(0, 12)}`,
        commits: [commit],
        head_commit: commit,
        repository: REPOSITORY,
        pusher: { name: 'example-user', email: 'user@example.com' },
        sender: SENDER,
    }
}

function shopifyOrder(now: number): Record<string, unknown> {
    const id = numericId()
    const at = new Date(now * 1000).toISOString()
    const lineItem = numericId()
    return {
        id,
        admin_graphql_api_id: `gid://shopify/Order/${id}`,
        name: '#1001',
        order_number: 1001,
        email: 'customer@example.com',
        created_at: at,
        updated_at: at,
        currency: 'EUR',
        financial_status: 'paid',
        fulfillment_status: null,
        total_price: '20.00',
        subtotal_price: '20.00',
        total_tax: '3.19',
        test: true,
        line_items: [
            {
                id: lineItem,
                admin_graphql_api_id: `gid://shopify/LineItem/${lineItem}`,
                title: 'Example product',
                quantity: 1,
                price: '20.00',
                sku: 'EXAMPLE-1',
                product_id: numericId(),
                variant_id: numericId(),
            },
        ],
        customer: { id: numericId(), email: 'customer@example.com', first_name: 'Example', last_name: 'Customer' },
    }
}

/**
 * The headers a provider sends besides its signature: the event where it travels in a header, a delivery id where
 * the provider sends one (new on every call), and the content type of the body.
 */
export function providerHeaders(
    provider: SignedProvider,
    event: string | null,
    contentType: string,
    nowSeconds: number
): Array<[string, string]> {
    const headers: Array<[string, string]> = [['content-type', contentType]]
    switch (provider) {
        case 'stripe':
            headers.push(['user-agent', 'Stripe/1.0 (+https://stripe.com/docs/webhooks)'])
            break
        case 'github':
            headers.push(
                ['user-agent', 'GitHub-Hookshot/hopwire-send'],
                ['x-github-event', event ?? ''],
                ['x-github-delivery', randomUUID()],
                ['x-github-hook-id', '1']
            )
            break
        case 'shopify':
            headers.push(
                ['x-shopify-topic', event ?? ''],
                ['x-shopify-shop-domain', 'example.myshopify.com'],
                ['x-shopify-webhook-id', randomUUID()],
                ['x-shopify-event-id', randomUUID()],
                ['x-shopify-triggered-at', new Date(nowSeconds * 1000).toISOString()]
            )
            break
        case 'gitlab':
            headers.push(['x-gitlab-event', event ?? ''], ['x-gitlab-event-uuid', randomUUID()])
            break
        case 'svix':
            headers.push(['svix-id', `msg_${token(27)}`])
            break
        case 'linear':
            headers.push(['linear-delivery', randomUUID()])
            if (event !== null) {
                headers.push(['linear-event', event])
            }
            break
        case 'slack':
        case 'paddle':
            break
    }
    return headers
}

function sampleList(): string {
    return Object.entries(SAMPLE_EVENTS)
        .map(([provider, events]) => `${provider} (${events.join(', ')})`)
        .join('; ')
}

/**
 * What is wrong with a webhook to send, as one sentence, or null: a provider whose signature Hopwire makes, an event
 * the samples have unless a body of one's own is given, the event where the provider sends it in a header.
 * `command` and `body` name the command and its body option the way the caller's user writes them.
 */
export function sendProblem(
    provider: string,
    event: string | null,
    ownBody: boolean,
    names: { command: string; body: string }
): string | null {
    const { command, body } = names
    if (!isSignedProvider(provider)) {
        return `${command} knows the providers ${SIGNED_PROVIDERS.join(', ')}; "${provider}" is none of them`
    }
    if (ownBody) {
        return event === null && EVENT_IN_HEADER.has(provider)
            ? `${command} ${provider} with ${body} needs the event too, since ${provider} sends it in a header`
            : null
    }
    if (!hasSamples(provider)) {
        return `${command} has no sample events of ${provider}; send your own body with ${body}. Samples: ${sampleList()}`
    }
    if (event === null || !isSampleEvent(provider, event)) {
        return `${command} ${provider} needs ${event === null ? 'an event' : `an event it has a sample of ("${event}" is none)`}: ${SAMPLE_EVENTS[provider].join(', ')}; or your own body with ${body}`
    }
    return null
}

/** The content type of a body of one's own: JSON as JSON, anything else as a form, as Slack sends its commands. */
function contentTypeOf(body: Buffer): string {
    try {
        JSON.parse(body.toString('utf8'))
        return 'application/json'
    } catch {
        return 'application/x-www-form-urlencoded'
    }
}

/**
 * The headers and body of a webhook as the provider would send it, for hopwire send and the agent tool: a sample
 * body, or one's own, the provider's headers, and with a secret its signature made at `nowSeconds`. A provider and
 * event sendProblem accepted.
 */
export function buildWebhook(
    provider: SignedProvider,
    event: string | null,
    ownBody: Buffer | null,
    secret: WebhookSecret | undefined,
    nowSeconds: number
): { headers: Array<[string, string]>; body: Buffer } {
    const body =
        ownBody ??
        Buffer.from(hasSamples(provider) && event !== null ? sampleBody(provider, event, nowSeconds) : '', 'utf8')
    const contentType =
        ownBody === null
            ? provider === 'stripe'
                ? 'application/json; charset=utf-8'
                : 'application/json'
            : contentTypeOf(body)
    const headers = providerHeaders(provider, event, contentType, nowSeconds)
    return { headers: secret === undefined ? headers : signHeaders(headers, body, secret, nowSeconds), body }
}
