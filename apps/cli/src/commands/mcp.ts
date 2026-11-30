import { createAgentClient } from '../mcp/client.js'
import { MESSAGE_LIMIT_BYTES, createMcpServer } from '../mcp/jsonrpc.js'

export interface McpCommandOptions {
    dataDir: string
    readOnly: boolean
    version: string
    /** Standard input: one JSON-RPC message per line */
    input: NodeJS.ReadableStream
    /** Writes one line to standard output */
    print: (line: string) => void
    now?: () => number
}

export interface RunningMcp {
    kind: 'mcp'
    /** Settles at the end of the input: the agent closed the server */
    finished: Promise<void>
    close(): Promise<void>
}

/**
 * `hopwire mcp`: a stdio MCP server for coding agents on this machine. It reaches a tunnel with the agent socket (on by default)
 * through the agent socket of the data directory. It opens no TCP connection, never opens the traffic log and writes
 * no file; standard output carries JSON-RPC and nothing else.
 */
export function startMcp(options: McpCommandOptions): RunningMcp {
    const server = createMcpServer({
        client: createAgentClient(options.dataDir),
        dataDir: options.dataDir,
        readOnly: options.readOnly,
        version: options.version,
        send: (message) => options.print(JSON.stringify(message)),
        now: options.now,
    })

    const input = options.input
    input.setEncoding('utf8')
    let buffer = ''
    let dropping = false
    const onData = (chunk: string | Buffer): void => {
        buffer += chunk.toString()
        let at: number
        while ((at = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, at)
            buffer = buffer.slice(at + 1)
            if (dropping) {
                // The rest of a line that was too long
                dropping = false
                continue
            }
            server.receive(line)
        }
        if (Buffer.byteLength(buffer) > MESSAGE_LIMIT_BYTES) {
            buffer = ''
            dropping = true
            server.receive('{')
        }
    }
    input.on('data', onData)

    let finish: () => void = () => {}
    const finished = new Promise<void>((resolve) => {
        finish = resolve
    })
    const end = (): void => {
        if (buffer !== '' && !dropping) {
            server.receive(buffer)
        }
        buffer = ''
        // Calls still running answer first
        void server.drain().then(finish)
    }
    input.once('end', end)
    input.once('close', end)

    return {
        kind: 'mcp',
        finished,
        async close(): Promise<void> {
            input.off('data', onData)
            input.off('end', end)
            input.off('close', end)
            await server.close()
            // Standard input is not read any more, so it does not keep the process alive
            if ('pause' in input && typeof input.pause === 'function') {
                input.pause()
            }
        },
    }
}
