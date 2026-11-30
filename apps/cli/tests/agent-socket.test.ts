import { chmod, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import type http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InspectorStatus } from '@hopwire/protocol'
import { agentSocketPath, checkRunDirectory, startAgentSocket } from '../src/agent-socket.js'
import { startHttpTunnel, type RunningTunnel } from '../src/commands/http.js'
import { HopwireError } from '../src/errors.js'
import { createInspectorApi } from '../src/inspector-api.js'
import { close, createRecordingServer, listen, socketRequest } from './helpers.js'

const api = (): ReturnType<typeof createInspectorApi> =>
    createInspectorApi({
        sources: [],
        status: () => ({}) as InspectorStatus,
        replayThrough: () => null,
    })

describe('agent socket', () => {
    let dir: string

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hw-agent-'))
    })

    afterEach(async () => {
        vi.restoreAllMocks()
        await rm(dir, { recursive: true, force: true })
    })

    it('is a 0600 socket in a 0700 directory, and is removed on close', async () => {
        const socket = await startAgentSocket(api(), dir)
        expect(socket.path).toBe(path.join(dir, 'run', 'agent.sock'))
        expect((await lstat(path.join(dir, 'run'))).mode & 0o777).toBe(0o700)
        const stats = await lstat(socket.path)
        expect(stats.isSocket()).toBe(true)
        expect(stats.mode & 0o777).toBe(0o600)
        await socket.close()
        await expect(lstat(socket.path)).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('sets a run directory that others can enter back to 0700', async () => {
        await mkdir(path.join(dir, 'run'), { mode: 0o755 })
        await chmod(path.join(dir, 'run'), 0o755)
        const socket = await startAgentSocket(api(), dir)
        expect((await lstat(path.join(dir, 'run'))).mode & 0o777).toBe(0o700)
        await socket.close()
    })

    it('replaces a stale socket and refuses anything else at its place', async () => {
        await mkdir(path.join(dir, 'run'), { mode: 0o700 })
        // A socket a run that was killed left behind
        const stale = net.createServer()
        stale.listen(agentSocketPath(dir))
        await new Promise((resolve) => stale.once('listening', resolve))
        stale.unref()
        const socket = await startAgentSocket(api(), dir)
        expect((await socketRequest(socket.path, '/api/nope')).status).toBe(404)
        await socket.close()
        stale.close()

        await writeFile(agentSocketPath(dir), 'not a socket')
        await expect(startAgentSocket(api(), dir)).rejects.toThrow(/is not a socket/)
    })

    it('refuses a run directory that is a link, belongs to another user or (for hopwire mcp) is open to others', async () => {
        const elsewhere = await mkdtemp(path.join(os.tmpdir(), 'hw-other-'))
        try {
            await symlink(elsewhere, path.join(dir, 'run'))
            await expect(startAgentSocket(api(), dir)).rejects.toThrow(/must be a directory, not a link/)
        } finally {
            await rm(elsewhere, { recursive: true, force: true })
        }

        await rm(path.join(dir, 'run'))
        await mkdir(path.join(dir, 'run'), { mode: 0o700 })
        await chmod(path.join(dir, 'run'), 0o750)
        await expect(checkRunDirectory(path.join(dir, 'run'), false)).rejects.toThrow(/can be entered by other users/)

        const uid = process.getuid?.() ?? 0
        vi.spyOn(process, 'getuid').mockReturnValue(uid + 1)
        await expect(checkRunDirectory(path.join(dir, 'run'), true)).rejects.toThrow(/belongs to another user/)
    })

    it('names --data-dir when the socket path is too long for a Unix socket', async () => {
        const deep = path.join(dir, 'x'.repeat(100))
        const failure = startAgentSocket(api(), deep)
        await expect(failure).rejects.toBeInstanceOf(HopwireError)
        await expect(failure).rejects.toThrow(/--data-dir/)
    })
})

describe('hopwire http and the agent socket', () => {
    let dir: string
    let echo: http.Server
    let tunnel: RunningTunnel | null

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hw-agent-http-'))
        echo = createRecordingServer().server
        tunnel = null
    })

    afterEach(async () => {
        await tunnel?.close()
        await close(echo)
        await rm(dir, { recursive: true, force: true })
    })

    it('opens the socket by default, prints its line and serves the API there without an inspector', async () => {
        const port = Number(new URL(await listen(echo)).port)
        const lines: string[] = []
        const options = {
            port,
            listenPort: 0,
            inspectPort: null,
            dataDir: dir,
            serviceName: 'api',
            print: (line: string) => lines.push(line),
        }

        // --no-agent: no socket
        tunnel = await startHttpTunnel({ ...options, agent: false })
        expect(tunnel.agentSocket).toBeNull()
        await expect(lstat(agentSocketPath(dir))).rejects.toMatchObject({ code: 'ENOENT' })
        expect(lines.some((line) => line.startsWith('Agent'))).toBe(false)
        await tunnel.close()

        // The default (decision 139)
        tunnel = await startHttpTunnel(options)
        expect(tunnel.agentSocket).toBe(agentSocketPath(dir))
        expect(lines).toContain(
            `Agent        ${agentSocketPath(dir)} (a coding agent on this machine can read this traffic and replay it to http://127.0.0.1:${port}; --no-agent turns it off)`
        )
        await fetch(`${tunnel.url}/hooks`, { method: 'POST', body: 'x' }).then((response) => response.text())
        const status = JSON.parse((await socketRequest(agentSocketPath(dir), '/api/status')).body) as InspectorStatus
        expect(status.services).toEqual([expect.objectContaining({ name: 'api', target: `http://127.0.0.1:${port}` })])

        await tunnel.close()
        tunnel = null
        await expect(lstat(agentSocketPath(dir))).rejects.toMatchObject({ code: 'ENOENT' })
    })

    it('runs without the socket of the default when it cannot open, and fails when --agent asked for it', async () => {
        const port = Number(new URL(await listen(echo)).port)
        // A data directory whose socket path is longer than a Unix socket path may be
        const deep = path.join(dir, 'x'.repeat(120))
        await mkdir(deep, { recursive: true })
        const lines: string[] = []
        const options = {
            port,
            listenPort: 0,
            inspectPort: null,
            dataDir: deep,
            serviceName: 'api',
            print: (line: string) => lines.push(line),
        }

        tunnel = await startHttpTunnel(options)
        expect(tunnel.agentSocket).toBeNull()
        expect(lines).toContainEqual(expect.stringMatching(/^Agent {8}off: The agent socket .* --data-dir <path>\.$/))
        // The tunnel itself works
        expect(await fetch(`${tunnel.url}/hooks`, { method: 'POST', body: 'x' }).then((r) => r.status)).toBe(200)
        await tunnel.close()
        tunnel = null

        await expect(startHttpTunnel({ ...options, agent: true })).rejects.toThrow(/--data-dir <path>/)
    })
})
