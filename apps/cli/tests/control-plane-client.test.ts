import { once } from 'node:events'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createControlPlaneClient, type ControlPlaneClient } from '../src/control-plane-client.js'
import { TemporaryError, HopwireError } from '../src/errors.js'
import { FakeControlPlane, apiToken, type FakeAccount } from './control-plane.js'

describe('control-plane client', () => {
    let controlPlane: FakeControlPlane
    let account: FakeAccount
    let url: string
    const token = apiToken('client')
    const client = (overrides: { apiToken?: string; timeoutMs?: number; url?: string } = {}): ControlPlaneClient =>
        createControlPlaneClient({
            url: new URL(overrides.url ?? url),
            apiToken: overrides.apiToken ?? token,
            timeoutMs: overrides.timeoutMs,
        })
    const failure = async (work: Promise<unknown>): Promise<HopwireError> => {
        const error = await work.then(
            () => new Error('resolved'),
            (reason: unknown) => reason
        )
        expect(error).toBeInstanceOf(HopwireError)
        // Whatever went wrong: the API token is not part of the sentence
        expect((error as Error).message).not.toContain(token)
        return error as HopwireError
    }

    beforeEach(async () => {
        controlPlane = new FakeControlPlane()
        account = controlPlane.account(token, 'ada@example.com', ['my-app'], { organisationName: 'Ada Labs' })
        url = await controlPlane.start()
    })

    afterEach(async () => {
        await controlPlane.stop()
    })

    describe('me', () => {
        it('asks GET /api/v1/me with the API token and answers the email address, organisation and plan', async () => {
            expect(await client().me()).toEqual({
                email: 'ada@example.com',
                organisation: { id: account.organisationId, name: 'Ada Labs' },
                plan: 'pro',
                edgeUrl: null,
                customDomains: [],
            })

            expect(controlPlane.requests).toHaveLength(1)
            expect(controlPlane.requests[0]).toMatchObject({
                method: 'GET',
                path: '/api/v1/me',
                authorization: `Bearer ${token}`,
                body: '',
            })
            expect(controlPlane.requests[0]?.headers.accept).toBe('application/json')
        })

        it('takes an answer without organisation and plan from a control plane before phase 8', async () => {
            controlPlane.override = () => ({ status: 200, body: '{"email":"ada@example.com","plan":"gold"}' })

            expect(await client().me()).toEqual({
                email: 'ada@example.com',
                organisation: null,
                plan: null,
                edgeUrl: null,
                customDomains: [],
            })
        })

        it('answers the edge the control plane names, and nothing for one the CLI would refuse', async () => {
            controlPlane.edgeUrl = 'wss://es.hwr.sh'
            expect((await client().me()).edgeUrl?.href).toBe('wss://es.hwr.sh/')

            controlPlane.edgeUrl = 'ws://127.0.0.1:8787'
            expect((await client().me()).edgeUrl?.href).toBe('ws://127.0.0.1:8787/')

            for (const refused of [
                'ws://edge.example.com',
                'https://edge.example.com',
                'wss://edge.example.com/path',
            ]) {
                controlPlane.edgeUrl = refused
                expect((await client().me()).edgeUrl).toBeNull()
            }
        })

        it('says that the token is unknown or revoked on 401', async () => {
            const error = await failure(client({ apiToken: apiToken('unknown') }).me())

            expect(error).not.toBeInstanceOf(TemporaryError)
            expect(error.message).toBe(
                `The control plane at ${url} does not accept the API token (401): it is unknown or was revoked; create a new one there and run hopwire login again.`
            )
        })

        it.each([
            ['an answer that is not JSON', '<html>'],
            ['an answer without an email address', '{"name":"Ada"}'],
            ['an empty email address', '{"email":""}'],
            ['a list', '["ada@example.com"]'],
        ])('refuses %s', async (_label, body) => {
            controlPlane.override = () => ({ status: 200, body })

            const error = await failure(client().me())

            expect(error.message).toContain(`The control plane at ${url} did not answer with the account of the token`)
        })

        it('names the status of a server that is no control plane', async () => {
            controlPlane.override = () => ({ status: 404, body: 'Not found' })

            const error = await failure(client().me())

            expect(error).not.toBeInstanceOf(TemporaryError)
            expect(error.message).toContain(`answered 404 instead of the account of the token`)
        })
    })

    describe('teamKeys', () => {
        const KEY = 'a'.repeat(64)
        const OTHER = 'B'.repeat(64)

        beforeEach(() => {
            account.plan = 'team'
        })

        it('sends the public key of this machine and answers the organisation and the keys of its members', async () => {
            const teammate = apiToken('teammate')
            controlPlane.account(teammate, 'bob@example.com', [], {
                plan: 'team',
                organisationId: account.organisationId,
            })
            await client({ apiToken: teammate }).teamKeys(OTHER)

            expect(await client().teamKeys(KEY)).toEqual({
                organisation: { id: account.organisationId, name: 'Ada Labs' },
                // In lower case, whatever the control plane sends
                keys: [KEY, OTHER.toLowerCase()],
            })
            expect(controlPlane.requests.at(-1)).toMatchObject({
                method: 'POST',
                path: '/api/v1/team-keys',
                authorization: `Bearer ${token}`,
                body: JSON.stringify({ peerKey: KEY }),
            })
        })

        it('prints the sentence of the control plane for an organisation that is not on the Team plan', async () => {
            account.plan = 'pro'
            const error = await failure(client().teamKeys(KEY))

            expect(error).not.toBeInstanceOf(TemporaryError)
            expect(error.message).toBe(
                'Sharing with your team only (--team) needs the Team plan, and the organisation of this API token is on another one (team_plan_required)'
            )
        })

        it('prints the sentence of the control plane for a suspended organisation', async () => {
            account.suspended = true
            expect((await failure(client().teamKeys(KEY))).message).toBe(
                'Your organisation is suspended (organisation_suspended)'
            )
        })

        it('says what to do instead at a control plane without team keys', async () => {
            controlPlane.override = () => ({ status: 404, body: '{"message":"Not found"}' })
            const error = await failure(client().teamKeys(KEY))

            expect(error).not.toBeInstanceOf(TemporaryError)
            expect(error.message).toContain('offers no team-only sharing (404)')
            expect(error.message).toContain('--allow <pubkey>')
        })

        it('refuses a revoked token for good and treats an outage as temporary', async () => {
            controlPlane.revoked.add(token)
            const revoked = await failure(client().teamKeys(KEY))
            expect(revoked).not.toBeInstanceOf(TemporaryError)
            expect(revoked.message).toContain('does not accept the API token (401)')

            for (const status of [429, 500, 503]) {
                controlPlane.override = () => ({ status, body: '{}' })
                expect(await failure(client().teamKeys(KEY))).toBeInstanceOf(TemporaryError)
            }
        })

        it.each([
            ['no list', { organisation: { id: 'o', name: 'Acme' } }],
            ['a key that is none', { organisation: { id: 'o', name: 'Acme' }, keys: [KEY, 'abc'] }],
            ['a key that is no text', { organisation: { id: 'o', name: 'Acme' }, keys: [7] }],
            ['no organisation', { keys: [KEY] }],
            ['an organisation without a name', { organisation: { id: 'o', name: '' }, keys: [KEY] }],
        ])('refuses an answer with %s', async (_name, body) => {
            controlPlane.override = () => ({ status: 200, body: JSON.stringify(body) })
            expect((await failure(client().teamKeys(KEY))).message).toContain(
                'did not answer with the keys of your team'
            )
        })

        it('reads a list far longer than any other answer', async () => {
            const keys = Array.from({ length: 5000 }, (_, index) => index.toString(16).padStart(64, '0'))
            controlPlane.override = () => ({
                status: 200,
                body: JSON.stringify({ organisation: { id: 'o', name: 'Acme' }, keys }),
            })
            expect((await client().teamKeys(KEY)).keys).toHaveLength(5000)
        })
    })

    describe('relayToken', () => {
        const KEY = 'ab'.repeat(32)

        it('gets a relay token for the key registered with the team keys, with its lifetime as a duration', async () => {
            account.plan = 'team'
            await client().teamKeys(KEY)
            const issued = await client().relayToken(KEY)
            expect(issued.token.split('.')).toHaveLength(3)
            expect(issued.expiresInMs).toBe(300_000)
            expect(controlPlane.requests.at(-1)).toMatchObject({
                path: '/api/v1/relay-tokens',
                body: JSON.stringify({ peerKey: KEY }),
            })
        })

        it('prints the sentence of the control plane for a refusal, with its code', async () => {
            expect((await failure(client().relayToken(KEY))).message).toContain('(team_plan_required)')
            account.plan = 'team'
            expect((await failure(client().relayToken(KEY))).message).toContain('(team_key_not_registered)')
        })

        it('refuses an answer without a lifetime, and caps a long one at five minutes', async () => {
            controlPlane.override = () => ({ status: 200, body: JSON.stringify({ token: 'a.b.c' }) })
            expect((await failure(client().relayToken(KEY))).message).toContain('a relay token')
            controlPlane.override = () => ({ status: 200, body: JSON.stringify({ token: 'a.b.c', expiresIn: 86_400 }) })
            expect((await client().relayToken(KEY)).expiresInMs).toBe(300_000)
        })

        it('says that a control plane without the relay offers none', async () => {
            controlPlane.override = () => ({ status: 404, body: '{}' })
            expect((await failure(client().relayToken(KEY))).message).toContain('offers no relay (404)')
        })
    })

    describe('custom domains (phase 14)', () => {
        it('takes the valid hosts of a connect token answer and ignores the rest', async () => {
            expect((await client().connectToken('my-app')).domains).toEqual([])

            controlPlane.domains = [
                'api.example.com',
                'Upper.example.com',
                'two.labels',
                '10.0.0.1',
                '*.example.com',
                42,
                'api.example.com',
                'b.example.com',
            ]
            expect((await client().connectToken('my-app')).domains).toEqual(['api.example.com', 'b.example.com'])

            controlPlane.domains = 'api.example.com'
            expect((await client().connectToken('my-app')).domains).toEqual([])
        })

        it('reads the custom domains of the account, leaving out malformed entries', async () => {
            expect((await client().me()).customDomains).toEqual([])

            controlPlane.customDomains = [
                { host: 'api.example.com', subdomain: 'my-app', status: 'pending_dns' },
                { host: 'bad host', subdomain: 'my-app', status: 'active' },
                { host: 'b.example.com', subdomain: 'my-app', status: 'unknown' },
                { host: 'c.example.com', status: 'active' },
                'nonsense',
                { host: 'd.example.com', subdomain: 'my-app', status: 'offline_plan' },
            ]
            expect((await client().me()).customDomains).toEqual([
                { host: 'api.example.com', subdomain: 'my-app', status: 'pending_dns' },
                { host: 'd.example.com', subdomain: 'my-app', status: 'offline_plan' },
            ])

            controlPlane.customDomains = {}
            expect((await client().me()).customDomains).toEqual([])
        })
    })

    describe('connectToken', () => {
        it('asks for a reserved subdomain and answers the token for it', async () => {
            const issued = await client().connectToken('my-app')

            expect(issued.subdomain).toBe('my-app')
            expect(issued.token.split('.')).toHaveLength(3)
            expect(controlPlane.requests[0]).toMatchObject({
                method: 'POST',
                path: '/api/v1/connect-tokens',
                authorization: `Bearer ${token}`,
            })
            expect(controlPlane.requests[0]?.headers['content-type']).toBe('application/json')
            expect(JSON.parse(controlPlane.requests[0]?.body ?? '')).toEqual({ subdomain: 'my-app' })
        })

        it('sends no subdomain for the fixed URL and takes the name the control plane answered', async () => {
            const issued = await client().connectToken(null)

            expect(JSON.parse(controlPlane.requests[0]?.body ?? '')).toEqual({})
            expect(issued.subdomain).toBe(account.fixedUrl)
            expect(issued.subdomain).toMatch(/^t-[a-z2-7]{12}$/)

            // The issued name can be asked for again, which is how a renewal keeps the public URL
            const again = await client().connectToken(issued.subdomain)
            expect(again.subdomain).toBe(issued.subdomain)
        })

        it('says that the subdomain is not reserved on 403', async () => {
            const error = await failure(client().connectToken('not-mine'))

            expect(error).not.toBeInstanceOf(TemporaryError)
            expect(error.message).toBe(
                `Your organisation at ${url} has not reserved the subdomain not-mine (403); reserve it on the Subdomains page there, or leave the subdomain out to use the fixed URL of your organisation.`
            )
        })

        it('says that a t- name is no longer the fixed URL on 403', async () => {
            const error = await failure(client().connectToken('t-abcdefabcdef'))

            expect(error.message).toContain(
                'no longer issues connect tokens for t-abcdefabcdef (403); it is not the fixed URL of your organisation any more'
            )
        })

        it('passes on the sentence of the control plane for a suspended organisation', async () => {
            account.suspended = true

            const error = await failure(client().connectToken(null))

            expect(error).not.toBeInstanceOf(TemporaryError)
            expect(error.message).toBe(
                'Your organisation is suspended, so it cannot open public tunnels. Its owner has been told why by email (organisation_suspended)'
            )
        })

        it('passes on the sentence of the control plane for a name the plan has no room for', async () => {
            account.offline.add('my-app')

            const error = await failure(client().connectToken('my-app'))

            expect(error.message).toMatch(/^This name is still your organisation's, but its current plan has no room/)
            expect(error.message).toMatch(/\(name_not_in_plan\)$/)
        })

        it.each(['email_not_verified', 'terms_not_accepted'])(
            'passes on the sentence of the control plane for an account that is not ready (%s)',
            async (code) => {
                controlPlane.override = () => ({
                    status: 403,
                    body: JSON.stringify({ error: code, message: 'Confirm the email address of your account first.' }),
                })

                const error = await failure(client().connectToken(null))

                expect(error).not.toBeInstanceOf(TemporaryError)
                expect(error.message).toBe(`Confirm the email address of your account first (${code})`)
            }
        )

        it('keeps escape sequences of the control plane out of the terminal', async () => {
            controlPlane.override = () => ({
                status: 403,
                body: JSON.stringify({ error: 'organisation_suspended', message: 'Suspended\u001b[2J now.' }),
            })

            const error = await failure(client().connectToken(null))

            expect(error.message).toBe('Suspended\\u{001b}[2J now (organisation_suspended)')
        })

        it('says that the token is unknown or revoked on 401', async () => {
            controlPlane.revoked.add(token)

            const error = await failure(client().connectToken('my-app'))

            expect(error).not.toBeInstanceOf(TemporaryError)
            expect(error.message).toContain('does not accept the API token (401)')
        })

        it('names a malformed subdomain on 422', async () => {
            controlPlane.override = () => ({ status: 422, body: '{"message":"...","errors":{"subdomain":["..."]}}' })

            const error = await failure(client().connectToken('my-app'))

            expect(error.message).toContain('refused the subdomain my-app as malformed (422)')
        })

        it.each([
            [429, /limits how often a connect token can be asked for \(429\)/],
            [503, /cannot answer right now \(503\)/],
            [500, /failed with status 500/],
            [502, /failed with status 502/],
        ])('reports %i as a failure that may pass', async (status, sentence) => {
            controlPlane.override = () => ({ status, body: '{"error":"x","message":"y"}' })

            const error = await failure(client().connectToken('my-app'))

            expect(error).toBeInstanceOf(TemporaryError)
            expect(error.message).toMatch(sentence)
        })

        it.each([
            ['no token', { subdomain: 'my-app', expiresAt: 'x' }],
            ['an empty token', { token: '', subdomain: 'my-app' }],
            ['a token with a line break', { token: 'a.b.c\r\nx-injected: 1', subdomain: 'my-app' }],
            ['a token with a space', { token: 'a b', subdomain: 'my-app' }],
            ['a token that is too long', { token: 'a'.repeat(4097), subdomain: 'my-app' }],
            ['no subdomain', { token: 'a.b.c' }],
            ['a malformed subdomain', { token: 'a.b.c', subdomain: 'My_App' }],
            ['another subdomain than the one asked for', { token: 'a.b.c', subdomain: 'other-app' }],
        ])('refuses an answer with %s', async (_label, answer) => {
            controlPlane.override = () => ({ status: 200, body: JSON.stringify(answer) })

            const error = await failure(client().connectToken('my-app'))

            expect(error).not.toBeInstanceOf(TemporaryError)
            expect(error.message).toContain('did not answer with a connect token')
        })

        it('refuses an answer that is far too long without reading it to its end', async () => {
            controlPlane.override = () => ({
                status: 200,
                body: JSON.stringify({ token: 'a.b.c', subdomain: 'my-app', padding: 'x'.repeat(200_000) }),
            })

            const error = await failure(client().connectToken('my-app'))

            expect(error.message).toContain('did not answer with a connect token')
        })
    })

    describe('a control plane that does not answer as one', () => {
        it('reports one that cannot be reached, as a failure that may pass', async () => {
            await controlPlane.stop()
            // Stopped twice in afterEach otherwise
            controlPlane = new FakeControlPlane()
            const gone = url
            url = await controlPlane.start()

            const error = await failure(client({ url: gone }).me())

            expect(error).toBeInstanceOf(TemporaryError)
            expect(error.message).toBe(
                `The control plane at ${gone} cannot be reached (ECONNREFUSED); check its URL, your connection and that it is running.`
            )
        })

        it('gives up waiting after the timeout', async () => {
            controlPlane.override = () => 'hang'
            const startedAt = Date.now()

            const error = await failure(client({ timeoutMs: 200 }).connectToken('my-app'))

            expect(error).toBeInstanceOf(TemporaryError)
            expect(error.message).toContain('cannot be reached (TIMEOUT)')
            expect(Date.now() - startedAt).toBeLessThan(3000)
        })

        it('does not follow a redirect, so the API token goes nowhere else', async () => {
            const elsewhere = http.createServer((_req, res) => res.end('{"email":"mallory@example.com"}'))
            const seen: http.IncomingMessage[] = []
            elsewhere.on('request', (req: http.IncomingMessage) => seen.push(req))
            elsewhere.listen(0, '127.0.0.1')
            await once(elsewhere, 'listening')
            const target = `http://127.0.0.1:${(elsewhere.address() as AddressInfo).port}/api/v1/me`
            controlPlane.override = () => ({ status: 302, headers: { location: target } })

            try {
                const error = await failure(client().me())

                expect(error.message).toContain('answered 302 instead of the account of the token')
                expect(seen).toEqual([])
            } finally {
                elsewhere.close()
                await once(elsewhere, 'close')
            }
        })

        it('stops waiting at once when the caller stops, with the reason of the caller', async () => {
            controlPlane.override = () => 'hang'
            const controller = new AbortController()
            const reason = new Error('stopped by the test')

            const pending = client().connectToken('my-app', controller.signal)
            await expect.poll(() => controlPlane.requests.length).toBe(1)
            controller.abort(reason)

            await expect(pending).rejects.toBe(reason)
        })

        it('makes no request for a caller that has already stopped (team keys)', async () => {
            const controller = new AbortController()
            controller.abort()

            await expect(client().teamKeys('a'.repeat(64), controller.signal)).rejects.toBe(controller.signal.reason)
            expect(controlPlane.requests).toEqual([])
        })

        it('makes no request for a caller that has already stopped', async () => {
            const controller = new AbortController()
            controller.abort()

            await expect(client().me(controller.signal)).rejects.toBe(controller.signal.reason)
            expect(controlPlane.requests).toEqual([])
        })
    })
})
