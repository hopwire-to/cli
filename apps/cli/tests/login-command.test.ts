import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_CONTROL_PLANE_URL, accountFile, readAccount } from '../src/account.js'
import { run, type CliIo } from '../src/cli.js'
import { HopwireError, UsageError } from '../src/errors.js'
import { FakeControlPlane, apiToken } from './control-plane.js'

/**
 * The hosted control plane is never contacted from the tests: a client for it is pointed at the fake control plane of
 * the test instead, and every URL a client was made for is recorded.
 */
const hosted = vi.hoisted(() => ({ standIn: '', clientUrls: [] as string[] }))

vi.mock('../src/control-plane-client.js', async (importOriginal) => {
    const original = await importOriginal<typeof import('../src/control-plane-client.js')>()
    return {
        ...original,
        createControlPlaneClient: (options: Parameters<typeof original.createControlPlaneClient>[0]) => {
            hosted.clientUrls.push(options.url.origin)
            const url = options.url.origin === 'https://hopwire.to' ? new URL(hosted.standIn) : options.url
            return original.createControlPlaneClient({ ...options, url })
        },
    }
})

describe('hopwire login and hopwire logout', () => {
    let dir: string
    let lines: string[]
    let controlPlane: FakeControlPlane
    let url: string
    const token = apiToken('login')
    const io = (extra: Partial<CliIo> & { token?: string } = {}): CliIo => ({
        print: (line: string) => lines.push(line),
        env: { HOPWIRE_HOME: dir, ...(extra.token === undefined ? {} : { HOPWIRE_TOKEN: extra.token }) },
        promptSecret: extra.promptSecret,
        signal: extra.signal,
    })
    const output = (): string => lines.join('\n')

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-login-test-'))
        lines = []
        controlPlane = new FakeControlPlane()
        controlPlane.account(token, 'ada@example.com')
        url = await controlPlane.start()
        hosted.standIn = url
        hosted.clientUrls = []
    })

    afterEach(async () => {
        await controlPlane.stop()
        await rm(dir, { recursive: true, force: true })
    })

    describe('login', () => {
        it('verifies the token of HOPWIRE_TOKEN against the control plane and stores it with mode 0600', async () => {
            const result = await run(['login', '--api', url], io({ token }))

            // Nothing keeps running
            expect(result).toBeNull()
            expect(controlPlane.requests.map(({ method, path: asked }) => `${method} ${asked}`)).toEqual([
                'GET /api/v1/me',
            ])
            expect(controlPlane.requests[0]?.authorization).toBe(`Bearer ${token}`)
            const file = accountFile(dir)
            expect((await stat(file)).mode & 0o777).toBe(0o600)
            expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
                currentProfile: 'default',
                profiles: {
                    default: {
                        apiToken: token,
                        controlPlaneUrl: url,
                        organisation: "ada's organisation",
                        plan: 'pro',
                    },
                },
            })
            expect(lines).toEqual([
                `Logged in    ada@example.com at ${url}`,
                "Organisation ada's organisation (pro plan); the token acts in this organisation",
                `Token        stored in ${file} (readable for this user only)`,
                'Profile      default (current; hopwire profiles lists them, hopwire login --profile <name> adds one)',
                '',
                'Next steps',
                '  Run "hopwire http <port> --public" to give the service on that port a public HTTPS URL.',
                '  Guide: https://hopwire.to/docs/public-mode',
            ])
            // The token is never printed
            expect(output()).not.toContain(token)
        })

        it('binds the account to the edge the control plane names, and says so', async () => {
            controlPlane.edgeUrl = 'wss://es.hwr.sh'

            await run(['login', '--api', url], io({ token }))

            const file = accountFile(dir)
            expect(JSON.parse(await readFile(file, 'utf8')).profiles.default).toEqual({
                apiToken: token,
                controlPlaneUrl: url,
                edgeUrl: 'wss://es.hwr.sh',
                organisation: "ada's organisation",
                plan: 'pro',
            })
            expect(lines).toContain('Edge         wss://es.hwr.sh (public tunnels of this account go there)')
        })

        it('asks for the token without showing it with --token', async () => {
            const questions: string[] = []

            await run(
                ['login', '--token', '--api', url],
                io({
                    promptSecret: async (question) => {
                        questions.push(question)
                        return `  ${token}\n`
                    },
                })
            )

            expect(questions).toEqual(['API token (input is hidden): '])
            expect((await readAccount(dir))?.apiToken).toBe(token)
            expect(output()).not.toContain(token)
        })

        it('hands the prompt the signal that stops the command, so a stop does not wait for an answer', async () => {
            const controller = new AbortController()
            let received: AbortSignal | undefined

            const pending = run(
                ['login', '--token', '--api', url],
                io({
                    signal: controller.signal,
                    promptSecret: (_question, signal) =>
                        new Promise<string>((_resolve, reject) => {
                            received = signal
                            signal?.addEventListener('abort', () => reject(signal.reason as Error))
                        }),
                })
            )
            await expect.poll(() => received).toBe(controller.signal)
            controller.abort()

            await expect(pending).rejects.toBe(controller.signal.reason)
            expect(controlPlane.requests).toEqual([])
            expect(await readdir(dir)).toEqual([])
        })

        it('does not ask when HOPWIRE_TOKEN is set', async () => {
            let asked = false

            await run(
                ['login', '--api', url],
                io({
                    token: ` ${token} `,
                    promptSecret: async () => {
                        asked = true
                        return ''
                    },
                })
            )

            expect(asked).toBe(false)
            expect((await readAccount(dir))?.apiToken).toBe(token)
        })

        it.each([
            ['--token', ['--token']],
            ['the browser login', []],
        ])('says how to pass the token when there is no terminal, for %s', async (_label, flags) => {
            const failure = run(['login', ...flags, '--api', url], io())

            await expect(failure).rejects.toBeInstanceOf(HopwireError)
            await expect(failure).rejects.toThrow(
                'hopwire login has no terminal to ask for the API token on; pass it in the environment variable HOPWIRE_TOKEN.'
            )
            expect(controlPlane.requests).toEqual([])
        })

        it.each([
            ['an empty answer', ''],
            ['something that is no API token', 'my-password'],
            ['a token that is too short', 'hw_abc'],
        ])('refuses %s without asking the control plane, and without repeating it', async (_label, given) => {
            const failure = (await run(
                ['login', '--token', '--api', url],
                io({ promptSecret: async () => given })
            ).catch((error: unknown) => error)) as Error

            expect(failure).toBeInstanceOf(HopwireError)
            expect(failure).not.toBeInstanceOf(UsageError)
            expect(failure.message).toMatch(/^That is not an API token: one starts with hw_ and has 43 characters/)
            if (given !== '') {
                expect(failure.message).not.toContain(given)
            }
            expect(controlPlane.requests).toEqual([])
            expect(await readdir(dir)).toEqual([])
        })

        it('stores nothing when the control plane does not accept the token', async () => {
            const unknown = apiToken('unknown')

            const failure = (await run(['login', '--api', url], io({ token: unknown })).catch(
                (error: unknown) => error
            )) as Error

            expect(failure).toBeInstanceOf(HopwireError)
            expect(failure.message).toContain(`The control plane at ${url} does not accept the API token (401)`)
            expect(failure.message).not.toContain(unknown)
            expect(await readdir(dir)).toEqual([])
            expect(lines).toEqual([])
        })

        it('keeps the account of an earlier login when a new token is refused', async () => {
            await run(['login', '--api', url], io({ token }))

            await expect(run(['login', '--api', url], io({ token: apiToken('unknown') }))).rejects.toThrow('(401)')

            expect((await readAccount(dir))?.apiToken).toBe(token)
        })

        it('stores nothing when the control plane cannot be reached', async () => {
            await controlPlane.stop()
            const gone = url
            controlPlane = new FakeControlPlane()
            await controlPlane.start()

            await expect(run(['login', '--api', gone], io({ token }))).rejects.toThrow(
                `The control plane at ${gone} cannot be reached (ECONNREFUSED)`
            )
            expect(await readdir(dir)).toEqual([])
        })

        it('logs in at the hosted control plane without --api the first time', async () => {
            expect(DEFAULT_CONTROL_PLANE_URL).toBe('https://hopwire.to')

            await run(['login'], io({ token }))

            expect(hosted.clientUrls).toEqual(['https://hopwire.to'])
            expect(controlPlane.requests.map(({ method, path: asked }) => `${method} ${asked}`)).toEqual([
                'GET /api/v1/me',
            ])
            const account = await readAccount(dir)
            expect(account?.apiToken).toBe(token)
            expect(account?.controlPlaneUrl.origin).toBe('https://hopwire.to')
            expect(lines[0]).toBe('Logged in    ada@example.com at https://hopwire.to')
        })

        it('takes the stored control plane over the hosted one when --api is left out', async () => {
            await run(['login', '--api', url], io({ token }))
            const second = apiToken('second')
            controlPlane.account(second, 'ada@example.com')
            await run(['login'], io({ token: second }))

            const account = await readAccount(dir)
            expect(account?.apiToken).toBe(second)
            expect(account?.controlPlaneUrl.origin).toBe(url)
            expect(hosted.clientUrls).toEqual([url, url])
        })

        it('replaces a damaged config.json', async () => {
            await writeFile(accountFile(dir), 'damaged')

            await run(['login', '--api', url], io({ token }))

            expect((await readAccount(dir))?.apiToken).toBe(token)
        })

        it.each([
            ['no URL', 'app.example.com', /--api must be an http:\/\/ or https:\/\/ URL without a path/],
            ['a path', 'https://app.example.com/api', /--api must be an http:\/\/ or https:\/\/ URL without a path/],
            ['credentials', 'https://ada:pw@app.example.com', /--api must be an http:\/\/ or https:\/\/ URL/],
            [
                'http on another machine',
                'http://app.example.com',
                /--api must use https:\/\/ unless the control plane runs on this machine/,
            ],
        ])('refuses --api with %s as a usage error before anything is sent', async (_label, api, sentence) => {
            const failure = run(['login', '--api', api], io({ token }))

            await expect(failure).rejects.toBeInstanceOf(UsageError)
            await expect(failure).rejects.toThrow(sentence)
            expect(controlPlane.requests).toEqual([])
        })

        it('names the organisation and the plan a Free account is on', async () => {
            const free = apiToken('free')
            controlPlane.account(free, 'bo@example.com', [], { plan: 'free', organisationName: 'Bo\u001b[2J Labs' })

            await run(['login', '--api', url], io({ token: free }))

            expect(lines[1]).toBe('Organisation Bo\\u{001b}[2J Labs (free plan); the token acts in this organisation')
        })

        it('shows an email address of the control plane without its control characters', async () => {
            controlPlane.override = () => ({ status: 200, body: JSON.stringify({ email: 'ada\u001b[2J@example.com' }) })

            await run(['login', '--api', url], io({ token }))

            expect(lines[0]).toBe(`Logged in    ada\\u{001b}[2J@example.com at ${url}`)
        })

        it('stops waiting for the control plane when the process is told to stop', async () => {
            controlPlane.override = () => 'hang'
            const controller = new AbortController()

            const pending = run(['login', '--api', url], io({ token, signal: controller.signal }))
            await expect.poll(() => controlPlane.requests.length).toBe(1)
            controller.abort()

            await expect(pending).rejects.toBe(controller.signal.reason)
            expect(await readdir(dir)).toEqual([])
        })

        it.each([
            ['a positional argument', ['login', 'https://app.example.com']],
            ['an option of another command', ['login', '--public']],
        ])('rejects %s as a usage error', async (_label, argv) => {
            await expect(run(argv, io({ token }))).rejects.toBeInstanceOf(UsageError)
        })
    })

    describe('logout', () => {
        it('removes the stored token without contacting the control plane', async () => {
            await run(['login', '--api', url], io({ token }))
            lines = []
            const before = controlPlane.requests.length

            const result = await run(['logout'], io())

            expect(result).toBeNull()
            expect(await readAccount(dir)).toBeNull()
            expect(await readFile(accountFile(dir), 'utf8')).not.toContain(token)
            expect(controlPlane.requests).toHaveLength(before)
            expect(lines).toEqual([
                `Logged out   the token of profile default was removed from ${accountFile(dir)}; it stays valid until you revoke it on the API tokens page of the control plane`,
            ])
        })

        it('keeps the URL of the control plane, so the next login needs no --api', async () => {
            await run(['login', '--api', url], io({ token }))
            await run(['logout'], io())
            const rotated = apiToken('rotated')
            controlPlane.account(rotated, 'ada@example.com')
            lines = []

            await run(['login'], io({ token: rotated }))

            const account = await readAccount(dir)
            expect(account?.apiToken).toBe(rotated)
            expect(account?.controlPlaneUrl.origin).toBe(url)
            expect(lines[0]).toBe(`Logged in    ada@example.com at ${url}`)
            // Logged out a second time, there is no token to remove
            await run(['logout'], io())
            lines = []
            await run(['logout'], io())
            expect(lines).toEqual([`Logged out   no token of profile default was stored in ${accountFile(dir)}`])
        })

        it('leaves a public tunnel without an account after it', async () => {
            await run(['login', '--api', url], io({ token }))
            await run(['logout'], io())
            const before = controlPlane.requests.length

            const failure = run(['http', '3000', '--public', '--no-inspect'], {
                ...io(),
                env: { HOPWIRE_HOME: dir, HOPWIRE_EDGE_URL: 'ws://127.0.0.1:8787' },
            })

            await expect(failure).rejects.toThrow('--public needs an account: run hopwire login')
            expect(controlPlane.requests).toHaveLength(before)
        })

        it('says so when no token was stored, and still succeeds', async () => {
            expect(await run(['logout'], io())).toBeNull()

            expect(lines).toEqual([`Logged out   no token was stored in ${accountFile(dir)}`])
        })

        it('rejects options and arguments as usage errors', async () => {
            await expect(run(['logout', '--api', url], io())).rejects.toBeInstanceOf(UsageError)
            await expect(run(['logout', 'now'], io())).rejects.toBeInstanceOf(UsageError)
        })
    })

    it('describes both commands in the usage', async () => {
        await run(['help', '--all'], io())

        expect(output()).toContain('hopwire login')
        expect(output()).toContain('hopwire logout')
        expect(output()).toContain('--api <url>')
        expect(output()).toContain('--token')
        expect(output()).toContain('--no-browser')
        expect(output()).toContain('HOPWIRE_TOKEN')
    })

    describe('profiles', () => {
        const acme = apiToken('acme')
        const env = (extra: Record<string, string> = {}): CliIo => ({ ...io(), env: { HOPWIRE_HOME: dir, ...extra } })

        beforeEach(() => {
            controlPlane.account(acme, 'ada@example.com', [], { organisationName: 'Acme GmbH', plan: 'team' })
        })

        it('keeps a login per organisation, lists them without contacting anything, and switches between them', async () => {
            await run(['login', '--api', url], io({ token }))
            // A second organisation at the same control plane: no --api needed
            await run(['login', '--profile', 'acme'], io({ token: acme }))
            expect(lines).toContain(
                'Profile      acme (current; hopwire profiles lists them, hopwire login --profile <name> adds one)'
            )
            expect((await readAccount(dir))?.apiToken).toBe(acme)
            expect((await readAccount({ dataDir: dir, profile: 'default' }))?.apiToken).toBe(token)
            const before = controlPlane.requests.length
            lines = []

            await run(['profiles'], io())

            expect(lines).toEqual([
                `* acme     Acme GmbH (team plan) at ${url}`,
                `  default  ada's organisation (pro plan) at ${url}`,
                '',
                '* is the current profile; hopwire use <name> switches, --profile <name> picks one for one command',
            ])
            expect(output()).not.toContain('hw_')

            lines = []
            await run(['use', 'default'], io())
            expect(lines).toEqual(['Profile      default is now the current one'])
            expect((await readAccount(dir))?.apiToken).toBe(token)
            // Neither listing nor switching asks the control plane
            expect(controlPlane.requests).toHaveLength(before)
        })

        it('picks a profile for one command with --profile or HOPWIRE_PROFILE, --profile first', async () => {
            await run(['login', '--api', url], io({ token }))
            await run(['login', '--profile', 'acme'], io({ token: acme }))
            await run(['use', 'default'], io())

            lines = []
            await run(['logout', '--profile', 'acme'], io())
            expect(lines).toEqual([
                `Logged out   the token of profile acme was removed from ${accountFile(dir)}; it stays valid until you revoke it on the API tokens page of the control plane`,
            ])
            expect((await readAccount(dir))?.apiToken).toBe(token)

            await run(['login'], { ...env({ HOPWIRE_PROFILE: 'acme', HOPWIRE_TOKEN: acme }) })
            expect((await readAccount({ dataDir: dir, profile: 'acme' }))?.apiToken).toBe(acme)

            lines = []
            await run(['logout', '--profile', 'default'], env({ HOPWIRE_PROFILE: 'acme' }))
            expect(lines[0]).toContain('the token of profile default was removed')
            expect((await readAccount({ dataDir: dir, profile: 'acme' }))?.apiToken).toBe(acme)
        })

        it('refuses a profile that is not there, and a name that is no profile name', async () => {
            await run(['login', '--api', url], io({ token }))

            await expect(run(['use', 'acme'], io())).rejects.toThrow(
                'There is no profile "acme" on this machine; run hopwire login --profile acme to create it'
            )
            await expect(run(['http', '3000', '--public', '--no-inspect', '--profile', 'acme'], io())).rejects.toThrow(
                'There is no profile "acme" on this machine'
            )
            await expect(run(['use', '../x'], io())).rejects.toBeInstanceOf(UsageError)
            await expect(run(['use'], io())).rejects.toBeInstanceOf(UsageError)
            await expect(run(['logout', '--profile', ''], io())).rejects.toBeInstanceOf(UsageError)
            await expect(run(['logout'], env({ HOPWIRE_PROFILE: 'a b' }))).rejects.toThrow(
                'HOPWIRE_PROFILE needs a profile name'
            )
            await expect(run(['profiles', 'extra'], io())).rejects.toBeInstanceOf(UsageError)
        })

        it('says there are none before the first login', async () => {
            await run(['profiles'], io())

            expect(lines).toEqual([
                'No profiles yet: hopwire login stores the first one (named default; --profile <name> names it)',
            ])
        })

        it('uses HOPWIRE_TOKEN only as the token hopwire login stores, never in place of a profile', async () => {
            const before = controlPlane.requests.length

            const failure = run(['http', '3000', '--public', '--no-inspect'], env({ HOPWIRE_TOKEN: token }))

            await expect(failure).rejects.toThrow('--public needs an account: run hopwire login')
            expect(controlPlane.requests).toHaveLength(before)
        })

        it('describes the commands and the option in the usage', async () => {
            await run(['help', '--all'], io())

            expect(output()).toContain('hopwire profiles')
            expect(output()).toContain('hopwire use <profile>')
            expect(output()).toContain('--profile <name>')
            expect(output()).toContain('$HOPWIRE_PROFILE')
        })
    })
})
