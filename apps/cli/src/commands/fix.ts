import { watch, type FSWatcher } from 'node:fs'
import type { CapturedExchange, ExchangeRecord } from '@hopwire/protocol'
import type { ExchangeSummary } from '../agent/summary.js'
import { HopwireError } from '../errors.js'
import { createAgentClient, type AgentClient } from '../mcp/client.js'
import { printable } from '../output.js'
import { asHopwireError, getJson } from './snapshot.js'
import { isSignedProvider, signHeaders, signedBy, type WebhookSecret } from '../signature.js'
import { recogniseWebhook } from '../webhook.js'
import { requestLabel, secretFor } from './verify.js'

export interface FixOptions {
    dataDir: string
    /** The exchange to fix; null takes the newest that failed */
    id: string | null
    /** Folders whose changes start a new attempt */
    watch: string[]
    /** Signing secrets: a signed webhook is signed again for every attempt, as its recorded signature is too old */
    secrets?: readonly WebhookSecret[]
    print: (line: string) => void
    signal?: AbortSignal
    client?: AgentClient
    /** Waits after the last change before the attempt, for a dev server to reload */
    settleMs?: number
    /** Starts watching a folder, telling the changed file relative to it; fs.watch unless a test passes its own */
    watchFolder?: (folder: string, onChange: (file: string) => void) => { close(): void }
}

export interface RunningFix {
    kind: 'fix'
    /** Settles when the request passed: the process then ends with 0 */
    finished: Promise<void>
    close(): Promise<void>
}

/** Paths whose changes are not the user's code: they change by themselves, or on every request. */
const IGNORED =
    /(^|[\\/])(\.git|node_modules|vendor|storage|var|tmp|\.hopwire|\.next|\.nuxt|coverage)([\\/]|$)|\.(log|lock|sqlite|db)$/

/** A service that is restarting after a change answers 502 for a moment: tried again this often. */
const RESTART_TRIES = 5
const RESTART_WAIT_MS = 1000

/**
 * `hopwire fix [<id>]`: takes a request that failed, says how to hand it to a coding agent, and replays it through
 * the running tunnel after every change to the project's files until it passes.
 */
export async function startFix(options: FixOptions): Promise<RunningFix> {
    const client = options.client ?? createAgentClient(options.dataDir)
    let record: ExchangeRecord
    try {
        record =
            options.id === null
                ? await newestFailure(client, options.signal)
                : await byId(client, options.id, options.signal)
    } catch (error) {
        throw asHopwireError(error)
    }
    const original = record.exchange
    const first = original.response.status
    options.print(
        `Fix          ${requestLabel(original)} answered ${first} at ${new Date(original.timestamp).toLocaleTimeString()}`
    )
    options.print(`Exchange     ${printable(original.id)}`)
    options.print(`Watching     ${options.watch.map((folder) => printable(folder)).join(', ')}`)
    options.print('')
    options.print('Next steps')
    options.print('  Fix it yourself, or give your coding agent (with the hopwire MCP server) this task:')
    options.print(
        `      Fix the handler of the request with hopwire exchange id ${printable(original.id)}: read it with hopwire_get_exchange and its log lines with hopwire_get_logs, change the code, and check with hopwire_replay until it answers 2xx.`
    )
    options.print(
        '  Every time a file changes, the request is sent again through the tunnel; this ends when it passes.'
    )
    options.print('')

    let resolveFinished: () => void = () => {}
    const finished = new Promise<void>((resolve) => {
        resolveFinished = resolve
    })
    let attempts = 0
    let running = false
    let again = false
    let done = false
    let timer: NodeJS.Timeout | null = null

    const attempt = async (): Promise<void> => {
        if (done) {
            return
        }
        if (running) {
            again = true
            return
        }
        running = true
        attempts += 1
        try {
            let replayed: CapturedExchange | null = null
            for (let tries = 0; tries < RESTART_TRIES && !done; tries += 1) {
                replayed = await replay(client, record, options.secrets ?? [], options.signal)
                // A service still restarting: wait for it instead of counting an attempt that never reached it
                if (replayed.response.status !== 502 || first === 502) {
                    break
                }
                await new Promise((resolve) => setTimeout(resolve, RESTART_WAIT_MS))
            }
            if (replayed === null) {
                return
            }
            const { status, durationMs } = replayed.response
            if (status >= 200 && status < 400) {
                done = true
                options.print(
                    `Fixed        after ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}: ${first} → ${status} (${durationMs}ms)`
                )
                resolveFinished()
            } else {
                options.print(
                    `Attempt      ${attempts}: ${status} in ${durationMs}ms; still failing, waiting for the next change`
                )
                const provider = recogniseWebhook(original)?.provider
                if (
                    attempts === 1 &&
                    status >= 400 &&
                    status < 500 &&
                    provider !== undefined &&
                    isSignedProvider(provider) &&
                    secretFor(original, options.secrets ?? []) === undefined
                ) {
                    options.print(
                        `Notice       The replay carries the recorded ${provider} signature, which a handler that checks it refuses as too old; start again with --webhook-secret ${provider}=<VARIABLE>.`
                    )
                }
            }
        } catch (error) {
            const problem = asHopwireError(error)
            options.print(`Attempt      ${attempts}: ${problem instanceof Error ? problem.message : 'failed'}`)
        } finally {
            running = false
            if (again && !done) {
                again = false
                void attempt()
            }
        }
    }

    const changed = (file: string): void => {
        if (done || IGNORED.test(file)) {
            return
        }
        if (timer !== null) {
            clearTimeout(timer)
        }
        timer = setTimeout(() => {
            timer = null
            void attempt()
        }, options.settleMs ?? 1000)
    }

    const watchFolder =
        options.watchFolder ??
        ((folder: string, onChange: (file: string) => void): FSWatcher =>
            watch(folder, { recursive: true }, (_event, name) => onChange(name ?? '')))
    const watchers = options.watch.map((folder) => {
        try {
            return watchFolder(folder, changed)
        } catch {
            throw new HopwireError(`${printable(folder)} cannot be watched; name an existing folder with --watch.`)
        }
    })

    // The first attempt at once: it may pass already
    void attempt()

    return {
        kind: 'fix',
        finished,
        close: async () => {
            done = true
            if (timer !== null) {
                clearTimeout(timer)
            }
            for (const watcher of watchers) {
                watcher.close()
            }
        },
    }
}

async function byId(client: AgentClient, id: string, signal?: AbortSignal): Promise<ExchangeRecord> {
    return getJson<ExchangeRecord>(client, `/api/exchanges/${encodeURIComponent(id)}`, signal)
}

/** The newest exchange of this machine's log that ended in 4xx or 5xx, replays and WebSockets left out. */
async function newestFailure(client: AgentClient, signal?: AbortSignal): Promise<ExchangeRecord> {
    const candidates: ExchangeSummary[] = []
    for (const status of ['5xx', '4xx']) {
        const page = await getJson<{ items: ExchangeSummary[] }>(
            client,
            `/api/summaries?${new URLSearchParams({ status, limit: '20' }).toString()}`,
            signal
        )
        const found = page.items.find((item) => item.source !== 'replay' && !item.websocket)
        if (found !== undefined) {
            candidates.push(found)
        }
    }
    const newest = candidates.sort((a, b) => b.timestamp - a.timestamp)[0]
    if (newest === undefined) {
        throw new HopwireError('No request failed in this tunnel yet; name one with hopwire fix <exchange-id>.')
    }
    return byId(client, newest.id, signal)
}

async function replay(
    client: AgentClient,
    record: ExchangeRecord,
    secrets: readonly WebhookSecret[],
    signal?: AbortSignal
): Promise<CapturedExchange> {
    const { request } = record.exchange
    const secret = secretFor(record.exchange, secrets)
    const overrides =
        secret !== undefined && signedBy(request.headers, secret.provider)
            ? {
                  headers: signHeaders(
                      request.headers,
                      Buffer.from(request.bodyBase64, 'base64'),
                      secret,
                      Math.floor(Date.now() / 1000)
                  ),
              }
            : {}
    const answer = await client.request(
        'POST',
        `/api/replay/${encodeURIComponent(record.exchange.id)}?origin=${record.origin}&index=${record.index}`,
        overrides,
        signal
    )
    if (answer.status !== 200) {
        const message =
            typeof answer.body === 'object' && answer.body !== null && 'message' in answer.body
                ? String((answer.body as { message: unknown }).message)
                : `the tunnel answered ${answer.status}`
        throw new HopwireError(printable(message))
    }
    return answer.body as CapturedExchange
}
