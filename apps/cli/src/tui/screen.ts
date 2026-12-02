import { clip } from './text.js'

/**
 * The drawing layer of the full-screen view, and the only code that talks to the terminal. It takes the whole window
 * (the alternate screen, so the scrollback of the shell is untouched and comes back on exit), is handed the lines of a
 * frame and writes only the lines that changed, so nothing flickers under fast traffic. It also knows which part of
 * the screen is which thing to click.
 */

/** A part of a line that can be clicked: its columns (from, up to but not including to) and what it stands for. */
export interface Hit {
    from: number
    to: number
    id: string
}

export interface Line {
    /** May hold colour and link sequences; cut to the width of the window when drawn */
    text: string
    hits?: Hit[]
}

/** The part of a terminal the screen needs; `process.stdout` is one. */
export interface ScreenOutput {
    write(text: string): unknown
    columns?: number
    rows?: number
    on(event: 'resize', listener: () => void): unknown
    off(event: 'resize', listener: () => void): unknown
}

const ENTER = [
    '\u001b[?1049h', // the alternate screen
    '\u001b[?25l', // no cursor
    '\u001b[?7l', // no wrapping: a line that is too long is cut, never pushed to the next one
    '\u001b[?1000h', // mouse buttons and the wheel
    '\u001b[?1006h', // as SGR reports, which have no limit on the column
    '\u001b[2J',
].join('')

const LEAVE = ['\u001b[?1006l', '\u001b[?1000l', '\u001b[?7h', '\u001b[?25h', '\u001b[?1049l'].join('')

export class Screen {
    private active = false
    private drawn: string[] = []
    private hits: Hit[][] = []
    private readonly onResize = (): void => {
        this.drawn = []
        this.resized()
    }

    constructor(
        private readonly output: ScreenOutput,
        /** Called when the window changed its size: the view draws a frame of the new size */
        private readonly resized: () => void
    ) {}

    get width(): number {
        return Math.max(this.output.columns ?? 80, 20)
    }

    get height(): number {
        return Math.max(this.output.rows ?? 24, 8)
    }

    get running(): boolean {
        return this.active
    }

    start(): void {
        if (this.active) {
            return
        }
        this.active = true
        this.drawn = []
        this.output.write(ENTER)
        this.output.on('resize', this.onResize)
    }

    /** Gives the terminal back as it was. Safe to call twice, and from an exit handler. */
    stop(): void {
        if (!this.active) {
            return
        }
        this.active = false
        this.output.off('resize', this.onResize)
        this.output.write(LEAVE)
    }

    /** Draws a frame: one line per row of the window. Only rows that differ from what is on screen are written. */
    draw(lines: readonly Line[]): void {
        if (!this.active) {
            return
        }
        const { width, height } = this
        let out = ''
        const hits: Hit[][] = []
        for (let row = 0; row < height; row += 1) {
            const line = lines[row]
            // Cut to the window, colours ended, the rest of the row erased
            const text = `${clip(line?.text ?? '', width)}\u001b[0m\u001b[K`
            hits.push(line?.hits ?? [])
            if (this.drawn[row] !== text) {
                out += `\u001b[${row + 1};1H${text}`
                this.drawn[row] = text
            }
        }
        this.hits = hits
        if (out !== '') {
            // Synchronised output: a terminal that knows it shows the frame at once
            this.output.write(`\u001b[?2026h${out}\u001b[?2026l`)
        }
    }

    /** What is at a cell, for a click; null where nothing is. */
    hitAt(x: number, y: number): string | null {
        for (const hit of this.hits[y] ?? []) {
            if (x >= hit.from && x < hit.to) {
                return hit.id
            }
        }
        return null
    }

    /** Sends a sequence the terminal acts on without showing it (the clipboard of the terminal). */
    control(sequence: string): void {
        this.output.write(sequence)
    }
}
