import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CapturedExchange, ExchangeRecord, InspectorStatus } from '@hopwire/protocol'
import type { SummaryPage } from '../src/inspector-api.js'
import { startAgentSocket, type AgentSocket } from '../src/agent-socket.js'
import { createInspectorApi, type InspectorApi } from '../src/inspector-api.js'
import { ExchangeLog } from '../src/log.js'
import { socketRequest } from './helpers.js'

function exchange(
    init: Partial<Omit<CapturedExchange, 'request' | 'response'>> & {
        method?: string
        path?: string
        status?: number
        headers?: Array<[string, string]>
        body?: string
    } = {}
): CapturedExchange {
    return {
        id: init.id ?? randomUUID(),
        timestamp: init.timestamp ?? Date.now(),
        serviceName: init.serviceName ?? 'api',
        source: init.source ?? 'local',
        ...(init.replayOf === undefined ? {} : { replayOf: init.replayOf }),
        request: {
            method: init.method ?? 'GET',
            path: init.path ?? '/',
            headers: init.headers ?? [],
            bodyBase64: Buffer.from(init.body ?? '').toString('base64'),
            bodyTruncated: false,
        },
        response: {
            status: init.status ?? 200,
            headers: [['content-type', 'application/json']],
            bodyBase64: Buffer.from('{"ok":true}').toString('base64'),
            bodyTruncated: false,
            durationMs: 3,
        },
    }
}

const STATUS: InspectorStatus = {
    mode: 'private',
    services: [],
    replayTarget: null,
    logKey: 'a'.repeat(64),
    peerKey: null,
    publicUrls: [],
    watching: false,
}

describe('inspector API: by id and summaries, over the agent socket', () => {
    let dir: string
    let log: ExchangeLog
    let api: InspectorApi
    let socket: AgentSocket

    async function get<T>(route: string): Promise<{ status: number; body: T }> {
        const response = await socketRequest(socket.path, route)
        return { status: response.status, body: JSON.parse(response.body) as T }
    }

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-api-'))
        log = await ExchangeLog.open(path.join(dir, 'store'))
        api = createInspectorApi({ sources: [{ origin: 'own', log }], status: () => STATUS, replayThrough: () => null })
        socket = await startAgentSocket(api, dir)
    })

    afterEach(async () => {
        await socket.close()
        api.close()
        await log.close()
        await rm(dir, { recursive: true, force: true })
    })

    it('answers one exchange by its id and 404 for an unknown one', async () => {
        const first = exchange({ path: '/a' })
        await log.append(first)
        await log.append(exchange({ path: '/b' }))

        const found = await get<ExchangeRecord>(`/api/exchanges/${first.id}`)
        expect(found.status).toBe(200)
        expect(found.body).toEqual({ index: 0, origin: 'own', exchange: first })

        const missing = await get<{ error: string }>(`/api/exchanges/${randomUUID()}`)
        expect(missing).toEqual({ status: 404, body: expect.objectContaining({ error: 'unknown_exchange' }) })
    })

    it('lists summaries newest first without headers or bodies, with the path redacted', async () => {
        const hook = exchange({
            method: 'POST',
            path: '/hooks/stripe?token=xyz',
            status: 500,
            headers: [
                ['stripe-signature', 't=1,v1=xyz'],
                ['content-type', 'application/json'],
            ],
            body: '{"password":"x"}',
        })
        await log.append(exchange({ path: '/older' }))
        await log.append(hook)

        const { body } = await get<SummaryPage>('/api/summaries')
        expect(body.scanned).toBe(2)
        expect(body.nextBefore).toBeNull()
        expect(body.items.map((item) => item.index)).toEqual([1, 0])
        expect(body.items[0]).toEqual({
            id: hook.id,
            index: 1,
            timestamp: hook.timestamp,
            serviceName: 'api',
            source: 'local',
            replayOf: null,
            method: 'POST',
            path: '/hooks/stripe?token=[redacted, 3 chars]',
            status: 500,
            durationMs: 3,
            websocket: false,
            request: { contentType: 'application/json', bytes: 16, truncated: false },
            response: { contentType: 'application/json', bytes: 11, truncated: false },
        })
        // letters no hex id can hold: a random UUID in the answer must never look like the secret
        expect(JSON.stringify(body)).not.toContain('xyz')
        expect(JSON.stringify(body)).not.toContain('password')
    })

    it('filters by method, status, status class, service, source, path, header and since', async () => {
        const start = Date.now()
        await log.append(
            exchange({ method: 'POST', path: '/hooks/stripe', status: 500, headers: [['Stripe-Signature', 's']] })
        )
        await log.append(exchange({ method: 'GET', path: '/health', status: 200, serviceName: 'web' }))
        await log.append(
            exchange({ method: 'POST', path: '/hooks/github', status: 404, headers: [['X-GitHub-Event', 'push']] })
        )
        await log.append(
            exchange({
                method: 'POST',
                path: '/hooks/stripe',
                status: 200,
                source: 'replay',
                timestamp: start + 60_000,
            })
        )

        const paths = async (query: string): Promise<string[]> =>
            (await get<SummaryPage>(`/api/summaries?${query}`)).body.items.map((item) => `${item.path} ${item.status}`)

        expect(await paths('method=post')).toEqual(['/hooks/stripe 200', '/hooks/github 404', '/hooks/stripe 500'])
        expect(await paths('status=500')).toEqual(['/hooks/stripe 500'])
        expect(await paths('status=4xx')).toEqual(['/hooks/github 404'])
        expect(await paths('service=web')).toEqual(['/health 200'])
        expect(await paths('source=replay')).toEqual(['/hooks/stripe 200'])
        expect(await paths('pathContains=github')).toEqual(['/hooks/github 404'])
        expect(await paths('header=stripe-signature')).toEqual(['/hooks/stripe 500'])
        expect(await paths('header=x-github-event&headerValue=PUS')).toEqual(['/hooks/github 404'])
        expect(await paths('header=x-github-event&headerValue=pull')).toEqual([])
        expect(await paths(`since=${start + 30_000}`)).toEqual(['/hooks/stripe 200'])
        expect(await paths('status=500&header=stripe-signature&limit=1')).toEqual(['/hooks/stripe 500'])
    })

    it('refuses a value filter on a redacted header and malformed parameters', async () => {
        for (const query of [
            'header=authorization&headerValue=sk_',
            'header=stripe-signature&headerValue=t',
            'headerValue=x',
            'status=5x',
            'status=600x',
            'limit=51',
            'scan=5001',
            'source=edge',
            'method=',
            'origin=other',
        ]) {
            const response = await get<{ error: string }>(`/api/summaries?${query}`)
            expect(response.status, query).toBe(400)
            expect(response.body.error, query).toBe('invalid_request')
        }
    })

    it('pages with limit and nextBefore, and stops at the scan cap', async () => {
        for (let n = 0; n < 40; n++) {
            await log.append(exchange({ path: `/n/${n}`, status: n % 10 === 0 ? 500 : 200 }))
        }
        const first = (await get<SummaryPage>('/api/summaries?status=500&limit=2')).body
        expect(first.items.map((item) => item.path)).toEqual(['/n/30', '/n/20'])
        expect(first.nextBefore).toBe(20)

        const second = (await get<SummaryPage>(`/api/summaries?status=500&limit=2&before=${first.nextBefore}`)).body
        expect(second.items.map((item) => item.path)).toEqual(['/n/10', '/n/0'])

        const capped = (await get<SummaryPage>('/api/summaries?status=500&scan=5')).body
        expect(capped.items).toEqual([])
        expect(capped.scanned).toBe(5)
        expect(capped.nextBefore).toBe(35)
    })

    it('answers status, the exchange list and the stream on the socket, and nothing outside /api', async () => {
        await log.append(exchange())
        expect((await get<InspectorStatus>('/api/status')).body).toEqual(STATUS)
        expect((await get<ExchangeRecord[]>('/api/exchanges')).body).toHaveLength(1)
        expect((await socketRequest(socket.path, '/')).status).toBe(404)
        expect((await socketRequest(socket.path, '/api/nope')).status).toBe(404)
        expect((await socketRequest(socket.path, '/api/summaries', { method: 'POST' })).status).toBe(405)
    })
})
