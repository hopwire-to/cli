import { mkdtemp, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { readAccount } from '../src/account.js'
import { openBrowser } from '../src/browser.js'
import { run, type CliIo } from '../src/cli.js'
import { login } from '../src/commands/login.js'
import { HopwireError, UsageError } from '../src/errors.js'
import { FakeControlPlane, apiToken, type ControlPlaneRequest } from './control-plane.js'

const DEVICE_CODE = 'D'.repeat(40)
const USER_CODE = 'BCDF-GHJK'

/**
 * The browser login of `hopwire login`: the fake control plane answers the two requests of the login (start, poll) the
 * way the Laravel API does, and its account knows the token the login hands out.
 */
describe('hopwire login through the browser', () => {
    let dir: string
    let lines: string[]
    let controlPlane: FakeControlPlane
    let url: string
    let opened: string[]
    /** What each poll answers, in turn; the last one repeats */
    let polls: Array<{ status: number; body: unknown }>
    const token = apiToken('browser')

    const answerLogin = (request: ControlPlaneRequest) => {
        if (request.method === 'POST' && request.path === '/api/v1/cli-logins') {
            return {
                status: 201,
                body: JSON.stringify({ deviceCode: DEVICE_CODE, userCode: USER_CODE, expiresIn: 600, interval: 5 }),
            }
        }
        if (request.method === 'POST' && request.path === '/api/v1/cli-logins/token') {
            const next = polls.length > 1 ? polls.shift() : polls[0]
            return { status: next?.status ?? 500, body: JSON.stringify(next?.body ?? {}) }
        }
        return null
    }

    const io = (extra: Partial<CliIo> = {}): CliIo => ({
        print: (line: string) => lines.push(line),
        env: { HOPWIRE_HOME: dir },
        // a terminal: the browser login needs one
        promptSecret: async () => {
            throw new Error('nothing is asked in the browser login')
        },
        openBrowser: (page: string) => {
            opened.push(page)
            return true
        },
        ...extra,
    })

    /** The polls of the CLI, without waiting the seconds between them */
    const quick = (options: Parameters<typeof login>[0]) => login({ ...options, wait: async () => {} })

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-login-browser-test-'))
        lines = []
        opened = []
        polls = [
            { status: 202, body: { status: 'pending' } },
            { status: 202, body: { status: 'pending' } },
            { status: 200, body: { token } },
        ]
        controlPlane = new FakeControlPlane()
        controlPlane.account(token, 'ada@example.com')
        controlPlane.override = answerLogin
        url = await controlPlane.start()
    })

    afterEach(async () => {
        await controlPlane.stop()
        await rm(dir, { recursive: true, force: true })
    })

    const options = (extra: Partial<Parameters<typeof login>[0]> = {}): Parameters<typeof login>[0] => ({
        dataDir: dir,
        apiUrl: new URL(url),
        token: undefined,
        promptSecret: io().promptSecret,
        openBrowser: io().openBrowser,
        print: (line) => lines.push(line),
        ...extra,
    })

    it('shows the code, opens the page, waits for the approval and stores the token it gets', async () => {
        await quick(options())

        expect(opened).toEqual([`${url}/cli-login`])
        expect(lines.slice(0, 4)).toEqual([
            `Sign in      ${url}/cli-login`,
            `Code         ${USER_CODE} (type it on that page; it works for 10 minutes)`,
            'Browser      opened; sign in if asked, type the code and approve',
            'Waiting      for the approval (Ctrl+C stops; hopwire login --token pastes a token instead)',
        ])
        expect(lines[4]).toBe(`Logged in    ada@example.com at ${url}`)
        expect(lines.join('\n')).not.toContain(token)
        expect(lines.join('\n')).not.toContain(DEVICE_CODE)
        expect((await readAccount(dir))?.apiToken).toBe(token)

        // started once, asked until approved, then checked like a pasted token
        expect(controlPlane.requests.map(({ method, path: asked }) => `${method} ${asked}`)).toEqual([
            'POST /api/v1/cli-logins',
            'POST /api/v1/cli-logins/token',
            'POST /api/v1/cli-logins/token',
            'POST /api/v1/cli-logins/token',
            'GET /api/v1/me',
        ])
        // the login requests carry no token, and the device code travels in the body only
        const [start, poll] = controlPlane.requests
        expect(start?.authorization).toBeUndefined()
        expect(poll?.authorization).toBeUndefined()
        expect(JSON.parse(poll?.body ?? '')).toEqual({ deviceCode: DEVICE_CODE })
    })

    it('opens nothing with --no-browser and says so', async () => {
        await quick(options({ noBrowser: true }))

        expect(opened).toEqual([])
        expect(lines[2]).toBe(
            'Browser      not opened; open the page on any device, sign in, type the code and approve'
        )
        expect((await readAccount(dir))?.apiToken).toBe(token)
    })

    it('says so when the page could not be opened', async () => {
        await quick(options({ openBrowser: () => false }))

        expect(lines[2]).toBe(
            'Browser      not opened; open the page on any device, sign in, type the code and approve'
        )
    })

    it('stops with a sentence and stores nothing when the login is denied', async () => {
        polls = [{ status: 403, body: { error: 'login_denied', message: 'This login was denied in the browser.' } }]

        await expect(quick(options())).rejects.toThrow('The login was denied in the browser; nothing was stored.')
        expect(await readdir(dir)).toEqual([])
    })

    it('stops when the code expired', async () => {
        polls = [
            { status: 410, body: { error: 'login_expired', message: 'This login has expired or was already used.' } },
        ]

        await expect(quick(options())).rejects.toThrow(
            'The code expired before the CLI got its token, or was already used; run hopwire login again.'
        )
    })

    it('stops when the code runs out while nobody approves it', async () => {
        polls = [{ status: 202, body: { status: 'pending' } }]
        let now = 1_000_000
        const realNow = Date.now
        Date.now = () => now
        try {
            const failure = login({
                ...options(),
                wait: async () => {
                    now += 60_000
                },
            })
            await expect(failure).rejects.toThrow('The code expired before it was approved; run hopwire login again.')
        } finally {
            Date.now = realNow
        }
        // ten minutes, one question a minute in this test
        expect(controlPlane.requests.filter(({ path: asked }) => asked === '/api/v1/cli-logins/token')).toHaveLength(10)
    })

    it('passes on the sentence of the control plane for the token limit and a suspension', async () => {
        polls = [
            {
                status: 409,
                body: {
                    error: 'api_token_limit',
                    message: 'You already have as many working API tokens as anyone may.',
                },
            },
        ]
        await expect(quick(options())).rejects.toThrow(
            'You already have as many working API tokens as anyone may (api_token_limit)'
        )
    })

    it('asks more slowly when it is told to (429), and goes on', async () => {
        polls = [
            { status: 429, body: { error: 'rate_limited', message: 'Too many requests.' } },
            { status: 200, body: { token } },
        ]
        const waits: number[] = []

        await login({ ...options(), wait: async (ms) => void waits.push(ms) })

        expect(waits).toEqual([5_000, 10_000])
        expect((await readAccount(dir))?.apiToken).toBe(token)
    })

    it('stops waiting when the process is told to stop', async () => {
        polls = [{ status: 202, body: { status: 'pending' } }]
        const controller = new AbortController()

        const pending = login({ ...options(), signal: controller.signal })
        await expect.poll(() => lines.length).toBe(4)
        controller.abort()

        await expect(pending).rejects.toBe(controller.signal.reason)
        expect(await readdir(dir)).toEqual([])
    })

    it('names --token when the control plane offers no browser login', async () => {
        controlPlane.override = (request) =>
            request.path === '/api/v1/cli-logins' ? { status: 404, body: '{"message":"Not Found"}' } : null

        await expect(quick(options())).rejects.toThrow(
            `The control plane at ${url} offers no browser login (404); create an API token on its API tokens page and run hopwire login --token to paste it.`
        )
    })

    it('refuses a token the control plane hands out that is not one', async () => {
        polls = [{ status: 200, body: { token: 'not-a-token' } }]

        const failure = (await quick(options()).catch((error: unknown) => error)) as Error
        expect(failure).toBeInstanceOf(HopwireError)
        expect(failure.message).not.toContain('not-a-token')
        expect(await readdir(dir)).toEqual([])
    })

    it('is what hopwire login does without --token and without HOPWIRE_TOKEN', async () => {
        polls = [{ status: 200, body: { token } }]
        // the wait between questions is real here: the first one comes after the interval the control plane named
        controlPlane.override = (request) =>
            request.path === '/api/v1/cli-logins'
                ? {
                      status: 201,
                      body: JSON.stringify({
                          deviceCode: DEVICE_CODE,
                          userCode: USER_CODE,
                          expiresIn: 600,
                          interval: 1,
                      }),
                  }
                : answerLogin(request)

        await run(['login', '--api', url], io())

        expect(opened).toEqual([`${url}/cli-login`])
        expect((await readAccount(dir))?.apiToken).toBe(token)
    })

    it('refuses a value after --token without repeating it', async () => {
        const failure = (await run(['login', '--token', token, '--api', url], io()).catch(
            (error: unknown) => error
        )) as Error

        expect(failure).toBeInstanceOf(UsageError)
        expect(failure.message).toBe(
            '--token takes no value: hopwire login --token asks for the token without showing it, or set HOPWIRE_TOKEN'
        )
        expect(controlPlane.requests).toEqual([])
    })
})

describe('openBrowser', () => {
    it('opens nothing over SSH without a display, on Linux without one, or for anything but a web page', () => {
        expect(openBrowser('https://hopwire.to/cli-login', { SSH_CONNECTION: '1 2 3 4' }, 'darwin')).toBe(false)
        expect(openBrowser('https://hopwire.to/cli-login', {}, 'linux')).toBe(false)
        expect(openBrowser('file:///etc/passwd', { DISPLAY: ':0' }, 'darwin')).toBe(false)
    })
})
