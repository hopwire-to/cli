import dgram from 'node:dgram'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import createTestnet, { type Testnet } from 'hyperdht/testnet'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PassThrough } from 'node:stream'
import { MCP_TERMINAL_HINT, UsageError, run, type Running } from '../src/cli.js'
import type { RunningTunnel } from '../src/commands/http.js'
import { HopwireError } from '../src/errors.js'
import { MODE_LOCAL, MODE_P2P } from '../src/output.js'

/** `hopwire http` is what these tests start; anything else is a failure of the test. */
function http(running: Running | null): RunningTunnel {
    if (running?.kind !== 'http') {
        throw new Error('Expected a running hopwire http')
    }
    return running
}

describe('hopwire command line', () => {
    let dir: string
    let lines: string[]
    const io = () => ({ print: (line: string) => lines.push(line), env: { HOPWIRE_HOME: dir } })

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-cli-test-'))
        lines = []
    })

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true })
    })

    it('prints the full reference for hopwire help --all', async () => {
        expect(await run(['help', '--all'], io())).toBeNull()
        expect(lines.join('\n')).toContain('hopwire http <port>')
        expect(lines.join('\n')).toContain('hopwire up')
        expect(lines.join('\n')).toContain('hopwire id')
        expect(lines.join('\n')).toContain('hopwire connect <peer-key>')
        expect(lines.join('\n')).toContain('hopwire watch <log-key>')
        // The claim of private mode, word for word
        expect(lines.join('\n')).toContain(
            'no account, no servers of ours, end-to-end encrypted between you and the teammates you choose'
        )
    })

    it('tells a person who starts hopwire mcp on a terminal that it waits, on standard error only', async () => {
        const notices: string[] = []
        const start = async (terminal: boolean): Promise<void> => {
            const input = Object.assign(new PassThrough(), { isTTY: terminal })
            const running = await run(['mcp'], { ...io(), notice: (line) => notices.push(line), input: () => input })
            await running?.close()
        }

        await start(false)
        expect(notices).toEqual([])

        await start(true)
        expect(notices).toEqual([MCP_TERMINAL_HINT])
        expect(MCP_TERMINAL_HINT).toContain('hopwire http 3000')
        expect(MCP_TERMINAL_HINT).toContain('claude mcp add hopwire -- hopwire mcp')
        expect(MCP_TERMINAL_HINT).toContain('https://hopwire.to/docs/coding-agents')
        expect(MCP_TERMINAL_HINT).toContain('Press Ctrl+C to stop.')
        // Standard output carries JSON-RPC and nothing else
        expect(lines).toEqual([])
    })

    it('prints the version of the package for --version, with or without a command', async () => {
        const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as {
            version: string
        }

        expect(await run(['--version'], io())).toBeNull()
        expect(await run(['http', '3000', '--version'], io())).toBeNull()
        expect(lines).toEqual([manifest.version, manifest.version])
        expect(manifest.version).toMatch(/^\d+\.\d+\.\d+/)
    })

    it('prints usage that names every global option', async () => {
        expect(await run(['help', '--all'], io())).toBeNull()
        expect(lines.join('\n')).toContain('--data-dir <path>')
        expect(lines.join('\n')).toContain('-h, --help')
        expect(lines.join('\n')).toContain('--version')
    })

    it.each([
        ['an unknown command', ['serve']],
        ['a missing port', ['http']],
        ['a port that is not a number', ['http', 'abc']],
        ['an unknown option', ['http', '3000', '--nope']],
        ['--subdomain without --public', ['http', '3000', '--subdomain', 'my-app']],
        ['a subdomain in upper case', ['http', '3000', '--public', '--subdomain', 'MyApp']],
        ['a subdomain of two characters', ['http', '3000', '--public', '--subdomain', 'ab']],
        ['a subdomain that ends with a hyphen', ['http', '3000', '--public', '--subdomain', 'my-app-']],
        ['a subdomain in the space of random names', ['http', '3000', '--public', '--subdomain', 't-mine']],
        ['a reserved subdomain', ['http', '3000', '--public', '--subdomain', 'www']],
        ['--public on another command', ['watch', 'a'.repeat(64), '--public']],
        ['--allow without --share', ['http', '3000', '--allow', 'a'.repeat(64)]],
        ['an --allow that is not a public key', ['http', '3000', '--share', '--allow', 'abc']],
        ['a second positional argument', ['http', '3000', '3001']],
        ['an option of another command', ['http', '3000', '--replay-target', 'http://127.0.0.1:3000']],
        ['connect without a peer key', ['connect', '--port', '5000']],
        ['connect with a key that is too short', ['connect', 'abc', '--port', '5000']],
        ['connect with an empty secret', ['connect', `${'a'.repeat(64)}.`, '--port', '5000']],
        [
            'connect with a secret that is too short',
            ['connect', `${'a'.repeat(64)}.${'0'.repeat(31)}`, '--port', '5000'],
        ],
        [
            'connect with a secret that is not hexadecimal',
            ['connect', `${'a'.repeat(64)}.${'z'.repeat(32)}`, '--port', '5000'],
        ],
        ['connect without --port', ['connect', 'a'.repeat(64)]],
        ['connect with a port that is not a number', ['connect', 'a'.repeat(64), '--port', 'x']],
        ['connect with an empty --service', ['connect', 'a'.repeat(64), '--port', '0', '--service', '']],
        ['connect with --share', ['connect', 'a'.repeat(64), '--port', '0', '--share']],
        [
            'connect with an --allow-host that is no host name',
            ['connect', 'a'.repeat(64), '--port', '0', '--allow-host', 'http://app.test/'],
        ],
        ['http with --allow-host', ['http', '3000', '--allow-host', 'app.test']],
        [
            'connect with a service name above 255 bytes',
            ['connect', 'a'.repeat(64), '--port', '0', '--service', 'ä'.repeat(128)],
        ],
        ['watch without a log key', ['watch']],
        ['watch with a key that is not hexadecimal', ['watch', 'z'.repeat(64)]],
        ['watch with --no-inspect', ['watch', 'a'.repeat(64), '--no-inspect']],
        ['watch with a replay target that is not a URL', ['watch', 'a'.repeat(64), '--replay-target', '3000']],
        [
            'watch with a replay target on another machine',
            ['watch', 'a'.repeat(64), '--replay-target', 'http://example.com'],
        ],
        [
            'watch with a replay target that has a path',
            ['watch', 'a'.repeat(64), '--replay-target', 'http://127.0.0.1:3000/x'],
        ],
        ['watch with an https replay target', ['watch', 'a'.repeat(64), '--replay-target', 'https://127.0.0.1:3000']],
        ['id with an argument', ['id', 'now']],
        ['id with an option of http', ['id', '--share']],
        ['an inspector port that is not a number', ['http', '3000', '--inspect', 'abc']],
        ['an empty --data-dir', ['http', '3000', '--data-dir', '']],
        ['an empty --data-dir for hopwire id', ['id', '--data-dir', '']],
        ['an empty --name', ['http', '3000', '--name', '']],
        ['a --name above 255 bytes', ['http', '3000', '--name', 'ä'.repeat(128)]],
        ['a --name with a control character', ['http', '3000', '--name', 'api\u001b[2J']],
        ['--inspect together with --no-inspect', ['http', '3000', '--inspect', '0', '--no-inspect']],
        ['--agent together with --no-agent', ['http', '3000', '--agent', '--no-agent']],
        ['--agent together with --no-agent on up', ['up', '--agent', '--no-agent']],
        ['--no-agent on watch', ['watch', 'a'.repeat(64), '--no-agent']],
        ['--allow-agents without --share', ['http', '3000', '--allow-agents']],
        ['--allow-agents on watch', ['watch', 'a'.repeat(64), '--allow-agents']],
    ])('rejects %s', async (_label, argv) => {
        await expect(run(argv, io())).rejects.toBeInstanceOf(UsageError)
    })

    it.each([
        [['http', '3000', '--nope'], '--nope is not an option of hopwire'],
        [['http', '3000', '-x'], '-x is not an option of hopwire'],
        [['http', '3000', '--listen'], '--listen needs a value'],
        [['http', '3000', '--share=yes'], '--share does not take a value'],
        [['http', '--help=1'], '--help does not take a value'],
        [
            ['http', '3000', '--listen', '-1'],
            '--listen needs a value; write --listen=<value> when the value starts with a hyphen',
        ],
    ])('answers %j with one sentence of its own', async (argv, sentence) => {
        const failure = await run(argv, io()).catch((error: unknown) => error)

        expect(failure).toBeInstanceOf(UsageError)
        expect((failure as UsageError).message).toBe(sentence)
    })

    it('takes an empty HOPWIRE_HOME as not set, instead of the working directory', async () => {
        // The default lies in the home directory, which Node reads from HOME
        const home = path.join(dir, 'home')
        const previous = process.env.HOME
        process.env.HOME = home
        try {
            const started = await run(['http', '3000', '--listen', '0', '--no-inspect'], {
                print: (line: string) => lines.push(line),
                env: { HOPWIRE_HOME: '' },
            })
            await http(started).close()
        } finally {
            process.env.HOME = previous
        }

        expect(await readdir(path.join(home, '.hopwire'))).toEqual(['run', 'store'])
    })

    it('starts a tunnel on a free loopback port and stores the log under HOPWIRE_HOME', async () => {
        const tunnel = http(await run(['http', '3000', '--listen', '0', '--no-inspect'], io()))

        try {
            expect(tunnel.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
            expect(tunnel.logKey).toMatch(/^[0-9a-f]{64}$/)
            expect(tunnel.inspectorUrl).toBeNull()
            expect(tunnel.peerKey).toBeNull()
            expect(lines[0]).toBe(MODE_LOCAL)
            expect(lines[1]).toContain('-> http://127.0.0.1:3000')
            expect(lines.join('\n')).not.toContain('Inspector')
            // Without --share there is no identity: only the store and the record of the running tunnel
            expect((await readdir(dir)).sort()).toEqual(['holder.json', 'run', 'store'])
        } finally {
            await tunnel.close()
        }
    })

    it('starts the inspector on its own loopback port and prints its URL', async () => {
        const tunnel = http(await run(['http', '3000', '--listen', '0', '--inspect', '0', '--name', 'api'], io()))

        try {
            // The address may carry a path (the access key of the inspector); its origin is a loopback port
            expect(new URL(tunnel.inspectorUrl ?? '').origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
            expect(tunnel.inspectorUrl).not.toBe(tunnel.url)
            expect(lines).toContain(`Inspector    ${tunnel.inspectorUrl}`)

            const status = await fetch(`${tunnel.inspectorUrl}/api/status`).then((response) => response.json())
            expect(status).toEqual({
                mode: 'private',
                services: [{ name: 'api', target: 'http://127.0.0.1:3000', entryUrl: tunnel.url }],
                replayTarget: 'http://127.0.0.1:3000',
                logKey: tunnel.logKey,
                peerKey: null,
                publicUrls: [],
                watching: false,
            })
        } finally {
            await tunnel.close()
        }
    })

    it('names the data directory and the option when another tunnel holds it', async () => {
        const first = http(await run(['http', '3000', '--listen', '0', '--no-inspect'], io()))

        try {
            const second = run(['http', '3001', '--listen', '0', '--no-inspect'], io())

            await expect(second).rejects.toBeInstanceOf(HopwireError)
            await expect(second).rejects.not.toBeInstanceOf(UsageError)
            await expect(second).rejects.toThrow(
                `The data directory ${dir} is in use by another tunnel; stop that one or choose another directory with --data-dir <path>, or start with --force to stop it.`
            )
            // The holder is this very process, which --force never stops
            await expect(run(['http', '3001', '--listen', '0', '--no-inspect', '--force'], io())).rejects.toThrow(
                'in use by another tunnel that --force cannot identify'
            )

            // The first tunnel is not disturbed and the directory is free again once it stopped
            expect(first.logKey).toMatch(/^[0-9a-f]{64}$/)
        } finally {
            await first.close()
        }

        const third = http(await run(['http', '3001', '--listen', '0', '--no-inspect'], io()))
        await third.close()
        expect(third.logKey).toBe(first.logKey)
    })

    it('names the port and the option when the inspector port is taken', async () => {
        const first = http(await run(['http', '3000', '--listen', '0', '--inspect', '0'], io()))
        const port = new URL(first.inspectorUrl ?? '').port

        try {
            // A second tunnel needs a data directory of its own; the first one holds the lock on the store
            const second = run(
                ['http', '3000', '--listen', '0', '--inspect', port, '--data-dir', path.join(dir, 'second')],
                io()
            )

            await expect(second).rejects.toBeInstanceOf(HopwireError)
            await expect(second).rejects.toThrow(`Port ${port} for the inspector is already in use`)
        } finally {
            await first.close()
        }
    })

    describe('--public', () => {
        const env = (extra: NodeJS.ProcessEnv) => ({
            print: (line: string) => lines.push(line),
            env: { HOPWIRE_HOME: dir, ...extra },
        })
        const argv = ['http', '3000', '--listen', '0', '--no-inspect', '--public']

        it('is described in the usage together with what it needs', async () => {
            await run(['help', '--all'], io())

            expect(lines.join('\n')).toContain('--public')
            expect(lines.join('\n')).toContain('--subdomain <name>')
            expect(lines.join('\n')).toContain('HOPWIRE_EDGE_URL')
            expect(lines.join('\n')).toContain('HOPWIRE_DEV_TOKEN')
        })

        it.each([
            ['no edge URL', { HOPWIRE_DEV_TOKEN: 'dev-token-EXAMPLE' }, /set HOPWIRE_EDGE_URL/],
            [
                'an empty edge URL',
                { HOPWIRE_EDGE_URL: ' ', HOPWIRE_DEV_TOKEN: 'dev-token-EXAMPLE' },
                /set HOPWIRE_EDGE_URL/,
            ],
            [
                'an edge URL that is not a WebSocket URL',
                { HOPWIRE_EDGE_URL: 'http://127.0.0.1:8787', HOPWIRE_DEV_TOKEN: 'dev-token-EXAMPLE' },
                /must be a ws:\/\/ or wss:\/\/ URL without a path/,
            ],
            [
                'an edge URL with a path',
                { HOPWIRE_EDGE_URL: 'ws://127.0.0.1:8787/_hopwire/connect', HOPWIRE_DEV_TOKEN: 'dev-token-EXAMPLE' },
                /must be a ws:\/\/ or wss:\/\/ URL without a path/,
            ],
            [
                'an edge URL with credentials',
                { HOPWIRE_EDGE_URL: 'wss://user:pass@edge.example.com', HOPWIRE_DEV_TOKEN: 'dev-token-EXAMPLE' },
                /must be a ws:\/\/ or wss:\/\/ URL without a path/,
            ],
            [
                'an unencrypted edge URL on another machine',
                { HOPWIRE_EDGE_URL: 'ws://edge.example.com', HOPWIRE_DEV_TOKEN: 'dev-token-EXAMPLE' },
                /must use wss:\/\/ unless the edge runs on this machine/,
            ],
            [
                'neither an account nor a dev token',
                { HOPWIRE_EDGE_URL: 'ws://127.0.0.1:8787' },
                /--public needs an account: run hopwire login first\. .* set HOPWIRE_DEV_TOKEN/,
            ],
            [
                'an empty dev token and no account',
                { HOPWIRE_EDGE_URL: 'ws://127.0.0.1:8787', HOPWIRE_DEV_TOKEN: '' },
                /--public needs an account: run hopwire login/,
            ],
        ])('says what is missing with %s, and starts nothing', async (_label, extra, sentence) => {
            const starting = run(argv, env(extra))

            await expect(starting).rejects.toBeInstanceOf(HopwireError)
            await expect(starting).rejects.not.toBeInstanceOf(UsageError)
            await expect(starting).rejects.toThrow(sentence)
            // Nothing was opened: not even the store exists
            expect(await readdir(dir)).toEqual([])
        })

        it('says that the edge cannot be reached, without the token, and leaves nothing running', async () => {
            // A port nothing listens on: taken and released again
            const probe = (await import('node:net')).createServer().listen(0, '127.0.0.1')
            await new Promise((resolve) => probe.once('listening', resolve))
            const { port } = probe.address() as { port: number }
            await new Promise((resolve) => probe.close(resolve))

            const starting = run(
                argv,
                env({ HOPWIRE_EDGE_URL: `ws://127.0.0.1:${port}`, HOPWIRE_DEV_TOKEN: 'very-secret-dev-token' })
            )

            await expect(starting).rejects.toBeInstanceOf(HopwireError)
            await expect(starting).rejects.toThrow(
                `The edge at ws://127.0.0.1:${port} cannot be reached (ECONNREFUSED)`
            )
            await expect(starting).rejects.not.toThrow(/very-secret-dev-token/)
            expect(lines.join('\n')).not.toContain('very-secret-dev-token')

            // The data directory is free again: the failed start closed its store
            const local = http(await run(['http', '3000', '--listen', '0', '--no-inspect'], io()))
            await local.close()
        })
    })

    it('prints the public key of this machine for hopwire id and keeps it', async () => {
        expect(await run(['id'], io())).toBeNull()
        expect(await run(['id'], io())).toBeNull()
        expect(await run(['id', '--data-dir', path.join(dir, 'other')], io())).toBeNull()

        expect(lines[0]).toMatch(/^[0-9a-f]{64}$/)
        expect(lines[1]).toBe(lines[0])
        expect(lines[2]).toMatch(/^[0-9a-f]{64}$/)
        expect(lines[2]).not.toBe(lines[0])

        // Only the identity is written, for its owner only; no store, no log
        expect(await readdir(dir)).toEqual(['identity.json', 'other'])
        expect((await stat(path.join(dir, 'identity.json'))).mode & 0o777).toBe(0o600)
        expect((await stat(path.join(dir, 'other'))).mode & 0o777).toBe(0o700)
    })

    describe('with HOPWIRE_DHT_BOOTSTRAP pointing at a local testnet', { timeout: 60_000 }, () => {
        let testnet: Testnet
        let bootstrap: string

        beforeEach(async () => {
            testnet = await createTestnet(3)
            bootstrap = testnet.bootstrap.map(({ host, port }) => `${host}:${port}`).join(',')
        })

        afterEach(async () => {
            await testnet.destroy()
        })

        it('shares, connects and watches through the command line', async () => {
            const env = (name: string) => ({
                print: (line: string) => lines.push(`${name}: ${line}`),
                env: { HOPWIRE_HOME: path.join(dir, name), HOPWIRE_DHT_BOOTSTRAP: bootstrap },
            })
            const other = 'c'.repeat(64)
            const running: Array<Running | null> = []

            try {
                expect(await run(['id'], env('b'))).toBeNull()
                const keyOfB = lines[0]?.replace('b: ', '') ?? ''

                const a = http(
                    await run(
                        [
                            'http',
                            '3000',
                            '--listen',
                            '0',
                            '--inspect',
                            '0',
                            '--share',
                            '--allow',
                            other,
                            '--allow',
                            keyOfB,
                        ],
                        env('a')
                    )
                )
                running.push(a)
                expect(lines).toContain(`a: ${MODE_P2P}`)
                expect(lines).toContain(`a: Peer key     ${a.peerKey}`)
                expect(lines.join('\n')).toContain('Only the 2 allowed keys can read it or reach the service.')

                const connected = await run(['connect', a.peerKey ?? '', '--port', '0'], env('b'))
                running.push(connected)
                expect(connected).toMatchObject({ kind: 'connect', peerKey: keyOfB })

                const watching = await run(['watch', a.logKey.toUpperCase(), '--inspect', '0'], env('b'))
                running.push(watching)
                expect(watching).toMatchObject({ kind: 'watch', logKey: a.logKey, peerKey: keyOfB })
                expect(lines).toContain(`b: ${MODE_P2P}`)
                // The testnet answered: no warning about the DHT
                expect(lines.join('\n')).not.toContain('no DHT node answered')
            } finally {
                for (const instance of running.reverse()) {
                    await instance?.close()
                }
            }
        })

        it('says so when no DHT node answers the announcement, and names the relay and public mode', async () => {
            // A port nobody listens on stands for a network that drops the DHT's UDP
            const silent = dgram.createSocket('udp4')
            await new Promise<void>((resolve) => silent.bind(0, '127.0.0.1', resolve))
            const { port } = silent.address()
            try {
                const sharing = http(
                    await run(['http', '3000', '--listen', '0', '--no-inspect', '--share'], {
                        print: (line: string) => lines.push(line),
                        env: { HOPWIRE_HOME: dir, HOPWIRE_DHT_BOOTSTRAP: `127.0.0.1:${port}` },
                    })
                )
                await sharing.close()
            } finally {
                silent.close()
            }

            expect(lines).toContain(
                'Network      no DHT node answered from this network (UDP blocked?), so teammates will not find this machine over P2P. On the Team plan restart with --team --relay; without it, use public mode (--public). hopwire doctor --network says more'
            )
        })

        it('rejects a bootstrap list that is not host:port', async () => {
            const starting = run(['http', '3000', '--listen', '0', '--no-inspect', '--share'], {
                print: () => {},
                env: { HOPWIRE_HOME: dir, HOPWIRE_DHT_BOOTSTRAP: 'localhost' },
            })

            await expect(starting).rejects.toBeInstanceOf(HopwireError)
            await expect(starting).rejects.toThrow('HOPWIRE_DHT_BOOTSTRAP must be a comma-separated list of host:port')
        })
    })
})
