import { createHmac } from 'node:crypto'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CapturedExchange, ExchangeRecord } from '@hopwire/protocol'
import { chaos, freshCopy } from '../src/commands/chaos.js'
import { startFix } from '../src/commands/fix.js'
import { snapshot } from '../src/commands/snapshot.js'
import { verify } from '../src/commands/verify.js'
import { ChecksFailed, HopwireError } from '../src/errors.js'
import type { AgentClient, ApiAnswer } from '../src/mcp/client.js'
import { carriesTime, checkSignature, signHeaders, type WebhookSecret } from '../src/signature.js'
import { compareAnswer, parseTarget, readSnapshot, writeSnapshot, type Answer } from '../src/traffic.js'

const SECRET: WebhookSecret = { provider: 'stripe', secret: 'whsec_test_EXAMPLE', variable: 'STRIPE_WEBHOOK_SECRET' }

let ids = 0
function webhook(event: Record<string, unknown>, status = 200, at = 1_764_000_000_000): CapturedExchange {
    ids += 1
    const body = JSON.stringify(event)
    return {
        id: `ex-${ids}`,
        timestamp: at + ids,
        serviceName: 'api',
        source: 'public_edge',
        request: {
            method: 'POST',
            path: '/webhooks/stripe',
            headers: [
                ['Host', 'abc.hwr.sh'],
                ['Content-Type', 'application/json'],
                ['Content-Length', String(body.length)],
                ['Stripe-Signature', `t=1,v1=${'0'.repeat(64)}`],
            ],
            bodyBase64: Buffer.from(body).toString('base64'),
            bodyTruncated: false,
        },
        response: {
            status,
            headers: [['content-type', 'application/json']],
            bodyBase64: Buffer.from(JSON.stringify({ received: true, id: event.id })).toString('base64'),
            bodyTruncated: false,
            durationMs: 3,
        },
    }
}

/** A Stripe handler as people write them: checks the signature, and has the two classic bugs unless told not to. */
function stripeHandler(fixed: { duplicates: boolean; order: boolean }) {
    const seen = new Set<string>()
    const invoices = new Set<string>()
    const received: Array<{ path: string; headers: http.IncomingHttpHeaders; body: string }> = []
    const server = http.createServer((req, res) => {
        let body = ''
        req.on('data', (chunk: Buffer) => (body += chunk.toString()))
        req.on('end', () => {
            received.push({ path: req.url ?? '', headers: req.headers, body })
            const answer = (status: number, value: unknown): void => {
                res.writeHead(status, { 'content-type': 'application/json' })
                res.end(JSON.stringify(value))
            }
            const exchange = webhook({})
            exchange.request.headers = Object.entries(req.headers).map(([k, v]) => [k, String(v)])
            exchange.request.bodyBase64 = Buffer.from(body).toString('base64')
            const check = checkSignature(exchange, [SECRET])
            if (check?.result !== 'valid' || (check.ageMs ?? 0) > 300_000) {
                answer(400, { error: 'signature' })
                return
            }
            const event = JSON.parse(body) as { id: string; type: string; data: { object: { id: string } } }
            if (seen.has(event.id) && !fixed.duplicates) {
                answer(500, { error: 'duplicate key' })
                return
            }
            seen.add(event.id)
            if (event.type === 'invoice.created') {
                invoices.add(event.data.object.id)
            }
            if (event.type === 'invoice.paid' && !invoices.has(event.data.object.id) && !fixed.order) {
                answer(500, { error: 'invoice not found' })
                return
            }
            answer(200, { received: true, id: event.id })
        })
    })
    return { server, received }
}

async function listen(server: http.Server): Promise<URL> {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    return new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
}

const EVENTS = [
    webhook({ id: 'evt_1A', type: 'invoice.created', data: { object: { id: 'in_1A' } } }),
    webhook({ id: 'evt_2A', type: 'invoice.paid', data: { object: { id: 'in_1A' } } }),
]

describe('the traffic tools', () => {
    let dir: string
    let servers: http.Server[]
    let lines: string[]
    const print = (line: string): void => {
        lines.push(line)
    }

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-traffic-test-'))
        servers = []
        lines = []
    })

    afterEach(async () => {
        for (const server of servers) {
            await new Promise((resolve) => server.close(resolve))
        }
        await rm(dir, { recursive: true, force: true })
    })

    async function file(exchanges: CapturedExchange[]): Promise<string> {
        const where = path.join(dir, `snap-${Math.random()}.json`)
        await writeSnapshot(where, exchanges)
        return where
    }

    async function handler(fixed = { duplicates: false, order: false }) {
        const made = stripeHandler(fixed)
        servers.push(made.server)
        return { target: await listen(made.server), received: made.received }
    }

    describe('the snapshot file', () => {
        it('is written owner-only, never over another file, and read back', async () => {
            const where = await file(EVENTS)
            expect((await stat(where)).mode & 0o777).toBe(0o600)
            expect((await readSnapshot(where)).exchanges).toEqual(EVENTS)
            await expect(writeSnapshot(where, EVENTS)).rejects.toThrow(/exists already/)
        })

        it('refuses a file that is not one', async () => {
            const bad = path.join(dir, 'bad.json')
            await writeFile(bad, '{"hopwire":"snapshot","version":1,"exchanges":[{"id":1}]}')
            await expect(readSnapshot(bad)).rejects.toThrow('exchange 1 is not a request hopwire recorded')
            await writeFile(bad, '[]')
            await expect(readSnapshot(bad)).rejects.toThrow('is not a snapshot of hopwire (version 1)')
            await expect(readSnapshot(path.join(dir, 'missing.json'))).rejects.toThrow(/does not exist/)
        })

        it('is taken from the running tunnel: oldest first, without replays and WebSockets', async () => {
            const records = new Map<string, CapturedExchange>(EVENTS.map((entry) => [entry.id, entry]))
            const routes: string[] = []
            const now = 1_764_000_000_000 + 10 * 60_000
            const summary = (exchange: CapturedExchange, extra: object = {}) => ({
                id: exchange.id,
                timestamp: exchange.timestamp,
                source: exchange.source,
                websocket: false,
                ...extra,
            })
            const client = fakeClient(async (method, route) => {
                routes.push(`${method} ${route}`)
                if (route.startsWith('/api/summaries')) {
                    return {
                        status: 200,
                        body: {
                            items: [
                                summary(EVENTS[1]!),
                                summary(EVENTS[1]!, { id: 'replayed', source: 'replay' }),
                                summary(EVENTS[0]!),
                                summary(EVENTS[0]!, { id: 'ws', websocket: true }),
                            ],
                            nextBefore: null,
                        },
                    }
                }
                const id = decodeURIComponent(route.split('/').at(-1) ?? '')
                const record: ExchangeRecord = { index: 0, origin: 'own', exchange: records.get(id)! }
                return { status: 200, body: record }
            })
            const where = path.join(dir, 'taken.json')
            await snapshot({
                dataDir: dir,
                file: where,
                shown: 'taken.json',
                sinceMs: 30 * 60_000,
                last: 200,
                print,
                client,
                now: () => now,
            })

            expect((await readSnapshot(where)).exchanges.map((entry) => entry.id)).toEqual([
                EVENTS[0]!.id,
                EVENTS[1]!.id,
            ])
            expect(routes[0]).toBe(`GET /api/summaries?limit=50&since=${now - 30 * 60_000}`)
            expect(lines[0]).toBe('Snapshot     2 requests written to taken.json')
            expect(lines[1]).toMatch(/^Notice {7}The file holds headers and bodies as captured, credentials/)
        })
    })

    describe('verify', () => {
        it('passes when the service answers as recorded, signing the webhooks again', async () => {
            const { target, received } = await handler({ duplicates: true, order: true })
            await verify({ file: await file(EVENTS), target, secrets: [SECRET], strict: false, ignore: [], print })
            expect(lines.filter((line) => line.startsWith('pass'))).toHaveLength(2)
            expect(lines.at(-1)).toBe('Verified     all 2 requests answer as recorded')
            // Host as recorded, Content-Length of the body sent, a fresh signature
            expect(received[0]?.headers.host).toBe('abc.hwr.sh')
            expect(received[0]?.headers['stripe-signature']).not.toContain('0000000000')
        })

        it('fails with exit code 1 and says why, and points to the secret when signatures were refused', async () => {
            const { target } = await handler({ duplicates: true, order: true })
            const failure = verify({ file: await file(EVENTS), target, secrets: [], strict: false, ignore: [], print })
            await expect(failure).rejects.toBeInstanceOf(ChecksFailed)
            await expect(failure).rejects.toThrow('2 of 2 requests do not answer as recorded.')
            expect(lines[1]).toContain('status 400, recorded 200')
            expect(lines.at(-1)).toContain('Sign them again with --webhook-secret stripe=<VARIABLE>.')
        })

        it('stops at once when nothing answers', async () => {
            await expect(
                verify({
                    file: await file(EVENTS),
                    target: new URL('http://127.0.0.1:1'),
                    secrets: [],
                    strict: false,
                    ignore: [],
                    print,
                })
            ).rejects.toThrow('Nothing answers on http://127.0.0.1:1; is the service running?')
        })
    })

    describe('chaos', () => {
        it('finds the duplicate and the order bug, each in its own round, and passes once they are fixed', async () => {
            const buggy = await handler()
            const where = await file(EVENTS)
            await expect(
                chaos({
                    file: where,
                    target: buggy.target,
                    secrets: [SECRET],
                    print,
                    nowSeconds: () => Math.floor(Date.now() / 1000),
                })
            ).rejects.toThrow('2 of the chaos rounds failed: duplicate delivery, out of order.')
            expect(lines.filter((line) => /^(pass|FAIL|skip)/.test(line)).map((line) => line.split(':')[0])).toEqual([
                'FAIL  duplicate delivery',
                'FAIL  out of order',
                'pass  wrong signature',
                'pass  stale signature',
            ])

            lines = []
            const orderOnly = await handler({ duplicates: true, order: false })
            await expect(chaos({ file: where, target: orderOnly.target, secrets: [SECRET], print })).rejects.toThrow(
                '1 of the chaos rounds failed: out of order.'
            )

            lines = []
            const fixed = await handler({ duplicates: true, order: true })
            await chaos({ file: where, target: fixed.target, secrets: [SECRET], print })
            expect(lines.filter((line) => line.startsWith('pass'))).toHaveLength(4)
        })

        it('fails the signature rounds for a handler that takes any signature', async () => {
            const lax = http.createServer((_req, res) => res.end('ok'))
            servers.push(lax)
            const target = await listen(lax)
            await expect(chaos({ file: await file(EVENTS), target, secrets: [SECRET], print })).rejects.toThrow(
                '2 of the chaos rounds failed: wrong signature, stale signature.'
            )
        })

        it('skips signed webhooks without their secret, and leaves out what failed when it was recorded', async () => {
            const { target } = await handler()
            await expect(
                chaos({ file: await file([...EVENTS, webhook({ id: 'evt_9' }, 500)]), target, secrets: [], print })
            ).rejects.toThrow('No webhook is left to send without a signing secret')
            expect(lines[0]).toBe(
                'skip  2 signed webhooks of stripe: name the signing secret with --webhook-secret stripe=<VARIABLE> to send them'
            )
        })

        it('sends copies with new ids that still name each other', () => {
            const [created, paid] = EVENTS.map((entry) => freshCopy(entry, 'hw1x'))
            const body = (entry: CapturedExchange | undefined) =>
                JSON.parse(Buffer.from(entry?.request.bodyBase64 ?? '', 'base64').toString()) as {
                    id: string
                    type: string
                    data: { object: { id: string } }
                }
            expect(body(created)).toEqual({
                id: 'evt_1Ahw1x',
                type: 'invoice.created',
                data: { object: { id: 'in_1Ahw1x' } },
            })
            expect(body(paid).data.object.id).toBe(body(created).data.object.id)
            // Words with an underscore are no ids
            expect(body(freshCopy(webhook({ type: 'payment_intent', id: 'evt_9' }), 't')).type).toBe('payment_intent')
        })

        it('keeps the rest of the body byte for byte, numbers above 2^53 included', () => {
            const recorded =
                '{\n  "id": 820982911946154508,\n  "admin_graphql_api_id": "gid://shopify/Order/820982911946154508",\n  "evt_1A": "in_1A",\n  "line": { "price": 19.90, "ref": "in_1A" }\n}'
            const exchange = webhook({})
            const copy = freshCopy(
                { ...exchange, request: { ...exchange.request, bodyBase64: Buffer.from(recorded).toString('base64') } },
                'hw1x'
            )
            expect(Buffer.from(copy.request.bodyBase64, 'base64').toString()).toBe(
                '{\n  "id": 820982911946154508,\n  "admin_graphql_api_id": "gid://shopify/Order/820982911946154508",\n  "evt_1A": "in_1Ahw1x",\n  "line": { "price": 19.90, "ref": "in_1Ahw1x" }\n}'
            )
        })
    })

    describe('fix', () => {
        it('replays the newest failure after every change until it passes, signing it again', async () => {
            const failed = webhook({ id: 'evt_5', type: 'invoice.paid', data: { object: { id: 'in_5' } } }, 500)
            const statuses = [500, 500, 200]
            const replays: unknown[] = []
            const client = fakeClient(async (method, route, body) => {
                if (route.startsWith('/api/summaries')) {
                    const status = new URLSearchParams(route.split('?')[1]).get('status')
                    return {
                        status: 200,
                        body: {
                            items:
                                status === '5xx'
                                    ? [
                                          {
                                              id: failed.id,
                                              timestamp: failed.timestamp,
                                              source: 'public_edge',
                                              websocket: false,
                                          },
                                      ]
                                    : [],
                        },
                    }
                }
                if (method === 'GET') {
                    return { status: 200, body: { index: 7, origin: 'own', exchange: failed } }
                }
                replays.push({ route, body })
                const status = statuses.shift() ?? 200
                return { status: 200, body: { ...failed, response: { ...failed.response, status, durationMs: 4 } } }
            })
            let change: (file: string) => void = () => {}
            const fix = await startFix({
                dataDir: dir,
                id: null,
                watch: ['/project'],
                secrets: [SECRET],
                print,
                client,
                settleMs: 1,
                watchFolder: (_folder, onChange) => {
                    change = onChange
                    return { close: () => {} }
                },
            })
            await expect.poll(() => lines.some((line) => line.startsWith('Attempt      1: 500'))).toBe(true)
            change('node_modules/x/index.js')
            change('storage/logs/laravel.log')
            await new Promise((resolve) => setTimeout(resolve, 20))
            expect(replays).toHaveLength(1)
            change('src/handler.ts')
            await expect.poll(() => replays.length).toBe(2)
            change('src/handler.ts')
            await fix.finished
            expect(lines.at(-1)).toBe('Fixed        after 3 attempts: 500 → 200 (4ms)')
            expect((replays[0] as { route: string }).route).toBe(`/api/replay/${failed.id}?origin=own&index=7`)
            const headers = (replays[0] as { body: { headers: Array<[string, string]> } }).body.headers
            expect(headers.find(([name]) => name.toLowerCase() === 'stripe-signature')?.[1]).not.toContain('0000000000')
            expect(lines.join('\n')).toContain('hopwire_get_exchange')
            await fix.close()
        })

        it('says when nothing failed yet', async () => {
            const client = fakeClient(async () => ({ status: 200, body: { items: [] } }))
            await expect(startFix({ dataDir: dir, id: null, watch: [], print, client })).rejects.toThrow(
                'No request failed in this tunnel yet'
            )
        })
    })
})

describe('comparing answers', () => {
    const recorded = webhook({ id: 'evt_1' }).response
    const answer = (status: number, body: unknown): Answer => ({
        status,
        headers: [],
        body: Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)),
        durationMs: 1,
    })

    it('takes the same status and shape as a match, whatever the ids', () => {
        expect(
            compareAnswer(recorded, answer(200, { received: true, id: 'evt_2' }), { strict: false, ignore: [] })
        ).toEqual([])
        expect(
            compareAnswer(recorded, answer(200, { received: true, id: 'evt_2' }), { strict: true, ignore: [] })
        ).toEqual(['id is "evt_2", was "evt_1"'])
        expect(
            compareAnswer(recorded, answer(200, { received: true, id: 'evt_2' }), { strict: true, ignore: ['id'] })
        ).toEqual([])
    })

    it('names a changed status, a missing, a new and a retyped field', () => {
        expect(
            compareAnswer(recorded, answer(500, { received: 'yes', error: 'x' }), { strict: false, ignore: [] })
        ).toEqual(['status 500, recorded 200', 'received is string, was boolean', 'id is missing', 'error is new'])
        expect(compareAnswer(recorded, answer(200, 'plain'), { strict: false, ignore: [] })).toEqual([
            'body is no longer JSON',
        ])
    })
})

describe('targets and signing', () => {
    it('takes an http origin or a port', () => {
        expect(parseTarget('3000')?.origin).toBe('http://127.0.0.1:3000')
        expect(parseTarget('http://app:3000')?.origin).toBe('http://app:3000')
        expect(parseTarget('http://localhost:3000/x')).toBeNull()
        expect(parseTarget('https://example.com')).toBeNull()
        expect(parseTarget('nonsense')).toBeNull()
    })

    it('signs so that the provider check takes it, and with a wrong key so that it does not', () => {
        const exchange = webhook({ id: 'evt_1' })
        const body = Buffer.from(exchange.request.bodyBase64, 'base64')
        const now = 1_764_000_000
        for (const provider of [
            'stripe',
            'github',
            'gitlab',
            'shopify',
            'slack',
            'svix',
            'paddle',
            'linear',
        ] as const) {
            const secret: WebhookSecret = {
                provider,
                secret: provider === 'svix' ? 'whsec_c2VjcmV0' : 'whsec_x',
                variable: 'X',
            }
            const signed = {
                ...exchange,
                request: { ...exchange.request, headers: signHeaders([], body, secret, now) },
            }
            expect(checkSignature(signed, [secret], now * 1000)?.result).toBe('valid')
            const wrong = {
                ...exchange,
                request: { ...exchange.request, headers: signHeaders([], body, secret, now, true) },
            }
            expect(checkSignature(wrong, [secret], now * 1000)?.result).toBe('invalid')
        }
        // A GitLab webhook signed with a signing token is signed again, with a time of its own, so it can be stale
        const gitlab: WebhookSecret = { provider: 'gitlab', secret: 'whsec_c2lnbmluZy1rZXk=', variable: 'GITLAB' }
        const recorded: Array<[string, string]> = [
            ['X-Gitlab-Event', 'Push Hook'],
            ['webhook-id', 'f5e5f430'],
            ['webhook-timestamp', '1'],
            ['webhook-signature', 'v1,recorded'],
            ['X-Gitlab-Token', 'plain-secret-token'],
        ]
        const fresh = signHeaders(recorded, body, gitlab, now)
        expect(fresh.find(([name]) => name.toLowerCase() === 'webhook-timestamp')?.[1]).toBe(String(now))
        expect(fresh.find(([name]) => name === 'X-Gitlab-Token')?.[1]).toBe('plain-secret-token')
        expect(carriesTime(recorded, gitlab)).toBe(true)
        expect(carriesTime([['X-Gitlab-Token', 'plain-secret-token']], gitlab)).toBe(false)
        const resignedGitlab = { ...exchange, request: { ...exchange.request, headers: fresh } }
        expect(checkSignature(resignedGitlab, [gitlab], now * 1000)).toMatchObject({ result: 'valid', ageMs: 0 })
        const stale = signHeaders(recorded, body, gitlab, now - 600)
        expect(
            checkSignature({ ...exchange, request: { ...exchange.request, headers: stale } }, [gitlab], now * 1000)
        ).toMatchObject({ result: 'valid', ageMs: 600_000 })

        // The recorded Stripe signature is replaced, not added to
        const resigned = signHeaders(exchange.request.headers, body, SECRET, now)
        expect(resigned.filter(([name]) => name.toLowerCase() === 'stripe-signature')).toHaveLength(1)
        expect(createHmac('sha256', SECRET.secret).update(`${now}.`).update(body).digest('hex')).toBe(
            resigned.find(([name]) => name === 'stripe-signature')?.[1].split('v1=')[1]
        )
    })
})

function fakeClient(
    handle: (method: 'GET' | 'POST', route: string, body?: unknown) => Promise<ApiAnswer>
): AgentClient {
    return {
        socketPath: '/nowhere',
        request: (method, route, body) => handle(method, route, body),
        stream: () => Promise.reject(new HopwireError('no stream in this test')),
    }
}
