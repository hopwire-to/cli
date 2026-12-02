import type { CapturedExchange } from '@hopwire/protocol'
import type { Running } from '../cli.js'
import { mainPublicUrl, PEER_LABEL } from '../output.js'

/**
 * What the full-screen view knows: the tunnel that runs, the facts its start printed, what happened since, and the
 * exchanges. The commands keep printing their plain lines; the view reads its facts from them, as the status line of
 * the scrolling feed did, so nothing has to report a thing twice.
 */

export interface ServiceInfo {
    name: string
    /** The loopback entry point; null for watch */
    url: string | null
    /** Origin of the local service; null when it is not known */
    target: string | null
    publicUrl: string | null
}

export interface TunnelInfo {
    kind: 'http' | 'up' | 'watch'
    services: ServiceInfo[]
    /** The inspector with the access key of the run; null with --no-inspect */
    inspectorUrl: string | null
    /** The URL to give out; null when nothing is public */
    publicUrl: string | null
    logKey: string
    /** Public key of this machine; null when nothing is shared */
    peerKey: string | null
    agent: boolean
    /** Where replays of a watched log go; null without one or for a tunnel of one's own */
    replayTarget: string | null
}

/** What the view needs of a running tunnel; null for commands that show no exchanges. */
export function tunnelInfo(running: Running): TunnelInfo | null {
    switch (running.kind) {
        case 'http':
            return {
                kind: 'http',
                services: [{ name: '', url: running.url, target: null, publicUrl: running.publicUrl }],
                inspectorUrl: running.inspectorUrl,
                publicUrl: running.publicUrl,
                logKey: running.logKey,
                peerKey: running.peerKey,
                agent: running.agentSocket !== null,
                replayTarget: null,
            }
        case 'up': {
            const published = running.services.find((service) => service.publicUrl !== null)
            return {
                kind: 'up',
                services: running.services.map((service) => ({
                    name: service.name,
                    url: service.url,
                    target: service.target,
                    publicUrl: mainPublicUrl(service.publicUrl, service.customDomains),
                })),
                inspectorUrl: running.inspectorUrl,
                publicUrl: published === undefined ? null : mainPublicUrl(published.publicUrl, published.customDomains),
                logKey: running.logKey,
                peerKey: running.peerKey,
                agent: running.agentSocket !== null,
                replayTarget: null,
            }
        }
        case 'watch':
            return {
                kind: 'watch',
                services: [],
                inspectorUrl: running.inspectorUrl,
                publicUrl: null,
                logKey: running.logKey,
                peerKey: running.peerKey,
                agent: running.agentSocket !== null,
                replayTarget: running.replayTarget,
            }
        default:
            return null
    }
}

/** Width of a label and its padding: every line of facts starts with one. */
const LABEL_WIDTH = 13

/** Labels whose line is a warning. */
const WARNING_LABELS = new Set(['Notice', 'Limit', 'Drift'])

export interface Fact {
    label: string
    value: string
    warning: boolean
}

export interface Happening {
    at: number
    /** The label of the line (Edge, Peer, Limit); empty for a line without one */
    label: string
    text: string
    problem: boolean
}

/** Things that happened are kept up to this many; older ones are let go. */
const HAPPENINGS = 300

// eslint-disable-next-line no-control-regex -- colour and link sequences start with ESC
const ANSI = /\u001b\[[\d;?]*[A-Za-z]|\u001b\]8;;[^\u001b]*\u001b\\/g

/** The facts of the start and what happened since, read from the lines the command prints. */
export class Facts {
    readonly facts: Fact[] = []
    readonly happenings: Happening[] = []
    /** Whether the connection to the edge stands; null for a tunnel without a public URL */
    edge: boolean | null = null
    private started = false
    /** Per teammate (the short form of their key): replications of the log and streams of hopwire connect */
    private readonly teammates = new Map<string, { watching: number; connected: number }>()
    /** Problems since the Status tab was last looked at */
    unseenProblems = 0

    constructor(private readonly now: () => number = Date.now) {}

    /** The tunnel is started again with other settings: its lines are the facts from now on. */
    reset(): void {
        this.facts.length = 0
        this.started = false
        this.edge = null
        this.teammates.clear()
    }

    /** The tunnel runs: from now on a line is something that happened, not a fact of the start. */
    start(): void {
        this.started = true
    }

    /** One printed line, or several joined by newlines. Returns what happened, for the view to show at once. */
    line(text: string): Happening[] {
        const happened: Happening[] = []
        for (const raw of text.split('\n')) {
            const line = raw.replace(ANSI, '')
            if (line.trim() === '') {
                continue
            }
            const label = /^[A-Z][A-Za-z]*(?: [A-Za-z]+)? +(?=\S)/.exec(line)?.[0]
            const name = label !== undefined && label.length === LABEL_WIDTH ? label.trimEnd() : ''
            const value = name === '' ? line.trim() : line.slice(LABEL_WIDTH)
            this.observe(line)
            if (!this.started) {
                // The next steps of the start are the Share tab; the facts are kept
                if (name !== '') {
                    this.facts.push({ label: name, value, warning: WARNING_LABELS.has(name) })
                }
                continue
            }
            const problem =
                WARNING_LABELS.has(name) || /connection lost|could not|failed|no longer|refused/i.test(value)
            happened.push(this.happen(name, value, problem))
        }
        return happened
    }

    /** A line of standard error while the tunnel runs. */
    problem(text: string): Happening {
        return this.happen('', text.replace(ANSI, '').trim(), true)
    }

    /** Something the view itself wants on record (a replay and what changed). */
    note(text: string): Happening {
        return this.happen('', text, false)
    }

    /** Teammates who watch or are connected now. */
    get teammateCount(): number {
        return this.teammatesNow.length
    }

    /** Who is here now, by the start and end of their machine's key, and what they do. */
    get teammatesNow(): Array<{ key: string; watching: boolean; connected: boolean }> {
        return [...this.teammates]
            .filter(([, here]) => here.watching > 0 || here.connected > 0)
            .map(([key, here]) => ({ key, watching: here.watching > 0, connected: here.connected > 0 }))
    }

    /** The value of the first fact with this label. */
    fact(label: string): string | null {
        return this.facts.find((fact) => fact.label === label)?.value ?? null
    }

    private happen(label: string, text: string, problem: boolean): Happening {
        const happening = { at: this.now(), label, text, problem }
        this.happenings.push(happening)
        if (this.happenings.length > HAPPENINGS) {
            this.happenings.shift()
        }
        if (problem) {
            this.unseenProblems += 1
        }
        return happening
    }

    private observe(line: string): void {
        if (line.startsWith('Public URL ')) {
            this.edge = true
        } else if (line.startsWith('Edge         connection lost')) {
            this.edge = false
        } else if (line.startsWith('Edge         connected again')) {
            this.edge = true
        } else if (line.startsWith(PEER_LABEL)) {
            const match = /^\S+ +(\S+) (is watching|stopped watching|connected|disconnected)/.exec(line)
            if (match !== null) {
                const here = this.teammates.get(match[1] ?? '') ?? { watching: 0, connected: 0 }
                const kind = match[2] === 'is watching' || match[2] === 'stopped watching' ? 'watching' : 'connected'
                const step = match[2] === 'is watching' || match[2] === 'connected' ? 1 : -1
                here[kind] = Math.max(here[kind] + step, 0)
                this.teammates.set(match[1] ?? '', here)
            }
        }
    }
}

export interface Entry {
    exchange: CapturedExchange
    /** The service column of hopwire up; empty for one service */
    label: string
}

/** Exchanges kept for the list; when the limit is reached the oldest fifth is let go at once. */
const KEPT = 5000

export class Traffic {
    readonly entries: Entry[] = []
    requests = 0
    failed = 0

    /** Adds an exchange; returns how many of the oldest entries were let go to make room. */
    add(exchange: CapturedExchange, label: string): Entry[] {
        this.entries.push({ exchange, label })
        // A replay is no request that came in
        if (exchange.source !== 'replay') {
            this.requests += 1
            this.failed += exchange.response.status >= 400 ? 1 : 0
        }
        return this.entries.length > KEPT ? this.entries.splice(0, KEPT / 5) : []
    }

    find(id: string): Entry | null {
        return this.entries.find((entry) => entry.exchange.id === id) ?? null
    }
}
