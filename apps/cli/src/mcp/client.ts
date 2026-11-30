import { lstat } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { isCapturedExchange, type ExchangeRecord } from '@hopwire/protocol'
import { agentSocketPath, checkRunDirectory } from '../agent-socket.js'
import { HopwireError, errorCode } from '../errors.js'

/**
 * How `hopwire mcp` reaches a tunnel: HTTP over the agent socket of the data directory. Every call connects anew,
 * so a tunnel started after `hopwire mcp`, or started again, is reached without restarting it. Before each connect
 * the socket and its directory are checked: owned by this user and closed to everyone else.
 */

/** A failure a tool reports as its result: a stable code, one sentence and what to do. */
export class ToolError extends Error {
    constructor(
        readonly code: string,
        message: string,
        readonly hint?: string
    ) {
        super(message)
    }
}

export const START_HINT =
    'Start a tunnel with hopwire http <port> (or hopwire up) on the same data directory, without --no-agent, then try again.'

/** Largest answer read from the tunnel: a record holds up to about 6 MB of Base64 bodies */
const ANSWER_LIMIT_BYTES = 32 * 1024 * 1024
const REQUEST_TIMEOUT_MS = 30_000

export interface ApiAnswer {
    status: number
    body: unknown
}

export interface AgentClient {
    readonly socketPath: string
    /** One request to the inspector API; rejects with ToolError when no tunnel can be reached */
    request(method: 'GET' | 'POST', route: string, body?: unknown, signal?: AbortSignal): Promise<ApiAnswer>
    /**
     * Opens the event stream and calls `onRecord` for every exchange appended from now on. Resolves once the stream
     * is open; `closed` settles when it ends (the tunnel stopped) or `signal` fires.
     */
    stream(onRecord: (record: ExchangeRecord) => void, signal: AbortSignal): Promise<{ closed: Promise<void> }>
}

export function createAgentClient(dataDir: string): AgentClient {
    const socketPath = agentSocketPath(dataDir)

    async function check(): Promise<void> {
        try {
            await checkRunDirectory(path.dirname(socketPath), false)
            const stats = await lstat(socketPath)
            if (!stats.isSocket()) {
                throw new HopwireError(`${socketPath} is not a socket.`)
            }
            if (stats.uid !== process.getuid?.() || (stats.mode & 0o077) !== 0) {
                throw new HopwireError(`${socketPath} is not owned by this user alone.`)
            }
        } catch (error) {
            if (errorCode(error) === 'ENOENT') {
                throw noInstance()
            }
            if (error instanceof HopwireError) {
                throw new ToolError(
                    'socket_permissions',
                    `The agent socket is not safe to use: ${error.message}`,
                    START_HINT
                )
            }
            throw error
        }
    }

    function open(
        method: string,
        route: string,
        payload: Buffer | null,
        signal: AbortSignal | undefined
    ): Promise<http.IncomingMessage> {
        return new Promise((resolve, reject) => {
            const req = http.request(
                {
                    socketPath,
                    path: route,
                    method,
                    headers: {
                        host: 'hopwire',
                        ...(payload === null
                            ? {}
                            : { 'content-type': 'application/json', 'content-length': payload.byteLength }),
                    },
                    signal,
                },
                resolve
            )
            req.on('error', (error) => {
                const code = errorCode(error)
                if (code === 'ECONNREFUSED' || code === 'ENOENT') {
                    // A socket a stopped tunnel left behind
                    reject(noInstance())
                } else if (code === 'EACCES') {
                    reject(new ToolError('socket_permissions', 'This user may not open the agent socket.', START_HINT))
                } else if (code === 'ABORT_ERR') {
                    reject(new ToolError('cancelled', 'The request was cancelled.'))
                } else {
                    reject(new ToolError('instance_stopped', 'The connection to the tunnel broke off.', START_HINT))
                }
            })
            req.end(payload ?? undefined)
        })
    }

    return {
        socketPath,

        async request(method, route, body, signal): Promise<ApiAnswer> {
            await check()
            const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
            const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
            const res = await open(
                method,
                route,
                body === undefined ? null : Buffer.from(JSON.stringify(body)),
                combined
            )
            const chunks: Buffer[] = []
            let size = 0
            try {
                for await (const chunk of res as AsyncIterable<Buffer>) {
                    size += chunk.byteLength
                    if (size > ANSWER_LIMIT_BYTES) {
                        res.destroy()
                        throw new ToolError('instance_error', 'The answer of the tunnel was too large.')
                    }
                    chunks.push(chunk)
                }
            } catch (error) {
                if (error instanceof ToolError) {
                    throw error
                }
                throw new ToolError('instance_stopped', 'The tunnel stopped while answering.', START_HINT)
            }
            let parsed: unknown
            try {
                parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
            } catch {
                throw new ToolError('instance_error', 'The tunnel did not answer with JSON.')
            }
            return { status: res.statusCode ?? 0, body: parsed }
        },

        async stream(onRecord, signal): Promise<{ closed: Promise<void> }> {
            await check()
            const res = await open('GET', '/api/stream', null, signal)
            if (res.statusCode !== 200) {
                res.destroy()
                throw new ToolError('instance_stopped', 'The tunnel did not open its event stream.', START_HINT)
            }
            res.setEncoding('utf8')
            let buffer = ''
            let event = ''
            let data = ''
            res.on('data', (chunk: string) => {
                buffer += chunk
                let at: number
                while ((at = buffer.indexOf('\n')) !== -1) {
                    const line = buffer.slice(0, at).replace(/\r$/, '')
                    buffer = buffer.slice(at + 1)
                    if (line === '') {
                        if (event === 'exchange' && data !== '') {
                            deliver(data)
                        }
                        event = ''
                        data = ''
                    } else if (line.startsWith('event:')) {
                        event = line.slice(6).trim()
                    } else if (line.startsWith('data:')) {
                        data += line.slice(5).trimStart()
                    }
                }
            })
            function deliver(text: string): void {
                try {
                    const record = JSON.parse(text) as ExchangeRecord
                    if (typeof record.index === 'number' && isCapturedExchange(record.exchange)) {
                        onRecord(record)
                    }
                } catch {
                    // A malformed event is skipped
                }
            }
            const closed = new Promise<void>((resolve) => {
                res.once('close', resolve)
                res.once('error', () => resolve())
            })
            return { closed }
        },
    }
}

export function noInstance(): ToolError {
    return new ToolError(
        'no_instance',
        'No tunnel with the agent socket is running on this data directory.',
        START_HINT
    )
}
