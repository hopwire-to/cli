import { once } from 'node:events'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ExchangeRecord } from '@hopwire/protocol'

/** What the echo server saw of one request. */
export interface SeenRequest {
    method: string
    path: string
    headers: http.IncomingHttpHeaders
    body: string
}

/** Local service under test: answers with what it received as JSON and remembers every request. */
export function createRecordingServer(): { server: http.Server; seen: SeenRequest[] } {
    const seen: SeenRequest[] = []
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
            const request: SeenRequest = {
                method: req.method ?? '',
                path: req.url ?? '',
                headers: req.headers,
                body: Buffer.concat(chunks).toString('utf8'),
            }
            seen.push(request)
            res.writeHead(200, { 'content-type': 'application/json' })
            res.end(JSON.stringify(request))
        })
    })
    return { server, seen }
}

export async function listen(server: http.Server): Promise<string> {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

export async function close(server: http.Server): Promise<void> {
    server.closeAllConnections()
    server.close()
    await once(server, 'close')
}

/**
 * The exchange list of an inspector, once it holds at least `count` records. The log entry of an exchange follows
 * its answer: a client that has the whole answer (its length was announced) can ask for the list before the append
 * is through, so a test that reads the list right after a response waits for the entry it expects. After 5 s the
 * list is returned as it is, and the assertion of the test says what is missing.
 */
export async function listedExchanges(
    inspectorUrl: string | null | undefined,
    count: number,
    query = ''
): Promise<ExchangeRecord[]> {
    const deadline = Date.now() + 5_000
    for (;;) {
        const records = (await fetch(`${inspectorUrl}/api/exchanges${query}`).then((r) => r.json())) as ExchangeRecord[]
        if (records.length >= count || Date.now() > deadline) {
            return records
        }
        await new Promise((resolve) => setTimeout(resolve, 20))
    }
}

export interface RawResponse {
    status: number
    headers: http.IncomingHttpHeaders
    body: string
}

/** A request through node:http, which (unlike fetch) lets a test set Host and Origin and send a path as written. */
export function rawRequest(
    url: string,
    options: { method?: string; path?: string; headers?: Record<string, string>; body?: string } = {}
): Promise<RawResponse> {
    return new Promise((resolve, reject) => {
        const { hostname, port, pathname, search } = new URL(url)
        const req = http.request(
            {
                hostname,
                port,
                method: options.method ?? 'GET',
                path: options.path ?? pathname + search,
                headers: options.headers,
                agent: false,
            },
            (res) => {
                const chunks: Buffer[] = []
                res.on('data', (chunk: Buffer) => chunks.push(chunk))
                res.on('end', () =>
                    resolve({
                        status: res.statusCode ?? 0,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString('utf8'),
                    })
                )
                res.on('error', reject)
            }
        )
        req.on('error', reject)
        req.end(options.body)
    })
}

export interface ServerSentEvent {
    event: string
    data: string
}

/** One open connection to a server-sent event stream; events and comment lines are kept in arrival order. */
export interface EventStream {
    status: number
    contentType: string
    /** Resolves with the next event that was not handed out yet. */
    nextEvent(): Promise<ServerSentEvent>
    /** Resolves once a comment line with this text arrived. */
    comment(text: string): Promise<void>
    close(): void
}

export function openEventStream(url: string): Promise<EventStream> {
    return new Promise((resolve, reject) => {
        const req = http.get(url, { agent: false }, (res) => {
            const events: ServerSentEvent[] = []
            const comments: string[] = []
            let waiting: Array<() => void> = []
            let buffer = ''

            res.setEncoding('utf8')
            res.on('data', (chunk: string) => {
                buffer += chunk
                let end = buffer.indexOf('\n\n')
                while (end !== -1) {
                    const block = buffer.slice(0, end)
                    buffer = buffer.slice(end + 2)
                    let event = 'message'
                    const data: string[] = []
                    for (const line of block.split('\n')) {
                        if (line.startsWith(':')) {
                            comments.push(line.slice(1).trim())
                        } else if (line.startsWith('event:')) {
                            event = line.slice(6).trim()
                        } else if (line.startsWith('data:')) {
                            data.push(line.slice(5).trimStart())
                        }
                    }
                    if (data.length > 0) {
                        events.push({ event, data: data.join('\n') })
                    }
                    end = buffer.indexOf('\n\n')
                }
                const wake = waiting
                waiting = []
                for (const resume of wake) {
                    resume()
                }
            })

            const until = async <T>(read: () => T | undefined): Promise<T> => {
                for (;;) {
                    const value = read()
                    if (value !== undefined) {
                        return value
                    }
                    await new Promise<void>((resume) => waiting.push(resume))
                }
            }

            resolve({
                status: res.statusCode ?? 0,
                contentType: res.headers['content-type'] ?? '',
                nextEvent: () => until(() => events.shift()),
                comment: (text) => until(() => (comments.includes(text) ? true : undefined)).then(() => undefined),
                close: () => req.destroy(),
            })
        })
        req.on('error', reject)
    })
}

/** A request over a Unix socket, as hopwire mcp sends them to the agent socket of a tunnel. */
export function socketRequest(
    socketPath: string,
    requestPath: string,
    options: { method?: string; body?: string } = {}
): Promise<RawResponse> {
    return new Promise((resolve, reject) => {
        const req = http.request(
            { socketPath, path: requestPath, method: options.method ?? 'GET', headers: { host: 'hopwire' } },
            (res) => {
                const chunks: Buffer[] = []
                res.on('data', (chunk: Buffer) => chunks.push(chunk))
                res.on('end', () =>
                    resolve({
                        status: res.statusCode ?? 0,
                        headers: res.headers,
                        body: Buffer.concat(chunks).toString('utf8'),
                    })
                )
                res.on('error', reject)
            }
        )
        req.on('error', reject)
        req.end(options.body)
    })
}
