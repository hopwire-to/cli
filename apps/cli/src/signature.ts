import { createHmac, timingSafeEqual } from 'node:crypto'
import type { CapturedExchange } from '@hopwire/protocol'

/**
 * Checks the signature a webhook provider put on a request, with the signing secret the user named in an environment
 * variable. It runs on this machine over what was captured; the secret never leaves the process, is never printed and
 * never written to the traffic log. The result is shown next to the request; nothing is refused because of it.
 */

/** The providers whose signatures can be checked from the request alone. */
export const SIGNED_PROVIDERS = ['stripe', 'github', 'gitlab', 'shopify', 'slack', 'svix', 'paddle', 'linear'] as const
export type SignedProvider = (typeof SIGNED_PROVIDERS)[number]

export function isSignedProvider(name: string): name is SignedProvider {
    return (SIGNED_PROVIDERS as readonly string[]).includes(name)
}

/** A secret and where it came from: the name of the environment variable, which is what may be shown. */
export interface WebhookSecret {
    provider: SignedProvider
    secret: string
    variable: string
}

export type SignatureCheck =
    | { result: 'valid'; provider: SignedProvider; variable: string; ageMs: number | null }
    | { result: 'invalid'; provider: SignedProvider; variable: string; reason: string }
    | { result: 'unchecked'; provider: SignedProvider; variable: string; reason: string }

/**
 * Stripe, Slack and Svix refuse a signature whose timestamp is older than five minutes by default; a replay keeps the
 * original timestamp, so its signature is valid and still refused by those libraries. Said next to the result.
 */
export const TOLERANCE_MS = 5 * 60_000

/** The check of one request against the secrets of its service; null when none of them is for this request. */
export function checkSignature(
    exchange: CapturedExchange,
    secrets: readonly WebhookSecret[],
    now: number = Date.now()
): SignatureCheck | null {
    const headers = new Map(exchange.request.headers.map(([name, value]) => [name.toLowerCase(), value]))
    for (const entry of secrets) {
        const verify = VERIFIERS[entry.provider]
        const signed = verify.signs(headers)
        if (!signed) {
            continue
        }
        const { provider, variable } = entry
        if (exchange.request.bodyTruncated) {
            return {
                result: 'unchecked',
                provider,
                variable,
                reason: 'the body was longer than the capture limit, so the signature cannot be checked',
            }
        }
        const body = Buffer.from(exchange.request.bodyBase64, 'base64')
        const outcome = verify.check(headers, body, entry.secret)
        if (typeof outcome === 'string') {
            return { result: 'invalid', provider, variable, reason: outcome }
        }
        return {
            result: 'valid',
            provider,
            variable,
            ageMs: outcome.timestamp === null ? null : now - outcome.timestamp,
        }
    }
    return null
}

type Headers = ReadonlyMap<string, string>
/** The time the provider signed at (ms) when the signature carries one; a string is why it does not match */
type Outcome = { timestamp: number | null } | string

const MISMATCH =
    'does not match the secret; check that it is the signing secret of this endpoint and that the body reaches the handler unchanged'

const VERIFIERS: Record<
    SignedProvider,
    { signs: (headers: Headers) => boolean; check: (headers: Headers, body: Buffer, secret: string) => Outcome }
> = {
    // Stripe-Signature: t=<seconds>,v1=<hex>[,v1=...]; HMAC-SHA256 over "<t>.<body>"
    stripe: {
        signs: (h) => h.has('stripe-signature'),
        check: (h, body, secret) => {
            const parts = (h.get('stripe-signature') ?? '').split(',').map((part) => part.split('=', 2))
            const t = parts.find(([key]) => key === 't')?.[1]
            const signatures = parts.filter(([key]) => key === 'v1').map(([, value]) => value ?? '')
            if (t === undefined || !/^\d+$/.test(t) || signatures.length === 0) {
                return 'the Stripe-Signature header has no t= and v1= parts'
            }
            const expected = hmac(secret, Buffer.concat([Buffer.from(`${t}.`), body]), 'hex')
            return signatures.some((value) => same(value, expected)) ? { timestamp: Number(t) * 1000 } : MISMATCH
        },
    },
    // X-Hub-Signature-256: sha256=<hex>; HMAC-SHA256 over the body
    github: {
        signs: (h) => h.has('x-hub-signature-256'),
        check: (h, body, secret) => {
            const value = h.get('x-hub-signature-256') ?? ''
            if (!value.startsWith('sha256=')) {
                return 'the X-Hub-Signature-256 header does not start with sha256='
            }
            return same(value.slice(7), hmac(secret, body, 'hex')) ? { timestamp: null } : MISMATCH
        },
    },
    // Two kinds of secret, both optional on a GitLab webhook: a signing token (whsec_<base64 key>, GitLab 19.0 and later)
    // signs with the Standard Webhooks headers webhook-id, webhook-timestamp and webhook-signature, as Svix does; a
    // secret token is sent as it is in X-Gitlab-Token. The secret named decides which one is checked.
    gitlab: {
        signs: (h) => h.has('x-gitlab-token') || (h.has('x-gitlab-event') && h.has('webhook-signature')),
        check: (h, body, secret) => {
            if (isSigningToken(secret) && h.has('webhook-signature')) {
                return standardWebhook(h, body, secret, 'webhook')
            }
            if (h.has('x-gitlab-token')) {
                return same(h.get('x-gitlab-token') ?? '', secret)
                    ? { timestamp: null }
                    : 'the X-Gitlab-Token header is not the secret token of this webhook'
            }
            return 'this webhook is signed with a signing token (whsec_...), and the secret named is not one'
        },
    },
    // X-Shopify-Hmac-Sha256: base64 HMAC-SHA256 over the body
    shopify: {
        signs: (h) => h.has('x-shopify-hmac-sha256'),
        check: (h, body, secret) =>
            same(h.get('x-shopify-hmac-sha256') ?? '', hmac(secret, body, 'base64')) ? { timestamp: null } : MISMATCH,
    },
    // X-Slack-Signature: v0=<hex>; HMAC-SHA256 over "v0:<X-Slack-Request-Timestamp>:<body>"
    slack: {
        signs: (h) => h.has('x-slack-signature'),
        check: (h, body, secret) => {
            const ts = h.get('x-slack-request-timestamp') ?? ''
            const value = h.get('x-slack-signature') ?? ''
            if (!/^\d+$/.test(ts) || !value.startsWith('v0=')) {
                return 'X-Slack-Request-Timestamp or the v0= of X-Slack-Signature is missing'
            }
            const expected = hmac(secret, Buffer.concat([Buffer.from(`v0:${ts}:`), body]), 'hex')
            return same(value.slice(3), expected) ? { timestamp: Number(ts) * 1000 } : MISMATCH
        },
    },
    // svix-id, svix-timestamp, svix-signature: "v1,<base64> ..."; the secret is whsec_<base64 key>
    // (Standard Webhooks uses the same scheme with webhook-* headers; a GitLab webhook signed that way is GitLab's)
    svix: {
        signs: (h) => h.has('svix-signature') || (h.has('webhook-signature') && !h.has('x-gitlab-event')),
        check: (h, body, secret) => standardWebhook(h, body, secret, h.has('svix-signature') ? 'svix' : 'webhook'),
    },
    // Paddle-Signature: ts=<seconds>;h1=<hex>; HMAC-SHA256 over "<ts>:<body>"
    paddle: {
        signs: (h) => h.has('paddle-signature'),
        check: (h, body, secret) => {
            const parts = new Map(
                (h.get('paddle-signature') ?? '').split(';').map((part) => part.split('=', 2) as [string, string])
            )
            const ts = parts.get('ts') ?? ''
            const h1 = parts.get('h1') ?? ''
            if (!/^\d+$/.test(ts) || h1 === '') {
                return 'the Paddle-Signature header has no ts= and h1= parts'
            }
            const expected = hmac(secret, Buffer.concat([Buffer.from(`${ts}:`), body]), 'hex')
            return same(h1, expected) ? { timestamp: Number(ts) * 1000 } : MISMATCH
        },
    },
    // Linear-Signature: hex HMAC-SHA256 over the body
    linear: {
        signs: (h) => h.has('linear-signature'),
        check: (h, body, secret) =>
            same(h.get('linear-signature') ?? '', hmac(secret, body, 'hex')) ? { timestamp: null } : MISMATCH,
    },
}

/** A signing secret of the Standard Webhooks scheme: whsec_ and the base64 of the key. */
function isSigningToken(secret: string): boolean {
    return secret.startsWith('whsec_')
}

/** The key of a Standard Webhooks secret: the bytes the base64 after whsec_ stands for. */
function standardKey(secret: string): Buffer {
    return Buffer.from(isSigningToken(secret) ? secret.slice(6) : secret, 'base64')
}

/** <prefix>-id, <prefix>-timestamp, <prefix>-signature: "v1,<base64> ..."; HMAC-SHA256 over "<id>.<timestamp>.<body>" */
function standardWebhook(h: Headers, body: Buffer, secret: string, prefix: 'svix' | 'webhook'): Outcome {
    const id = h.get(`${prefix}-id`) ?? ''
    const ts = h.get(`${prefix}-timestamp`) ?? ''
    const value = h.get(`${prefix}-signature`) ?? ''
    if (id === '' || !/^\d+$/.test(ts)) {
        return 'the id or timestamp header of the signature is missing'
    }
    const expected = standardSignature(standardKey(secret), id, ts, body)
    const signatures = value.split(' ').map((entry) => entry.split(',', 2))
    return signatures.some(([version, signature]) => version === 'v1' && same(signature ?? '', expected))
        ? { timestamp: Number(ts) * 1000 }
        : MISMATCH
}

function standardSignature(key: Buffer, id: string, timestamp: string, body: Buffer): string {
    return createHmac('sha256', key)
        .update(Buffer.concat([Buffer.from(`${id}.${timestamp}.`), body]))
        .digest('base64')
}

function hmac(secret: string, data: Buffer, encoding: 'hex' | 'base64'): string {
    return createHmac('sha256', secret).update(data).digest(encoding)
}

/** Compares in constant time; texts of different length are different. */
function same(a: string, b: string): boolean {
    const left = Buffer.from(a)
    const right = Buffer.from(b)
    return left.byteLength === right.byteLength && timingSafeEqual(left, right)
}

/** An environment variable name as hopwire.yaml and --webhook-secret take it. */
export function isVariableName(name: string): boolean {
    return /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)
}

/**
 * The headers of a request signed again for `provider` at `timestampSeconds` (hopwire verify and chaos): the recorded
 * signature headers are replaced, the rest kept. With `wrongKey` the signature is made with another key, for a handler
 * that must refuse it. Without a timestamp in the provider's scheme (GitHub, Shopify, Linear, a GitLab secret token)
 * only the signature changes.
 */
export function signHeaders(
    headers: ReadonlyArray<[string, string]>,
    body: Buffer,
    secret: WebhookSecret,
    timestampSeconds: number,
    wrongKey = false
): Array<[string, string]> {
    const key = wrongKey ? `${secret.secret}-not-the-signing-secret` : secret.secret
    const t = String(timestampSeconds)
    const set = new Map<string, string>()
    switch (secret.provider) {
        case 'stripe':
            set.set('stripe-signature', `t=${t},v1=${hmac(key, Buffer.concat([Buffer.from(`${t}.`), body]), 'hex')}`)
            break
        case 'github':
            set.set('x-hub-signature-256', `sha256=${hmac(key, body, 'hex')}`)
            break
        case 'gitlab': {
            // a signing token signs again with a fresh time; a secret token is the header itself
            const lower = new Map(headers.map(([name, value]) => [name.toLowerCase(), value]))
            if (isSigningToken(secret.secret) && lower.has('webhook-signature')) {
                standardHeaders(
                    set,
                    'webhook',
                    lower.get('webhook-id') ?? 'msg_hopwire',
                    t,
                    body,
                    secret.secret,
                    wrongKey
                )
            } else {
                set.set('x-gitlab-token', key)
            }
            break
        }
        case 'shopify':
            set.set('x-shopify-hmac-sha256', hmac(key, body, 'base64'))
            break
        case 'slack':
            set.set('x-slack-request-timestamp', t)
            set.set('x-slack-signature', `v0=${hmac(key, Buffer.concat([Buffer.from(`v0:${t}:`), body]), 'hex')}`)
            break
        case 'svix': {
            const lower = new Map(headers.map(([name, value]) => [name.toLowerCase(), value]))
            const prefix = lower.has('webhook-id') && !lower.has('svix-id') ? 'webhook' : 'svix'
            standardHeaders(set, prefix, lower.get(`${prefix}-id`) ?? 'msg_hopwire', t, body, secret.secret, wrongKey)
            break
        }
        case 'paddle':
            set.set('paddle-signature', `ts=${t};h1=${hmac(key, Buffer.concat([Buffer.from(`${t}:`), body]), 'hex')}`)
            break
        case 'linear':
            set.set('linear-signature', hmac(key, body, 'hex'))
            break
    }
    const kept = headers.filter(([name]) => !set.has(name.toLowerCase()))
    return [...kept, ...set.entries()]
}

/** The Standard Webhooks headers of `body`, with another key when `wrongKey`. */
function standardHeaders(
    set: Map<string, string>,
    prefix: 'svix' | 'webhook',
    id: string,
    timestamp: string,
    body: Buffer,
    secret: string,
    wrongKey: boolean
): void {
    const raw = standardKey(secret)
    const key = wrongKey ? Buffer.concat([raw, Buffer.from('x')]) : raw
    set.set(`${prefix}-id`, id)
    set.set(`${prefix}-timestamp`, timestamp)
    set.set(`${prefix}-signature`, `v1,${standardSignature(key, id, timestamp, body)}`)
}

/**
 * Whether the signature of a request carries the time it was made, so a stale one can be made: always for Stripe,
 * Slack, Svix and Paddle, for GitLab only when it is signed with a signing token and the secret named is one.
 */
export function carriesTime(headers: ReadonlyArray<[string, string]>, secret: WebhookSecret): boolean {
    switch (secret.provider) {
        case 'stripe':
        case 'slack':
        case 'svix':
        case 'paddle':
            return true
        case 'gitlab':
            return isSigningToken(secret.secret) && headers.some(([name]) => name.toLowerCase() === 'webhook-signature')
        default:
            return false
    }
}

/** Whether a request carries a signature of `provider`: only those are signed again. */
export function signedBy(headers: ReadonlyArray<[string, string]>, provider: SignedProvider): boolean {
    return VERIFIERS[provider].signs(new Map(headers.map(([name, value]) => [name.toLowerCase(), value])))
}
