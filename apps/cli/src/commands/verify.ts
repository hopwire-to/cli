import type { CapturedExchange } from '@hopwire/protocol'
import { ChecksFailed, HopwireError } from '../errors.js'
import { printable } from '../output.js'
import { isSignedProvider, type SignedProvider, type WebhookSecret } from '../signature.js'
import { compareAnswer, readSnapshot, send, type Answer } from '../traffic.js'
import { recogniseWebhook } from '../webhook.js'

export interface VerifyOptions {
    file: string
    /** The file as the user named it, for the lines */
    shown?: string
    target: URL
    secrets: readonly WebhookSecret[]
    strict: boolean
    ignore: readonly string[]
    print: (line: string) => void
}

/** The method and path of a request as a line shows it. */
export function requestLabel(exchange: CapturedExchange): string {
    const webhook = recogniseWebhook(exchange)
    const named = webhook === null ? '' : `  (${webhook.provider}${webhook.event === null ? '' : ` ${webhook.event}`})`
    return printable(`${exchange.request.method} ${exchange.request.path}${named}`)
}

/** The secret that signs a request again: the one of the provider that sent it. */
export function secretFor(exchange: CapturedExchange, secrets: readonly WebhookSecret[]): WebhookSecret | undefined {
    const provider = recogniseWebhook(exchange)?.provider
    return secrets.find((entry) => entry.provider === provider)
}

/**
 * `hopwire verify <file> --target <url>`: sends the requests of a snapshot in order and compares each answer with the
 * recorded one. Exits 1 when one differs, so it runs in CI.
 */
export async function verify(options: VerifyOptions): Promise<void> {
    const snapshot = await readSnapshot(options.file)
    const exchanges = snapshot.exchanges
    options.print(
        `Verify       ${exchanges.length} ${exchanges.length === 1 ? 'request' : 'requests'} of ${printable(options.shown ?? options.file)} against ${options.target.origin}`
    )
    let failed = 0
    for (const exchange of exchanges) {
        let answer: Answer
        try {
            answer = await send(exchange, options.target, { secret: secretFor(exchange, options.secrets) })
        } catch (error) {
            if (error instanceof HopwireError && error.message.startsWith('nothing answers')) {
                // Every other request would fail the same way
                throw new HopwireError(`${error.message.replace(/^n/, 'N')}`)
            }
            failed += 1
            options.print(`FAIL  ${requestLabel(exchange)}  ${error instanceof Error ? error.message : 'failed'}`)
            continue
        }
        const differences = compareAnswer(exchange.response, answer, { strict: options.strict, ignore: options.ignore })
        if (differences.length === 0) {
            options.print(`pass  ${requestLabel(exchange)}  ${answer.status}  ${answer.durationMs}ms`)
        } else {
            failed += 1
            options.print(`FAIL  ${requestLabel(exchange)}  ${differences.join('; ')}`)
        }
    }
    const passed = exchanges.length - failed
    // Webhooks sent with their recorded signatures: too old for any handler that checks them
    const unsigned = new Set(
        exchanges
            .map((exchange) => recogniseWebhook(exchange)?.provider)
            .filter(
                (provider): provider is SignedProvider =>
                    provider !== undefined &&
                    isSignedProvider(provider) &&
                    !options.secrets.some((entry) => entry.provider === provider)
            )
    )
    if (failed > 0 && unsigned.size > 0) {
        options.print('')
        options.print(
            `  The ${[...unsigned].join(' and ')} webhooks went out with their recorded signatures, which a handler that checks them refuses as too old. Sign them again with --webhook-secret ${[...unsigned][0] ?? 'stripe'}=<VARIABLE>.`
        )
    }
    if (failed > 0) {
        throw new ChecksFailed(
            `${failed} of ${exchanges.length} ${exchanges.length === 1 ? 'request does' : 'requests do'} not answer as recorded.`
        )
    }
    options.print(`Verified     all ${passed} ${passed === 1 ? 'request answers' : 'requests answer'} as recorded`)
}
