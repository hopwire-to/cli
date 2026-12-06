import { describe, expect, it } from 'vitest'
import type { CapturedExchange } from '@hopwire/protocol'
import {
    App,
    fixedNote,
    formatRun,
    logLines,
    messageLines,
    replayNote,
    runRecap,
    type AppActions,
} from '../src/tui/app.js'
import { Facts, tunnelInfo, type TunnelInfo } from '../src/tui/model.js'
import { Screen, type ScreenOutput } from '../src/tui/screen.js'
import { plain, width } from '../src/tui/text.js'
import { TerminalScreen, terminalLook } from '../src/terminal.js'
import type { SettingsAccess, TunnelSettings } from '../src/settings.js'

let next = 0

function exchange(path = '/hooks', status = 200, overrides: Partial<CapturedExchange> = {}): CapturedExchange {
    next += 1
    return {
        id: `id-${next}`,
        timestamp: new Date(2026, 11, 1, 9, 5, 7).getTime(),
        serviceName: 'api',
        source: 'local',
        request: {
            method: 'POST',
            path,
            headers: [['Content-Type', 'application/json']],
            bodyBase64: '',
            bodyTruncated: false,
        },
        response: {
            status,
            headers: [['X-Answer', 'yes']],
            bodyBase64: Buffer.from('{"ok":true}').toString('base64'),
            bodyTruncated: false,
            durationMs: 12,
        },
        ...overrides,
    }
}

const INFO: TunnelInfo = {
    kind: 'http',
    services: [
        { name: '', url: 'http://127.0.0.1:4041', target: 'http://127.0.0.1:3000', publicUrl: 'https://ada.hwr.test' },
    ],
    inspectorUrl: 'http://127.0.0.1:4040/key',
    publicUrl: 'https://ada.hwr.test',
    logKey: 'a'.repeat(64),
    peerKey: 'b'.repeat(64),
    agent: true,
    replayTarget: null,
}

interface Harness {
    app: App
    facts: Facts
    /** The window as a person reads it */
    text: () => string[]
    key: (...keys: string[]) => void
    /** Clicks the first cell whose row contains the text, at the start of that text */
    click: (text: string) => void
    wheel: (step: -1 | 1) => void
    copied: string[]
    opened: string[]
    replayed: string[]
    interrupts: number
    applied: TunnelSettings[]
    saved: TunnelSettings[]
    /** Lets time pass for the view */
    advance: (ms: number) => void
    out: ScreenOutput
    settle: () => Promise<void>
}

function harness(
    options: {
        info?: Partial<TunnelInfo>
        columns?: number
        rows?: number
        extraArgs?: string
        /** The tunnel has a Settings tab with these settings */
        settings?: TunnelSettings
        /** Whether Git ignores the file a save writes */
        ignored?: boolean | null
        /** A restart with these settings fails with this sentence */
        refuses?: (settings: TunnelSettings) => string | null
    } = {}
): Harness {
    const out: ScreenOutput = {
        columns: options.columns ?? 100,
        rows: options.rows ?? 16,
        write: () => {},
        on: () => {},
        off: () => {},
    }
    const look = terminalLook({ TERM_PROGRAM: 'iTerm.app' })
    let rowWidth = 100
    const rows = new TerminalScreen({ look, width: () => rowWidth, version: '1.2.3', shortcuts: false })
    const facts = new Facts(() => 1000)
    facts.line('Mode         private (direct P2P)')
    facts.line('Notice       The shared log contains headers and bodies as captured.')
    facts.line('Next steps')
    facts.line('  Send a teammate one or both keys.')
    facts.start()
    const state = {
        copied: [] as string[],
        opened: [] as string[],
        replayed: [] as string[],
        interrupts: 0,
        clock: 1000,
        applied: [] as TunnelSettings[],
        saved: [] as TunnelSettings[],
    }
    const access = (current: TunnelSettings): SettingsAccess => ({
        current,
        facts: {
            entries: current.services.map((_, index) => `http://127.0.0.1:${4041 + index}`),
            inspector: 'http://127.0.0.1:4040',
            customDomains: current.services.map((_, index) => (index === 0 ? ['api.example.test'] : [])),
        },
        ignored: () => Promise.resolve(options.ignored ?? null),
        file: { shown: 'hopwire.yaml', exists: false },
        save: (settings) => {
            state.saved.push(settings)
            return Promise.resolve('Created hopwire.yaml; hopwire up starts this tunnel from now on.')
        },
    })
    let running = options.settings
    const actions: AppActions = {
        openBrowser: (url) => {
            state.opened.push(url)
            return true
        },
        copy: (text) => {
            state.copied.push(text)
            return Promise.resolve('copied')
        },
        replay: (_inspector, replayedExchange) => {
            state.replayed.push(replayedExchange.id)
            return Promise.resolve(null)
        },
        fetchJson: () => Promise.resolve({ blocks: [], more: false }),
        interrupt: () => {
            state.interrupts += 1
        },
        applySettings: (settings) => {
            state.applied.push(settings)
            const problem = options.refuses?.(settings) ?? null
            running = problem === null ? settings : running
            return Promise.resolve({
                info: { ...INFO, ...options.info, peerKey: running?.share ? 'b'.repeat(64) : null },
                access: running === undefined ? null : access(running),
                problem,
            })
        },
    }
    const screen = new Screen(out, () => {})
    screen.start()
    const app = new App(screen, {
        version: '1.2.3',
        info: { ...INFO, ...options.info },
        facts,
        extraArgs: options.extraArgs,
        settings: options.settings === undefined ? null : access(options.settings),
        actions,
        ui: {
            look,
            row: (entry, columns) => {
                rowWidth = columns
                return rows.row(entry.exchange, entry.label)
            },
            signature: () => null,
            now: () => state.clock,
        },
    })
    const text = (): string[] => {
        const frame = app.frame()
        screen.draw(frame)
        return frame.map((line) => plain(line.text).trimEnd())
    }
    return {
        app,
        facts,
        text,
        key: (...keys) => {
            for (const key of keys) {
                app.handle({ type: 'key', key })
            }
        },
        click: (needle) => {
            const lines = text()
            const y = lines.findIndex((line) => line.includes(needle))
            expect(y, `"${needle}" is on screen`).toBeGreaterThanOrEqual(0)
            app.handle({ type: 'click', x: width((lines[y] ?? '').slice(0, (lines[y] ?? '').indexOf(needle))), y })
        },
        wheel: (step) => app.handle({ type: 'wheel', step, x: 5, y: 5 }),
        get copied() {
            return state.copied
        },
        get opened() {
            return state.opened
        },
        get replayed() {
            return state.replayed
        },
        get interrupts() {
            return state.interrupts
        },
        get applied() {
            return state.applied
        },
        get saved() {
            return state.saved
        },
        advance: (ms: number) => {
            state.clock += ms
        },
        out,
        settle: () => new Promise((resolve) => setImmediate(resolve)),
    }
}

const rowsOf = (lines: string[]): string[] => lines.filter((line) => /POST|GET/.test(line))

describe('the full-screen view', () => {
    it('draws a header, the navigation, the list and a footer, every line within the window', () => {
        const view = harness()
        view.app.exchange(exchange('/hooks/日本語/🐇', 500), '')
        const frame = view.app.frame()
        const lines = view.text()

        expect(frame).toHaveLength(16)
        expect(lines[0]).toContain('hopwire  http://127.0.0.1:4041 → 127.0.0.1:3000   https://ada.hwr.test')
        expect(lines[0]).toContain('● 0 teammates  ● agent')
        expect(lines[1]).toBe('  1 Requests    2 Share    3 Tools    4 Status    ? Help')
        expect(lines[3]).toContain('POST    /hooks/日本語/🐇')
        expect(lines[14]).toContain('1 request · 1 failed')
        expect(lines[15]).toContain(
            '↑↓ select   enter open   space actions   / filter   e failed only   n next failed   q quit'
        )
        for (const line of frame) {
            expect(width(line.text)).toBeLessThanOrEqual(100)
        }
    })

    it('says where requests go before the first one', () => {
        const lines = harness().text().join('\n')

        expect(lines).toContain('Waiting for requests.')
        expect(lines).toContain('Send them to http://127.0.0.1:4041')
        expect(lines).toContain('or to https://ada.hwr.test')
    })

    it('follows the newest request until one is picked, then stands still and counts what comes in', () => {
        const view = harness()
        for (let index = 0; index < 20; index += 1) {
            view.app.exchange(exchange(`/r/${index}`), '')
        }
        expect(rowsOf(view.text()).at(-1)).toContain('/r/19')
        expect(rowsOf(view.text())).toHaveLength(10)

        view.key('up', 'up')
        const before = rowsOf(view.text())
        expect(before.find((row) => row.startsWith('▌'))).toContain('/r/18')
        view.app.exchange(exchange('/later/1'), '')
        view.app.exchange(exchange('/later/2'), '')

        expect(rowsOf(view.text())).toEqual(before)
        expect(view.text()[14]).toContain('2 newer below, end follows them')
        expect(view.text()[15]).toContain('g newest')

        view.key('end')
        expect(rowsOf(view.text()).at(-1)).toContain('/later/2')
        expect(view.text().join('\n')).not.toContain('▌')
    })

    it('follows again when the pick moves below the newest row', () => {
        const view = harness()
        view.app.exchange(exchange('/a'), '')
        view.app.exchange(exchange('/b'), '')

        view.key('up')
        expect(view.app.state.selected).not.toBeNull()
        view.key('down')

        expect(view.app.state.selected).toBeNull()
        expect(view.app.state.top).toBeNull()
    })

    it('scrolls with the wheel without picking, and a click picks, a second click opens', () => {
        const view = harness()
        for (let index = 0; index < 30; index += 1) {
            view.app.exchange(exchange(`/r/${index}`), '')
        }

        view.wheel(-1)
        expect(rowsOf(view.text()).at(-1)).toContain('/r/26')
        expect(view.app.state.selected).toBeNull()
        // Back at the newest row the list follows again
        view.wheel(1)
        expect(view.app.state.top).toBeNull()
        view.wheel(-1)

        view.click('/r/20')
        expect(rowsOf(view.text()).find((row) => row.startsWith('▌'))).toContain('/r/20')
        expect(view.app.state.detail).toBeNull()
        view.click('/r/20')
        expect(view.app.state.detail?.id).toBe(view.app.state.selected)
    })

    it('opens a request with its sections and scrolls it; esc goes back to the same row', () => {
        const view = harness()
        view.app.exchange(exchange('/first'), '')
        view.app.exchange(
            exchange('/hooks', 500, {
                request: {
                    method: 'POST',
                    path: '/hooks',
                    headers: [
                        ['Authorization', 'Bearer secret-token-123456'],
                        ['Content-Type', 'application/json'],
                    ],
                    bodyBase64: Buffer.from(
                        JSON.stringify({ lines: Array.from({ length: 30 }, (_, index) => index) })
                    ).toString('base64'),
                    bodyTruncated: false,
                },
            }),
            ''
        )

        view.key('enter')
        let lines = view.text()
        expect(lines[3]).toContain('‹ POST /hooks')
        expect(lines[3]).toContain('500 · 12 ms · local')
        expect(lines[5]).toContain('Request   Response')
        expect(lines[5]).toContain('lines 1 to 6 of')
        expect(lines.join('\n')).toContain('Authorization  Bearer… (26 characters)')
        expect(lines.join('\n')).not.toContain('secret-token')

        view.key('pagedown')
        expect(view.text()[5]).toContain('lines 6 to 11 of')
        view.key('tab')
        lines = view.text()
        expect(lines.join('\n')).toContain('X-Answer  yes')
        expect(lines.join('\n')).toContain('"ok": true')
        view.click('Request   Response')
        expect(view.app.state.detail?.section).toBe('request')

        view.key('esc')
        expect(view.app.state.detail).toBeNull()
        expect(rowsOf(view.text()).find((row) => row.startsWith('▌'))).toContain('/hooks')
    })

    it('shows list and request side by side in a wide window, and a click on another row opens that one', () => {
        const view = harness({ columns: 150 })
        view.app.exchange(exchange('/one'), '')
        view.app.exchange(exchange('/two'), '')

        view.key('enter')
        const line = view.text()[3] ?? ''
        expect(line).toContain('/one')
        expect(line).toContain('│‹ POST /two')

        view.click('/one')
        expect(view.text()[3]).toContain('│‹ POST /one')
    })

    it('offers the actions in words and runs them from the menu, by key and by click', async () => {
        const view = harness({ extraArgs: ' --data-dir /tmp/x' })
        view.app.exchange(exchange('/hooks', 500), '')

        view.key('space')
        const menu = view.text().join('\n')
        expect(menu).toContain('▸ Replay')
        expect(menu).toContain('Fix until it passes')
        expect(menu).toContain('Copy as curl')
        expect(menu).toContain('Open in the inspector')
        expect(view.text()[15]).toContain('enter run   esc close')

        view.key('enter')
        expect(view.replayed).toHaveLength(1)
        expect(view.app.state.menu).toBeNull()

        view.key('space')
        view.click('Copy as curl')
        await view.settle()
        expect(view.copied[0]).toContain("curl -X 'POST' 'http://127.0.0.1:4041/hooks'")

        view.key('f')
        await view.settle()
        expect(view.copied[1]).toMatch(/^hopwire fix id-\d+ --data-dir \/tmp\/x$/)
        view.key('i')
        expect(view.opened[0]).toMatch(/^http:\/\/127\.0\.0\.1:4040\/key\/#exchange=id-\d+$/)

        view.key('space', 'esc')
        expect(view.app.state.menu).toBeNull()
    })

    it('leaves out what needs the inspector when the run has none', () => {
        const view = harness({ info: { inspectorUrl: null } })
        view.app.exchange(exchange(), '')

        view.key('space')
        const menu = view.text().join('\n')
        expect(menu).not.toContain('Replay')
        expect(menu).toContain('▸ Fix until it passes')
        view.key('esc', 'r')
        expect(view.text()[14]).toContain('That needs the inspector')
    })

    it('reads the messages of a WebSocket from the inspector when their section is opened', async () => {
        const view = harness()
        view.app.exchange(exchange('/socket', 101), '')

        view.key('enter')
        expect(view.text()[5]).toContain('Request   Response   Messages')
        view.click('Messages')
        expect(view.text().join('\n')).toContain('Loading…')
        await view.settle()
        expect(view.text().join('\n')).toContain('No message was recorded.')
    })

    it('says in one line what a replay changed', () => {
        const view = harness()
        const original = exchange('/hooks', 200)
        view.app.exchange(original, '')
        view.app.exchange(
            exchange('/hooks', 201, {
                source: 'replay',
                replayOf: original.id,
                response: { ...original.response, status: 201, bodyBase64: 'eA==' },
            }),
            ''
        )

        expect(view.text()[14]).toContain('› Replay of POST /hooks: 200 → 201, body changed, 12 ms → 12 ms')
        expect(view.text()[14]).toContain('1 request')
        expect(replayNote(original, exchange('/hooks', 200))).toContain('same status 200')
    })

    it('says so when a failed request passes on replay, marks its row and counts the tries', () => {
        const view = harness()
        const original = exchange('/hooks', 500)
        view.app.exchange(original, '')
        view.app.exchange(exchange('/hooks', 500, { source: 'replay', replayOf: original.id }), '')
        expect(view.text()[14]).toContain('› Replay of POST /hooks: same status 500')
        expect(rowsOf(view.text())[0]?.startsWith('  ')).toBe(true)

        view.app.exchange(exchange('/hooks', 200, { source: 'replay', replayOf: original.id }), '')

        expect(view.text()[14]).toContain('› Fixed: POST /hooks 500 → 200 on try 2')
        // The failed request keeps its status and gets the mark; its replays have none
        expect(
            view
                .text()
                .slice(3, 6)
                .map((row) => row.slice(0, 2))
        ).toEqual([' ✓', '  ', '  '])
        // A later replay is a replay like any other
        view.app.exchange(exchange('/hooks', 200, { source: 'replay', replayOf: original.id }), '')
        expect(view.text()[14]).toContain('› Replay of POST /hooks: 500 → 200')
        expect(fixedNote(original, exchange('/hooks', 204), 1)).toBe('Fixed: POST /hooks 500 → 204')
    })

    it('announces the first webhook of a provider once per run', () => {
        const view = harness()
        const stripe = (event: string): CapturedExchange =>
            exchange('/hooks', 200, {
                request: {
                    method: 'POST',
                    path: '/hooks',
                    headers: [['Stripe-Signature', 't=1,v1=abc']],
                    bodyBase64: Buffer.from(JSON.stringify({ type: event })).toString('base64'),
                    bodyTruncated: false,
                },
            })

        view.app.exchange(stripe('invoice.paid'), '')
        expect(view.text()[14]).toContain('› First Stripe webhook of this run: invoice.paid')

        view.advance(10_000)
        view.app.exchange(stripe('invoice.created'), '')
        expect(view.text()[14]).not.toContain('First Stripe')
        // A replay of a webhook is no first webhook
        const other = harness()
        other.app.exchange({ ...stripe('invoice.paid'), source: 'replay' }, '')
        expect(other.text()[14]).not.toContain('First')
    })

    it('jumps to the next failed request with n, around the end, and back to the newest with g', () => {
        const view = harness()
        for (const [path, status] of [
            ['/a', 200],
            ['/b', 500],
            ['/c', 200],
            ['/d', 404],
            ['/e', 200],
        ] as const) {
            view.app.exchange(exchange(path, status), '')
        }
        const picked = (): string => rowsOf(view.text()).find((row) => row.startsWith('▌')) ?? ''

        view.key('n')
        expect(picked()).toContain('/b')
        view.key('n')
        expect(picked()).toContain('/d')
        view.key('n')
        expect(picked()).toContain('/b')

        // In an opened request n opens the next failed one
        view.key('enter', 'n')
        expect(view.text()[3]).toContain('‹ POST /d')
        view.key('esc', 'g')
        expect(view.app.state.selected).toBeNull()
        expect(view.app.state.top).toBeNull()

        const calm = harness()
        calm.app.exchange(exchange('/ok'), '')
        calm.key('n')
        expect(calm.text()[14]).toContain('No request has failed.')
        expect(calm.text()[15]).not.toContain('next failed')
    })

    it('filters by text and by failure, and esc clears the filter', () => {
        const view = harness()
        view.app.exchange(exchange('/hooks/stripe', 200), '')
        view.app.exchange(exchange('/health', 500), '')
        view.app.exchange(exchange('/hooks/github', 404), '')

        view.key('/', 's', 't', 'r', 'x', 'backspace')
        expect(view.text()[14]).toContain('/ str▏')
        expect(rowsOf(view.text())).toHaveLength(1)
        // Digits go into the filter while it is typed; they switch no tab
        view.key('2')
        expect(view.app.state.tab).toBe('requests')
        view.key('backspace', 'enter')
        expect(view.text()[14]).toContain('filter "str": 1 shown')

        view.key('esc')
        expect(rowsOf(view.text())).toHaveLength(3)
        view.key('e')
        expect(rowsOf(view.text())).toHaveLength(2)
        expect(view.text()[14]).toContain('filter failed only: 2 shown')
        expect(view.text()[15]).toContain('e show all')

        view.key('/', 'z', 'z', 'enter')
        expect(view.text().join('\n')).toContain('No request matches the filter.')
    })

    it('switches tabs by number, by arrow and by click', () => {
        const view = harness()

        view.key('2')
        expect(view.app.state.tab).toBe('share')
        view.key('right')
        expect(view.app.state.tab).toBe('tools')
        view.key('left', 'left', 'left')
        expect(view.app.state.tab).toBe('help')
        view.click('4 Status')
        expect(view.app.state.tab).toBe('status')
        view.key('?', 'end')
        expect(view.text().join('\n')).toContain('To select text hold Option')
        view.click('q quit')
        expect(view.interrupts).toBe(1)
    })

    it('has in Share what to send to whom, and copies the picked line', async () => {
        const view = harness({ rows: 30 })

        view.key('2')
        const share = view.text().join('\n')
        expect(share).toContain('Public URL')
        expect(share).toContain(`hopwire connect ${'b'.repeat(64)} --port 4141`)
        expect(share).toContain('Let a teammate watch and replay this traffic')
        expect(share).toContain('! The shared log contains headers and bodies as captured.')
        expect(share).not.toContain('Send a teammate one or both keys')

        view.key('down', 'down', 'enter')
        await view.settle()
        expect(view.copied).toEqual([`hopwire watch ${'a'.repeat(64)} --replay-target http://127.0.0.1:3000`])
        view.click('hopwire connect')
        await view.settle()
        expect(view.copied.at(-1)).toBe(`hopwire connect ${'b'.repeat(64)} --port 4141`)
        // The public URL in the header opens in the browser
        view.click('https://ada.hwr.test')
        expect(view.opened).toEqual(['https://ada.hwr.test'])
    })

    it('says in Share how to share a tunnel that is not shared', () => {
        const view = harness({
            info: { peerKey: null, publicUrl: null, services: [{ ...INFO.services[0]!, publicUrl: null }] },
        })

        view.key('2')
        const share = view.text().join('\n')
        expect(share).toContain('This tunnel is not shared with teammates.')
        expect(share).not.toContain('hopwire connect')
        expect(view.text()[0]).not.toContain('teammate')
    })

    it('lists the tools with their command filled in for this tunnel', async () => {
        const view = harness({ extraArgs: ' --data-dir /tmp/x' })

        view.key('3')
        const toolsText = view.text().join('\n')
        expect(toolsText).toContain(
            'Send a test webhook     Sends a Stripe, GitHub or Shopify sample through this tunnel'
        )
        expect(toolsText).toContain('Fix a failed request    Replays it after every file change until it passes')
        expect(toolsText).toContain(
            `hopwire send stripe invoice.paid --target ${INFO.services[0]?.url ?? ''}/webhooks/stripe`
        )
        view.key('down')
        expect(view.text().join('\n')).toContain('hopwire fix --data-dir /tmp/x')
        view.key('down', 'down')
        expect(view.text().join('\n')).toContain('hopwire verify hooks.snapshot.json --target http://127.0.0.1:3000')
        view.key('enter')
        await view.settle()
        expect(view.copied).toEqual(['hopwire verify hooks.snapshot.json --target http://127.0.0.1:3000'])
        expect(view.text()[14]).toContain('run it in a second terminal')
    })

    it('keeps the facts of the start and what happened in Status, and marks the tab while a problem is unseen', () => {
        const view = harness({ rows: 24 })

        view.app.line('Edge         connection lost, reconnecting')
        view.app.problem('Could not write to the traffic log')
        expect(view.text()[1]).toContain('4 Status ●')
        expect(view.text()[0]).toContain('edge offline')
        expect(view.text()[22]).toContain('› Could not write to the traffic log')

        view.key('4')
        const status = view.text().join('\n')
        expect(view.text()[1]).not.toContain('●')
        expect(status).toContain('Mode          private (direct P2P)')
        expect(status).toContain('Since the start')
        expect(status).toContain('Edge: connection lost, reconnecting')

        expect(status).toContain('No teammate is watching or connected.')

        view.app.line('Edge         connected again')
        view.app.line(`Peer         ${'c'.repeat(8)} is watching the log`)
        view.app.line(`Peer         ${'c'.repeat(8)} connected (hopwire connect)`)
        view.app.line('Peer         dddddddd connected (hopwire connect)')
        expect(view.text()[0]).toContain('● public  ● 2 teammates  ● agent')
        const now = view.text().join('\n')
        expect(now).toContain('Connected now')
        expect(now).toContain('● cccccccc       watching the log, connected to the service')
        expect(now).toContain('● dddddddd       connected to the service')

        view.app.line(`Peer         ${'c'.repeat(8)} stopped watching`)
        view.app.line('Peer         dddddddd disconnected')
        expect(view.text().join('\n')).toContain('● cccccccc       connected to the service')
        expect(view.text().join('\n')).not.toContain('● dddddddd')
        expect(view.text()[0]).toContain('● 1 teammate ')
    })

    it('stops on q and Ctrl+C, also while the filter is typed, and sums up the run afterwards', () => {
        const view = harness()
        view.app.exchange(exchange('/a', 500), '')
        view.app.exchange(exchange('/b'), '')

        view.key('/', 'q')
        expect(view.interrupts).toBe(0)
        view.key('ctrl-c')
        expect(view.interrupts).toBe(1)
        expect(view.text()[14]).toContain('Stopping…')
        expect(view.app.summary().map(plain)).toEqual([
            '● hopwire 1.2.3  stopped after 2 requests, 1 failed · ran 0 s',
            '  Slowest  POST /a 12 ms',
            '  The traffic is kept: the same command shows it again in the inspector.',
        ])
    })

    it('sums up what the run was about: how long, the busiest endpoint, the slowest request, what was fixed', () => {
        const view = harness()
        const failed = exchange('/hooks?attempt=1', 500)
        view.app.exchange(failed, '')
        view.app.exchange(exchange('/hooks?attempt=2', 200), '')
        view.app.exchange(
            exchange('/report', 200, {
                response: { status: 200, headers: [], bodyBase64: '', bodyTruncated: false, durationMs: 1400 },
            }),
            ''
        )
        view.app.exchange(exchange('/hooks', 200, { source: 'replay', replayOf: failed.id }), '')
        view.advance(12 * 60_000 + 20_000)

        expect(view.app.summary().map(plain)).toEqual([
            '● hopwire 1.2.3  stopped after 3 requests, 1 failed · ran 12 min',
            '  Busiest  POST /hooks (2 requests)',
            '  Slowest  POST /report 1.4 s',
            '  Fixed    1 failed request passed on replay',
            '  The traffic is kept: the same command shows it again in the inspector.',
        ])
        expect(formatRun(40_400)).toBe('40 s')
        expect(formatRun(3 * 3_600_000 + 5 * 60_000)).toBe('3 h 5 min')
        // A run without requests has nothing to sum up but its length
        expect(harness().app.summary()).toHaveLength(2)
        expect(runRecap([exchange('/once')])).toEqual({ busiest: null, slowest: null })
    })

    it('draws a frame of the new size after a resize, down to a small window', () => {
        const view = harness()
        for (let index = 0; index < 5; index += 1) {
            view.app.exchange(exchange(`/r/${index}`), '')
        }
        view.out.columns = 40
        view.out.rows = 9

        const frame = view.app.frame()
        expect(frame).toHaveLength(9)
        expect(rowsOf(view.text())).toHaveLength(3)
    })

    it('labels the rows of hopwire up with their service and copies curl for the right entry point', async () => {
        const view = harness({
            info: {
                kind: 'up',
                publicUrl: null,
                services: [
                    { name: 'api', url: 'http://127.0.0.1:4041', target: 'http://127.0.0.1:3000', publicUrl: null },
                    { name: 'web', url: 'http://127.0.0.1:4042', target: 'http://127.0.0.1:5173', publicUrl: null },
                ],
            },
        })
        view.app.exchange(exchange('/x'), 'web  ')

        expect(view.text()[0]).toContain('hopwire  2 services')
        expect(rowsOf(view.text())[0]).toContain('web  ')
        view.key('y')
        await view.settle()
        expect(view.copied[0]).toContain("'http://127.0.0.1:4042/x'")
    })

    it('shows a watched log with where replays go', () => {
        const view = harness({
            info: { kind: 'watch', services: [], publicUrl: null, replayTarget: 'http://127.0.0.1:3000' },
        })

        expect(view.text()[0]).toContain(`watching ${'a'.repeat(6)}`)
        expect(view.text()[0]).toContain('replays go to http://127.0.0.1:3000')
        expect(view.text().join('\n')).toContain("Waiting for requests in your teammate's log.")
        view.key('2')
        expect(view.text().join('\n')).toContain('The key of this machine')
    })
})

describe('the Settings tab', () => {
    const service = {
        name: 'default',
        target: 'http://127.0.0.1:3000',
        public: false,
        subdomain: null,
        basicAuth: null,
        logs: [],
    }
    const settings: TunnelSettings = {
        share: false,
        team: false,
        relay: false,
        allow: [],
        websocket: true,
        agent: true,
        services: [service],
    }
    const live: TunnelSettings = { ...settings, share: true, services: [{ ...service, public: true }] }
    /** Presses down this many times */
    const down = (count: number): string[] => Array.from({ length: count }, () => 'down')
    const type = (text: string): string[] => [...text].map((character) => (character === ' ' ? 'space' : character))

    it('is there for a tunnel with settings only', () => {
        const without = harness()
        expect(without.text()[1]).toBe('  1 Requests    2 Share    3 Tools    4 Status    ? Help')
        without.key('5')
        expect(without.app.state.tab).toBe('requests')

        const view = harness({ settings, rows: 32 })
        expect(view.text()[1]).toBe('  1 Requests    2 Share    3 Tools    4 Status    5 Settings    ? Help')
    })

    it('shows every setting of the tunnel, and what is set by how it was started', () => {
        const view = harness({ settings, rows: 32 })

        view.key('5')
        const lines = view.text().join('\n')
        expect(lines).toContain('▌ Name                  default           the label in the log')
        expect(lines).toContain('  Public URL            off               a public HTTPS address through the edge')
        expect(lines).toContain('    Subdomain           fixed URL         needs the public URL')
        expect(lines).toContain('    Basic Auth          -                 needs the public URL')
        expect(lines).toContain('  Log files             none')
        expect(lines).toContain('Forwards        http://127.0.0.1:4041 → http://127.0.0.1:3000')
        expect(lines).toContain('Custom domains  api.example.test  (managed in your account, on the website)')
        expect(lines).toContain('    Team only           -                 needs sharing')
        expect(lines).toContain('    Allowed keys        -                 needs sharing')
        expect(lines).toContain('  Coding agents         on')
        expect(lines).toContain('Inspector       http://127.0.0.1:4040')
        expect(lines).toContain('Changed in this run: nothing')
        expect(lines).toContain('no hopwire.yaml here yet; saving creates it')
        expect(view.text()[31]).toContain('enter change   s save to hopwire.yaml   q quit')
    })

    it('scrolls the rows in a small window so that the picked one stays in view', () => {
        const view = harness({ settings, rows: 16 })

        view.key('5')
        expect(view.text().join('\n')).toContain('▌ Name')
        expect(view.text().join('\n')).not.toContain('Coding agents')
        view.key('end')
        const lines = view.text().join('\n')
        expect(lines).toContain('▌ Coding agents')
        expect(lines).not.toContain('  Name  ')
        expect(lines).toContain('Changed in this run: nothing')
    })

    it('says what a switch does and asks for how long before anything happens', async () => {
        const view = harness({ settings, rows: 32 })

        view.key('5', ...down(5), 'enter')
        const box = view.text().join('\n')
        expect(box).toContain('┌ Share with teammates')
        expect(box).toContain('Teammates with your keys can call your service and read the traffic')
        expect(box).toContain('The tunnel restarts for it')
        expect(box).toContain('▸ Turn on for this run')
        expect(box).toContain('Turn on and create hopwire.yaml')
        expect(view.text()[31]).toContain('enter choose   esc cancel')

        view.key('esc')
        expect(view.applied).toEqual([])
        view.key('enter', 'enter')
        await view.settle()

        expect(view.applied).toEqual([{ ...settings, share: true }])
        expect(view.saved).toEqual([])
        const lines = view.text().join('\n')
        expect(lines).toContain('Share with teammates  on')
        expect(lines).toContain('    Team only           off               only machines of your organisation')
        expect(lines).toContain('    Allowed keys        everyone')
        expect(lines).toContain('Changed in this run: Share with teammates on')
        expect(view.text()[30]).toContain('› Share with teammates: on for this run.')
        expect(view.text()[0]).toContain('0 teammates')
        expect(view.text()[31]).toContain('u undo')
    })

    it('takes a typed name, and refuses one that is none without closing the box', async () => {
        const view = harness({ settings, rows: 32 })

        view.key('5', 'enter')
        expect(view.text().join('\n')).toContain('▸ Name:       default▏')
        // What is typed is text: q, digits and ? neither quit nor change the tab
        view.key(...Array.from({ length: 7 }, () => 'backspace'), ...type('q2 ?'))
        expect(view.interrupts).toBe(0)
        expect(view.app.state.tab).toBe('settings')
        expect(view.text().join('\n')).toContain('▸ Name:       q2 ?▏')

        view.key(...Array.from({ length: 4 }, () => 'backspace'), 'enter', 'enter')
        expect(view.text().join('\n')).toContain('A service name is 1 to 255 bytes without control characters.')
        expect(view.applied).toEqual([])

        view.key(...type('my api'), 'enter', 'enter')
        await view.settle()
        expect(view.applied).toEqual([{ ...settings, services: [{ ...service, name: 'my api' }] }])
        expect(view.text().join('\n')).toContain('Name                  my api')
        expect(view.text().join('\n')).toContain('Changed in this run: Name')
        expect(view.text()[30]).toContain('› Name: my api for this run.')
    })

    it('sets Basic Auth without ever showing the password, and says where a saved one would stand', async () => {
        const view = harness({ settings: live, rows: 36, ignored: false })

        view.key('5', ...down(3), 'enter')
        await view.settle()
        let box = view.text().join('\n')
        expect(box).toContain('┌ Basic Auth')
        expect(box).toContain('It protects the public URL only')
        expect(box).toContain('HOPWIRE_BASIC_AUTH_')
        expect(box).toContain('This run keeps')
        expect(box).toContain('▸ User:')
        expect(box).toContain('Turn on for this run')
        expect(box).not.toContain('Turn off')

        // A choice without a password does not go through
        view.key(...type('ada'), 'enter', 'enter', 'enter')
        expect(view.text().join('\n')).toContain('The password must not be empty.')
        expect(view.applied).toEqual([])

        view.key(...type('s3cret pass'), 'enter', 'enter')
        await view.settle()
        expect(view.applied).toEqual([{ ...live, services: [{ ...live.services[0]!, basicAuth: 'ada:s3cret pass' }] }])
        const all = view.text().join('\n')
        expect(all).toContain('Basic Auth          on (user ada)')
        expect(all).toContain('› Basic Auth: on (user ada) for this run.')
        expect(all).not.toContain('s3cret')

        // Typed, the password is dots; a set one can be changed or turned off
        view.key('enter', 'down', ...type('new'))
        box = view.text().join('\n')
        expect(box).toContain('▸ Password:   •••▏')
        expect(box).not.toContain('new▏')
        expect(box).toContain('Change for this run')
        view.key('down', 'down', 'down', 'enter')
        await view.settle()
        expect(view.applied.at(-1)?.services[0]?.basicAuth).toBeNull()
        expect(view.text().join('\n')).toContain('› Basic Auth: off for this run.')
        // Nowhere in what the view kept on record
        view.key('4')
        expect(view.text().join('\n')).not.toContain('s3cret')
    })

    it('adds and removes the entries of a list, and checks a key before it takes it', async () => {
        const view = harness({ settings: live, rows: 36 })
        const key = 'c'.repeat(64)

        view.key('5', ...down(8), 'enter')
        expect(view.text().join('\n')).toContain('┌ Allowed keys')
        view.key(...type('nope'), 'enter', 'enter')
        expect(view.text().join('\n')).toContain('A key is 64 hexadecimal characters')
        view.key(...Array.from({ length: 4 }, () => 'backspace'), ...type(key), 'enter', 'enter')
        await view.settle()
        expect(view.applied.at(-1)?.allow).toEqual([key])
        expect(view.text().join('\n')).toContain('Allowed keys        1 key')

        view.key('enter')
        expect(view.text().join('\n')).toContain('Remove cccccc')
        view.key('down', 'down', 'down', 'enter')
        await view.settle()
        expect(view.applied.at(-1)?.allow).toEqual([])
        expect(view.text().join('\n')).toContain('Allowed keys        everyone')

        view.key(...Array.from({ length: 4 }, () => 'up'), 'enter', ...type('storage/logs/app.log'), 'enter', 'enter')
        await view.settle()
        expect(view.applied.at(-1)?.services[0]?.logs).toEqual([{ path: 'storage/logs/app.log', name: 'app' }])
        expect(view.text().join('\n')).toContain('Log files             1 file')
    })

    it('saves a change when asked, and all of them with s', async () => {
        const view = harness({ settings, rows: 32 })

        view.key('5', ...down(9), 'enter', 'down', 'enter')
        await view.settle()
        await view.settle()

        expect(view.applied).toEqual([{ ...settings, websocket: false }])
        expect(view.saved).toEqual([{ ...settings, websocket: false }])
        expect(view.text().join('\n')).toContain('file: hopwire.yaml')
        expect(view.text()[30]).toContain('› Created hopwire.yaml')

        view.key('s')
        await view.settle()
        expect(view.saved).toHaveLength(2)
    })

    it('keeps the settings when the tunnel does not start with the new ones, and says why', async () => {
        const view = harness({
            settings,
            rows: 32,
            refuses: (next) =>
                next.services[0]?.public ? '--public needs an account: run hopwire login first.' : null,
        })

        view.key('5', 'down', 'enter', 'enter')
        await view.settle()

        const lines = view.text().join('\n')
        expect(lines).toContain('▌ Public URL            off')
        expect(lines).toContain('Not changed: --public needs an account: run hopwire login first.')
        expect(lines).toContain('Changed in this run: nothing')
        expect(view.text()[31]).not.toContain('u undo')
        expect(view.text()[1]).toContain('4 Status ●')
    })

    it('does not open a setting that needs another one, and undoes the last change', async () => {
        const view = harness({ settings, rows: 32 })

        view.key('5', ...down(6), 'enter')
        expect(view.app.state.settings?.box).toBeNull()
        expect(view.text()[30]).toContain('Team only: needs sharing.')
        view.key('u')
        expect(view.text()[30]).toContain('Nothing was changed in this run.')

        view.key('end', 'enter', 'enter')
        await view.settle()
        expect(view.text().join('\n')).toContain('Coding agents         off')
        view.key('u')
        await view.settle()
        expect(view.applied).toEqual([{ ...settings, agent: false }, settings])
        expect(view.text().join('\n')).toContain('Coding agents         on')
        expect(view.text()[30]).toContain('› The last change is undone.')
    })

    it('opens the box with a click on a row and takes clicks on a field and on a choice', async () => {
        const view = harness({ settings, rows: 32 })

        view.key('5')
        view.click('WebSocket messages')
        expect(view.app.state.settings?.box).toMatchObject({ id: 'websocket', focus: 0 })
        view.click('Cancel')
        expect(view.app.state.settings?.box).toBeNull()
        expect(view.applied).toEqual([])
        view.click('WebSocket messages')
        view.click('Turn off for this run')
        await view.settle()
        expect(view.applied).toEqual([{ ...settings, websocket: false }])

        view.click('Name  ')
        view.key('down')
        view.click('Name:')
        expect(view.app.state.settings?.box?.focus).toBe(0)
    })

    it('has the rows of every service of hopwire up under its name', () => {
        const view = harness({
            rows: 44,
            settings: {
                ...settings,
                services: [
                    { ...service, name: 'api', public: true, subdomain: 'ada-api', basicAuth: 'ada:secret' },
                    { ...service, name: 'web' },
                ],
            },
        })

        view.key('5')
        const lines = view.text().join('\n')
        expect(lines).toContain(' Service api')
        expect(lines).toContain(' Service web')
        expect(lines).toContain('    Subdomain           ada-api')
        expect(lines).toContain('    Basic Auth          on (user ada)')
        expect(lines).not.toContain('secret')
        expect(lines).toContain('Forwards        http://127.0.0.1:4042 → http://127.0.0.1:3000')
    })
})

describe('what the view reads from the inspector', () => {
    it('lists the messages of a WebSocket with their direction and the close', () => {
        const lines = messageLines({
            blocks: [
                {
                    kind: 'ws_messages',
                    exchangeId: 'id-1',
                    seq: 0,
                    messages: [
                        {
                            atMs: 12,
                            direction: 'in',
                            binary: false,
                            dataBase64: Buffer.from('hi\nthere').toString('base64'),
                            length: 8,
                            truncated: false,
                        },
                        { atMs: 1500, direction: 'out', binary: true, dataBase64: 'AAEC', length: 3, truncated: false },
                    ],
                    close: { code: 1000, reason: 'bye', by: 'client', omittedMessages: 0, omittedBytes: 0 },
                },
            ],
            more: false,
        })

        expect(lines).toEqual([
            '   +0.012 s  → service  hi there',
            '   +1.500 s  ← client   binary, 3 bytes',
            '',
            'closed by the client with 1000 (bye)',
        ])
        expect(messageLines({ blocks: [], more: false })).toEqual(['No message was recorded.'])
    })

    it('lists the log entries of a request', () => {
        expect(
            logLines({
                blocks: [
                    {
                        origin: 'own',
                        block: {
                            kind: 'log_entries',
                            serviceName: 'api',
                            source: 'laravel.log',
                            seq: 0,
                            entries: [
                                {
                                    readAt: 1,
                                    text: 'local.ERROR: boom\n#0 trace',
                                    length: 20,
                                    truncated: false,
                                    exchangeIds: ['id-1'],
                                    ambiguous: false,
                                },
                            ],
                        },
                    },
                ],
                more: false,
            })
        ).toEqual(['laravel.log  local.ERROR: boom', '  #0 trace'])
        expect(logLines({ blocks: [], more: false })).toEqual(['No log entry was written during this request.'])
    })
})

describe('what the view knows of a tunnel', () => {
    it('reads the facts before the start and what happens after it', () => {
        const facts = new Facts(() => 5)
        facts.line('Mode         public')
        facts.line('Public URL   https://ada.hwr.test')
        facts.line('Next steps')
        facts.line('  Open the Inspector address above.')
        facts.start()

        expect(facts.facts.map((fact) => fact.label)).toEqual(['Mode', 'Public URL'])
        expect(facts.edge).toBe(true)
        expect(facts.fact('Public URL')).toBe('https://ada.hwr.test')
        expect(facts.line('Limit        The daily requests are used up')).toEqual([
            { at: 5, label: 'Limit', text: 'The daily requests are used up', problem: true },
        ])
        expect(facts.unseenProblems).toBe(1)
        expect(facts.line('Peer         abc…def connected (hopwire connect)')[0]?.problem).toBe(false)
        expect(facts.teammateCount).toBe(1)
        facts.line('Peer         abc…def disconnected')
        expect(facts.teammateCount).toBe(0)
    })

    it('has nothing to show for a command without exchanges', () => {
        expect(tunnelInfo({ kind: 'connect' } as never)).toBeNull()
    })
})
