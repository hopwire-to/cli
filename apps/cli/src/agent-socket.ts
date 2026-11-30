import { once } from 'node:events'
import { chmod, lstat, mkdir, unlink } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { HopwireError, errorCode } from './errors.js'
import { ApiError, sendError, type InspectorApi } from './inspector-api.js'

/**
 * The agent socket of a tunnel (on by default, decision 139; --no-agent turns it off): the inspector API on a Unix socket that only this user can
 * reach (`<dataDir>/run/agent.sock`, the directory 0700, the socket 0600), for `hopwire mcp`. It needs no access
 * key, Host or Origin check: a browser cannot reach a Unix socket, and the file system decides who can.
 */

/** Longest socket path that fits `sun_path` on every system Hopwire runs on (104 bytes on macOS, with the NUL) */
export const AGENT_SOCKET_PATH_MAX_BYTES = 103

export interface AgentSocket {
    path: string
    close(): Promise<void>
}

/** Where a data directory's agent socket lies: the tunnel listens there, `hopwire mcp` connects there. */
export function agentSocketPath(dataDir: string): string {
    return path.join(path.resolve(dataDir), 'run', 'agent.sock')
}

/**
 * Checks the directory of the socket: a real directory (no symlink), owned by this user, nobody else can enter it.
 * Throws a HopwireError otherwise. A tunnel sets a wider mode back to 0700 first (`repair`); `hopwire mcp` only
 * checks.
 */
export async function checkRunDirectory(dir: string, repair: boolean): Promise<void> {
    const stats = await lstat(dir)
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
        throw new HopwireError(`${dir} must be a directory, not a link or a file; remove it and start again.`)
    }
    if (stats.uid !== process.getuid?.()) {
        throw new HopwireError(
            `${dir} belongs to another user; use a data directory of your own with --data-dir <path>.`
        )
    }
    if ((stats.mode & 0o077) !== 0) {
        if (!repair) {
            throw new HopwireError(`${dir} can be entered by other users; restart the tunnel to fix it.`)
        }
        await chmod(dir, 0o700)
    }
}

export async function startAgentSocket(api: InspectorApi, dataDir: string): Promise<AgentSocket> {
    if (process.platform === 'win32') {
        throw new HopwireError(
            'The agent socket needs a Unix socket and is not available on Windows; start without --agent.'
        )
    }
    const socketPath = agentSocketPath(dataDir)
    if (Buffer.byteLength(socketPath) > AGENT_SOCKET_PATH_MAX_BYTES) {
        throw new HopwireError(
            `The agent socket ${socketPath} is longer than the ${AGENT_SOCKET_PATH_MAX_BYTES} bytes a Unix socket path may have; choose a shorter data directory with --data-dir <path>.`
        )
    }
    const dir = path.dirname(socketPath)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    await checkRunDirectory(dir, true)

    // The tunnel holds the lock of the data directory, so a socket left here is one of a run that ended
    try {
        const existing = await lstat(socketPath)
        if (!existing.isSocket()) {
            throw new HopwireError(`${socketPath} is not a socket; remove it and start again.`)
        }
        await unlink(socketPath)
    } catch (error) {
        if (errorCode(error) !== 'ENOENT') {
            throw error
        }
    }

    const server = http.createServer((req, res) => {
        handle(req, res).catch((error: unknown) => sendError(res, error, 'The tunnel'))
    })

    async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        const [fullPath = '/', query = ''] = (req.url ?? '/').split('?', 2)
        const [first, ...route] = fullPath.split('/').slice(1)
        if (first !== 'api') {
            throw new ApiError(404, 'not_found', 'The agent socket only serves the inspector API under /api')
        }
        await api.handle(req, res, route, query)
    }

    // The directory keeps everyone else out from the start; the socket is narrowed right after it exists
    server.listen(socketPath)
    await once(server, 'listening')
    try {
        await chmod(socketPath, 0o600)
    } catch (error) {
        server.close()
        throw error
    }

    return {
        path: socketPath,
        async close(): Promise<void> {
            server.close()
            server.closeAllConnections()
            await once(server, 'close')
            // Node removes the socket file on close; one that is left is removed here
            await unlink(socketPath).catch(() => {})
        },
    }
}
