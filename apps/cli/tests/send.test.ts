import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { CapturedExchange } from '@hopwire/protocol'
import { run } from '../src/cli.js'
import { parseSendTarget } from '../src/commands/send.js'
import { ChecksFailed, HopwireError, UsageError } from '../src/errors.js'
import { recogniseWebhook } from '../src/webhook.js'
import { checkSignature, type SignedProvider } from '../src/signature.js'

interface Received {
    method: string
    url: string
    headers: Array<[string, string]>
    body: Buffer
}

let server: http.Server
let port = 0
let received: Received[] = []
let status = 200
let dir = ''

beforeEach(async () => {
    received = []
    status = 200
    dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-send-'))
    server = http.createServer((req, res) => {
        const chunks: Buffer[] = []
        req.on('data', (chunk: Buffer) => chunks.push(chunk))
        req.on('end', () => {
            const headers: Array<[string, string]> = []
            for (let index = 0; index + 1 < req.rawHeaders.length; index += 2) {
                headers.push([req.rawHeaders[index] ?? '', req.rawHeaders[index + 1] ?? ''])
            }
            received.push({ method: req.method ?? '', url: req.url ?? '', headers, body: Buffer.concat(chunks) })
            res.writeHead(status, { 'content-type': 'application/json' })
            res.end(
                status < 300
                    ? '{"received":true}'
                    : '{\n  "error": "No signatures found matching the expected signature"\n}'
            )
        })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
})

afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
})

const SECRETS: Record<string, string> = {
    STRIPE_SECRET: 'whsec_test_EXAMPLE',
    GITHUB_SECRET: 'github_test_EXAMPLE',
    SHOPIFY_SECRET: 'shopify_test_EXAMPLE',
    SLACK_SECRET: 'slack_test_EXAMPLE',
}

async function send(...argv: string[]): Promise<string[]> {
    const lines: string[] = []
    await run(['send', ...argv], {
        print: (line) => lines.push(line),
        env: { HOPWIRE_HOME: path.join(dir, 'home'), ...SECRETS },
        cwd: dir,
    })
    return lines
}

/** The request the handler got, as an exchange, so the CLI's own signature check can read it. */
function asExchange(request: Received): CapturedExchange {
    return {
        id: 'received',
        timestamp: Date.now(),
        serviceName: 'test',
        source: 'local',
        request: {
            method: request.method,
            path: request.url,
            headers: request.headers,
            bodyBase64: request.body.toString('base64'),
            bodyTruncated: false,
        },
        response: { status: 0, headers: [], bodyBase64: '', bodyTruncated: false, durationMs: 0 },
    }
}

function signature(request: Received, provider: SignedProvider, variable: string) {
    return checkSignature(asExchange(request), [{ provider, secret: SECRETS[variable] ?? '', variable }])
}

function header(request: Received | undefined, name: string): string | undefined {
    return request?.headers.find(([key]) => key.toLowerCase() === name)?.[1]
}

describe('hopwire send', () => {
    it('sends a Stripe sample signed with the secret, with new ids every time', async () => {
        const target = `${port}/webhooks/stripe`
        const lines = await send(
            'stripe',
            'invoice.paid',
            '--target',
            target,
            '--webhook-secret',
            'stripe=STRIPE_SECRET'
        )
        await send('stripe', 'invoice.paid', '--target', target, '--webhook-secret', 'stripe=STRIPE_SECRET')

        const [first, second] = received
        expect(first?.method).toBe('POST')
        expect(first?.url).toBe('/webhooks/stripe')
        const event = JSON.parse(first?.body.toString() ?? '{}') as {
            id: string
            type: string
            data: { object: { object: string } }
        }
        expect(event.type).toBe('invoice.paid')
        expect(event.data.object.object).toBe('invoice')
        expect(event.id).toMatch(/^evt_[A-Za-z0-9]{24}$/)
        expect(JSON.parse(second?.body.toString() ?? '{}').id).not.toBe(event.id)
        expect(first && signature(first, 'stripe', 'STRIPE_SECRET')?.result).toBe('valid')
        expect(first && recogniseWebhook(asExchange(first))).toEqual({ provider: 'stripe', event: 'invoice.paid' })
        expect(lines[0]).toBe(
            `Sent         stripe invoice.paid to http://127.0.0.1:${port}/webhooks/stripe, signed with the secret in STRIPE_SECRET`
        )
        expect(lines[1]).toMatch(/^Answer {7}200 in \d+ ms$/)
        expect(lines).toHaveLength(2)
    })

    it.each([
        ['stripe', 'payment_intent.succeeded', 'payment_intent'],
        ['stripe', 'checkout.session.completed', 'checkout.session'],
    ])('has the Stripe sample %s %s', async (provider, event, object) => {
        await send(provider, event, '--target', String(port))
        const body = JSON.parse(received[0]?.body.toString() ?? '{}') as {
            type: string
            data: { object: { object: string } }
        }
        expect([body.type, body.data.object.object]).toEqual([event, object])
        expect(received[0]?.url).toBe('/')
    })

    it('sends GitHub events with the event header, signed as GitHub signs', async () => {
        await send(
            'github',
            'push',
            '--target',
            `http://127.0.0.1:${port}/hooks/github`,
            '--webhook-secret',
            'github=GITHUB_SECRET'
        )
        await send('github', 'ping', '--target', `${port}/hooks/github`)

        const [push, ping] = received
        expect(header(push, 'x-github-event')).toBe('push')
        expect(header(push, 'x-github-delivery')).toMatch(/^[0-9a-f-]{36}$/)
        expect(push && signature(push, 'github', 'GITHUB_SECRET')?.result).toBe('valid')
        const body = JSON.parse(push?.body.toString() ?? '{}') as {
            ref: string
            head_commit: { id: string }
            after: string
        }
        expect(body.ref).toBe('refs/heads/main')
        expect(body.head_commit.id).toBe(body.after)
        expect(header(ping, 'x-github-event')).toBe('ping')
        expect(header(ping, 'x-hub-signature-256')).toBeUndefined()
    })

    it('sends a Shopify order, signed as Shopify signs', async () => {
        await send(
            'shopify',
            'orders/create',
            '--target',
            `${port}/webhooks/shopify`,
            '--webhook-secret',
            'shopify=SHOPIFY_SECRET'
        )

        const order = received[0]
        expect(header(order, 'x-shopify-topic')).toBe('orders/create')
        expect(order && signature(order, 'shopify', 'SHOPIFY_SECRET')?.result).toBe('valid')
        const body = JSON.parse(order?.body.toString() ?? '{}') as { id: number; test: boolean; email: string }
        expect(Number.isSafeInteger(body.id)).toBe(true)
        expect(body.test).toBe(true)
        expect(body.email).toBe('customer@example.com')
    })

    it('says so when it sends without a secret', async () => {
        const lines = await send('stripe', 'invoice.paid', '--target', String(port))

        expect(header(received[0], 'stripe-signature')).toBeUndefined()
        expect(lines[0]).toBe(`Sent         stripe invoice.paid to http://127.0.0.1:${port}/, unsigned`)
        expect(lines[1]).toBe(
            'Unsigned     without --webhook-secret stripe=<VARIABLE>, a handler that checks signatures refuses it'
        )
    })

    it('sends a body of your own for any provider, as a form when it is not JSON', async () => {
        await writeFile(path.join(dir, 'command.txt'), 'command=%2Fdeploy&text=main&user_id=U123')
        await send(
            'slack',
            '--body',
            'command.txt',
            '--target',
            `${port}/slack`,
            '--webhook-secret',
            'slack=SLACK_SECRET'
        )

        const command = received[0]
        expect(command?.body.toString()).toBe('command=%2Fdeploy&text=main&user_id=U123')
        expect(header(command, 'content-type')).toBe('application/x-www-form-urlencoded')
        expect(command && signature(command, 'slack', 'SLACK_SECRET')?.result).toBe('valid')
    })

    it('fails with the start of the answer when it is not 2xx', async () => {
        status = 400
        const lines: string[] = []
        const sending = run(['send', 'stripe', 'invoice.paid', '--target', String(port)], {
            print: (line) => lines.push(line),
            env: { HOPWIRE_HOME: path.join(dir, 'home') },
        })

        await expect(sending).rejects.toBeInstanceOf(ChecksFailed)
        expect(lines.at(-1)).toMatch(
            /^Answer {7}400 in \d+ ms: \{ "error": "No signatures found matching the expected signature" \}$/
        )
    })

    it('says when nothing answers', async () => {
        await new Promise<void>((resolve) => server.close(() => resolve()))
        server = http.createServer()
        await expect(send('stripe', 'invoice.paid', '--target', String(port))).rejects.toThrow(
            new HopwireError(`nothing answers on http://127.0.0.1:${port}; is the service running?`)
        )
    })

    it.each([
        [[], 'hopwire send needs a provider and an event'],
        [
            ['twilio', 'x'],
            'hopwire send knows the providers stripe, github, gitlab, shopify, slack, svix, paddle, linear',
        ],
        [
            ['stripe'],
            'hopwire send stripe needs an event: payment_intent.succeeded, checkout.session.completed, invoice.paid',
        ],
        [['stripe', 'charge.refunded'], 'an event it has a sample of ("charge.refunded" is none)'],
        [['gitlab', 'Push Hook'], 'hopwire send has no sample events of gitlab; send your own body with --body <file>'],
        [['github', '--body', 'push.json'], 'needs the event too, since github sends it in a header'],
        [['stripe', 'invoice.paid'], 'hopwire send needs --target <url>'],
        [['stripe', 'invoice.paid', '--target', 'https://example.com/hook'], 'hopwire send needs --target <url>'],
        [
            ['stripe', 'invoice.paid', '--target', '4041', '--webhook-secret', 'github=GITHUB_SECRET'],
            '--webhook-secret names github, but the webhook is from stripe',
        ],
        [['stripe', 'invoice.paid', 'extra'], 'Too many arguments; the command is hopwire send <provider> [<event>]'],
        [['stripe', 'invoice.paid', '--target', '4041', '--strict'], '--strict is not an option of hopwire send'],
    ])('refuses %j before sending anything', async (argv, message) => {
        const sending = send(...argv)
        await expect(sending).rejects.toBeInstanceOf(UsageError)
        await expect(sending).rejects.toThrow(message)
        expect(received).toHaveLength(0)
    })

    it('names a body file it cannot read', async () => {
        await expect(send('paddle', '--body', 'missing.json', '--target', String(port))).rejects.toThrow(
            'missing.json cannot be read (ENOENT)'
        )
    })
})

describe('the target of hopwire send', () => {
    it.each([
        ['4041', 'http://127.0.0.1:4041/'],
        ['4041/webhooks/stripe', 'http://127.0.0.1:4041/webhooks/stripe'],
        ['4041/hooks?source=test', 'http://127.0.0.1:4041/hooks?source=test'],
        ['http://app:3000/webhooks', 'http://app:3000/webhooks'],
    ])('takes %s', (value, href) => {
        expect(parseSendTarget(value)?.href).toBe(href)
    })

    it.each(['https://example.com/hook', 'http://user:pass@127.0.0.1:4041/', 'stripe', 'ftp://127.0.0.1/', '99999'])(
        'refuses %s',
        (value) => {
            expect(parseSendTarget(value)).toBeNull()
        }
    )
})
