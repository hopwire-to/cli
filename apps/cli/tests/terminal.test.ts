import { describe, expect, it } from 'vitest'
import type { CapturedExchange } from '@hopwire/protocol'
import {
    MARK,
    Spinner,
    TerminalScreen,
    bodyLines,
    hopFrames,
    sparkline,
    type FeedStats,
    formatDuration,
    formatSize,
    responseSize,
    terminalLook,
    wrap,
    type ScreenOptions,
} from '../src/terminal.js'

/** What a person sees: the text without colours and with each hyperlink as its text. */
function visible(text: string): string {
    return (
        text
            // eslint-disable-next-line no-control-regex
            .replace(/\u001b\]8;;[^\u001b]*\u001b\\/g, '')
            // eslint-disable-next-line no-control-regex
            .replace(/\u001b\[[\d;?]*[A-Za-z]/g, '')
    )
}

function screen(options: Partial<ScreenOptions> = {}): TerminalScreen {
    return new TerminalScreen({
        look: terminalLook({ TERM_PROGRAM: 'iTerm.app' }),
        width: () => 100,
        version: '1.2.3',
        shortcuts: true,
        ...options,
    })
}

function exchange(overrides: Partial<CapturedExchange> = {}, status = 200, durationMs = 12): CapturedExchange {
    return {
        id: 'id-1',
        timestamp: new Date(2026, 11, 1, 9, 5, 7).getTime(),
        serviceName: 'api',
        source: 'local',
        request: { method: 'POST', path: '/hooks', headers: [], bodyBase64: '', bodyTruncated: false },
        response: { status, headers: [], bodyBase64: 'aGVsbG8=', bodyTruncated: false, durationMs },
        ...overrides,
    }
}

describe('the look of the terminal', () => {
    it('takes true colour from COLORTERM and a light background from COLORFGBG', () => {
        expect(terminalLook({}).truecolor).toBe(false)
        expect(terminalLook({ COLORTERM: 'truecolor' }).truecolor).toBe(true)
        expect(terminalLook({ COLORTERM: '24bit' }).truecolor).toBe(true)
        expect(terminalLook({ COLORFGBG: '0;15' }).palette.green.rgb).toEqual([0x00, 0x7a, 0x33])
        expect(terminalLook({ COLORFGBG: '15;0' }).palette.green.rgb).toEqual([0x00, 0xff, 0x66])
        expect(terminalLook({ TERM: 'linux' }).links).toBe(false)
        // Only terminals known to turn OSC 8 into a link get it; the others find a URL in the text themselves
        expect(terminalLook({ TERM_PROGRAM: 'Apple_Terminal' }).links).toBe(false)
        expect(terminalLook({ TERM_PROGRAM: 'iTerm.app' }).links).toBe(true)
        expect(terminalLook({ TERM_PROGRAM: 'vscode' }).links).toBe(true)
        expect(terminalLook({ WT_SESSION: 'x' }).links).toBe(true)
        expect(terminalLook({ VTE_VERSION: '7600' }).links).toBe(true)
        expect(terminalLook({ TERM_PROGRAM: 'iTerm.app', TMUX: '/tmp/x' }).links).toBe(false)
        expect(terminalLook({ FORCE_HYPERLINK: '1' }).links).toBe(true)
        expect(terminalLook({ TERM_PROGRAM: 'iTerm.app', FORCE_HYPERLINK: '0' }).links).toBe(false)
    })

    it('uses 24-bit colours only where the terminal has them', () => {
        const basic = screen().render('Next steps')
        const rich = screen({ look: terminalLook({ COLORTERM: 'truecolor' }) }).render('Mode         private (x)')
        expect(basic).toBe('\u001b[1mNext steps\u001b[0m')
        expect(rich).toContain('\u001b[38;2;0;240;255m')
    })
})

describe('the lines of a start on a terminal', () => {
    it('puts the header with the version above the first mode line, once', () => {
        const ui = screen()
        const first = visible(ui.render('Mode         private (local only, no network connection beyond loopback)'))
        const again = visible(ui.render('Mode         public (public URL through the edge)'))

        expect(first).toBe(
            '● hopwire 1.2.3\n\nMode         ● private (local only, no network connection beyond loopback)'
        )
        expect(again).toBe('Mode         ● public (public URL through the edge)')
    })

    it('keeps the words of a long line of facts and wraps them under the value', () => {
        const notice = `Notice       ${'word '.repeat(40).trim()}`
        const lines = visible(screen({ width: () => 60 }).render(notice)).split('\n')

        expect(lines.length).toBeGreaterThan(1)
        expect(lines.every((line) => line.length <= 60)).toBe(true)
        expect(lines.slice(1).every((line) => line.startsWith(' '.repeat(13)))).toBe(true)
        expect(lines.map((line) => line.slice(13)).join(' ')).toBe(notice.slice(13))
    })

    it('makes URLs links to themselves and leaves a full stop after them outside', () => {
        const line = screen().render('  Guide: https://hopwire.to/docs/public-mode.')

        expect(line).toContain(
            '\u001b]8;;https://hopwire.to/docs/public-mode\u001b\\https://hopwire.to/docs/public-mode'
        )
        expect(visible(line)).toBe('  Guide: https://hopwire.to/docs/public-mode.')
        expect(screen({ look: terminalLook({ TERM: 'linux' }) }).render('  Guide: https://x.test')).not.toContain(
            '\u001b]8'
        )
    })

    it('never wraps what is meant to be copied', () => {
        const command = `      hopwire connect ${'a'.repeat(64)} --port 4141 --team --relay`
        expect(visible(screen({ width: () => 60 }).render(command))).toBe(command)
    })

    it('names the keys that do something under the start, and only Ctrl+C without keys', () => {
        const waiting = 'Requests appear below as they arrive: method, path, status, duration. Press Ctrl+C to stop.'
        const ui = screen()
        ui.render('Inspector    http://127.0.0.1:4040/key')
        expect(visible(ui.render(waiting))).toBe(
            'Requests appear below as they arrive.\no inspector  ·  r replay  ·  ↑↓ pick  ·  enter details  ·  y curl  ·  ? keys  ·  q quit'
        )

        const published = screen()
        published.render('Public URL   https://demo.hwr.sh')
        expect(visible(published.render(waiting))).toContain('c copy URL')

        expect(visible(screen({ shortcuts: false }).render(waiting))).toBe(
            'Requests appear below as they arrive.\nPress Ctrl+C to stop.'
        )
    })
})

describe('the mark', () => {
    it('stands beside the name, the version and what Hopwire is', () => {
        const lines = visible(screen().markBlock()).split('\n')

        expect(lines).toHaveLength(MARK.length)
        expect(lines[0]).toBe(MARK[0])
        expect(lines[2]).toMatch(/ {3}hopwire 1\.2\.3$/)
        expect(lines[3]).toMatch(/ {3}HTTP and webhook gateway$/)
        // One dotted line of Braille, never a filled shape
        expect(MARK.join('').replace(/ /g, '')).toMatch(/^[\u2801-\u28ff]+$/)
    })

    it('is green on dark and the text colour of the terminal on light', () => {
        expect(screen().markBlock()).toContain(`\u001b[32m${MARK[0]}`)
        expect(
            screen({ look: terminalLook({ COLORFGBG: '0;15' }) })
                .markBlock()
                .startsWith(MARK[0] ?? '')
        ).toBe(true)
    })

    it('greets a login that went through, and leaves a tunnel its one-line header', () => {
        const login = visible(screen().render('Logged in    ada@example.com at https://hopwire.to'))
        expect(login.split('\n')[0]).toBe(MARK[0])
        expect(login.endsWith('\n\nLogged in    ada@example.com at https://hopwire.to')).toBe(true)

        const tunnel = visible(screen().render('Mode         private (x)'))
        expect(tunnel).not.toContain(MARK[0])
    })
})

describe('a row of the request feed', () => {
    it('shows time, method, path, status, duration, size and source in columns', () => {
        const row = visible(screen().row(exchange()))

        expect(row).toMatch(/^09:05:07 {2}POST {4}\/hooks +200 {2}12 ms {6}5 B {2}local$/)
        expect(row.length).toBeLessThanOrEqual(100)
    })

    it('lines up the status column whatever the path and the source', () => {
        const ui = screen()
        const rows = [
            exchange(),
            exchange({ source: 'public_edge' }),
            exchange({ source: 'replay', request: { ...exchange().request, path: `/${'x'.repeat(200)}` } }),
            exchange({ source: 'p2p_peer' }),
        ].map((entry) => visible(ui.row(entry)))

        const columns = rows.map((row) => row.indexOf(' 200 '))
        expect(new Set(columns).size).toBe(1)
        expect(rows[2]).toContain('…')
        expect(rows[1]).toMatch(/● public$/)
        expect(rows[3]).toMatch(/● p2p$/)
        expect(rows[2]).toMatch(/replay$/)
    })

    it('marks a slow request, a WebSocket and the service of hopwire up', () => {
        const ui = screen({ look: terminalLook({ COLORTERM: 'truecolor' }) })
        expect(ui.row(exchange({}, 200, 1500))).toContain('\u001b[38;2;252;211;77m  1.5 s')
        expect(visible(ui.row(exchange({}, 101)))).toMatch(/101 {2}12 ms {11}local ws$/)
        expect(visible(ui.row(exchange(), 'api  '))).toMatch(/^api {2}09:05:07/)
    })

    it('drops time and size on a narrow terminal', () => {
        expect(visible(screen({ width: () => 70 }).row(exchange()))).toMatch(/^POST {4}\/hooks +200 {2}12 ms {2}local$/)
    })

    it('shows control characters from a shared log as text', () => {
        const row = screen().row(
            exchange({
                request: { ...exchange().request, method: 'G\u001b[2J', path: '/x\u001b]0;pwned\u0007' },
            })
        )
        expect(visible(row)).toContain('\\u{001b}')
        expect(row).not.toContain('\u001b[2J')
        expect(row).not.toContain('\u0007')
    })
})

describe('sizes and durations', () => {
    it('reads the size from Content-Length, else from what was captured', () => {
        expect(responseSize(exchange())).toEqual({ bytes: 5, more: false })
        expect(
            responseSize(
                exchange({
                    response: { ...exchange().response, headers: [['Content-Length', '5000000']] },
                })
            )
        ).toEqual({ bytes: 5_000_000, more: false })
        expect(
            responseSize(exchange({ response: { ...exchange().response, bodyBase64: 'YQ==', bodyTruncated: true } }))
        ).toEqual({ bytes: 1, more: true })
        expect(responseSize(exchange({}, 101))).toBeNull()
    })

    it('writes them short', () => {
        expect(formatSize({ bytes: 512, more: false })).toBe('512 B')
        expect(formatSize({ bytes: 1536, more: false })).toBe('1.5 KiB')
        expect(formatSize({ bytes: 3 * 1024 * 1024, more: true })).toBe('3.0 MiB+')
        expect(formatSize(null)).toBe('')
        expect(formatDuration(999)).toBe('999 ms')
        expect(formatDuration(1250)).toBe('1.3 s')
    })

    it('wraps words greedily and keeps a word longer than the line whole', () => {
        expect(wrap('aa bb cc dd', 5)).toEqual(['aa bb', 'cc dd'])
        expect(wrap('a verylongword b', 4)).toEqual(['a', 'verylongword', 'b'])
    })
})

describe('a failure and what a key did', () => {
    it('puts a cross before the sentence and the hint under it', () => {
        const shown = visible(screen().failure('The edge is away.', 'Troubleshooting: https://hopwire.to/docs/x'))
        expect(shown).toBe('✖ The edge is away.\n  Troubleshooting: https://hopwire.to/docs/x')
        expect(visible(screen().failure('One.\nTwo.', null))).toBe('✖ One.\n  Two.')
    })

    it('sets a line about a key apart', () => {
        expect(visible(screen().say('Copied https://demo.hwr.sh'))).toBe('› Copied https://demo.hwr.sh')
    })
})

describe('the spinner', () => {
    it('draws on one line and clears it and shows the cursor again on stop', () => {
        const written: string[] = []
        const spinner = new Spinner({ write: (text: string) => written.push(text) }, terminalLook({}), 'Starting')

        spinner.start()
        spinner.start()
        spinner.stop()
        spinner.stop()

        expect(written[0]).toBe('\u001b[?25l')
        expect(visible(written[1] ?? '')).toBe('\r⠋ Starting')
        expect(written.at(-1)).toBe('\r\u001b[2K\u001b[?25h')
        expect(written).toHaveLength(3)
    })
})

describe('the webhook in a row', () => {
    it('follows the path, dimmed, and the path gives way first', () => {
        const stripe = exchange({
            request: {
                method: 'POST',
                path: '/webhooks/stripe',
                headers: [['Stripe-Signature', 'x']],
                bodyBase64: Buffer.from('{"type":"payment_intent.succeeded"}').toString('base64'),
                bodyTruncated: false,
            },
        })
        expect(visible(screen().row(stripe))).toContain('/webhooks/stripe  stripe payment_intent.succeeded')
        const narrow = visible(screen({ width: () => 70 }).row(stripe))
        expect(narrow).toContain('stripe')
        expect(visible(screen().row(stripe)).indexOf(' 200 ')).toBe(visible(screen().row(exchange())).indexOf(' 200 '))
    })
})

describe('the details of a request', () => {
    const detailed = exchange({
        request: {
            method: 'POST',
            path: '/hooks',
            headers: [
                ['Authorization', 'Bearer sk_test_EXAMPLE_0123456789'],
                ['X-Evil', 'a\u001b]0;pwned\u0007b'],
            ],
            bodyBase64: Buffer.from('{"a":{"b":1}}').toString('base64'),
            bodyTruncated: false,
        },
    })

    it('shows headers and the JSON body indented, and shortens credentials', () => {
        const shown = visible(screen().details(detailed, true))
        expect(shown).toContain('Authorization: Bearer\u2026 (33 characters)')
        expect(shown).not.toContain('sk_test_EXAMPLE')
        expect(shown).toContain('"a": {')
        expect(shown).toContain('    "b": 1')
        expect(shown).toContain('Response 200')
        expect(shown).toContain('i opens this request in the inspector')
    })

    it('lets no control character of a header through', () => {
        const shown = screen().details(detailed, false)
        expect(shown).not.toContain('\u0007')
        expect(visible(shown)).toContain('\\u{001b}')
        expect(visible(shown)).toContain('the full request is in the traffic log')
    })

    it('reads a body as JSON, text or binary', () => {
        expect(bodyLines(Buffer.from('[1,2]'), false)).toEqual(['[', '  1,', '  2', ']'])
        expect(bodyLines(Buffer.from('{"cut'), true)).toEqual(['{"cut'])
        expect(bodyLines(Buffer.from('a\r\nb'), false)).toEqual(['a', 'b'])
        expect(bodyLines(Buffer.from([0, 1, 2, 255]), false)).toEqual(['binary, 4 B'])
    })
})

describe('the status line', () => {
    const stats: FeedStats = {
        requests: 12,
        clientErrors: 2,
        serverErrors: 1,
        median: 12,
        slowest: 1300,
        perBucket: [0, 0, 1, 3, 0, 0, 0, 0, 0, 0, 2, 6],
        pulse: true,
        edge: true,
        teammates: 2,
        selected: null,
    }

    it('shows what came in, how fast and the connection', () => {
        expect(visible(screen().statusLine(stats, 200))).toBe(
            '\u25cf 12 requests  \u2502  2 \u00d7 4xx 1 \u00d7 5xx  \u2502  median 12 ms  slowest 1.3 s  \u2502  \u2581\u2581\u2583\u2585\u2581\u2581\u2581\u2581\u2581\u2581\u2584\u2588  \u2502  \u25cf edge  \u2502  \u25cf 2 teammates  \u2502  \u2191\u2193 select'
        )
    })

    it('never gets wider than the terminal', () => {
        for (const columns of [30, 50, 80, 100]) {
            expect(visible(screen().statusLine(stats, columns)).length).toBeLessThan(columns)
        }
    })

    it('names the picked row early', () => {
        const picked = visible(screen().statusLine({ ...stats, selected: exchange({}, 500) }, 80))
        expect(picked).toMatch(
            /^\u25cf 12 requests {2}\u2502 {2}2 \u00d7 4xx 1 \u00d7 5xx {2}\u2502 {2}\u25b8 POST \/hooks 500/
        )
    })

    it('scales the sparkline to its largest bucket', () => {
        expect(sparkline([0, 1, 7])).toBe('\u2581\u2582\u2588')
        expect(sparkline([0, 0])).toBe('\u2581\u2581')
    })
})

describe('the hop', () => {
    it('brings the rabbit in from the left, in the air in between, never taller than the mark', () => {
        const frames = hopFrames(terminalLook({})).map(visible)
        expect(frames).toHaveLength(5)
        for (const frame of frames) {
            expect(frame.split('\n')).toHaveLength(MARK.length)
        }
        expect(frames.at(-1)?.split('\n')[0]).toBe(MARK[0]?.slice(1))
        expect(frames[1]?.split('\n')[0]).toBe(MARK[1]?.slice(9))
    })
})
