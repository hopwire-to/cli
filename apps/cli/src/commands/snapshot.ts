import type { CapturedExchange, ExchangeRecord } from '@hopwire/protocol'
import type { ExchangeSummary } from '../agent/summary.js'
import { HopwireError } from '../errors.js'
import { START_HINT, ToolError, createAgentClient, type AgentClient } from '../mcp/client.js'
import { printable } from '../output.js'
import { writeSnapshot } from '../traffic.js'

export interface SnapshotOptions {
    dataDir: string
    file: string
    /** The file as the user named it, for the lines; the full path unless given */
    shown?: string
    /** Only requests that arrived within this many milliseconds before now */
    sinceMs: number
    /** At most this many requests, the newest */
    last: number
    service?: string
    pathContains?: string
    print: (line: string) => void
    signal?: AbortSignal
    /** The agent client; the one of the data directory unless a test passes its own */
    client?: AgentClient
    now?: () => number
}

/** One page of summaries the API gives at most */
const PAGE = 50

/**
 * `hopwire snapshot <file>`: the requests the running tunnel recorded, oldest first, written to a file that
 * `hopwire verify` and `hopwire chaos` send again. Replays and WebSocket handshakes are left out. Read through the
 * agent socket, like hopwire mcp.
 */
export async function snapshot(options: SnapshotOptions): Promise<void> {
    const client = options.client ?? createAgentClient(options.dataDir)
    const now = (options.now ?? Date.now)()
    const since = now - options.sinceMs
    const chosen: ExchangeSummary[] = []
    let before: number | null = null

    try {
        while (chosen.length < options.last) {
            const query = new URLSearchParams({ limit: String(PAGE), since: String(since) })
            if (options.service !== undefined) {
                query.set('service', options.service)
            }
            if (options.pathContains !== undefined) {
                query.set('pathContains', options.pathContains)
            }
            if (before !== null) {
                query.set('before', String(before))
            }
            const page = await getJson<{ items: ExchangeSummary[]; nextBefore: number | null }>(
                client,
                `/api/summaries?${query.toString()}`,
                options.signal
            )
            for (const item of page.items) {
                if (item.source !== 'replay' && !item.websocket && item.timestamp >= since) {
                    chosen.push(item)
                }
            }
            if (page.nextBefore === null || page.items.length === 0) {
                break
            }
            // Older than the window: nothing further down can be in it
            if ((page.items.at(-1)?.timestamp ?? 0) < since) {
                break
            }
            before = page.nextBefore
        }

        const exchanges: CapturedExchange[] = []
        for (const item of chosen.slice(0, options.last).reverse()) {
            const record = await getJson<ExchangeRecord>(
                client,
                `/api/exchanges/${encodeURIComponent(item.id)}`,
                options.signal
            )
            exchanges.push(record.exchange)
        }
        if (exchanges.length === 0) {
            throw new HopwireError(
                'No request in that window: send some through the tunnel first, or widen it with --since or --last.'
            )
        }
        await writeSnapshot(options.file, exchanges, now)
        options.print(
            `Snapshot     ${exchanges.length} ${exchanges.length === 1 ? 'request' : 'requests'} written to ${printable(options.shown ?? options.file)}`
        )
        options.print(
            'Notice       The file holds headers and bodies as captured, credentials and customer data included; read it before you commit or share it.'
        )
        options.print('')
        options.print('Next steps')
        options.print(
            `  Run "hopwire verify ${printable(options.shown ?? options.file)} --target http://127.0.0.1:<port>" after a change,`
        )
        options.print('  or in CI, to see whether your service still answers these requests the same way.')
    } catch (error) {
        throw asHopwireError(error)
    }
}

/** A failure of the agent client as the sentence and hint of the CLI. */
export function asHopwireError(error: unknown): unknown {
    if (error instanceof ToolError) {
        return new HopwireError(`${error.message} ${error.hint ?? START_HINT}`)
    }
    return error
}

export async function getJson<T>(client: AgentClient, route: string, signal?: AbortSignal): Promise<T> {
    const answer = await client.request('GET', route, undefined, signal)
    if (answer.status !== 200) {
        const message =
            typeof answer.body === 'object' && answer.body !== null && 'message' in answer.body
                ? String((answer.body as { message: unknown }).message)
                : `the tunnel answered ${answer.status}`
        throw new HopwireError(printable(message))
    }
    return answer.body as T
}
