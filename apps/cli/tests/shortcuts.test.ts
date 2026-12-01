import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import type { CapturedExchange } from '@hopwire/protocol'
import type { Running } from '../src/cli.js'
import {
    KEYS_HELP,
    copyToClipboard,
    keysOf,
    replayThroughInspector,
    shortcutTarget,
    startShortcuts,
    type KeyInput,
    type ShortcutActions,
} from '../src/shortcuts.js'

/** A terminal's input that a test types into. */
class FakeKeys implements KeyInput {
    isTTY = true
    raw: boolean[] = []
    private listeners: Array<(chunk: string) => void> = []
    setRawMode(mode: boolean): void {
        this.raw.push(mode)
    }
    setEncoding(): void {}
    resume(): void {}
    pause(): void {}
    on(_event: 'data', listener: (chunk: string) => void): void {
        this.listeners.push(listener)
    }
    off(_event: 'data', listener: (chunk: string) => void): void {
        this.listeners = this.listeners.filter((entry) => entry !== listener)
    }
    type(text: string): void {
        for (const listener of this.listeners) {
            listener(text)
        }
    }
    get listening(): number {
        return this.listeners.length
    }
}

const EXCHANGE: CapturedExchange = {
    id: 'ex/1',
    timestamp: 1,
    serviceName: 'default',
    source: 'local',
    request: { method: 'POST', path: '/hooks', headers: [], bodyBase64: '', bodyTruncated: false },
    response: { status: 200, headers: [], bodyBase64: '', bodyTruncated: false, durationMs: 1 },
}

function setup(overrides: Partial<ShortcutActions> = {}) {
    const keys = new FakeKeys()
    const said: Array<[string, boolean]> = []
    const calls: string[] = []
    const actions: ShortcutActions = {
        target: {
            inspectorUrl: 'http://127.0.0.1:4040/key',
            publicUrl: 'https://demo.hwr.sh',
            entry: () => 'http://127.0.0.1:4041',
        },
        lastExchange: () => EXCHANGE,
        say: (text, problem = false) => said.push([text, problem]),
        openBrowser: (url) => {
            calls.push(`open ${url}`)
            return true
        },
        copy: (text) => {
            calls.push(`copy ${text}`)
            return Promise.resolve('copied')
        },
        replay: (url, exchange) => {
            calls.push(`replay ${url} ${exchange.id}`)
            return Promise.resolve(null)
        },
        interrupt: () => calls.push('interrupt'),
        ...overrides,
    }
    const stop = startShortcuts(keys, actions)
    return { keys, said, calls, stop }
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

describe('the keys of a running tunnel', () => {
    it('opens the inspector, copies the public URL and replays the last request', async () => {
        const { keys, said, calls } = setup()

        keys.type('o')
        keys.type('c')
        keys.type('r')
        await settle()

        expect(calls).toEqual([
            'open http://127.0.0.1:4040/key/',
            'copy https://demo.hwr.sh',
            'replay http://127.0.0.1:4040/key ex/1',
        ])
        expect(said).toEqual([
            ['Opened the inspector in your browser.', false],
            ['Copied https://demo.hwr.sh', false],
        ])
    })

    it('stops on q and on Ctrl+C, which raw mode hands over as a key', () => {
        const { keys, calls } = setup()
        keys.type('q')
        keys.type('\u0003')
        expect(calls).toEqual(['interrupt', 'interrupt'])
    })

    it('says why a key does nothing', async () => {
        const { keys, said } = setup({
            target: { inspectorUrl: null, publicUrl: null, entry: () => null },
            lastExchange: () => null,
        })
        keys.type('o')
        keys.type('c')
        keys.type('r')
        await settle()

        expect(said.map(([, problem]) => problem)).toEqual([true, true, true])
        expect(said[1]?.[0]).toBe('This tunnel has no public URL.')
    })

    it('reports a replay the inspector refused, and names the address when no browser opens', async () => {
        const { keys, said } = setup({
            replay: () => Promise.resolve('There is no replay target for this exchange'),
            openBrowser: () => false,
            lastExchange: () => EXCHANGE,
        })
        keys.type('r')
        keys.type('o')
        await settle()

        expect(said).toContainEqual(['Replay failed: There is no replay target for this exchange', true])
        expect(said).toContainEqual(['Open http://127.0.0.1:4040/key/ in your browser.', false])
    })

    it('gives the terminal back', () => {
        const { keys, stop } = setup()
        expect(keys.raw).toEqual([true])
        stop()
        expect(keys.raw).toEqual([true, false])
        expect(keys.listening).toBe(0)
    })

    it('leaves an input alone that is no terminal', () => {
        const keys = new FakeKeys()
        keys.isTTY = false
        // Not one action is reached: nothing is read from such an input
        startShortcuts(keys, {} as ShortcutActions)
        expect(keys.raw).toEqual([])
    })
})

describe('picking and unfolding a request', () => {
    it('splits terminal input into keys, an arrow being one', () => {
        expect(keysOf('a\u001b[Ab\u001b\r')).toEqual(['a', '\u001b[A', 'b', '\u001b', '\r'])
    })

    it('moves with the arrows, unfolds with Enter, lets go with Escape and opens the pick with i', () => {
        const calls: string[] = []
        const { keys, said } = setup({
            move: (step) => calls.push(`move ${step}`),
            unpick: () => calls.push('unpick'),
            details: () => {
                calls.push('details')
                return calls.length < 5
            },
            openBrowser: (url) => {
                calls.push(`open ${url}`)
                return true
            },
        })
        keys.type('\u001b[A\u001b[B')
        keys.type('\r')
        keys.type('\u001b')
        keys.type('i')
        keys.type('\r')

        expect(calls).toEqual([
            'move -1',
            'move 1',
            'details',
            'unpick',
            'open http://127.0.0.1:4040/key/#exchange=ex%2F1',
            'details',
        ])
        expect(said).toContainEqual(['No request has come in yet.', true])
    })

    it('copies the picked request as curl to its entry point, and names the credentials in it', async () => {
        const copied: string[] = []
        const withToken: CapturedExchange = {
            ...EXCHANGE,
            request: { ...EXCHANGE.request, headers: [['Authorization', 'Bearer x']] },
        }
        const { keys, said } = setup({
            lastExchange: () => withToken,
            copy: (text) => {
                copied.push(text)
                return Promise.resolve('copied')
            },
        })
        keys.type('y')
        await settle()

        expect(copied).toEqual([`curl -X 'POST' 'http://127.0.0.1:4041/hooks' -H 'Authorization: Bearer x'`])
        expect(said).toEqual([
            [
                'Copied curl for POST /hooks to http://127.0.0.1:4041 (it carries Authorization; mind where you paste it)',
                false,
            ],
        ])
    })

    it('says where a curl command cannot go', async () => {
        const { keys, said } = setup({
            target: { inspectorUrl: 'http://i', publicUrl: null, entry: () => null },
        })
        keys.type('y')
        await settle()
        expect(said).toEqual([['There is nowhere on this machine to send it: start with --replay-target.', true]])
    })

    it('lists every key on ?', () => {
        const { keys, said } = setup()
        keys.type('?')
        expect(said).toEqual([[KEYS_HELP, false]])
    })
})

describe('what the keys act on', () => {
    it('is the inspector and the public URL of http and up, the inspector of watch, nothing of connect', () => {
        const close = (): Promise<void> => Promise.resolve()
        const ended = new Promise<never>(() => {})
        const httpRun = {
            kind: 'http',
            url: 'http://127.0.0.1:4041',
            inspectorUrl: 'http://i',
            agentSocket: null,
            logKey: '',
            peerKey: null,
            publicUrl: 'https://a.hwr.sh',
            ended,
            close,
        } satisfies Running
        const upRun = {
            kind: 'up',
            services: [
                { name: 'a', target: '', url: '', subdomain: null, publicUrl: null, customDomains: [], usage: null },
                {
                    name: 'b',
                    target: '',
                    url: 'http://b',
                    subdomain: 'b',
                    publicUrl: 'https://b.hwr.sh',
                    customDomains: ['api.example.com'],
                    usage: null,
                },
            ],
            inspectorUrl: 'http://i',
            agentSocket: null,
            logKey: '',
            peerKey: null,
            ended,
            close,
        } satisfies Running

        expect(shortcutTarget(httpRun)).toMatchObject({ inspectorUrl: 'http://i', publicUrl: 'https://a.hwr.sh' })
        expect(shortcutTarget(httpRun)?.entry('default')).toBe(httpRun.url)
        expect(shortcutTarget(upRun)).toMatchObject({ inspectorUrl: 'http://i', publicUrl: 'https://api.example.com' })
        expect(shortcutTarget(upRun)?.entry('b')).toBe('http://b')
        expect(shortcutTarget(upRun)?.entry('missing')).toBeNull()
        expect(shortcutTarget({ kind: 'connect', url: '', peerKey: '', close })).toBeNull()
    })
})

describe('replay through the inspector', () => {
    let server: http.Server | null = null

    afterEach(async () => {
        await new Promise<void>((resolve) => (server === null ? resolve() : server.close(() => resolve())))
        server = null
    })

    async function inspector(status: number, body: unknown): Promise<{ url: string; seen: string[] }> {
        const seen: string[] = []
        server = http.createServer((req, res) => {
            seen.push(`${req.method} ${req.url} ${req.headers.origin ?? 'no origin'}`)
            res.writeHead(status, { 'content-type': 'application/json' })
            res.end(JSON.stringify(body))
        })
        await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
        const { port } = server.address() as AddressInfo
        return { url: `http://127.0.0.1:${port}/key`, seen }
    }

    it('posts to the replay route of the exchange, without an Origin the inspector would refuse', async () => {
        const { url, seen } = await inspector(200, {})
        expect(await replayThroughInspector(url, EXCHANGE)).toBeNull()
        expect(seen).toEqual(['POST /key/api/replay/ex%2F1 no origin'])
    })

    it("answers with the inspector's sentence when it refuses", async () => {
        const { url } = await inspector(409, { error: 'no_replay_target', message: 'There is no replay target' })
        expect(await replayThroughInspector(url, EXCHANGE)).toBe('There is no replay target')
    })

    it('says so when the inspector is gone', async () => {
        expect(await replayThroughInspector('http://127.0.0.1:1/key', EXCHANGE)).toBe('the inspector did not answer')
    })
})

describe('the clipboard', () => {
    it('falls back to the terminal (OSC 52) without a clipboard tool', async () => {
        const written: string[] = []
        const how = await copyToClipboard('https://demo.hwr.sh', (escape) => written.push(escape), {}, 'linux')
        expect(how).toBe('terminal')
        expect(written).toEqual([`\u001b]52;c;${Buffer.from('https://demo.hwr.sh').toString('base64')}\u0007`])
    })
})
