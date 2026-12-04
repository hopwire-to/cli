import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { HopwireError, UsageError } from '../src/errors.js'
import { main, type MainProcess } from '../src/main.js'
import type { ShutdownSignal } from '../src/supervisor.js'

/**
 * The run of the binary, as `bin.ts` hands it the Node process: here with a stand-in for it, so the exit codes and
 * what goes to stdout and stderr can be read. The real commands are loaded unless a test passes its own.
 */
describe('the process entry point', { timeout: 30_000 }, () => {
    let dir: string
    let out: string[]
    let err: string[]
    let exits: number[]
    let listeners: Record<ShutdownSignal, Array<() => void>>

    function proc(argv: string[], extra: Partial<MainProcess> = {}): MainProcess {
        return {
            argv,
            env: { HOPWIRE_HOME: dir },
            print: (line) => out.push(line),
            error: (line) => err.push(line),
            on: (signal, listener) => listeners[signal].push(listener),
            exit: (code) => exits.push(code),
            ...extra,
        }
    }

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-main-test-'))
        out = []
        err = []
        exits = []
        listeners = { SIGINT: [], SIGTERM: [] }
    })

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true })
    })

    it.each([
        ['an unknown command', ['serve'], 'Unknown command "serve"'],
        ['a missing port', ['http'], 'port must be a port number between 1 and 65535'],
        ['an unknown option', ['http', '3000', '--nope'], '--nope is not an option of hopwire'],
        [
            'a peer key that is none',
            ['connect', 'abc', '--port', '0'],
            'The peer key must be the key hopwire http --share prints: 64 hexadecimal characters, a dot and 32 more (<public-key>.<secret>)',
        ],
    ])('exits with 2 and points to the help for %s', async (_label, argv, sentence) => {
        await main(proc(argv))

        expect(exits).toEqual([2])
        expect(err).toEqual([`${sentence}\nRun "hopwire --help" for usage.`])
        expect(out).toEqual([])
    })

    it('exits with 1 and one sentence for a failure that is no usage error', async () => {
        await main(proc(['up', '--config', path.join(dir, 'missing.yaml')]))

        expect(exits).toEqual([1])
        expect(err).toHaveLength(1)
        expect(err[0]).toContain(path.join(dir, 'missing.yaml'))
        expect(err[0]).not.toContain('--help')
    })

    it('refuses --webhook-secret with a secret instead of a variable, or a variable that is not set', async () => {
        await main(proc(['http', '3000', '--webhook-secret', 'stripe=whsec_abc/+=']))
        expect(exits).toEqual([2])
        expect(err[0]).toContain('--webhook-secret must be <provider>=<VARIABLE>')
        expect(err[0]).not.toContain('whsec_abc')

        await main(proc(['http', '3000', '--webhook-secret', 'stripe=HOPWIRE_TEST_UNSET_SECRET']))
        expect(exits).toEqual([2, 1])
        expect(err[1]).toBe(
            '--webhook-secret names the environment variable HOPWIRE_TEST_UNSET_SECRET, which is not set or empty; set it to the signing secret of your stripe webhook endpoint.'
        )

        await main(proc(['http', '3000', '--webhook-secret', 'stripe=A', '--webhook-secret', 'stripe=B']))
        expect(err[2]).toContain('--webhook-secret names stripe twice')
    })

    it.each([
        [['verify', 'a.json'], 'hopwire verify needs --target <url>'],
        [['chaos', 'a.json', '--target', 'https://example.com'], 'hopwire chaos needs --target <url>'],
        [['snapshot', 'a.json', '--since', 'yesterday'], '--since must be a time such as 30s, 30m, 2h or 1d'],
        [['snapshot', 'a.json', '--last', '0'], '--last must be a number of requests between 1 and 5000'],
        [['snapshot'], 'hopwire snapshot needs the file to write'],
        [['fix', 'a', 'b'], 'Too many arguments; the command is hopwire fix [<exchange-id>]'],
        [['verify', 'a.json', '--target', '3000', '--watch', 'x'], '--watch is not an option of hopwire verify'],
    ])('refuses a wrong command line of the traffic tools: %j', async (argv, sentence) => {
        await main(proc(argv))
        expect(exits).toEqual([2])
        expect(err[0]).toContain(sentence)
    })

    it('says that no tunnel runs when snapshot or fix need one', async () => {
        await main(proc(['snapshot', path.join(dir, 'out.json')]))
        expect(exits).toEqual([1])
        expect(err[0]).toMatch(/hopwire http <port>/)
    })

    it('exits with 1 for a public tunnel without an account or the URL of an edge', async () => {
        await main(proc(['http', '3000', '--public']))

        expect(exits).toEqual([1])
        expect(err).toEqual([
            '--public needs an account: run hopwire login first. For a local edge without a control plane, set HOPWIRE_EDGE_URL and HOPWIRE_DEV_TOKEN to its URL and dev token instead.',
        ])
    })

    it.each([
        ['a usage error', new UsageError('wrong line'), 2, 'wrong line\nRun "hopwire --help" for usage.'],
        ['a failure the user can act on', new HopwireError('The edge is away.'), 1, 'The edge is away.'],
        [
            'an error nobody expected',
            Object.assign(new Error('boom'), { code: 'EBOOM' }),
            1,
            'Hopwire stopped on an unexpected error (EBOOM); run the command again and report the problem if it happens again.',
        ],
    ])('maps %s to its exit code', async (_label, failure, code, line) => {
        await main(proc([], { load: async () => ({ run: () => Promise.reject(failure) }) }))

        expect(exits).toEqual([code])
        expect(err).toEqual([line])
    })

    it('hands a terminal the sentence and a hint of its own, and the plain line to everyone else', async () => {
        const failures: Array<[string, string | null]> = []
        const failure = (message: string, hint: string | null): void => {
            failures.push([message, hint])
        }
        const failing = (error: Error) => ({ load: async () => ({ run: () => Promise.reject(error) }), failure })

        await main(proc([], failing(new UsageError('wrong line'))))
        await main(proc([], failing(new HopwireError('The edge is away.'))))
        await main(proc([], failing(new Error('boom'))))

        expect(failures).toEqual([
            ['wrong line', 'Run "hopwire --help" for usage.'],
            ['The edge is away.', 'Troubleshooting: https://hopwire.to/docs/troubleshooting'],
            [expect.stringContaining('unexpected error'), null],
        ])
        expect(exits).toEqual([2, 1, 1])
        expect(err).toEqual([])
    })

    it('tells the terminal what a command left running, and the exchanges it shows', async () => {
        const started: unknown[] = []
        const running = { kind: 'connect' as const, url: 'http://x', peerKey: 'k', close: () => Promise.resolve() }
        const exchange = (): void => {}
        let handed: unknown = null

        await main(
            proc(['connect'], {
                started: (entry) => started.push(entry),
                exchange,
                load: async () => ({
                    run: (_argv, io) => {
                        handed = io.exchange
                        return Promise.resolve(running)
                    },
                }),
            })
        )

        expect(started).toEqual([running])
        expect(handed).toBe(exchange)
    })

    it('leaves the exit to the process when the command is done', async () => {
        await main(proc(['--version']))

        expect(exits).toEqual([])
        expect(out).toHaveLength(1)
        expect(out[0]).toMatch(/^\d+\.\d+\.\d+/)
        expect(err).toEqual([])
    })

    it('hands the arguments, the environment and the prompt to the command', async () => {
        const seen: unknown[] = []
        const promptSecret = (): Promise<string> => Promise.resolve('')

        await main(
            proc(['id', '--data-dir', 'x'], {
                promptSecret,
                load: async () => ({
                    run: (argv, io) => {
                        seen.push(argv, io.env, io.promptSecret, io.signal?.aborted)
                        io.print('printed')
                        return Promise.resolve(null)
                    },
                }),
            })
        )

        expect(seen).toEqual([['id', '--data-dir', 'x'], { HOPWIRE_HOME: dir }, promptSecret, false])
        expect(out).toEqual(['printed'])
        expect(exits).toEqual([])
    })

    it('closes a running tunnel on SIGINT and exits with 0', async () => {
        await main(proc(['http', '3000', '--listen', '0', '--no-inspect']))
        const entry = /(http:\/\/127\.0\.0\.1:\d+) ->/.exec(out.join('\n'))?.[1] ?? ''
        // Answered by the tunnel, whatever listens on the port behind it
        expect((await fetch(entry)).status).toBeGreaterThanOrEqual(200)

        for (const listener of listeners.SIGINT) {
            listener()
        }
        while (exits.length === 0) {
            await new Promise((resolve) => setTimeout(resolve, 10))
        }

        expect(exits).toEqual([0])
        expect(err).toEqual([])
        await expect(fetch(entry)).rejects.toThrow()
    })

    it('starts a tunnel again with other settings, and as it was when that start fails', async () => {
        let restart: Parameters<NonNullable<MainProcess['started']>>[1] | undefined
        let first: unknown
        await main(
            proc(['http', '3000', '--listen', '0', '--inspect', '0', '--no-agent'], {
                started: (running, again) => {
                    first = running
                    restart = again
                },
            })
        )
        expect(restart).toBeDefined()
        if (restart === undefined) {
            return
        }
        const before = { share: false, team: false, relay: false, allow: [], websocket: true, agent: false }
        const service = {
            name: 'default',
            target: 'http://127.0.0.1:3000',
            public: false,
            subdomain: null,
            basicAuth: null,
            logs: [],
        }
        const services = [service]

        const changed = await restart({ ...before, websocket: false, services })
        expect(changed.problem).toBeNull()
        expect(changed.running).not.toBe(first)
        expect(changed.running.kind === 'http' && changed.running.settings?.current.websocket).toBe(false)

        // A new name is the name of the service of the tunnel that runs now
        const renamed = await restart({ ...before, websocket: false, services: [{ ...service, name: 'my api' }] })
        expect(renamed.problem).toBeNull()
        expect(renamed.running.kind === 'http' && renamed.running.settings?.current.services[0]?.name).toBe('my api')
        await restart({ ...before, websocket: false, services })

        // No account on this data directory: the public tunnel does not start, the tunnel runs on as it was
        const refused = await restart({ ...before, websocket: false, services: [{ ...service, public: true }] })
        expect(refused.problem).toContain('--public needs an account')
        expect(refused.running.kind === 'http' && refused.running.settings?.current).toMatchObject({
            websocket: false,
            services,
        })
        expect(out.filter((line) => line.startsWith('Mode '))).toHaveLength(5)
        expect(err).toEqual([])

        // The process follows the tunnel that runs now
        listeners.SIGINT.forEach((listener) => listener())
        await expect.poll(() => exits).toEqual([0])
    })
})
