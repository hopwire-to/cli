import { open, readdir, stat, type FileHandle } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import path from 'node:path'
import {
    LOG_BATCH_INTERVAL_MS,
    LOG_BATCH_MAX_BYTES,
    LOG_BATCH_MAX_ENTRIES,
    LOG_ENTRIES_KIND,
    LOG_ENTRIES_PER_SECOND,
    LOG_ENTRY_CAPTURE_LIMIT_BYTES,
    LOG_ENTRY_IDLE_MS,
    LOG_ENTRY_MAX_EXCHANGES,
    LOG_LINK_GRACE_MS,
    LOG_SOURCE_CAPTURE_LIMIT_BYTES,
    LOG_SOURCE_NAME_MAX_LENGTH,
    utf8Length,
    type CapturedLogEntries,
    type CapturedLogEntry,
} from '@hopwire/protocol'

/**
 * Application log files next to the traffic (phase 15, spec decision 144). A followed file is read from the moment
 * the tunnel starts, never before; its new lines are grouped into entries, each linked to the exchanges of its service
 * that were in flight when it was read, and written to a log in batches. Hopwire never writes to the file.
 */

/** Ids of exchanges a service has seen in this run; an entry that names one is linked to it alone. */
const KNOWN_IDS_MAX = 10_000

/**
 * The exchanges of one service that are in flight, and the ones that ended a moment ago: an entry read while they
 * were is linked to them. Every interceptor of a service reports to the same one.
 */
export class InFlightExchanges {
    private readonly open = new Map<string, number>()
    private readonly ended: Array<{ id: string; at: number }> = []
    private readonly known = new Set<string>()

    constructor(
        private readonly now: () => number = Date.now,
        private readonly graceMs: number = LOG_LINK_GRACE_MS
    ) {}

    /** An exchange began; the function ends it (once). */
    begin(id: string): () => void {
        this.open.set(id, (this.open.get(id) ?? 0) + 1)
        this.known.delete(id)
        this.known.add(id)
        if (this.known.size > KNOWN_IDS_MAX) {
            const oldest = this.known.values().next().value
            if (oldest !== undefined) {
                this.known.delete(oldest)
            }
        }
        let done = false
        return () => {
            if (done) {
                return
            }
            done = true
            const count = (this.open.get(id) ?? 1) - 1
            if (count <= 0) {
                this.open.delete(id)
                this.ended.push({ id, at: this.now() })
            } else {
                this.open.set(id, count)
            }
        }
    }

    /**
     * Ids of the exchanges in flight now. When none is, the ones that ended within the grace time: a handler that
     * writes after its response (Laravel's terminating callbacks) is still linked, and a request that follows another
     * at once is not linked to the one before it.
     */
    current(): string[] {
        const floor = this.now() - this.graceMs
        while (this.ended.length > 0 && (this.ended[0]?.at ?? 0) < floor) {
            this.ended.shift()
        }
        if (this.open.size > 0) {
            return [...this.open.keys()]
        }
        return [...new Set(this.ended.map(({ id }) => id))]
    }

    /** Whether an exchange with this id began in this run (among the newest KNOWN_IDS_MAX). */
    knows(id: string): boolean {
        return this.known.has(id)
    }
}

export interface LogFollowLimits {
    entryBytes: number
    sourceBytes: number
    entriesPerSecond: number
    batchIntervalMs: number
    batchBytes: number
    batchEntries: number
    idleMs: number
}

export const LOG_FOLLOW_LIMITS: LogFollowLimits = {
    entryBytes: LOG_ENTRY_CAPTURE_LIMIT_BYTES,
    sourceBytes: LOG_SOURCE_CAPTURE_LIMIT_BYTES,
    entriesPerSecond: LOG_ENTRIES_PER_SECOND,
    batchIntervalMs: LOG_BATCH_INTERVAL_MS,
    batchBytes: LOG_BATCH_MAX_BYTES,
    batchEntries: LOG_BATCH_MAX_ENTRIES,
    idleMs: LOG_ENTRY_IDLE_MS,
}

/** How often a followed file is looked at. `fs.watch` misses writes over Docker bind mounts on macOS, so it is polled. */
export const LOG_POLL_INTERVAL_MS = 100
/** Bytes read from a file per look at most; the rest waits for the next one. */
const READ_PER_TICK_BYTES = 8 * 1024 * 1024
const READ_CHUNK_BYTES = 64 * 1024
/** A line without its end this long is taken as a line, so one endless line cannot fill the memory. */
const PARTIAL_LINE_MAX_BYTES = 1024 * 1024
/** A file that is away this long is reported as gone once */
const GONE_NOTICE_AFTER_MS = 1_000

/** A line that starts an entry: a timestamp at its start (`[2026-11-30 12:00:00]`, `2026-11-30T12:00:00`, `[30-Nov-2026 ...`) or `{`. */
const ENTRY_START = [
    /^\[\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/,
    /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/,
    /^\[\d{1,2}-[A-Za-z]{3}-\d{4}[ T:]\d{2}:\d{2}/,
    /^\{/,
]
/** An exchange id as the interceptor makes them, for `capture.logRequestId` */
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi

export function isEntryStart(line: string): boolean {
    return ENTRY_START.some((pattern) => pattern.test(line))
}

/** One file a service names, as the command line or hopwire.yaml gives it. */
export interface LogFileSpec {
    /** Absolute path; a `*` in the last segment follows the newest matching file */
    path: string
    /** Labels the entries; unique within a service */
    name: string
}

/** The name of a followed file when none is given: the file name without its extension (and without a `*`). */
export function defaultLogName(file: string): string {
    const base = path.basename(file)
    const withoutExtension = base.includes('.') && !base.startsWith('.') ? base.slice(0, base.lastIndexOf('.')) : base
    const name = withoutExtension.replace(/[-_.]*\*[-_.]*/g, '')
    return (name === '' ? 'log' : name).slice(0, LOG_SOURCE_NAME_MAX_LENGTH)
}

/** Whether a `*` pattern is only in the last segment of a path. */
export function isFollowablePath(file: string): boolean {
    return !path.dirname(file).includes('*')
}

export interface FollowLogOptions extends LogFileSpec {
    serviceName: string
    inFlight: InFlightExchanges
    /** Where the batches go: the shared log with --share-logs, the local-only core without */
    append: (block: CapturedLogEntries) => Promise<void>
    /** --share-logs with --allow-agents: every batch is marked for teammates' coding agents */
    agents?: boolean
    /** One line for the terminal: the file is gone, cannot be read, a limit was reached */
    onNotice?: (line: string) => void
    onLogError?: (error: unknown) => void
    limits?: Partial<LogFollowLimits>
    pollIntervalMs?: number
    now?: () => number
}

export interface LogFollower {
    readonly name: string
    /** True when the file did not exist at the start; following starts when it appears */
    readonly waiting: boolean
    /** Reads what is left, writes the last batch and closes the file */
    stop(): Promise<void>
}

interface OpenFile {
    path: string
    handle: FileHandle
    dev: number
    ino: number
    offset: number
}

interface PendingEntry {
    readAt: number
    parts: string[]
    capturedBytes: number
    length: number
    truncated: boolean
    lines: number
    links: string[]
}

/**
 * Follows one log file. Resolves once the file was looked at (opened at its end, or found missing); the returned
 * follower reads on until it is stopped.
 */
export async function followLogFile(options: FollowLogOptions): Promise<LogFollower> {
    const limits = { ...LOG_FOLLOW_LIMITS, ...options.limits }
    const now = options.now ?? Date.now
    const pattern = path.basename(options.path).includes('*') ? patternOf(path.basename(options.path)) : null
    const notice = (line: string): void => options.onNotice?.(`${options.name}: ${line}`)

    /** Offsets of the files read in this run, by device and inode: a file seen at the start counts from its end */
    const offsets = new Map<string, number>()
    let current: OpenFile | null = null
    let partial: Buffer = Buffer.alloc(0)
    let entry: PendingEntry | null = null
    let sawStart = false
    let lastBytesAt = 0
    let goneReported = false
    let goneSince: number | null = null
    const refused = new Set<string>()

    let seq = 0
    let pending: CapturedLogEntry[] = []
    let pendingBytes = 0
    let pendingSince: number | null = null
    let omitted = { entries: 0, bytes: 0 }
    let capturedTotal = 0
    let rateSecond = -1
    let rateCount = 0
    const limitReported = { source: false, rate: false }
    let writes: Promise<void> = Promise.resolve()

    async function resolveTarget(): Promise<{ path: string; stats: Stats } | null> {
        if (pattern === null) {
            const stats = await stat(options.path).catch(() => null)
            return stats === null ? null : { path: options.path, stats }
        }
        const directory = path.dirname(options.path)
        const names = await readdir(directory).catch(() => [] as string[])
        let newest: { path: string; stats: Stats } | null = null
        for (const name of names) {
            if (!pattern.test(name)) {
                continue
            }
            const file = path.join(directory, name)
            const stats = await stat(file).catch(() => null)
            if (stats === null || !stats.isFile()) {
                continue
            }
            if (
                newest === null ||
                stats.mtimeMs > newest.stats.mtimeMs ||
                (stats.mtimeMs === newest.stats.mtimeMs && file > newest.path)
            ) {
                newest = { path: file, stats }
            }
        }
        return newest
    }

    /** At the start: every file that already exists counts from its end, so nothing written before is read. */
    async function markExisting(): Promise<void> {
        const files =
            pattern === null
                ? [options.path]
                : (await readdir(path.dirname(options.path)).catch(() => [] as string[]))
                      .filter((name) => pattern.test(name))
                      .map((name) => path.join(path.dirname(options.path), name))
        for (const file of files) {
            const stats = await stat(file).catch(() => null)
            if (stats?.isFile() === true) {
                offsets.set(fileKey(stats), stats.size)
            }
        }
    }

    async function openTarget(target: { path: string; stats: Stats }): Promise<void> {
        const key = fileKey(target.stats)
        if (refused.has(key)) {
            return
        }
        if (!target.stats.isFile()) {
            refused.add(key)
            notice('is not a regular file; it is not followed')
            return
        }
        try {
            const handle = await open(target.path, 'r')
            current = {
                path: target.path,
                handle,
                dev: target.stats.dev,
                ino: target.stats.ino,
                offset: Math.min(offsets.get(key) ?? 0, target.stats.size),
            }
        } catch (error) {
            refused.add(key)
            notice(`cannot be read (${errorCodeOf(error)}); it is not followed until it is replaced`)
        }
    }

    async function closeCurrent(): Promise<void> {
        const file = current
        if (file === null) {
            return
        }
        current = null
        await drain(file)
        takePartialLine()
        closeEntry()
        offsets.set(`${file.dev}:${file.ino}`, file.offset)
        await file.handle.close().catch(() => {})
    }

    /** Reads the new bytes of a file, within the bytes one look reads. */
    async function drain(file: OpenFile): Promise<void> {
        let read = 0
        const buffer = Buffer.allocUnsafe(READ_CHUNK_BYTES)
        while (read < READ_PER_TICK_BYTES) {
            const { bytesRead } = await file.handle
                .read(buffer, 0, READ_CHUNK_BYTES, file.offset)
                .catch(() => ({ bytesRead: 0 }))
            if (bytesRead === 0) {
                return
            }
            file.offset += bytesRead
            read += bytesRead
            onBytes(buffer.subarray(0, bytesRead))
        }
    }

    function onBytes(chunk: Buffer): void {
        lastBytesAt = now()
        let data = partial.length === 0 ? Buffer.from(chunk) : Buffer.concat([partial, chunk])
        let newline = data.indexOf(0x0a)
        while (newline !== -1) {
            onLine(decode(data.subarray(0, newline)))
            data = data.subarray(newline + 1)
            newline = data.indexOf(0x0a)
        }
        partial = data.length > PARTIAL_LINE_MAX_BYTES ? (onLine(decode(data)), Buffer.alloc(0)) : Buffer.from(data)
    }

    function takePartialLine(): void {
        if (partial.length > 0) {
            onLine(decode(partial))
            partial = Buffer.alloc(0)
        }
    }

    function onLine(line: string): void {
        const starts = isEntryStart(line)
        sawStart ||= starts
        if (entry === null || starts || !sawStart) {
            closeEntry()
            entry = {
                readAt: now(),
                parts: [],
                capturedBytes: 0,
                length: 0,
                truncated: false,
                lines: 0,
                links: options.inFlight.current(),
            }
        }
        const piece = entry.lines === 0 ? line : `\n${line}`
        entry.lines += 1
        const bytes = utf8Length(piece)
        entry.length += bytes
        if (entry.truncated) {
            return
        }
        if (entry.capturedBytes + bytes <= limits.entryBytes) {
            entry.parts.push(piece)
            entry.capturedBytes += bytes
            return
        }
        const cut = cutUtf8(piece, limits.entryBytes - entry.capturedBytes)
        entry.parts.push(cut)
        entry.capturedBytes += utf8Length(cut)
        entry.truncated = true
    }

    function closeEntry(): void {
        const closing = entry
        if (closing === null) {
            return
        }
        entry = null
        const text = closing.parts.join('')
        const named = [...new Set(text.match(UUID) ?? [])]
            .map((id) => id.toLowerCase())
            .filter((id) => options.inFlight.knows(id))
        const links = named.length > 0 ? named : closing.links
        const captured: CapturedLogEntry = {
            readAt: closing.readAt,
            text,
            length: closing.length,
            truncated: closing.truncated,
            exchangeIds: links.slice(0, LOG_ENTRY_MAX_EXCHANGES),
            ambiguous: links.length > 1,
        }

        const second = Math.floor(closing.readAt / 1000)
        if (second !== rateSecond) {
            rateSecond = second
            rateCount = 0
        }
        rateCount += 1
        if (rateCount > limits.entriesPerSecond) {
            omit(captured, 'rate')
        } else if (capturedTotal + closing.capturedBytes > limits.sourceBytes) {
            omit(captured, 'source')
        } else {
            capturedTotal += closing.capturedBytes
            pending.push(captured)
            pendingBytes += closing.capturedBytes
            pendingSince ??= now()
        }
        if (pendingBytes >= limits.batchBytes || pending.length >= limits.batchEntries) {
            flush()
        }
    }

    function omit(captured: CapturedLogEntry, why: 'rate' | 'source'): void {
        omitted.entries += 1
        omitted.bytes += captured.length
        pendingSince ??= now()
        if (!limitReported[why]) {
            limitReported[why] = true
            notice(
                why === 'rate'
                    ? `more than ${limits.entriesPerSecond} entries in one second; the rest of such a second is counted, not captured`
                    : `${Math.round(limits.sourceBytes / (1024 * 1024))} MB captured in this run; further entries are counted, not captured`
            )
        }
    }

    function flush(): void {
        if (pending.length === 0 && omitted.entries === 0) {
            return
        }
        const block: CapturedLogEntries = {
            kind: LOG_ENTRIES_KIND,
            serviceName: options.serviceName,
            source: options.name,
            seq: seq++,
            entries: pending,
            ...(omitted.entries > 0 ? { omitted } : {}),
            ...(options.agents === true ? { agents: true as const } : {}),
        }
        pending = []
        pendingBytes = 0
        pendingSince = null
        omitted = { entries: 0, bytes: 0 }
        writes = writes.then(() => options.append(block)).catch((error: unknown) => options.onLogError?.(error))
    }

    async function look(): Promise<void> {
        const target = await resolveTarget()
        const reading = current as OpenFile | null
        if (target === null) {
            if (reading !== null) {
                // A rotation renames the file and creates it again, and the writer may still finish a line in the
                // renamed one: it stays open and is read on until the new file is there or this one is gone for good
                goneSince ??= now()
                await drain(reading)
            }
            if (goneSince !== null && !goneReported && now() - goneSince >= GONE_NOTICE_AFTER_MS) {
                goneReported = true
                await closeCurrent()
                notice('the file is gone; waiting for it to come back')
            }
        } else {
            goneSince = null
            goneReported = false
            if (
                reading === null ||
                reading.path !== target.path ||
                reading.ino !== target.stats.ino ||
                reading.dev !== target.stats.dev
            ) {
                // Rotated, a newer match of the pattern, or (back) there: the old file is read to its end first
                await closeCurrent()
                await openTarget(target)
            } else if (target.stats.size < reading.offset) {
                // Truncated: read again from its start
                takePartialLine()
                closeEntry()
                reading.offset = 0
            }
            const file = current as OpenFile | null
            if (file !== null) {
                await drain(file)
            }
        }
        const time = now()
        if (time - lastBytesAt >= limits.idleMs) {
            takePartialLine()
            closeEntry()
        }
        if (pendingSince !== null && time - pendingSince >= limits.batchIntervalMs) {
            flush()
        }
    }

    await markExisting()
    const first = await resolveTarget()
    const waiting = first === null
    if (first !== null) {
        await openTarget(first)
    }

    let stopped = false
    let timer: NodeJS.Timeout | undefined
    let looking: Promise<void> = Promise.resolve()
    const schedule = (): void => {
        timer = setTimeout(() => {
            looking = look()
                .catch(() => {})
                .finally(() => {
                    if (!stopped) {
                        schedule()
                    }
                })
        }, options.pollIntervalMs ?? LOG_POLL_INTERVAL_MS)
        timer.unref()
    }
    schedule()

    return {
        name: options.name,
        waiting,
        async stop(): Promise<void> {
            if (stopped) {
                return
            }
            stopped = true
            clearTimeout(timer)
            await looking
            await closeCurrent()
            takePartialLine()
            closeEntry()
            flush()
            await writes
        },
    }
}

function patternOf(name: string): RegExp {
    const escaped = name
        .split('*')
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('[^/\\\\]*')
    return new RegExp(`^${escaped}$`)
}

function fileKey(stats: Stats): string {
    return `${stats.dev}:${stats.ino}`
}

const decoder = new TextDecoder('utf-8', { fatal: false })

/** A line as text: bytes that are not UTF-8 become U+FFFD, a CR before the LF is dropped. */
function decode(bytes: Buffer): string {
    const text = decoder.decode(bytes)
    return text.endsWith('\r') ? text.slice(0, -1) : text
}

/** The longest start of a text that is at most `max` bytes as UTF-8, cut between two characters. */
export function cutUtf8(text: string, max: number): string {
    let bytes = 0
    let end = 0
    for (const character of text) {
        const size = utf8Length(character)
        if (bytes + size > max) {
            break
        }
        bytes += size
        end += character.length
    }
    return text.slice(0, end)
}

function errorCodeOf(error: unknown): string {
    return typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : 'error'
}
