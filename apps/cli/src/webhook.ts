import type { CapturedExchange } from '@hopwire/protocol'

/** A webhook recognised in a request: who sent it and, when the request names it, what happened. */
export interface WebhookEvent {
    provider: string
    /** The event as the provider names it (payment_intent.succeeded, push, orders/create); null when it names none */
    event: string | null
}

/** Bodies larger than this are not parsed for the event name: a row must never wait for a big JSON. */
const PARSE_LIMIT_BYTES = 256 * 1024

/** Longest event name shown; a provider's own names are far shorter. */
const EVENT_MAX_LENGTH = 48

type Headers = ReadonlyMap<string, string>
type Body = () => Record<string, unknown> | null

/**
 * The providers, each recognised by a header only it sends. The order matters where two could match: Svix carries
 * the webhooks of several products (Clerk, Resend and others) and is named as itself.
 */
const PROVIDERS: ReadonlyArray<{
    provider: string
    matches: (headers: Headers) => boolean
    event: (headers: Headers, body: Body) => string | null
}> = [
    { provider: 'stripe', matches: (h) => h.has('stripe-signature'), event: (_h, body) => text(body()?.type) },
    {
        provider: 'github',
        matches: (h) => h.has('x-github-event'),
        event: (h, body) => joined(h.get('x-github-event'), text(body()?.action)),
    },
    { provider: 'gitlab', matches: (h) => h.has('x-gitlab-event'), event: (h) => text(h.get('x-gitlab-event')) },
    { provider: 'shopify', matches: (h) => h.has('x-shopify-topic'), event: (h) => text(h.get('x-shopify-topic')) },
    {
        provider: 'slack',
        matches: (h) => h.has('x-slack-signature'),
        event: (_h, body) => {
            const payload = body()
            const inner = payload?.event
            return text(typeof inner === 'object' && inner !== null && 'type' in inner ? inner.type : payload?.type)
        },
    },
    {
        provider: 'linear',
        matches: (h) => h.has('linear-signature') || h.has('linear-event'),
        event: (h, body) => joined(text(body()?.type) ?? h.get('linear-event'), text(body()?.action)),
    },
    { provider: 'paddle', matches: (h) => h.has('paddle-signature'), event: (_h, body) => text(body()?.event_type) },
    {
        provider: 'paypal',
        matches: (h) => h.has('paypal-transmission-id'),
        event: (_h, body) => text(body()?.event_type),
    },
    { provider: 'twilio', matches: (h) => h.has('x-twilio-signature'), event: () => null },
    {
        provider: 'svix',
        matches: (h) => h.has('svix-id') || h.has('webhook-id'),
        event: (_h, body) => text(body()?.type),
    },
]

/**
 * The webhook a request is, from its headers and, for the event name, its captured JSON body. Only what this machine
 * captured is read; nothing is sent anywhere. Null for a request no provider's header marks.
 */
export function recogniseWebhook(exchange: CapturedExchange): WebhookEvent | null {
    const headers = new Map(exchange.request.headers.map(([name, value]) => [name.toLowerCase(), value]))
    const match = PROVIDERS.find((entry) => entry.matches(headers))
    if (match === undefined) {
        return null
    }
    let parsed: Record<string, unknown> | null | undefined
    const body: Body = () => {
        parsed ??= jsonBody(exchange)
        return parsed
    }
    const event = match.event(headers, body)
    return { provider: match.provider, event: event === null ? null : event.slice(0, EVENT_MAX_LENGTH) }
}

/** The request body as a JSON object; null when it is none, was cut by the capture, or is too large to parse here. */
function jsonBody(exchange: CapturedExchange): Record<string, unknown> | null {
    const { request } = exchange
    if (
        request.bodyTruncated ||
        request.bodyBase64.length === 0 ||
        (request.bodyBase64.length / 4) * 3 > PARSE_LIMIT_BYTES
    ) {
        return null
    }
    try {
        const value: unknown = JSON.parse(Buffer.from(request.bodyBase64, 'base64').toString('utf8'))
        return typeof value === 'object' && value !== null && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : null
    } catch {
        return null
    }
}

/** A non-empty string value, or null. */
function text(value: unknown): string | null {
    return typeof value === 'string' && value !== '' ? value : null
}

/** "push", "pull_request.opened": the event and its action when there is one. */
function joined(event: string | null | undefined, action: string | null): string | null {
    if (event === null || event === undefined || event === '') {
        return null
    }
    return action === null ? event : `${event}.${action}`
}
