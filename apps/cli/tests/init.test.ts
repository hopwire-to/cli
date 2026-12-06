import { execFileSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { writeAccount } from '../src/account.js'
import { run } from '../src/cli.js'
import { NO_TERMINAL, detectPort } from '../src/commands/init.js'
import { renderConfig } from '../src/config-template.js'
import { AGENT_SETUP_COMMAND } from '../src/help.js'
import { parseConfig } from '../src/config.js'
import { HopwireError, UsageError } from '../src/errors.js'
import { main } from '../src/main.js'
import { promptLine, type PromptInput } from '../src/prompt.js'
import { apiToken } from './control-plane.js'

/** The last line of every hopwire init: how a coding agent gets to the traffic (the command itself is in help.ts). */
const AGENT_LINE = `Agent        ${AGENT_SETUP_COMMAND} lets your coding agent read and replay the traffic, hopwire skill install tells it when; other agents: https://hopwire.to/docs/coding-agents`

/** A terminal for the real promptLine: each question is answered with the next scripted line. */
class ScriptedTerminal extends EventEmitter implements PromptInput {
    isTTY = true
    setRawMode(): void {}
    setEncoding(): void {}
    resume(): void {}
    pause(): void {}
}

const CTRL_C = '\u0003'

describe('hopwire init', () => {
    let dir: string
    let dataDir: string
    let stdout: string[]
    let stderr: string[]
    let questions: string[]
    let answers: string[]

    const promptLineIo = (question: string, signal?: AbortSignal): Promise<string> => {
        questions.push(question)
        const terminal = new ScriptedTerminal()
        const asked = promptLine(question, terminal, { write: () => {} }, signal)
        const answer = answers.shift()
        if (answer === undefined) {
            throw new Error(`No scripted answer for: ${question}`)
        }
        terminal.emit('data', answer === CTRL_C ? CTRL_C : `${answer}\r`)
        return asked
    }

    const io = (terminal = true) => ({
        print: (line: string) => stdout.push(line),
        notice: (line: string) => stderr.push(line),
        env: { HOPWIRE_HOME: dataDir },
        cwd: dir,
        promptLine: terminal ? promptLineIo : undefined,
    })

    const file = (name = 'hopwire.yaml'): string => path.join(dir, name)
    const written = (name = 'hopwire.yaml'): Promise<string> => readFile(file(name), 'utf8')
    const exists = (name = 'hopwire.yaml'): Promise<boolean> =>
        readFile(file(name)).then(
            () => true,
            () => false
        )
    /** The lines of a text that are not comments: what a parser reads */
    const uncommented = (text: string): string =>
        text
            .split('\n')
            .filter((line) => !line.trim().startsWith('#'))
            .join('\n')

    const logIn = (edge: string | null = 'wss://edge.example.test'): Promise<void> =>
        writeAccount(
            dataDir,
            { apiToken: apiToken('init'), controlPlaneUrl: new URL('https://control.example.test') },
            edge === null ? null : new URL(edge)
        )

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-init-test-'))
        dataDir = path.join(dir, '.data')
        stdout = []
        stderr = []
        questions = []
        answers = []
    })

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true })
    })

    it('(1) writes one private service web on the port of .env when every question is answered with Enter', async () => {
        await writeFile(path.join(dir, '.env'), 'APP_NAME=demo\nPORT=3000\n')
        answers = ['', '', '', '', '']

        await run(['init'], io())

        expect(questions).toEqual([
            'Name of the service [web] ',
            'Port or URL of the service on this machine [3000] ',
            'Log file to show next to the traffic (empty for none) ',
            'Another service? [y/N] ',
            'Share with teammates over P2P (hopwire watch, hopwire connect)? [y/N] ',
        ])
        const config = parseConfig(await written())
        expect(config.services).toEqual([
            {
                name: 'web',
                local: new URL('http://127.0.0.1:3000'),
                public: false,
                subdomain: null,
                basicAuth: null,
                logs: [],
                webhooks: [],
            },
        ])
        expect(config.share).toBe(false)
        expect(config.edgeUrl).toBeNull()
        expect(config.controlPlaneUrl).toBeNull()
        expect(stdout).toEqual(['Wrote        hopwire.yaml (1 service: web)', 'Next         hopwire up', AGENT_LINE])
    })

    it('(2) takes edge.url and controlPlane.url of a public service from the account', async () => {
        await logIn()
        answers = ['api', '8080', 'y', 'demo-api', '', '', '']

        await run(['init'], io())

        expect(questions).toContain('Serve it under a public URL? [y/N] ')
        const text = await written()
        const config = parseConfig(text)
        expect(config.edgeUrl?.origin).toBe('wss://edge.example.test')
        expect(config.controlPlaneUrl?.origin).toBe('https://control.example.test')
        expect(config.services).toEqual([
            {
                name: 'api',
                local: new URL('http://127.0.0.1:8080'),
                public: true,
                subdomain: 'demo-api',
                basicAuth: null,
                logs: [],
                webhooks: [],
            },
        ])
        // The API token never goes into the file
        expect(text).not.toContain(apiToken('init'))
    })

    it('(3) does not ask about a public URL without a login and names hopwire login', async () => {
        answers = ['web', '3000', '', 'n', 'n']

        await run(['init'], io())

        expect(questions.some((question) => question.includes('public URL'))).toBe(false)
        expect(stderr).toEqual([
            'Public URLs need an account: run hopwire login, then hopwire init again or set public: true in the file.',
        ])
    })

    it('says when the account names no edge yet and keeps the service private', async () => {
        await logIn(null)
        answers = ['web', '3000', '', 'n', 'n']

        await run(['init'], io())

        expect(questions.some((question) => question.includes('public URL'))).toBe(false)
        expect(stderr[0]).toContain('names no edge yet')
        expect(parseConfig(await written()).services[0]?.public).toBe(false)
    })

    it('(4) refuses an existing hopwire.yaml and leaves it byte for byte the same', async () => {
        const before = 'version: 1\nservices: { web: { local: "http://127.0.0.1:1" } }\n# mine\n'
        await writeFile(file(), before)

        for (const argv of [['init'], ['init', '--service', 'web=3000', '--yes']]) {
            const failure = await run(argv, io()).catch((error: unknown) => error)
            expect(failure).toBeInstanceOf(HopwireError)
            expect((failure as Error).message).toBe(
                'hopwire.yaml already exists; edit it, or remove it and run hopwire init again.'
            )
        }
        expect(questions).toEqual([])
        expect(await written()).toBe(before)
    })

    it('(5) refuses --public without a login and writes nothing', async () => {
        const failure = await run(['init', '--service', 'api=8080', '--public', 'api', '--yes'], io(false)).catch(
            (error: unknown) => error
        )

        expect(failure).toBeInstanceOf(HopwireError)
        expect((failure as Error).message).toBe(
            '--public needs an account: run hopwire login first; nothing was written.'
        )
        expect(await exists()).toBe(false)
    })

    it('takes the edge and control plane of the profile --profile names, before the option or after the command', async () => {
        await logIn('wss://edge.example.test')
        await writeAccount(
            { dataDir, profile: 'acme' },
            { apiToken: apiToken('acme'), controlPlaneUrl: new URL('https://acme-control.example.test') },
            new URL('wss://acme-edge.example.test')
        )
        await run(['use', 'default'], io(false))

        await run(['--profile', 'acme', 'init', '--service', 'api=8080', '--public', 'api', '--yes'], io(false))

        const config = parseConfig(await written())
        expect(config.edgeUrl?.origin).toBe('wss://acme-edge.example.test')
        expect(config.controlPlaneUrl?.origin).toBe('https://acme-control.example.test')
        await expect(
            run(
                [
                    'init',
                    '--config',
                    'other.yaml',
                    '--profile',
                    'nope',
                    '--service',
                    'api=8080',
                    '--public',
                    'api',
                    '--yes',
                ],
                io(false)
            )
        ).rejects.toThrow('There is no profile "nope" on this machine')
    })

    it('(6) with --yes a PORT in .env does not change what is written', async () => {
        await run(['init', '--service', 'web=4000', '--yes'], io(false))
        const without = await written()
        await rm(file())
        await writeFile(path.join(dir, '.env'), 'PORT=3000\n')

        await run(['init', '--service', 'web=4000', '--yes'], io(false))

        expect(await written()).toBe(without)
        expect(parseConfig(without).services[0]?.local.origin).toBe('http://127.0.0.1:4000')
    })

    it('(7) without a terminal and without --service: exit 2 and the sentence', async () => {
        const failure = await run(['init'], io(false)).catch((error: unknown) => error)
        expect(failure).toBeInstanceOf(UsageError)
        expect((failure as Error).message).toBe(NO_TERMINAL)

        const errors: string[] = []
        let code: number | null = null
        await main({
            argv: ['init'],
            env: { HOPWIRE_HOME: dataDir },
            print: () => {},
            error: (line) => errors.push(line),
            on: () => {},
            exit: (exitCode) => {
                code = exitCode
            },
        })
        expect(code).toBe(2)
        expect(errors.join('\n')).toContain('There is no terminal to ask on')
        expect(await exists()).toBe(false)
    })

    describe('(8) the Git line', () => {
        const git = (...args: string[]): void => {
            execFileSync('git', args, { cwd: dir, stdio: 'ignore' })
        }
        const gitLine = (): string | undefined => stdout.find((line) => line.startsWith('Git '))

        it('appears in a git work tree that does not ignore the file', async () => {
            git('init', '-q')

            await run(['init', '--service', 'web=3000', '--yes'], io(false))

            expect(gitLine()).toBe(
                'Git          hopwire.yaml is not ignored by git; add it to .gitignore before you put a password in auth.basic.'
            )
            expect(stdout.at(-2)).toBe('Next         hopwire up')
            expect(stdout.at(-1)).toBe(AGENT_LINE)
        })

        it('does not appear where git ignores the file, and .gitignore is left alone', async () => {
            git('init', '-q')
            await writeFile(path.join(dir, '.gitignore'), 'hopwire.yaml\n')

            await run(['init', '--service', 'web=3000', '--yes'], io(false))

            expect(gitLine()).toBeUndefined()
            expect(await readFile(path.join(dir, '.gitignore'), 'utf8')).toBe('hopwire.yaml\n')
        })

        it('does not appear outside a git work tree', async () => {
            // GIT_CEILING_DIRECTORIES is not needed: the temporary directory of the tests is in no work tree, which
            // this checks first
            const inside = (() => {
                try {
                    execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: dir, stdio: 'ignore' })
                    return true
                } catch {
                    return false
                }
            })()
            if (inside) {
                return
            }

            await run(['init', '--service', 'web=3000', '--yes'], io(false))

            expect(gitLine()).toBeUndefined()
        })
    })

    it('(9) writes nothing when Ctrl-C ends a question halfway', async () => {
        answers = ['web', CTRL_C]

        const failure = await run(['init'], io()).catch((error: unknown) => error)

        expect(failure).toBeInstanceOf(HopwireError)
        expect((failure as Error).message).toBe('Cancelled; nothing was written.')
        expect(await exists()).toBe(false)
    })

    it('(10) never writes auth.basic outside a comment', async () => {
        await logIn()
        answers = ['api', '8080', 'y', '', '', 'y', 'hooks', '4000', 'y', 'demo-hooks', '', '', 'y', 'y', 'y']

        await run(['init'], io())

        const text = await written()
        expect(text).toContain('#     basic: user:${HOPWIRE_BASIC_AUTH_API}')
        expect(text).toContain('#     basic: user:${HOPWIRE_BASIC_AUTH_HOOKS}')
        expect(uncommented(text)).not.toMatch(/auth|basic/)
        expect(parseConfig(text).services.map((service) => service.basicAuth)).toEqual([null, null])

        // Every variant of the flags too
        await rm(file())
        await run(
            [
                'init',
                '--service',
                'api=8080',
                '--service',
                'web=http://localhost:3000',
                '--public',
                'api',
                '--subdomain',
                'api=demo-api',
                '--share',
                '--team',
                '--allow-agents',
                '--yes',
            ],
            io(false)
        )
        expect(uncommented(await written())).not.toMatch(/auth|basic/)
    })

    it('suggests the Laravel log, writes it relative to the file and asks whether to share its entries (phase 15)', async () => {
        await mkdir(path.join(dir, 'storage', 'logs'), { recursive: true })
        await writeFile(path.join(dir, 'storage', 'logs', 'laravel.log'), '')
        answers = ['web', '3000', '', 'n', 'y', 'y', 'n']

        await run(['init'], io())

        expect(questions).toContain('Log file to show next to the traffic (empty for none) [storage/logs/laravel.log] ')
        expect(questions).toContain('Show the log entries to teammates who watch too? [y/N] ')
        expect(stderr).toContain("Logs often hold secrets and other people's data.")
        const config = parseConfig(await written())
        expect(config.services[0]?.logs).toEqual([{ path: 'storage/logs/laravel.log', name: 'laravel' }])
        expect(config.shareLogs).toBe(true)
    })

    it('writes team and allowAgents from the answers, and relay only as a comment', async () => {
        await logIn()
        answers = ['web', '3000', 'n', '', 'n', 'y', 'y', 'y']

        await run(['init'], io())

        expect(stderr).toContain("What a teammate's coding agent reads goes to its model provider.")
        const text = await written()
        const config = parseConfig(text)
        expect(config.share).toBe(true)
        expect(config.team).toBe(true)
        expect(config.allowAgents).toBe(true)
        expect(config.relay).toBe(false)
        expect(text).toContain('    # relay: true')
        // A private file names no edge or control plane
        expect(config.edgeUrl).toBeNull()
    })

    it('asks again after an answer the format does not take', async () => {
        answers = ['', 'http://example.com:3000', '70000', '3000', '', 'maybe', 'y', 'web', 'api', '8080', '', 'n', 'n']

        await run(['init'], io())

        expect(stderr).toEqual([
            'Give a port, for example 3000, or an http URL on this machine without a path, for example http://127.0.0.1:3000.',
            'Give a port, for example 3000, or an http URL on this machine without a path, for example http://127.0.0.1:3000.',
            'Public URLs need an account: run hopwire login, then hopwire init again or set public: true in the file.',
            'Answer y or n.',
            'There is a service web already; give each service its own name.',
        ])
        expect(parseConfig(await written()).services.map((service) => service.name)).toEqual(['web', 'api'])
    })

    it('writes the file named with --config and names it in the Next line', async () => {
        await mkdir(path.join(dir, 'config'))

        await run(['init', '--config', 'config/dev.yaml', '--service', 'web=3000', '--yes'], io(false))

        expect(parseConfig(await written('config/dev.yaml')).services).toHaveLength(1)
        expect(stdout[0]).toBe('Wrote        config/dev.yaml (1 service: web)')
        expect(stdout.at(-2)).toBe('Next         hopwire up --config config/dev.yaml')
        expect(stdout.at(-1)).toBe(AGENT_LINE)
    })

    describe('refuses flags that do not fit, before anything is written', () => {
        const refusals: Array<[string[], string]> = [
            [['--service', 'web=3000'], 'only work together with --yes'],
            [['--yes'], 'needs at least one --service'],
            [['--service', 'web', '--yes'], '--service must be name=port or name=url'],
            [['--service', 'web=http://example.com', '--yes'], 'needs a port or an http URL on this machine'],
            [['--service', 'web=3000', '--service', 'web=4000', '--yes'], 'is given twice'],
            [['--service', 'web=3000', '--public', 'api', '--yes'], '--public api names no service'],
            [['--service', 'web=3000', '--subdomain', 'web=demo', '--yes'], 'only works together with --public web'],
            [['--service', 'web=3000', '--team', '--yes'], '--team only works together with --share'],
            [['--service', 'web=3000', '--allow-agents', '--yes'], '--allow-agents only works together with --share'],
            [['--service', 'web=3000', '--port', '1', '--yes'], '--port is not an option of hopwire init'],
            [['extra', '--service', 'web=3000', '--yes'], 'Too many arguments'],
        ]
        for (const [argv, sentence] of refusals) {
            it(argv.join(' '), async () => {
                const failure = await run(['init', ...argv], io(false)).catch((error: unknown) => error)
                expect(failure).toBeInstanceOf(UsageError)
                expect((failure as Error).message).toContain(sentence)
                expect(await exists()).toBe(false)
            })
        }

        it('--team without a login', async () => {
            const failure = await run(['init', '--service', 'web=3000', '--share', '--team', '--yes'], io(false)).catch(
                (error: unknown) => error
            )
            expect((failure as Error).message).toContain('--team needs an account')
            expect(await exists()).toBe(false)
        })

        it('a subdomain that is not reservable', async () => {
            await logIn()
            const failure = await run(
                ['init', '--service', 'web=3000', '--public', 'web', '--subdomain', 'web=t-abc', '--yes'],
                io(false)
            ).catch((error: unknown) => error)
            expect((failure as Error).message).toContain('--subdomain must name 3 to 63')
            expect(await exists()).toBe(false)
        })
    })
})

describe('the port suggestion of hopwire init', () => {
    let dir: string

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-init-port-test-'))
    })

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true })
    })

    const manifest = (scripts: Record<string, string>): Promise<void> =>
        writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts }))

    it('finds nothing in an empty directory', async () => {
        expect(await detectPort(dir)).toBeNull()
    })

    it('takes PORT of .env first, quoted or exported', async () => {
        await manifest({ dev: 'vite --port 5173' })
        await writeFile(path.join(dir, '.env'), 'SECRET=x\nexport PORT="8000" # the app\n')
        expect(await detectPort(dir)).toBe(8000)
    })

    it('ignores other keys of .env that end in PORT', async () => {
        await writeFile(path.join(dir, '.env'), 'DB_PORT=5432\n')
        expect(await detectPort(dir)).toBeNull()
    })

    for (const [script, port] of [
        ['vite --port 5173', 5173],
        ['vite --port=5174', 5174],
        ['next dev -p 3001', 3001],
        ['PORT=3002 node server.js', 3002],
    ] as const) {
        it(`reads the dev script "${script}"`, async () => {
            await manifest({ dev: script })
            expect(await detectPort(dir)).toBe(port)
        })
    }

    it('falls back to the start script, and ignores a script without a port', async () => {
        await manifest({ dev: 'vite', start: 'node server.js --port 9000' })
        expect(await detectPort(dir)).toBe(9000)
    })
})

describe('the template of hopwire init', () => {
    it('quotes service names YAML would read as something else', () => {
        const names = ['true', 'null', '8080', 'my app', 'web']
        const text = renderConfig({
            services: names.map((name, index) => ({
                name,
                local: new URL(`http://127.0.0.1:${3000 + index}`),
                public: false,
                subdomain: null,
                logs: [],
            })),
            edgeUrl: null,
            controlPlaneUrl: null,
            share: false,
            team: false,
            allowAgents: false,
            shareLogs: false,
        })
        expect(parseConfig(text).services.map((service) => service.name)).toEqual(names)
    })

    it('keeps the order of hopwire.example.yaml and comments every field that was not asked', () => {
        const text = renderConfig({
            services: [
                { name: 'web', local: new URL('http://127.0.0.1:3000'), public: false, subdomain: null, logs: [] },
            ],
            edgeUrl: null,
            controlPlaneUrl: null,
            share: true,
            team: false,
            allowAgents: false,
            shareLogs: false,
        })
        const keys = text
            .split('\n')
            .map((line) => /^#? ?([a-zA-Z0-9]+):( |$)/.exec(line)?.[1])
            .filter((key): key is string => key !== undefined)
        expect(keys).toEqual(['version', 'inspector', 'agent', 'capture', 'edge', 'controlPlane', 'p2p', 'services'])
        expect(text).toContain('    # allow:')
        expect(text).toContain('    # team: true')
        expect(parseConfig(text).allow).toBeNull()
    })
})
