import type { CapturedExchange } from '@hopwire/protocol'
import { PEER_LABEL } from './output.js'
import type { FeedStats, TerminalScreen } from './terminal.js'

/** Exchanges kept for the arrow keys, the details and the replay notes; older ones are let go. */
const KEPT = 500

/** Durations the median and the slowest are taken from. */
const DURATIONS = 200

/** The sparkline: one bar per 5 s over the last minute. */
const BUCKET_MS = 5_000
const BUCKETS = 12

/** How long the dot of the status line stays lit after a request. */
const PULSE_MS = 600

/** Erases the line the cursor is on and puts the cursor at its start. */
const CLEAR_LINE = '\r\u001b[2K'

/**
 * The bottom of the terminal while a tunnel runs: the rows of exchanges scroll above, and one status line stays under
 * them, redrawn in place. Everything written to the terminal while it runs goes through `write`, which takes the status
 * line away, writes, and draws it again, so no line is ever torn.
 */
export class LiveFeed {
    private readonly kept: CapturedExchange[] = []
    private readonly durations: number[] = []
    private readonly arrivals: number[] = []
    private requests = 0
    private clientErrors = 0
    private serverErrors = 0
    private lastArrival = 0
    private edge: boolean | null = null
    private shared = false
    private watcher = false
    private readonly teammates = new Map<string, number>()
    /** Index into `kept` of the picked row; null follows the newest */
    private picked: number | null = null
    private footer = false
    private timer: NodeJS.Timeout | null = null

    constructor(
        private readonly screen: TerminalScreen,
        private readonly output: { write(text: string): unknown },
        private readonly columns: () => number,
        private readonly now: () => number = Date.now
    ) {}

    /** Lines above the status line; a text of several lines is written as one. */
    write(text: string): void {
        this.observe(text)
        this.output.write(`${this.footer ? CLEAR_LINE : ''}${text}\n${this.footerText()}`)
    }

    /** Something written around the status line by someone else (standard error): taken away before, drawn after. */
    around(write: () => void): void {
        if (this.footer) {
            this.output.write(CLEAR_LINE)
        }
        write()
        if (this.footer) {
            this.output.write(this.footerText())
        }
    }

    /** One exchange: its row, and under a replay what changed against its original. */
    exchange(exchange: CapturedExchange, label = ''): void {
        this.count(exchange)
        const original =
            exchange.source === 'replay' && exchange.replayOf !== undefined
                ? this.kept.find((entry) => entry.id === exchange.replayOf)
                : undefined
        this.kept.push(exchange)
        if (this.kept.length > KEPT) {
            this.kept.shift()
            this.picked = this.picked === null ? null : this.picked > 0 ? this.picked - 1 : null
        }
        const row = this.screen.row(exchange, label)
        this.write(original === undefined ? row : `${row}\n${this.screen.replayNote(original, exchange)}`)
    }

    /** The tunnel runs: the status line appears and keeps itself current. */
    start(): void {
        if (this.footer) {
            return
        }
        this.footer = true
        this.output.write(this.footerText())
        this.timer = setInterval(() => this.redraw(), 1000)
        this.timer.unref()
    }

    /** Takes the status line away for good: the process is about to end. */
    stop(): void {
        if (this.timer !== null) {
            clearInterval(this.timer)
            this.timer = null
        }
        if (this.footer) {
            this.footer = false
            this.output.write(CLEAR_LINE)
        }
    }

    /** Moves the pick one row up (-1) or down (+1); down past the newest follows the newest again. */
    move(step: -1 | 1): void {
        if (this.kept.length === 0) {
            return
        }
        const at = this.picked ?? this.kept.length
        const next = at + step
        this.picked = next >= this.kept.length ? null : Math.max(next, 0)
        this.redraw()
    }

    /** Follows the newest row again. */
    unpick(): void {
        this.picked = null
        this.redraw()
    }

    /** The picked row, else the newest one that is not itself a replay. */
    target(): CapturedExchange | null {
        if (this.picked !== null) {
            return this.kept[this.picked] ?? null
        }
        for (let index = this.kept.length - 1; index >= 0; index -= 1) {
            const entry = this.kept[index]
            if (entry !== undefined && entry.source !== 'replay') {
                return entry
            }
        }
        return null
    }

    /** Unfolds the target under the feed. */
    details(inspector: boolean): boolean {
        const target = this.target()
        if (target === null) {
            return false
        }
        this.write(this.screen.details(target, inspector))
        return true
    }

    /** What the status line shows now. */
    stats(): FeedStats {
        const now = this.now()
        const sorted = [...this.durations].sort((a, b) => a - b)
        const perBucket = Array.from({ length: BUCKETS }, () => 0)
        for (const arrival of this.arrivals) {
            const age = Math.floor((now - arrival) / BUCKET_MS)
            if (age >= 0 && age < BUCKETS) {
                perBucket[BUCKETS - 1 - age] = (perBucket[BUCKETS - 1 - age] ?? 0) + 1
            }
        }
        let teammates = 0
        for (const count of this.teammates.values()) {
            teammates += count > 0 ? 1 : 0
        }
        return {
            requests: this.requests,
            clientErrors: this.clientErrors,
            serverErrors: this.serverErrors,
            median: sorted.length === 0 ? null : (sorted[Math.floor((sorted.length - 1) / 2)] ?? null),
            slowest: sorted.length === 0 ? null : (sorted[sorted.length - 1] ?? null),
            perBucket,
            pulse: now - this.lastArrival < PULSE_MS,
            edge: this.edge,
            teammates: this.shared ? teammates : null,
            selected: this.picked === null ? null : (this.kept[this.picked] ?? null),
        }
    }

    private count(exchange: CapturedExchange): void {
        const now = this.now()
        // A replay is no request that came in: it is not counted
        if (exchange.source !== 'replay') {
            this.requests += 1
            const { status } = exchange.response
            if (status >= 500) {
                this.serverErrors += 1
            } else if (status >= 400) {
                this.clientErrors += 1
            }
            this.durations.push(exchange.response.durationMs)
            if (this.durations.length > DURATIONS) {
                this.durations.shift()
            }
            this.arrivals.push(now)
            while ((this.arrivals[0] ?? now) < now - BUCKET_MS * BUCKETS) {
                this.arrivals.shift()
            }
        }
        this.lastArrival = now
    }

    /**
     * The facts the status line needs, read from the plain lines of the command: a public URL, the edge's connection,
     * sharing, and teammates coming and going. The lines say it already; nothing else has to report it twice.
     */
    private observe(text: string): void {
        for (const line of text.split('\n')) {
            const plain = line.replace(ANSI, '')
            if (plain.startsWith('Public URL ')) {
                this.edge = true
            } else if (plain.startsWith('Edge         connection lost')) {
                this.edge = false
            } else if (plain.startsWith('Edge         connected again')) {
                this.edge = true
            } else if (plain.startsWith('Watching ')) {
                // hopwire watch: the teammate is the other side; the count is of the sharer's teammates
                this.watcher = true
                this.shared = false
            } else if (plain.startsWith('Peer key ') && !this.watcher) {
                this.shared = true
            } else if (plain.startsWith(PEER_LABEL)) {
                const match = /^\S+ +(\S+) (is watching|stopped watching|connected|disconnected)/.exec(plain)
                if (match !== null) {
                    const key = match[1] ?? ''
                    const here = match[2] === 'is watching' || match[2] === 'connected'
                    this.teammates.set(key, Math.max((this.teammates.get(key) ?? 0) + (here ? 1 : -1), 0))
                }
            }
        }
    }

    private footerText(): string {
        return this.footer ? this.screen.statusLine(this.stats(), this.columns()) : ''
    }

    private redraw(): void {
        if (this.footer) {
            this.output.write(`${CLEAR_LINE}${this.footerText()}`)
        }
    }
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[\d;?]*[A-Za-z]|\u001b\]8;;[^\u001b]*\u001b\\/g
