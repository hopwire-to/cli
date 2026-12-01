import type { CapturedExchange } from '@hopwire/protocol'
import { printable } from './output.js'
import { decorate } from './style.js'

/**
 * How the CLI looks on a terminal. The commands print plain lines and hand over each exchange as data; this turns them
 * into what a person reads: a header in the brand colours, wrapped lines of facts, clickable URLs, a row per exchange
 * with aligned columns, a spinner while a tunnel starts and a failure with its hint. A pipe, a file, a test and
 * NO_COLOR never get here and see exactly what the commands wrote.
 */

type Rgb = readonly [number, number, number]

/** A colour as 24-bit value and as one of the 16 basic colours of terminals without true colour. */
interface Tone {
    rgb: Rgb
    basic: string
}

export interface Palette {
    /** The brand: the live dot and the wordmark */
    green: Tone
    /** Private mode, P2P, and what is meant to be copied */
    cyan: Tone
    /** Public mode and the edge: only ever a dot, never text (design system rule 4) */
    blue: Tone
    /** Secondary text */
    muted: Tone
    /** The rabbit: green on dark, the terminal's own text colour (ink) on light, as the brand book has it */
    mark: Tone | null
    ok: Tone
    info: Tone
    warn: Tone
    err: Tone
}

/** The dark theme of docs/design_system.md: brand tokens and status colours as text. */
const DARK: Palette = {
    green: { rgb: [0x00, 0xff, 0x66], basic: '32' },
    cyan: { rgb: [0x00, 0xf0, 0xff], basic: '36' },
    blue: { rgb: [0x0a, 0x5c, 0xff], basic: '34' },
    muted: { rgb: [0x94, 0xa3, 0xb8], basic: '2' },
    mark: { rgb: [0x00, 0xff, 0x66], basic: '32' },
    ok: { rgb: [0x6e, 0xe7, 0xb7], basic: '32' },
    info: { rgb: [0x7d, 0xd3, 0xfc], basic: '36' },
    warn: { rgb: [0xfc, 0xd3, 0x4d], basic: '33' },
    err: { rgb: [0xfc, 0xa5, 0xa5], basic: '31' },
}

/** The light theme: green and cyan as text take their darker text tokens. */
const LIGHT: Palette = {
    green: { rgb: [0x00, 0x7a, 0x33], basic: '32' },
    cyan: { rgb: [0x00, 0x6e, 0x7a], basic: '36' },
    blue: { rgb: [0x0a, 0x5c, 0xff], basic: '34' },
    muted: { rgb: [0x47, 0x55, 0x69], basic: '2' },
    mark: null,
    ok: { rgb: [0x06, 0x5f, 0x46], basic: '32' },
    info: { rgb: [0x07, 0x59, 0x85], basic: '36' },
    warn: { rgb: [0x92, 0x40, 0x0e], basic: '33' },
    err: { rgb: [0x99, 0x1b, 0x1b], basic: '31' },
}

/** What the terminal can show. */
export interface TerminalLook {
    /** 24-bit colour (COLORTERM truecolor or 24bit); the 16 basic colours otherwise */
    truecolor: boolean
    palette: Palette
    /** URLs as OSC 8 hyperlinks; terminals without them show the text as it is */
    links: boolean
}

/**
 * The look of the terminal from its environment. A light background is only known when the terminal says so in
 * COLORFGBG (its last field the background colour: 7 or 15 is light); dark is the default, as in the brand.
 */
export function terminalLook(env: NodeJS.ProcessEnv): TerminalLook {
    const background = Number((env.COLORFGBG ?? '').split(';').pop() ?? '')
    return {
        truecolor: /^(truecolor|24bit)$/i.test(env.COLORTERM ?? ''),
        palette: background === 7 || background === 15 ? LIGHT : DARK,
        // The Linux console prints the escape as text
        links: env.TERM !== 'linux',
    }
}

const RESET = '\u001b[0m'

/** Text in a colour, optionally bold. */
function paint(look: TerminalLook, text: string, tone: Tone | null, bold = false): string {
    if (text === '') {
        return ''
    }
    const codes = [
        ...(bold ? ['1'] : []),
        ...(tone === null ? [] : [look.truecolor ? `38;2;${tone.rgb.join(';')}` : tone.basic]),
    ]
    return codes.length === 0 ? text : `\u001b[${codes.join(';')}m${text}${RESET}`
}

/** A URL in a text as a hyperlink to itself; the text stays as it is. */
function linkify(look: TerminalLook, text: string): string {
    if (!look.links) {
        return text
    }
    return text.replace(URL_PATTERN, (url) => `\u001b]8;;${url}\u001b\\${url}\u001b]8;;\u001b\\`)
}

/** A URL up to the first space or bracket, without a full stop or comma that ends the sentence. */
const URL_PATTERN = /https?:\/\/[^\s"'<>()]*[^\s"'<>().,;:]/g

/** Width of a label and its padding: every line of facts starts with one. */
const LABEL_WIDTH = 13

/** Labels that warn. */
const WARNING_LABELS = new Set(['Notice', 'Limit'])

/** The line every tunnel prints after its facts, in the words of output.ts. */
const WAITING_LINE = 'Requests appear below as they arrive: method, path, status, duration. Press Ctrl+C to stop.'

/**
 * The rabbit of docs/brand/logo/hopwire-mark-green.svg: its paths sampled and traced in Braille dots (2 by 4 dots per
 * cell), 6 rows high. Smaller it no longer reads as the rabbit. A single dotted line, never filled, as the brand asks.
 */
export const MARK = [
    '       ⢻⡙⠲⣄',
    '        ⠓⢦⣈⠧⣄⣀',
    '  ⡖⢲⠴⠚⠉⠉⠑⠲⠞  ⠈⢳',
    '  ⠉⡏  ⡄    ⣠⠖⠒⠋',
    '⢀⡖⠚⣁⣀⡼⠁⠒⠒⠒⠲⢬⣙⠲⡄',
    '⣞⡼⠉⠁        ⠈⠙⠁',
]

/** A line for the dot of a mode or a source. */
const DOT = '●'

/** The words of a text in lines of at most `width` characters; a longer word gets a line of its own. */
export function wrap(text: string, width: number): string[] {
    const lines: string[] = []
    let current = ''
    for (const word of text.split(' ')) {
        if (current === '') {
            current = word
        } else if (current.length + 1 + word.length <= width) {
            current += ` ${word}`
        } else {
            lines.push(current)
            current = word
        }
    }
    lines.push(current)
    return lines
}

export interface ScreenOptions {
    look: TerminalLook
    /** Columns of the terminal now; read for every line, so a resized window gets lines of its new width */
    width: () => number
    /** The version of the CLI, shown in the header */
    version: string
    /** The keys of a running tunnel will be read (stdin is a terminal), so the hint names them */
    shortcuts: boolean
}

/**
 * Renders the lines of a command for a terminal. It holds a little state: whether the header was shown and which
 * facts were printed, so the hint under them names only the keys that do something.
 */
export class TerminalScreen {
    private headerShown = false
    private readonly seen = new Set<string>()

    constructor(private readonly options: ScreenOptions) {}

    private get look(): TerminalLook {
        return this.options.look
    }

    private get width(): number {
        // Narrower than this a table is no help; a line then simply wraps in the terminal
        return Math.max(this.options.width(), 60)
    }

    /** One line of a command as it is shown: possibly several lines of the terminal, joined by newlines. */
    render(line: string): string {
        const { look } = this
        const { palette } = look

        if (line === WAITING_LINE) {
            return [paint(look, 'Requests appear below as they arrive.', palette.muted), this.keyHint()].join('\n')
        }
        if (line === 'Press Ctrl+C to stop.') {
            return paint(look, line, palette.muted)
        }
        if (line === 'Next steps') {
            return paint(look, line, null, true)
        }

        const label = /^[A-Z][A-Za-z]*(?: [A-Za-z]+)? +(?=\S)/.exec(line)?.[0]
        if (label !== undefined && label.length === LABEL_WIDTH) {
            const name = label.trimEnd()
            this.seen.add(name)
            // A tunnel gets the one-line header, a login that just went through the mark
            const header = this.headerShown
                ? ''
                : name === 'Mode'
                  ? this.header()
                  : name === 'Logged in'
                    ? `${this.markBlock()}\n\n`
                    : ''
            return header + this.fact(name, line.slice(LABEL_WIDTH))
        }

        // What the user copies: a command or a URL on a line of its own; never wrapped, so it copies in one piece
        if (/^ {6}\S/.test(line)) {
            return paint(look, linkify(look, line), palette.cyan)
        }
        // The sentences of the next steps keep their indent on every line
        const indent = /^( {2,4})\S/.exec(line)?.[1]
        if (indent !== undefined) {
            return wrap(line.slice(indent.length), this.width - indent.length)
                .map((part) => `${indent}${linkify(look, part)}`)
                .join('\n')
        }
        return decorate(line)
    }

    /** The header above the first line of a tunnel: the live dot, the name and the version. */
    private header(): string {
        this.headerShown = true
        const { look } = this
        return `${paint(look, DOT, look.palette.green)} ${paint(look, 'hopwire', null, true)} ${paint(look, this.options.version, look.palette.muted)}\n\n`
    }

    /**
     * The mark with the name and the version beside it, for the moments a person meets the CLI rather than the
     * traffic: hopwire --version, hopwire init and a login that went through. Tunnels keep the one-line header.
     */
    markBlock(): string {
        this.headerShown = true
        const { look } = this
        const width = Math.max(...MARK.map((row) => row.length))
        const beside: Record<number, string> = {
            2: `${paint(look, 'hopwire', null, true)} ${paint(look, this.options.version, look.palette.muted)}`,
            3: paint(look, 'HTTP and webhook gateway', look.palette.muted),
        }
        return MARK.map((row, index) => {
            const text = beside[index]
            return text === undefined
                ? paint(look, row, look.palette.mark)
                : `${paint(look, row.padEnd(width), look.palette.mark)}   ${text}`
        }).join('\n')
    }

    /** A line of facts: the label in bold, the value wrapped under itself. */
    private fact(name: string, value: string): string {
        const { look } = this
        const { palette } = look
        const labelText = paint(look, name.padEnd(LABEL_WIDTH), WARNING_LABELS.has(name) ? palette.warn : null, true)
        const dots = name === 'Mode' ? this.modeDots(value) : ''
        // Each dot is one column, and a space follows them
        const dotWidth = dots === '' ? 0 : dots.split(DOT).length
        const parts = wrap(value, this.width - LABEL_WIDTH - dotWidth)
        const accent = name === 'Public URL' || name === 'Inspector' ? palette.cyan : null
        return parts
            .map((part, index) => {
                const start =
                    index === 0 ? `${labelText}${dots === '' ? '' : `${dots} `}` : ' '.repeat(LABEL_WIDTH + dotWidth)
                return `${start}${paint(look, linkify(look, part), accent)}`
            })
            .join('\n')
    }

    /** The dots of a mode: cyan for private P2P, blue for the public URL through the edge. */
    private modeDots(value: string): string {
        const { look } = this
        const cyan = paint(look, DOT, look.palette.cyan)
        const blue = paint(look, DOT, look.palette.blue)
        if (value.startsWith('public and private')) {
            return `${blue}${cyan}`
        }
        if (value.startsWith('public')) {
            return blue
        }
        return value.startsWith('private') ? cyan : ''
    }

    /** The keys of a running tunnel, or how to stop it when no keys are read. */
    private keyHint(): string {
        const { look } = this
        if (!this.options.shortcuts) {
            return paint(look, 'Press Ctrl+C to stop.', look.palette.muted)
        }
        const keys: Array<[string, string]> = []
        if (this.seen.has('Inspector')) {
            keys.push(['o', 'open the inspector'])
        }
        if (this.seen.has('Public URL')) {
            keys.push(['c', 'copy the public URL'])
        }
        if (this.seen.has('Inspector')) {
            keys.push(['r', 'replay the last request'])
        }
        keys.push(['q', 'quit'])
        return keys
            .map(([key, what]) => `${paint(look, key, null, true)} ${paint(look, what, look.palette.muted)}`)
            .join(paint(look, '  ·  ', look.palette.muted))
    }

    /**
     * One exchange as a row: time, method, path, status, duration, size and where it came from. The path is cut to
     * the width of the terminal so the columns stay in line; method and path of a teammate's log are written by
     * another machine and pass through printable().
     */
    row(exchange: CapturedExchange, label = ''): string {
        const { look } = this
        const { palette } = look
        const { request, response } = exchange
        const wide = this.width >= 90

        const time = wide ? `${paint(look, clock(exchange.timestamp), palette.muted)}  ` : ''
        const method = printable(request.method).padEnd(7)
        const status = String(response.status)
        const duration = formatDuration(response.durationMs).padStart(7)
        const size = wide ? formatSize(responseSize(exchange)).padStart(9) : ''

        // label, time, method + space, path, two spaces, status, duration, size, two spaces, tag
        // The tag column has one width whatever the tag, so the paths of all rows end in the same column
        const fixed = label.length + (wide ? 10 : 0) + 8 + 2 + 3 + 7 + (wide ? 9 : 0) + 2 + TAG_WIDTH
        const pathWidth = Math.max(this.width - fixed - 1, 12)
        const shown = truncate(printable(request.path), pathWidth).padEnd(pathWidth)

        const slow = response.durationMs >= 1000
        return (
            `${label}${time}${paint(look, method, null, true)} ${shown}  ` +
            `${paint(look, status, statusTone(palette, response.status))}` +
            `${paint(look, duration, slow ? palette.warn : palette.muted)}` +
            `${paint(look, size, palette.muted)}  ${sourceTag(exchange, look)}`
        )
    }

    /** A start that failed: a cross and the sentence, the hint dimmed under it. */
    failure(message: string, hint: string | null): string {
        const { look } = this
        const lines = message.split('\n').flatMap((line) => wrap(line, this.width - 2))
        const shown = lines.map((line, index) =>
            index === 0 ? `${paint(look, '✖', look.palette.err, true)} ${paint(look, line, null, true)}` : `  ${line}`
        )
        if (hint !== null) {
            shown.push(`  ${paint(look, linkify(look, hint), look.palette.muted)}`)
        }
        return shown.join('\n')
    }

    /** A line about something a key did, set apart from the rows of exchanges. */
    say(text: string, problem = false): string {
        const { look } = this
        return `${paint(look, '›', problem ? look.palette.err : look.palette.green, true)} ${paint(look, linkify(look, text), problem ? null : look.palette.muted)}`
    }
}

/** The time of day as HH:MM:SS on this machine's clock. */
function clock(timestamp: number): string {
    const date = new Date(timestamp)
    return [date.getHours(), date.getMinutes(), date.getSeconds()]
        .map((part) => String(part).padStart(2, '0'))
        .join(':')
}

/** 12 ms, 1.4 s */
export function formatDuration(ms: number): string {
    return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`
}

/** The size of a response body in binary units: 512 B, 1.2 KiB, 3.4 MiB; a trailing + when only part was captured. */
export function formatSize(size: { bytes: number; more: boolean } | null): string {
    if (size === null) {
        return ''
    }
    const { bytes, more } = size
    const shown =
        bytes < 1024
            ? `${bytes} B`
            : bytes < 1024 * 1024
              ? `${(bytes / 1024).toFixed(1)} KiB`
              : `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
    return more ? `${shown}+` : shown
}

/**
 * The size of the response body: Content-Length when the service sent one, otherwise what was captured (with "more"
 * when the capture was cut). Null for the handshake of a WebSocket, which has no body.
 */
export function responseSize(exchange: CapturedExchange): { bytes: number; more: boolean } | null {
    const { response } = exchange
    if (response.status === 101) {
        return null
    }
    const declared = response.headers.find(([name]) => name.toLowerCase() === 'content-length')?.[1]
    if (declared !== undefined && /^\d+$/.test(declared)) {
        return { bytes: Number(declared), more: false }
    }
    const base64 = response.bodyBase64
    const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
    return { bytes: (base64.length / 4) * 3 - padding, more: response.bodyTruncated }
}

/** The tag at the end of a row: where the exchange came in, and ws for the handshake of a WebSocket. */
function sourceTag(exchange: CapturedExchange, look: TerminalLook): string {
    const { palette } = look
    const ws = paint(look, exchange.response.status === 101 ? ' ws' : '', palette.info)
    switch (exchange.source) {
        case 'public_edge':
            return `${paint(look, DOT, palette.blue)} public${ws}`
        case 'p2p_peer':
            return `${paint(look, DOT, palette.cyan)} p2p${ws}`
        case 'replay':
            return `${paint(look, 'replay', palette.warn)}${ws}`
        default:
            return `${paint(look, 'local', palette.muted)}${ws}`
    }
}

function statusTone(palette: Palette, status: number): Tone {
    if (status >= 500) {
        return palette.err
    }
    if (status >= 400) {
        return palette.warn
    }
    if (status >= 300 || status < 200) {
        return palette.info
    }
    return palette.ok
}

/** Width of the widest common tag, "● public" or "replay ws"; a wider one (public ws) overhangs by two. */
const TAG_WIDTH = 9

/** A text cut to `width` characters with an ellipsis at the end. */
function truncate(text: string, width: number): string {
    return text.length <= width ? text : `${text.slice(0, Math.max(width - 1, 0))}…`
}

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

/**
 * A spinner on one line of standard error while a tunnel starts. It is cleared before anything else is written, so
 * the lines of the command stand where they would stand without it.
 */
export class Spinner {
    private timer: NodeJS.Timeout | null = null
    private frame = 0

    constructor(
        private readonly output: { write(text: string): unknown },
        private readonly look: TerminalLook,
        private readonly text: string,
        private readonly intervalMs = 80
    ) {}

    start(): void {
        if (this.timer !== null) {
            return
        }
        // The cursor is hidden while it spins and shown again on stop, also when the process exits on its own
        this.output.write('\u001b[?25l')
        process.once('exit', this.stop)
        this.draw()
        this.timer = setInterval(() => this.draw(), this.intervalMs)
        this.timer.unref()
    }

    stop = (): void => {
        if (this.timer === null) {
            return
        }
        clearInterval(this.timer)
        this.timer = null
        process.off('exit', this.stop)
        this.output.write('\r\u001b[2K\u001b[?25h')
    }

    private draw(): void {
        const frame = FRAMES[this.frame % FRAMES.length] ?? ''
        this.frame += 1
        this.output.write(
            `\r\u001b[2K${paint(this.look, frame, this.look.palette.green)} ${paint(this.look, this.text, this.look.palette.muted)}`
        )
    }
}

/** What the spinner says while each command that runs a tunnel starts. */
export const STARTING: Record<string, string> = {
    http: 'Starting the tunnel',
    up: 'Starting the services of hopwire.yaml',
    watch: "Looking for your teammate's log",
    connect: 'Connecting to your teammate',
}
