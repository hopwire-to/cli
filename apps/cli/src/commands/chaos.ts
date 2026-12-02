import type { CapturedExchange } from '@hopwire/protocol'
import { ChecksFailed, HopwireError } from '../errors.js'
import { printable } from '../output.js'
import { carriesTime, isSignedProvider, signedBy, type WebhookSecret } from '../signature.js'
import { readSnapshot, send, type Answer } from '../traffic.js'
import { recogniseWebhook } from '../webhook.js'
import { requestLabel, secretFor } from './verify.js'

export interface ChaosOptions {
    file: string
    /** The file as the user named it, for the lines */
    shown?: string
    target: URL
    secrets: readonly WebhookSecret[]
    print: (line: string) => void
    /** The clock signatures are made with; the real one unless a test passes its own (seconds) */
    nowSeconds?: () => number
}

/** How far in the past a stale signature is made: twice the five minutes providers allow by default. */
const STALE_SECONDS = 10 * 60

interface Outcome {
    exchange: CapturedExchange
    answer: Answer | null
    problem: string | null
}

/** An id as providers write them: a lowercase prefix, an underscore, letters and digits with a digit or capital. */
const ID = /^[a-z]{1,16}_(?=[A-Za-z0-9]*[0-9A-Z])[A-Za-z0-9]+$/

/** Headers that carry the id of a delivery, which handlers and libraries use to drop duplicates. */
const DELIVERY_HEADERS = new Set([
    'x-github-delivery',
    'x-shopify-webhook-id',
    'x-shopify-event-id',
    'svix-id',
    'webhook-id',
])

/** A JSON string literal, and the colon after it when it is the name of a member. */
const STRING_LITERAL = /"(?:[^"\\]|\\.)*"(\s*:)?/g

/**
 * A copy of a webhook whose ids are new: every string value in the JSON body that looks like a provider id gets `tag`
 * appended, the same way in every webhook, so related events still name each other; delivery id headers too. The
 * rest of the body stays byte for byte as recorded (numbers above 2^53 included, which a parse would round). The
 * signature is made again when it is sent.
 */
export function freshCopy(exchange: CapturedExchange, tag: string): CapturedExchange {
    const { request } = exchange
    let bodyBase64 = request.bodyBase64
    const text = Buffer.from(request.bodyBase64, 'base64').toString('utf8')
    try {
        JSON.parse(text)
        const rewritten = text.replace(STRING_LITERAL, (literal: string, name: string | undefined) => {
            if (name !== undefined) {
                return literal
            }
            const value = JSON.parse(literal) as string
            return ID.test(value) ? JSON.stringify(`${value}${tag}`) : literal
        })
        bodyBase64 = Buffer.from(rewritten).toString('base64')
    } catch {
        // Not JSON: sent as it is
    }
    const headers = request.headers.map(([name, value]): [string, string] =>
        DELIVERY_HEADERS.has(name.toLowerCase()) ? [name, `${value}-${tag}`] : [name, value]
    )
    return { ...exchange, request: { ...request, headers, bodyBase64 } }
}

const ok = (answer: Answer | null): boolean => answer !== null && answer.status >= 200 && answer.status < 300
const refused = (answer: Answer | null): boolean => answer !== null && answer.status >= 400 && answer.status < 500

/**
 * `hopwire chaos <file> --target <url>`: delivers the webhooks of a snapshot the way providers really do (twice, out
 * of order, with a wrong or an old signature) and says per case whether the handler held. Exits 1 when a case failed.
 */
export async function chaos(options: ChaosOptions): Promise<void> {
    const snapshot = await readSnapshot(options.file)
    // Only webhooks the handler took when they were recorded: one that failed then says nothing now
    const recorded = snapshot.exchanges.filter(
        (exchange) =>
            recogniseWebhook(exchange) !== null && exchange.response.status >= 200 && exchange.response.status < 300
    )
    if (recorded.length === 0) {
        throw new HopwireError(
            `${printable(options.shown ?? options.file)} holds no webhook that was answered 2xx when it was recorded; chaos only sends those again.`
        )
    }
    // A fresh copy is a new body, so a signed webhook needs its secret to be signed again
    const unsignable = recorded.filter((exchange) => {
        const provider = recogniseWebhook(exchange)?.provider ?? ''
        const signed = isSignedProvider(provider) && signedBy(exchange.request.headers, provider)
        return signed && secretFor(exchange, options.secrets) === undefined
    })
    const missing = [...new Set(unsignable.map((exchange) => recogniseWebhook(exchange)?.provider ?? ''))]
    if (missing.length > 0) {
        options.print(
            `skip  ${unsignable.length} signed ${unsignable.length === 1 ? 'webhook' : 'webhooks'} of ${missing.join(' and ')}: name the signing secret with --webhook-secret ${missing[0] ?? ''}=<VARIABLE> to send them`
        )
    }
    const webhooks = recorded.filter((exchange) => !unsignable.includes(exchange))
    if (webhooks.length === 0) {
        throw new HopwireError('No webhook is left to send without a signing secret; name it with --webhook-secret.')
    }
    const now = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000))
    // Every round sends a copy with ids of its own, so the handler sees new events and not the ones it already took
    let round = 0
    const freshRound = (): Map<CapturedExchange, CapturedExchange> => {
        round += 1
        const tag = `hw${round}${Math.random().toString(36).slice(2, 7)}`
        return new Map(webhooks.map((exchange) => [exchange, freshCopy(exchange, tag)]))
    }
    const deliver = async (
        exchange: CapturedExchange,
        sign: { at?: number; wrongKey?: boolean } = {}
    ): Promise<Outcome> => {
        try {
            const answer = await send(exchange, options.target, {
                secret: secretFor(exchange, options.secrets),
                signAt: sign.at ?? now(),
                wrongKey: sign.wrongKey,
            })
            return { exchange, answer, problem: null }
        } catch (error) {
            if (error instanceof HopwireError && error.message.startsWith('nothing answers')) {
                throw new HopwireError(error.message.replace(/^n/, 'N'))
            }
            return { exchange, answer: null, problem: error instanceof Error ? error.message : 'failed' }
        }
    }
    const shown = (outcome: Outcome): string =>
        `${requestLabel(outcome.exchange)} ${outcome.answer === null ? `failed: ${outcome.problem ?? ''}` : `answered ${outcome.answer.status}`}`

    options.print(
        `Chaos        ${webhooks.length} ${webhooks.length === 1 ? 'webhook' : 'webhooks'} of ${printable(options.shown ?? options.file)} to ${options.target.origin}, in four rounds; your handler runs for every delivery`
    )
    const failures: string[] = []
    const report = (name: string, broken: Outcome[], passed: string, why: string): void => {
        if (broken.length === 0) {
            options.print(`pass  ${name}: ${passed}`)
            return
        }
        failures.push(name)
        options.print(`FAIL  ${name}: ${why}`)
        for (const outcome of broken.slice(0, 5)) {
            options.print(`        ${shown(outcome)}`)
        }
        if (broken.length > 5) {
            options.print(`        and ${broken.length - 5} more`)
        }
    }

    // 1. Every webhook twice in a row, as a provider retries one whose answer it did not get
    const twice: Outcome[] = []
    const copies1 = freshRound()
    for (const exchange of webhooks) {
        const copy = copies1.get(exchange) ?? exchange
        const first = await deliver(copy)
        const second = await deliver(copy)
        if (!ok(first.answer)) {
            twice.push(first)
        } else if (!ok(second.answer)) {
            twice.push(second)
        }
    }
    report(
        'duplicate delivery',
        twice,
        'both deliveries of every webhook were answered 2xx',
        'a webhook delivered twice was not answered 2xx the second time; the provider retries it again and again'
    )

    // 2. All of them in reverse order
    const reversed: Outcome[] = []
    const copies2 = freshRound()
    for (const exchange of [...webhooks].reverse()) {
        const outcome = await deliver(copies2.get(exchange) ?? exchange)
        if (!ok(outcome.answer)) {
            reversed.push(outcome)
        }
    }
    report(
        'out of order',
        webhooks.length < 2 ? [] : reversed,
        webhooks.length < 2
            ? 'one webhook only, nothing to reorder'
            : 'every webhook was answered 2xx in reverse order',
        'a webhook that arrived before the one it follows was not answered 2xx'
    )

    // 3. and 4. Signatures: only for providers whose secret was given
    const signed = webhooks.filter((exchange) => {
        const secret = secretFor(exchange, options.secrets)
        return secret !== undefined && signedBy(exchange.request.headers, secret.provider)
    })
    if (signed.length === 0) {
        options.print(
            'skip  wrong signature and stale signature: name the signing secret with --webhook-secret <provider>=<VARIABLE> to try them'
        )
    } else {
        const wrong: Outcome[] = []
        const copies3 = freshRound()
        for (const exchange of signed) {
            const outcome = await deliver(copies3.get(exchange) ?? exchange, { wrongKey: true })
            if (!refused(outcome.answer)) {
                wrong.push(outcome)
            }
        }
        report(
            'wrong signature',
            wrong,
            'every webhook with a signature made with another key was refused with 4xx',
            'a webhook with a wrong signature was not refused with 4xx; anyone who knows the URL can send events'
        )

        const timed = signed.filter((exchange) => {
            const secret = secretFor(exchange, options.secrets)
            return secret !== undefined && carriesTime(exchange.request.headers, secret)
        })
        if (timed.length === 0) {
            options.print('skip  stale signature: the signatures of these providers carry no time')
        } else {
            const stale: Outcome[] = []
            const copies4 = freshRound()
            for (const exchange of timed) {
                const outcome = await deliver(copies4.get(exchange) ?? exchange, { at: now() - STALE_SECONDS })
                if (!refused(outcome.answer)) {
                    stale.push(outcome)
                }
            }
            report(
                'stale signature',
                stale,
                'every webhook signed 10 minutes ago was refused with 4xx',
                'a webhook signed 10 minutes ago was not refused; a recorded webhook can be sent again later (replay attack)'
            )
        }
    }

    options.print('')
    options.print(
        '  Every round sent copies with new ids (evt_1Qf... became evt_1Qf...hw1...), so a handler that looks them up at the provider fails on them.'
    )
    options.print(
        '  Answers are what chaos can see: check that a duplicate did not charge, mail or ship twice in your own data.'
    )
    if (failures.length > 0) {
        throw new ChecksFailed(`${failures.length} of the chaos rounds failed: ${failures.join(', ')}.`)
    }
}
