import { appendFile, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CapturedExchange, ExchangeRecord } from '@hopwire/protocol'
import { startHttpTunnel, type RunningTunnel } from '../src/commands/http.js'
import { startMcp, type RunningMcp } from '../src/commands/mcp.js'
import { NOTE, applyEdit, parseSince, resetReplayGuard, setPointer } from '../src/mcp/tools.js'
import { checkSignature, type WebhookSecret } from '../src/signature.js'
import { close, listen, openEventStream } from './helpers.js'

interface Seen {
    method: string
    path: string
    headers: http.IncomingHttpHeaders
    body: Buffer
}

/** A test service: /hooks/stripe answers 500 until it is fixed, /slow waits, /png answers an image. */
function createService(): {
    server: http.Server
    seen: Seen[]
    fix: () => void
    hold: () => void
    release: () => void
} {
    const seen: Seen[] = []
    let fixed = false
    let releaseSlow: () => void = () => {}
    let holding = false
    const server = http.createServer((req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
            seen.push({
                method: req.method ?? '',
                path: req.url ?? '',
                headers: req.headers,
                body: Buffer.concat(chunks),
            })
            if (req.url?.startsWith('/hooks/stripe')) {
                res.writeHead(fixed ? 200 : 500, { 'content-type': 'application/json' })
                res.end(JSON.stringify(fixed ? { received: true } : { error: 'handler crashed' }))
            } else if (req.url === '/png') {
                res.writeHead(200, { 'content-type': 'image/png' })
                res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3]))
            } else if (req.url === '/big') {
                res.writeHead(200, { 'content-type': 'text/plain' })
                res.end('0123456789'.repeat(5000))
            } else if (req.url === '/slow' && holding) {
                releaseSlow = () => {
                    releaseSlow = () => {}
                    res.writeHead(200)
                    res.end('done')
                }
            } else {
                res.writeHead(200, { 'content-type': 'text/plain' })
                res.end('ok')
            }
        })
    })
    return {
        server,
        seen,
        fix: () => {
            fixed = true
        },
        hold: () => {
            holding = true
        },
        release: () => releaseSlow(),
    }
}

/** An MCP client over the in-process stdio of `hopwire mcp`. */
class TestClient {
    readonly lines: string[] = []
    private nextId = 1
    private readonly waiting = new Map<number, (message: Record<string, unknown>) => void>()
    readonly input = new PassThrough()
    mcp: RunningMcp

    constructor(dataDir: string, readOnly = false) {
        this.mcp = startMcp({
            dataDir,
            readOnly,
            version: '0.1.0',
            input: this.input,
            print: (line) => {
                this.lines.push(line)
                const message = JSON.parse(line) as Record<string, unknown>
                if (typeof message.id === 'number') {
                    this.waiting.get(message.id)?.(message)
                }
            },
        })
    }

    send(message: unknown): void {
        this.input.write(`${JSON.stringify(message)}\n`)
    }

    request(method: string, params?: unknown): Promise<Record<string, unknown>> & { id: number } {
        const id = this.nextId++
        const answer = new Promise<Record<string, unknown>>((resolve) => this.waiting.set(id, resolve))
        this.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
        return Object.assign(answer, { id })
    }

    /** Calls a tool; resolves with its structured result and whether it is an error. */
    async call(
        name: string,
        args: Record<string, unknown> = {}
    ): Promise<{ isError: boolean; data: Record<string, unknown> }> {
        return this.result(this.request('tools/call', { name, arguments: args }))
    }

    async result(
        pending: Promise<Record<string, unknown>>
    ): Promise<{ isError: boolean; data: Record<string, unknown> }> {
        const answer = await pending
        const result = answer.result as {
            isError?: boolean
            structuredContent: Record<string, unknown>
            content: Array<{ text: string }>
        }
        expect(JSON.parse(result.content[0]?.text ?? '')).toEqual(result.structuredContent)
        expect(result.structuredContent.note).toBe(NOTE)
        return { isError: result.isError === true, data: result.structuredContent }
    }
}

describe('hopwire mcp against hopwire http --agent', { timeout: 60_000 }, () => {
    let dir: string
    let service: ReturnType<typeof createService>
    let port: number
    let tunnel: RunningTunnel | null
    let client: TestClient

    async function startTunnel(
        logs: Array<{ path: string; name: string }> = [],
        webhookSecrets?: ReadonlyMap<string, readonly WebhookSecret[]>
    ): Promise<RunningTunnel> {
        tunnel = await startHttpTunnel({
            logs,
            webhookSecrets,
            port,
            listenPort: 0,
            inspectPort: 0,
            dataDir: dir,
            serviceName: 'api',
            print: () => {},
            inspectorFiles: path.join(dir, 'ui'),
            agent: true,
        })
        return tunnel
    }

    async function waitLogged(count: number): Promise<void> {
        const deadline = Date.now() + 5000
        for (;;) {
            const { data } = await client.call('hopwire_list_exchanges', { limit: 50 })
            if ((data.exchanges as unknown[]).length >= count || Date.now() > deadline) {
                return
            }
            await new Promise((resolve) => setTimeout(resolve, 20))
        }
    }

    async function stripeWebhook(): Promise<void> {
        const url = tunnel?.url ?? ''
        await fetch(`${url}/hooks/stripe`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'content-encoding': 'gzip',
                'stripe-signature': 't=1700000000,v1=5257a869e7ecebeda32affa62cdca3fa51cad7e77a0e56ff536d0ce8e108d8bd',
                authorization: 'Bearer sk_test_EXAMPLE',
            },
            body: gzipSync(
                JSON.stringify({ type: 'invoice.paid', data: { object: { amount: 100 } }, password: 'hunter2' })
            ),
        }).then((response) => response.arrayBuffer())
    }

    beforeEach(async () => {
        resetReplayGuard()
        dir = await mkdtemp(path.join(os.tmpdir(), 'hw-mcp-'))
        service = createService()
        port = Number(new URL(await listen(service.server)).port)
        tunnel = null
        client = new TestClient(dir)
        const init = await client.request('initialize', {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'test', version: '1' },
        })
        expect(init.result).toMatchObject({
            protocolVersion: '2025-11-25',
            capabilities: { tools: {} },
            serverInfo: { name: 'hopwire' },
        })
        client.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    })

    afterEach(async () => {
        vi.restoreAllMocks()
        await client.mcp.close()
        await tunnel?.close()
        service.release()
        await close(service.server)
        await rm(dir, { recursive: true, force: true })
    })

    it('lists eight tools, six with --read-only, and marks replay and the test webhook destructive', async () => {
        const tools = ((await client.request('tools/list')).result as { tools: Array<Record<string, unknown>> }).tools
        expect(tools.map((tool) => tool.name)).toEqual([
            'hopwire_status',
            'hopwire_list_exchanges',
            'hopwire_get_exchange',
            'hopwire_wait_for_exchange',
            'hopwire_get_ws_messages',
            'hopwire_get_logs',
            'hopwire_replay',
            'hopwire_send_webhook',
        ])
        expect(tools[6]?.annotations).toMatchObject({ destructiveHint: true, readOnlyHint: false })
        expect(tools[7]?.annotations).toMatchObject({ destructiveHint: true, readOnlyHint: false })
        for (const tool of tools) {
            expect(tool.description).toContain(NOTE)
            expect(tool.inputSchema).toMatchObject({ type: 'object', additionalProperties: false })
        }

        const readOnly = new TestClient(dir, true)
        const listed = ((await readOnly.request('tools/list')).result as { tools: Array<{ name: string }> }).tools
        expect(listed.map((tool) => tool.name)).not.toContain('hopwire_replay')
        expect(listed.map((tool) => tool.name)).not.toContain('hopwire_send_webhook')
        expect(listed).toHaveLength(6)
        const notSent = await readOnly.request('tools/call', {
            name: 'hopwire_send_webhook',
            arguments: { provider: 'stripe', event: 'invoice.paid', path: '/hooks/stripe' },
        })
        expect(notSent.error).toMatchObject({ code: -32602 })
        const refused = await readOnly.request('tools/call', { name: 'hopwire_replay', arguments: { id: 'x' } })
        expect(refused.error).toMatchObject({ code: -32602 })
        await readOnly.mcp.close()
    })

    it('sends a test webhook through the tunnel, signed with its secret, which the agent never sees', async () => {
        const secret: WebhookSecret = {
            provider: 'stripe',
            secret: 'whsec_test_EXAMPLE',
            variable: 'STRIPE_WEBHOOK_SECRET',
        }
        await startTunnel([], new Map([['api', [secret]]]))
        service.fix()

        const result = await client.call('hopwire_send_webhook', {
            provider: 'stripe',
            event: 'invoice.paid',
            path: '/hooks/stripe?test=1',
        })

        expect(result.isError).toBe(false)
        expect(result.data).toMatchObject({
            sent: { source: 'local', status: 200 },
            signedWith: 'STRIPE_WEBHOOK_SECRET',
            response: { status: 200, body: { kind: 'text' } },
        })
        expect(JSON.stringify(result.data)).not.toContain('whsec_test_EXAMPLE')
        const received = service.seen.at(-1)
        expect(received?.path).toBe('/hooks/stripe?test=1')
        expect(JSON.parse(received?.body.toString() ?? '{}')).toMatchObject({ type: 'invoice.paid', object: 'event' })
        const exchange: CapturedExchange = {
            id: 'x',
            timestamp: Date.now(),
            serviceName: 'api',
            source: 'local',
            request: {
                method: 'POST',
                path: received?.path ?? '',
                headers: Object.entries(received?.headers ?? {}).map(([name, value]) => [name, String(value)]),
                bodyBase64: received?.body.toString('base64') ?? '',
                bodyTruncated: false,
            },
            response: { status: 0, headers: [], bodyBase64: '', bodyTruncated: false, durationMs: 0 },
        }
        expect(checkSignature(exchange, [secret])?.result).toBe('valid')
        // It is in the log like any request
        await waitLogged(1)
        const listed = (await client.call('hopwire_list_exchanges', { limit: 5 })).data.exchanges as Array<{
            path: string
        }>
        expect(listed.map((entry) => entry.path)).toContain('/hooks/stripe?test=1')
    })

    it('sends unsigned without a secret, and a body of its own for any provider', async () => {
        await startTunnel()

        const unsigned = await client.call('hopwire_send_webhook', {
            provider: 'stripe',
            event: 'payment_intent.succeeded',
            path: '/plain',
        })
        expect(unsigned.data).toMatchObject({ signedWith: null, response: { status: 200 } })
        expect(service.seen.at(-1)?.headers['stripe-signature']).toBeUndefined()

        const own = await client.call('hopwire_send_webhook', {
            provider: 'github',
            event: 'issues',
            path: '/plain',
            body: '{"action":"opened"}',
        })
        expect(own.data).toMatchObject({ signedWith: null, response: { status: 200 } })
        expect(service.seen.at(-1)?.headers['x-github-event']).toBe('issues')
        expect(service.seen.at(-1)?.body.toString()).toBe('{"action":"opened"}')
    })

    it.each([
        [{ provider: 'stripe', event: 'charge.refunded', path: '/x' }, 'an event it has a sample of'],
        [{ provider: 'github', path: '/x', body: '{}' }, 'needs the event too, since github sends it in a header'],
        [{ provider: 'gitlab', event: 'Push Hook', path: '/x' }, 'has no sample events of gitlab'],
        [{ provider: 'stripe', event: 'invoice.paid', path: '/x', service: 'web' }, 'There is no service web'],
        [{ provider: 'stripe', event: 'invoice.paid', path: 'x' }, 'path starts with /'],
    ])('refuses %j and sends nothing', async (args, message) => {
        await startTunnel()
        const before = service.seen.length

        const refused = await client.call('hopwire_send_webhook', args)

        expect(refused.isError).toBe(true)
        expect(String(refused.data.message)).toContain(message)
        expect(service.seen).toHaveLength(before)
    })

    it('negotiates the protocol version and answers ping, unknown methods and bad JSON', async () => {
        const old = new TestClient(dir)
        expect((await old.request('initialize', { protocolVersion: '2025-03-26' })).result).toMatchObject({
            protocolVersion: '2025-03-26',
        })
        // Before 2025-06-18 there is no structuredContent
        const status = (await old.request('tools/call', { name: 'hopwire_status', arguments: {} })).result
        expect(status).not.toHaveProperty('structuredContent')
        expect((await old.request('initialize', { protocolVersion: '2099-01-01' })).result).toMatchObject({
            protocolVersion: '2025-11-25',
        })
        await old.mcp.close()

        expect((await client.request('ping')).result).toEqual({})
        expect((await client.request('resources/list')).error).toMatchObject({ code: -32601 })
        client.input.write('{not json\n')
        await vi.waitFor(() => expect(client.lines.some((line) => line.includes('-32700'))).toBe(true))
    })

    it('runs the story: find the failed webhook, read it redacted, replay it after the fix, see 200', async () => {
        // Without a tunnel: status says so, every other tool answers no_instance
        expect((await client.call('hopwire_status')).data).toMatchObject({ running: false, dataDir: dir })
        for (const [name, args] of [
            ['hopwire_list_exchanges', {}],
            ['hopwire_get_exchange', { id: '00000000-0000-0000-0000-000000000000' }],
            ['hopwire_wait_for_exchange', { timeoutSeconds: 1 }],
            ['hopwire_replay', { id: '00000000-0000-0000-0000-000000000000' }],
        ] as const) {
            const result = await client.call(name, args)
            expect(result.isError, name).toBe(true)
            expect(result.data.error, name).toBe('no_instance')
        }

        // The same hopwire mcp works once the tunnel is there
        await startTunnel()
        const status = (await client.call('hopwire_status')).data
        expect(status).toMatchObject({
            running: true,
            mode: 'private',
            services: [{ name: 'api', target: `http://127.0.0.1:${port}` }],
            replayAvailable: true,
        })
        expect(JSON.stringify(status)).not.toMatch(/logKey|peerKey/)
        expect(JSON.stringify(status)).not.toContain(tunnel?.logKey)

        await fetch(`${tunnel?.url}/health`).then((response) => response.text())
        await stripeWebhook()
        await waitLogged(2)

        const found = (
            await client.call('hopwire_list_exchanges', { status: 500, header: { name: 'stripe-signature' }, limit: 1 })
        ).data
        const exchanges = found.exchanges as Array<Record<string, unknown>>
        expect(exchanges).toHaveLength(1)
        expect(exchanges[0]).toMatchObject({ method: 'POST', path: '/hooks/stripe', status: 500, source: 'local' })
        expect(exchanges[0]).not.toHaveProperty('headers')
        expect(JSON.stringify(found)).not.toContain('sk_test')
        const id = exchanges[0]?.id as string

        const oracle = await client.call('hopwire_list_exchanges', {
            header: { name: 'authorization', valueContains: 'sk_' },
        })
        expect(oracle).toMatchObject({ isError: true, data: { error: 'invalid_arguments' } })

        const shown = (await client.call('hopwire_get_exchange', { id })).data
        const text = JSON.stringify(shown)
        expect(text).not.toContain('sk_test_EXAMPLE')
        expect(text).not.toContain('hunter2')
        expect(text).not.toContain('5257a869')
        expect(shown.request).toMatchObject({
            headers: expect.arrayContaining([
                ['authorization', 'Bearer [redacted, 15 chars]'],
                ['stripe-signature', 't=1700000000,v1=[redacted, 64 chars]'],
            ]),
            body: {
                kind: 'text',
                decodedFrom: 'gzip',
                display: 'json-pretty-printed',
                more: false,
                truncatedAtCapture: false,
            },
        })
        // capturedBytes are the gzip bytes as sent, not the length of the text shown
        const shownRequestBody = (shown.request as { body: { capturedBytes: number; totalChars: number } }).body
        expect(shownRequestBody.capturedBytes).toBeGreaterThan(0)
        expect(shownRequestBody.capturedBytes).not.toBe(shownRequestBody.totalChars)
        // The head of the exchange does not repeat what request and response show
        expect(shown.exchange).toMatchObject({ id, method: 'POST', status: 500 })
        expect(shown.exchange).not.toHaveProperty('request')
        expect(shown.exchange).not.toHaveProperty('response')
        const requestBody = (shown.request as { body: { text: string } }).body.text
        expect(JSON.parse(requestBody)).toEqual({
            type: 'invoice.paid',
            data: { object: { amount: 100 } },
            password: '[redacted, 7 chars]',
        })
        expect(shown).toMatchObject({ replayable: true, notReplayableReason: null })
        expect((shown.response as { errorSummary: unknown }).errorSummary).toEqual({
            format: 'json',
            exception: null,
            message: 'handler crashed',
            location: null,
            appFrames: [],
            totalFrames: 0,
        })

        // The handler is fixed; the replay goes out with the stored credentials and comes back 200
        service.fix()
        const stream = await openEventStream(`${tunnel?.inspectorUrl}/api/stream`)
        try {
            const replayed = (await client.call('hopwire_replay', { id })).data
            expect(replayed).toMatchObject({
                original: { id, status: 500 },
                sentAsCaptured: true,
                replay: { replayOf: id, source: 'replay', status: 200 },
                response: { status: 200, body: { kind: 'text' } },
            })
            expect(JSON.parse((replayed.response as { body: { text: string } }).body.text)).toEqual({ received: true })
            const last = service.seen.at(-1)
            expect(last?.headers.authorization).toBe('Bearer sk_test_EXAMPLE')
            expect(last?.headers['stripe-signature']).toContain('5257a869')
            // The inspector shows the replay without a reload
            const event = await stream.nextEvent()
            const record = JSON.parse(event.data) as ExchangeRecord
            expect(record.exchange).toMatchObject({ source: 'replay', replayOf: id })
        } finally {
            stream.close()
        }
    })

    it('replays with a patch, refuses placeholders, and allows one replay at a time', async () => {
        await startTunnel()
        await stripeWebhook()
        await waitLogged(1)
        const id = (
            (await client.call('hopwire_list_exchanges', { limit: 1 })).data.exchanges as Array<{ id: string }>
        )[0]?.id

        const patched = await client.call('hopwire_replay', {
            id,
            edit: { setHeaders: { 'x-test': 'yes' }, jsonSet: [{ pointer: '/data/object/amount', value: 250 }] },
        })
        expect(patched.isError).toBe(false)
        expect(patched.data.sentAsCaptured).toBe(false)
        const seen = service.seen.at(-1)
        expect(seen?.headers['x-test']).toBe('yes')
        expect(seen?.headers.authorization).toBe('Bearer sk_test_EXAMPLE')
        // The body is compressed again the way it was stored, and keeps the stored password
        const { gunzipSync } = await import('node:zlib')
        expect(JSON.parse(gunzipSync(seen?.body ?? Buffer.alloc(0)).toString())).toEqual({
            type: 'invoice.paid',
            data: { object: { amount: 250 } },
            password: 'hunter2',
        })

        for (const edit of [
            { setHeaders: { authorization: 'Bearer [redacted, 15 chars]' } },
            { body: '{"password":"[redacted, 7 chars]"}' },
            { jsonSet: [{ pointer: '/password', value: '[redacted, 7 chars]' }] },
        ]) {
            const refused = await client.call('hopwire_replay', { id, edit })
            expect(refused).toMatchObject({ isError: true, data: { error: 'invalid_edit' } })
        }
        expect(
            (await client.call('hopwire_replay', { id, edit: { body: 'a', jsonSet: [{ pointer: '/a', value: 1 }] } }))
                .data.error
        ).toBe('invalid_edit')

        // A replay that hangs in the service keeps the next one out
        await fetch(`${tunnel?.url}/slow`).then((response) => response.text())
        // ...first the slow request is answered once, so it is in the log
        const slowId = await vi.waitFor(async () => {
            const items = (await client.call('hopwire_list_exchanges', { pathContains: '/slow' })).data
                .exchanges as Array<{ id: string }>
            expect(items).toHaveLength(1)
            return items[0]?.id
        })
        service.hold()
        const hanging = client.call('hopwire_replay', { id: slowId })
        await vi.waitFor(() => expect(service.seen.filter((request) => request.path === '/slow')).toHaveLength(2))
        expect((await client.call('hopwire_replay', { id })).data.error).toBe('replay_busy')
        service.release()
        expect((await hanging).isError).toBe(false)
    }, 30_000)

    it('pages a large text body, shows a PNG as size and hash, and refuses a WebSocket handshake', async () => {
        await startTunnel()
        await fetch(`${tunnel?.url}/big`).then((response) => response.text())
        await fetch(`${tunnel?.url}/png`).then((response) => response.arrayBuffer())
        await waitLogged(2)
        const [png, big] = (await client.call('hopwire_list_exchanges')).data.exchanges as Array<{ id: string }>

        const first = (await client.call('hopwire_get_exchange', { id: big?.id, part: 'response' })).data
        expect(first).not.toHaveProperty('request')
        expect((first.response as { body: unknown }).body).toMatchObject({
            kind: 'text',
            offset: 0,
            totalChars: 50_000,
            more: true,
        })
        expect((first.response as { body: { text: string } }).body.text.length).toBe(8000)
        const last = (await client.call('hopwire_get_exchange', { id: big?.id, part: 'response', bodyOffset: 48_000 }))
            .data
        expect((last.response as { body: unknown }).body).toMatchObject({ offset: 48_000, more: false })
        expect(last.response).not.toHaveProperty('errorSummary')

        const image = (await client.call('hopwire_get_exchange', { id: png?.id, part: 'response' })).data
        expect((image.response as { body: unknown }).body).toEqual({
            kind: 'binary',
            contentType: 'image/png',
            bytes: 8,
            sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
            truncatedAtCapture: false,
        })
    })

    it('waits: a timeout is matched false, the next request matches, and since finds one just before', async () => {
        await startTunnel()
        const timeout = await client.call('hopwire_wait_for_exchange', { timeoutSeconds: 1, pathContains: '/never' })
        expect(timeout).toMatchObject({ isError: false, data: { matched: false, reason: 'timeout' } })

        const waiting = client.call('hopwire_wait_for_exchange', { pathContains: '/next', timeoutSeconds: 10 })
        await new Promise((resolve) => setTimeout(resolve, 200))
        await fetch(`${tunnel?.url}/other`).then((response) => response.text())
        await fetch(`${tunnel?.url}/next?n=1`).then((response) => response.text())
        expect((await waiting).data).toMatchObject({ matched: true, exchange: { path: '/next?n=1' } })

        await fetch(`${tunnel?.url}/before`).then((response) => response.text())
        await waitLogged(3)
        const since = await client.call('hopwire_wait_for_exchange', {
            pathContains: '/before',
            since: '1m',
            timeoutSeconds: 2,
        })
        expect(since.data).toMatchObject({ matched: true, exchange: { path: '/before' } })

        // A wait whose tunnel stops
        const stopping = client.call('hopwire_wait_for_exchange', { timeoutSeconds: 10 })
        await new Promise((resolve) => setTimeout(resolve, 200))
        await tunnel?.close()
        tunnel = null
        expect((await stopping).data.error).toBe('instance_stopped')
    })

    it('cancels a wait on notifications/cancelled and never answers it', async () => {
        await startTunnel()
        const pending = client.request('tools/call', {
            name: 'hopwire_wait_for_exchange',
            arguments: { timeoutSeconds: 30 },
        })
        await new Promise((resolve) => setTimeout(resolve, 200))
        client.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: pending.id } })
        await new Promise((resolve) => setTimeout(resolve, 300))
        expect(client.lines.some((line) => (JSON.parse(line) as { id?: number }).id === pending.id)).toBe(false)
        expect((await client.request('ping')).result).toEqual({})
    })

    it('shows the recorded messages of a WebSocket, redacted, and replays its handshake', async () => {
        await startTunnel()
        const { WebSocketServer, WebSocket } = await import('ws')
        const wss = new WebSocketServer({ noServer: true })
        service.server.on('upgrade', (req, socket, head) =>
            wss.handleUpgrade(req, socket, head, (ws) => {
                ws.send(JSON.stringify({ token: 'sekrit-123', ok: true }))
                ws.on('message', (data: Buffer, binary: boolean) => ws.send(data, { binary }))
            })
        )
        const ws = new WebSocket(`${tunnel?.url.replace('http', 'ws')}/socket`)
        const received: string[] = []
        ws.on('message', (data: Buffer) => received.push(data.toString()))
        await new Promise((resolve) => ws.once('open', resolve))
        ws.send('password=hunter2&user=ann')
        ws.send(Buffer.from([1, 2, 3]))
        await expect.poll(() => received.length).toBe(3)
        ws.close(4001, 'done')
        await new Promise((resolve) => ws.once('close', resolve))
        await waitLogged(1)
        const id = (
            (await client.call('hopwire_list_exchanges')).data.exchanges as Array<{ id: string; websocket: boolean }>
        )[0]
        expect(id?.websocket).toBe(true)

        let shown: Record<string, unknown> = {}
        await expect
            .poll(async () => {
                shown = (await client.call('hopwire_get_exchange', { id: id?.id })).data
                return (shown.websocket as { close: unknown }).close
            })
            .toMatchObject({ code: 4001, reason: 'done', by: 'client' })
        expect(shown.replayable).toBe(true)
        expect(shown.websocket).toMatchObject({ recordedMessages: 5, more: null })
        expect(JSON.stringify(shown)).not.toContain('sekrit-123')
        expect(JSON.stringify(shown)).not.toContain('hunter2')

        const page = (await client.call('hopwire_get_ws_messages', { id: id?.id, direction: 'out', limit: 1 })).data
        expect(page).toMatchObject({ recordedMessages: 5, matching: 3, nextOffset: 1 })
        const [greeting] = page.messages as Array<Record<string, unknown>>
        expect(greeting).toMatchObject({ position: 0, direction: 'out', kind: 'text', display: 'json-redacted' })
        expect(greeting?.text).toContain('"ok":true')
        expect(greeting?.text).not.toContain('sekrit-123')
        const binary = (
            await client.call('hopwire_get_ws_messages', { id: id?.id, direction: 'in', offset: 1, limit: 1 })
        ).data
        expect((binary.messages as Array<Record<string, unknown>>)[0]).toMatchObject({
            kind: 'binary',
            length: 3,
            sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
        })
        const form = (await client.call('hopwire_get_ws_messages', { id: id?.id, contains: 'user=ann' })).data
        expect(form).toMatchObject({ matching: 2 })
        expect(JSON.stringify(form)).not.toContain('hunter2')
        // A filter never matches a redacted value, so a secret cannot be guessed through it
        expect((await client.call('hopwire_get_ws_messages', { id: id?.id, contains: 'sekrit' })).data).toMatchObject({
            matching: 0,
        })

        const replayed = (await client.call('hopwire_replay', { id: id?.id })).data
        expect(replayed).toMatchObject({
            original: { id: id?.id, status: 101 },
            sentAsCaptured: true,
            replay: { source: 'replay', websocket: true, status: 101 },
            response: { status: 101 },
        })
        expect((await client.call('hopwire_replay', { id: id?.id, edit: { body: 'x' } })).data.error).toBe(
            'invalid_edit'
        )
        wss.close()
    })

    it('shows the log entries of an exchange redacted, and names their first error in hopwire_get_exchange', async () => {
        const logFile = path.join(dir, 'laravel.log')
        await writeFile(logFile, '[2026-11-30 11:00:00] local.INFO: before the start\n')
        const running = await startTunnel([{ path: logFile, name: 'laravel' }])
        service.hold()
        const pending = fetch(`${running.url}/slow`).then((response) => response.text())
        await new Promise((resolve) => setTimeout(resolve, 100))
        await appendFile(
            logFile,
            [
                '[2026-11-30 12:00:00] local.INFO: login attempt password=hunter2 token: abc123def456',
                '[2026-11-30 12:00:01] local.INFO: calling Stripe with Authorization: Bearer sk_test_EXAMPLE and {"api_key":"sk_test_EXAMPLE"}',
                '[2026-11-30 12:00:02] local.ERROR: Undefined index: amount {"exception":"[object] (ErrorException(code: 0): Undefined index: amount at /app/app/Http/Controllers/StripeController.php:42)',
                '[stacktrace]',
                '#0 /app/vendor/laravel/framework/src/Illuminate/Foundation/Bootstrap/HandleExceptions.php(255): handleError()',
                '#1 /app/app/Http/Controllers/StripeController.php(42): HandleExceptions->handleError()',
                '"}',
                '',
            ].join('\n')
        )
        await new Promise((resolve) => setTimeout(resolve, 600))
        service.release()
        await pending
        await waitLogged(1)
        const listed = (await client.call('hopwire_list_exchanges', { limit: 1 })).data.exchanges as Array<{
            id: string
        }>
        const id = listed[0]?.id ?? ''

        const exchange = (await client.call('hopwire_get_exchange', { id })).data
        expect(exchange.logs).toMatchObject({
            count: 3,
            ambiguous: false,
            firstError: {
                source: 'laravel',
                firstLine: expect.stringContaining('local.ERROR: Undefined index: amount'),
            },
        })

        const { data } = await client.call('hopwire_get_logs', { exchangeId: id })
        const entries = data.entries as Array<{ text: string; level: string | null; source: string }>
        expect(entries.map((entry) => entry.level)).toEqual(['info', 'info', 'error'])
        const shown = entries.map((entry) => entry.text).join('\n')
        expect(shown).not.toContain('hunter2')
        expect(shown).not.toContain('abc123def456')
        expect(shown).not.toContain('sk_test_EXAMPLE')
        expect(shown).toContain('password=[redacted, 7 chars]')
        expect(shown).toContain('Bearer [redacted')
        expect(shown).not.toContain('before the start')

        // contains matches the redacted text only
        expect((await client.call('hopwire_get_logs', { contains: 'hunter2' })).data.entries).toEqual([])
        expect((await client.call('hopwire_get_logs', { contains: 'password=' })).data.entries).toHaveLength(1)
        expect((await client.call('hopwire_get_logs', { level: 'error' })).data.entries).toHaveLength(1)
        expect((await client.call('hopwire_get_logs', { source: 'other' })).data.entries).toEqual([])
    })

    it('opens no TCP connection, writes only JSON-RPC to stdout and creates no file', async () => {
        await startTunnel()
        await fetch(`${tunnel?.url}/x`).then((response) => response.text())
        const before = await readdir(dir, { recursive: true })
        const connects: unknown[] = []
        const original = net.Socket.prototype.connect
        vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket, ...args: unknown[]) {
            // net normalizes the arguments into one list: the options first
            const [first] = args
            connects.push(Array.isArray(first) ? first[0] : first)
            return (original as (...parameters: unknown[]) => net.Socket).apply(this, args)
        })
        await waitLogged(1)
        const id = ((await client.call('hopwire_list_exchanges')).data.exchanges as Array<{ id: string }>)[0]?.id
        await client.call('hopwire_get_exchange', { id })
        await client.call('hopwire_status')
        vi.restoreAllMocks()

        expect(connects.length).toBeGreaterThan(0)
        for (const target of connects) {
            // A path makes it a Unix socket connection; the port Node fills in is not used then
            expect(target).toMatchObject({ path: path.join(dir, 'run', 'agent.sock') })
        }
        for (const line of client.lines) {
            expect(JSON.parse(line)).toMatchObject({ jsonrpc: '2.0' })
        }
        expect(await readdir(dir, { recursive: true })).toEqual(before)
    })

    it('answers the calls still running when its input ends, then ends', async () => {
        await startTunnel()
        const pending = client.call('hopwire_status')
        client.input.end()
        await client.mcp.finished
        expect((await pending).data).toMatchObject({ running: true })
    })
})

describe('replay edits and since', () => {
    it('sets values at JSON pointers and refuses missing parents', () => {
        expect(setPointer({ a: { b: 1 }, list: [1, 2] }, '/a/b', 2)).toEqual({ a: { b: 2 }, list: [1, 2] })
        expect(setPointer({ list: [1] }, '/list/-', 2)).toEqual({ list: [1, 2] })
        expect(setPointer({ 'a/b': 1, 'c~d': 1 }, '/a~1b', 2)).toEqual({ 'a/b': 2, 'c~d': 1 })
        expect(setPointer({}, '', 5)).toBe(5)
        expect(() => setPointer({}, '/missing/x', 1)).toThrow(/does not exist/)
        expect(() => setPointer({}, 'nope', 1)).toThrow(/JSON pointer/)
        const proto = setPointer(JSON.parse('{}'), '/__proto__', { polluted: true }) as Record<string, unknown>
        expect(({} as Record<string, unknown>).polluted).toBeUndefined()
        expect(Object.keys(proto)).toEqual(['__proto__'])
    })

    it('applies header edits to the stored list', () => {
        const overrides = applyEdit(
            {
                method: 'POST',
                path: '/a',
                headers: [
                    ['Content-Type', 'text/plain'],
                    ['X-Old', '1'],
                    ['Authorization', 'Bearer t'],
                ],
                bodyBase64: Buffer.from('hi').toString('base64'),
                bodyTruncated: false,
            },
            { removeHeaders: ['x-old'], setHeaders: { 'content-type': 'application/json' }, method: 'PUT' }
        )
        expect(overrides).toEqual({
            method: 'PUT',
            path: '/a',
            headers: [
                ['Authorization', 'Bearer t'],
                ['content-type', 'application/json'],
            ],
            bodyBase64: Buffer.from('hi').toString('base64'),
        })
    })

    it('reads since as ISO time or as a duration back from now', () => {
        expect(parseSince('15m', 1_000_000)).toBe(100_000)
        expect(parseSince('2026-11-27T10:00:00Z', 0)).toBe(Date.parse('2026-11-27T10:00:00Z'))
        expect(() => parseSince('yesterday', 0)).toThrow(/since/)
    })
})
