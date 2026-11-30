import { HopwireError } from '../errors.js'
import { ToolError, type AgentClient } from './client.js'
import { NOTE, offeredTools } from './tools.js'

/**
 * The MCP server of `hopwire mcp`: newline-delimited JSON-RPC 2.0 over stdio, written by hand (decision 77). It
 * answers initialize, ping, tools/list and tools/call, and notifications/cancelled stops a call that is still
 * running. stdout carries these messages only.
 */

/** MCP revisions this server speaks, newest first; a client asking for another one gets the newest. */
export const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'] as const

/** structuredContent exists from this revision on */
const STRUCTURED_FROM = '2025-06-18'

/** Longest message read; a longer line is answered with a parse error and dropped */
export const MESSAGE_LIMIT_BYTES = 4 * 1024 * 1024

type Id = string | number

interface Message {
    jsonrpc?: unknown
    id?: unknown
    method?: unknown
    params?: unknown
}

export interface McpServerOptions {
    client: AgentClient
    dataDir: string
    readOnly: boolean
    version: string
    /** Writes one message as one line to stdout */
    send: (message: unknown) => void
    now?: () => number
}

export interface McpServer {
    /** Handles one line of input */
    receive(line: string): void
    /** Resolves when every call still running has answered */
    drain(): Promise<void>
    /** Cancels every call still running; resolves when they have ended */
    close(): Promise<void>
}

const INSTRUCTIONS = `Hopwire records every HTTP request that reaches a local service through a Hopwire tunnel. Use these tools to find a captured request (for example a webhook that failed), read it, fix the handler, replay it and check the new response. ${NOTE}`

export function createMcpServer(options: McpServerOptions): McpServer {
    let protocolVersion: string = PROTOCOL_VERSIONS[0]
    const running = new Map<Id, { abort: AbortController; done: Promise<void> }>()

    function reply(id: Id, result: unknown): void {
        options.send({ jsonrpc: '2.0', id, result })
    }

    function fail(id: Id | null, code: number, message: string): void {
        options.send({ jsonrpc: '2.0', id, error: { code, message } })
    }

    function handle(message: Message): void {
        if (typeof message !== 'object' || message === null || Array.isArray(message) || message.jsonrpc !== '2.0') {
            fail(null, -32600, 'Invalid request')
            return
        }
        const { id, method, params } = message
        const isRequest = typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id))
        if (typeof method !== 'string') {
            // An answer to a request of ours: this server sends none
            return
        }
        if (!isRequest) {
            if (method === 'notifications/cancelled') {
                const requestId = (params as { requestId?: unknown } | undefined)?.requestId
                if (typeof requestId === 'string' || typeof requestId === 'number') {
                    running.get(requestId)?.abort.abort()
                }
            }
            // notifications/initialized and every other notification need no answer
            return
        }
        const requestId = id as Id
        switch (method) {
            case 'initialize': {
                const wanted = (params as { protocolVersion?: unknown } | undefined)?.protocolVersion
                protocolVersion = PROTOCOL_VERSIONS.find((known) => known === wanted) ?? PROTOCOL_VERSIONS[0]
                reply(requestId, {
                    protocolVersion,
                    capabilities: { tools: { listChanged: false } },
                    serverInfo: { name: 'hopwire', title: 'Hopwire', version: options.version },
                    instructions: INSTRUCTIONS,
                })
                return
            }
            case 'ping':
                reply(requestId, {})
                return
            case 'tools/list':
                reply(requestId, {
                    tools: offeredTools(options.readOnly).map(
                        ({ name, title, description, inputSchema, annotations }) => ({
                            name,
                            title,
                            description,
                            inputSchema,
                            annotations: { title, ...annotations },
                        })
                    ),
                })
                return
            case 'tools/call':
                call(requestId, params)
                return
            default:
                fail(requestId, -32601, `Method not found: ${method}`)
        }
    }

    function call(id: Id, params: unknown): void {
        const { name, arguments: args } = (params ?? {}) as { name?: unknown; arguments?: unknown }
        const tool = offeredTools(options.readOnly).find((candidate) => candidate.name === name)
        if (tool === undefined) {
            fail(id, -32602, `Unknown tool: ${typeof name === 'string' ? name : ''}`)
            return
        }
        if (args !== undefined && (typeof args !== 'object' || args === null || Array.isArray(args))) {
            fail(id, -32602, 'arguments must be an object')
            return
        }
        if (running.has(id)) {
            fail(id, -32600, 'A request with this id is still running')
            return
        }
        const abort = new AbortController()
        const done = tool
            .call((args ?? {}) as Record<string, unknown>, {
                client: options.client,
                dataDir: options.dataDir,
                readOnly: options.readOnly,
                signal: abort.signal,
                now: options.now,
            })
            .then(
                (result) => {
                    if (!abort.signal.aborted) {
                        reply(id, toolResult({ ...result, note: NOTE }, false))
                    }
                },
                (error: unknown) => {
                    // A cancelled request gets no answer
                    if (abort.signal.aborted) {
                        return
                    }
                    const failure =
                        error instanceof ToolError
                            ? {
                                  error: error.code,
                                  message: error.message,
                                  ...(error.hint === undefined ? {} : { hint: error.hint }),
                              }
                            : error instanceof HopwireError
                              ? { error: 'instance_error', message: error.message }
                              : { error: 'internal_error', message: 'hopwire mcp could not run the tool.' }
                    reply(id, toolResult({ ...failure, note: NOTE }, true))
                }
            )
            .finally(() => running.delete(id))
        running.set(id, { abort, done })
    }

    function toolResult(payload: Record<string, unknown>, isError: boolean): Record<string, unknown> {
        return {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
            ...(protocolVersion >= STRUCTURED_FROM ? { structuredContent: payload } : {}),
            ...(isError ? { isError: true } : {}),
        }
    }

    return {
        receive(line: string): void {
            if (line.trim() === '') {
                return
            }
            let parsed: unknown
            try {
                parsed = JSON.parse(line)
            } catch {
                fail(null, -32700, 'Parse error')
                return
            }
            if (Array.isArray(parsed)) {
                // Batches exist in 2025-03-26 only; each message is handled and answered on its own line
                if (parsed.length === 0) {
                    fail(null, -32600, 'Invalid request')
                }
                parsed.forEach((message) => handle(message as Message))
                return
            }
            handle(parsed as Message)
        },
        async drain(): Promise<void> {
            while (running.size > 0) {
                await Promise.allSettled([...running.values()].map(({ done }) => done))
            }
        },
        async close(): Promise<void> {
            const calls = [...running.values()]
            for (const { abort } of calls) {
                abort.abort()
            }
            await Promise.allSettled(calls.map(({ done }) => done))
        },
    }
}
