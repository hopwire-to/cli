import { randomUUID } from 'node:crypto'
import type { CapturedExchange } from '@hopwire/protocol'
import { ChecksFailed, UsageError } from '../errors.js'
import { printable } from '../output.js'
import { buildWebhook, sendProblem } from '../samples.js'
import { isSignedProvider, type SignedProvider, type WebhookSecret } from '../signature.js'
import { send } from '../traffic.js'

/** Most characters of an answer's body shown next to a status that is not 2xx. */
const ANSWER_EXCERPT_LENGTH = 120

export interface SendOptions {
    provider: SignedProvider
    /** The event: a sample's name, or the name a provider puts in a header for a body of one's own */
    event: string | null
    /** Where it goes, with the path */
    target: URL
    /** The file of --body, as it was read; null sends the sample */
    body: Buffer | null
    secret: WebhookSecret | undefined
    print: (line: string) => void
    /** The clock signatures and samples are made with (seconds); the real one unless a test passes its own */
    nowSeconds?: () => number
}

/**
 * Checks a hopwire send command line before anything is read or sent (samples.ts, sendProblem).
 */
export function checkSendArguments(provider: string, event: string | null, ownBody: boolean): SignedProvider {
    const problem = sendProblem(provider, event, ownBody, { command: 'hopwire send', body: '--body <file>' })
    if (problem !== null || !isSignedProvider(provider)) {
        throw new UsageError(problem ?? `"${provider}" is no provider`)
    }
    return provider
}

/**
 * `4041`, `4041/webhooks/stripe` or an http URL with a path: where hopwire send delivers. A bare port is
 * 127.0.0.1. Null for anything else.
 */
export function parseSendTarget(value: string): URL | null {
    const portAndPath = /^(\d+)(\/.*)?$/.exec(value)
    const text = portAndPath === null ? value : `http://127.0.0.1:${portAndPath[1]}${portAndPath[2] ?? '/'}`
    let url: URL
    try {
        url = new URL(text)
    } catch {
        return null
    }
    return url.protocol === 'http:' && url.username === '' && url.password === '' && url.hash === '' ? url : null
}

/**
 * hopwire send: one webhook as the provider would send it, signed with the developer's own secret, to their
 * service or to the entry point of a running tunnel (which records it like any other request). Nothing goes to the
 * provider or to us. Ends with ChecksFailed when the answer is not 2xx, so a script sees it.
 */
export async function sendWebhook(options: SendOptions): Promise<void> {
    const now = (options.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))()
    const { provider, event, target } = options
    const built = buildWebhook(provider, event, options.body, options.secret, now)
    const body = built.body
    // The sender passes headers as they are and adds no Host of its own, which HTTP/1.1 requires
    const headers: Array<[string, string]> = [['host', target.host], ...built.headers]

    const exchange: CapturedExchange = {
        id: randomUUID(),
        timestamp: now * 1000,
        serviceName: 'send',
        source: 'local',
        request: {
            method: 'POST',
            path: `${target.pathname}${target.search}`,
            headers,
            bodyBase64: body.toString('base64'),
            bodyTruncated: false,
        },
        response: { status: 0, headers: [], bodyBase64: '', bodyTruncated: false, durationMs: 0 },
    }

    const what = `${provider}${event === null ? '' : ` ${printable(event)}`}`
    const signed = options.secret === undefined ? 'unsigned' : `signed with the secret in ${options.secret.variable}`
    options.print(`Sent         ${what} to ${target.href}, ${signed}`)
    if (options.secret === undefined) {
        options.print(
            `Unsigned     without --webhook-secret ${provider}=<VARIABLE>, a handler that checks signatures refuses it`
        )
    }

    const answer = await send(exchange, new URL(target.origin))
    const ok = answer.status >= 200 && answer.status < 300
    const excerpt = ok ? '' : excerptOf(answer.body)
    options.print(`Answer       ${answer.status} in ${answer.durationMs} ms${excerpt === '' ? '' : `: ${excerpt}`}`)
    if (!ok) {
        throw new ChecksFailed(`The webhook was answered ${answer.status}.`)
    }
}

/** The start of an answer's body on one line, for a status that is not 2xx. */
function excerptOf(body: Buffer): string {
    const text = printable(body.toString('utf8').replace(/\s+/g, ' ').trim())
    return text.length > ANSWER_EXCERPT_LENGTH ? `${text.slice(0, ANSWER_EXCERPT_LENGTH)}...` : text
}
