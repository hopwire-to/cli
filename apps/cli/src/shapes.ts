import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { CapturedExchange } from '@hopwire/protocol'
import { printable } from './output.js'
import { recogniseWebhook } from './webhook.js'

/**
 * Payload drift: the shape of the JSON bodies of each provider's events, as this machine saw them, and a line when a
 * new body of the same event differs: a field never seen, a field that was always there and is missing, a field whose
 * type changed. Only paths and types are kept, never values, in shapes.json of the data directory.
 */

/** How deep into a body paths are followed, and how many of one body are kept. */
const MAX_DEPTH = 6
const MAX_PATHS = 500

/** Samples needed before something counts as new, and before a missing field counts as missing. */
const NEW_AFTER = 3
const MISSING_AFTER = 5

/** Bodies larger than this are not read for their shape. */
const PARSE_LIMIT_BYTES = 1024 * 1024

/** Events kept in the file; the ones seen least recently go first. */
const MAX_EVENTS = 500

type JsonType = 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null'

interface EventShape {
    samples: number
    firstSeen: number
    lastSeen: number
    /** Path to how often it was present and the types it had */
    paths: Record<string, { count: number; types: JsonType[] }>
}

export interface Drift {
    provider: string
    event: string
    added: string[]
    missing: string[]
    retyped: Array<{ path: string; was: JsonType[]; now: JsonType }>
    /** Samples before this one, and since when */
    samples: number
    since: number
}

/** The paths of a JSON value with their types: `data.object.id` -> string; array items share `items[]`. */
export function shapeOf(value: unknown): Map<string, JsonType> {
    const paths = new Map<string, JsonType>()
    const walk = (node: unknown, at: string, depth: number): void => {
        if (paths.size >= MAX_PATHS) {
            return
        }
        const type = typeOf(node)
        if (at !== '') {
            paths.set(at, type)
        }
        if (depth >= MAX_DEPTH) {
            return
        }
        if (type === 'object') {
            for (const [key, child] of Object.entries(node as Record<string, unknown>)) {
                walk(child, at === '' ? key : `${at}.${key}`, depth + 1)
            }
        } else if (type === 'array') {
            for (const item of node as unknown[]) {
                walk(item, `${at}[]`, depth + 1)
            }
        }
    }
    walk(value, '', 0)
    return paths
}

function typeOf(value: unknown): JsonType {
    if (value === null) {
        return 'null'
    }
    if (Array.isArray(value)) {
        return 'array'
    }
    const type = typeof value
    return type === 'object' || type === 'string' || type === 'number' || type === 'boolean' ? type : 'null'
}

/** The book of shapes of one data directory. */
export class ShapeBook {
    private constructor(
        private readonly file: string,
        private readonly events: Map<string, EventShape>
    ) {}

    /** Opens shapes.json of the data directory; a missing or unreadable file starts an empty book. */
    static async open(dataDir: string): Promise<ShapeBook> {
        const file = path.join(dataDir, 'shapes.json')
        const events = new Map<string, EventShape>()
        try {
            const parsed: unknown = JSON.parse(await readFile(file, 'utf8'))
            if (typeof parsed === 'object' && parsed !== null && 'events' in parsed) {
                const stored = (parsed as { events: unknown }).events
                if (typeof stored === 'object' && stored !== null) {
                    for (const [key, shape] of Object.entries(stored)) {
                        if (isEventShape(shape)) {
                            events.set(key, shape)
                        }
                    }
                }
            }
        } catch {
            // No book yet, or one that cannot be read: start again
        }
        return new ShapeBook(file, events)
    }

    /**
     * Takes in one exchange: a drift when the body of a known event differs from what was seen before, else null. The
     * body is learned either way.
     */
    observe(exchange: CapturedExchange): Drift | null {
        if (exchange.source === 'replay') {
            return null
        }
        const webhook = recogniseWebhook(exchange)
        if (webhook === null || webhook.event === null) {
            return null
        }
        const body = jsonBody(exchange)
        if (body === null) {
            return null
        }
        const now = exchange.timestamp
        const shape = shapeOf(body)
        const key = `${webhook.provider} ${webhook.event}`
        const known = this.events.get(key)
        const drift = known === undefined ? null : compare(webhook.provider, webhook.event, known, shape)

        const entry = known ?? { samples: 0, firstSeen: now, lastSeen: now, paths: {} }
        entry.samples += 1
        entry.lastSeen = now
        for (const [at, type] of shape) {
            const seen = entry.paths[at] ?? { count: 0, types: [] }
            seen.count += 1
            if (!seen.types.includes(type)) {
                seen.types.push(type)
            }
            entry.paths[at] = seen
        }
        this.events.delete(key)
        this.events.set(key, entry)
        while (this.events.size > MAX_EVENTS) {
            const oldest = this.events.keys().next().value
            if (oldest === undefined) {
                break
            }
            this.events.delete(oldest)
        }
        return drift
    }

    /** Writes the book: to a temporary file first, so a crash never leaves half of it. */
    async save(): Promise<void> {
        await mkdir(path.dirname(this.file), { recursive: true })
        const temporary = `${this.file}.${process.pid}.tmp`
        await writeFile(temporary, JSON.stringify({ version: 1, events: Object.fromEntries(this.events) }), {
            mode: 0o600,
        })
        await rename(temporary, this.file)
    }
}

function compare(provider: string, event: string, known: EventShape, shape: Map<string, JsonType>): Drift | null {
    const added: string[] = []
    const missing: string[] = []
    const retyped: Drift['retyped'] = []
    if (known.samples >= NEW_AFTER) {
        for (const [at, type] of shape) {
            const seen = known.paths[at]
            if (seen === undefined) {
                // Under a new object or array only its top is named
                if (!added.some((parent) => at.startsWith(`${parent}.`) || at.startsWith(`${parent}[]`))) {
                    added.push(at)
                }
            } else if (!seen.types.includes(type) && !(type === 'null' || seen.types.includes('null'))) {
                retyped.push({ path: at, was: [...seen.types], now: type })
            }
        }
    }
    if (known.samples >= MISSING_AFTER) {
        for (const [at, seen] of Object.entries(known.paths)) {
            if (seen.count === known.samples && !shape.has(at)) {
                if (!missing.some((parent) => at.startsWith(`${parent}.`) || at.startsWith(`${parent}[]`))) {
                    missing.push(at)
                }
            }
        }
    }
    if (added.length === 0 && missing.length === 0 && retyped.length === 0) {
        return null
    }
    return { provider, event, added, missing, retyped, samples: known.samples, since: known.firstSeen }
}

function jsonBody(exchange: CapturedExchange): unknown {
    const { request } = exchange
    if (
        request.bodyTruncated ||
        request.bodyBase64.length === 0 ||
        (request.bodyBase64.length / 4) * 3 > PARSE_LIMIT_BYTES
    ) {
        return null
    }
    try {
        const value: unknown = JSON.parse(Buffer.from(request.bodyBase64, 'base64').toString('utf8'))
        return typeof value === 'object' && value !== null ? value : null
    } catch {
        return null
    }
}

function isEventShape(value: unknown): value is EventShape {
    if (typeof value !== 'object' || value === null) {
        return false
    }
    const shape = value as Partial<EventShape>
    return (
        typeof shape.samples === 'number' &&
        typeof shape.firstSeen === 'number' &&
        typeof shape.lastSeen === 'number' &&
        typeof shape.paths === 'object' &&
        shape.paths !== null
    )
}

/** Longest list of paths a drift line names; the rest are counted. */
const LISTED = 4

/** The line of a drift, as hopwire prints it. */
export function formatDrift(drift: Drift): string {
    const list = (paths: string[]): string =>
        paths.length <= LISTED
            ? paths.join(', ')
            : `${paths.slice(0, LISTED).join(', ')} and ${paths.length - LISTED} more`
    const parts = [
        ...(drift.added.length > 0 ? [`new ${list(drift.added)}`] : []),
        ...(drift.missing.length > 0 ? [`missing ${list(drift.missing)}`] : []),
        ...drift.retyped
            .slice(0, LISTED)
            .map((entry) => `${entry.path} is now ${entry.now} (was ${entry.was.join(' or ')})`),
    ]
    const day = new Date(drift.since).toISOString().slice(0, 10)
    // Provider, event and paths come from a request: nothing in them may reach the terminal as an escape sequence
    return `Drift        ${printable(`${drift.provider} ${drift.event}: ${parts.join('; ')}`)} (against ${drift.samples} earlier ${drift.samples === 1 ? 'request' : 'requests'} since ${day})`
}
