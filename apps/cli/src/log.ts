import { chmod, mkdir } from 'node:fs/promises'
import Corestore from 'corestore'
import type Hypercore from 'hypercore'
import type { NoiseStream } from 'hyperdht'
import {
    isCapturedExchange,
    isCapturedLogEntries,
    isCapturedWsMessages,
    logEntryLevel,
    type CapturedExchange,
    type CapturedLogEntries,
    type CapturedWsMessages,
    type LogBlock,
    type LogLevel,
} from '@hopwire/protocol'

export type ExchangeListener = (index: number, exchange: CapturedExchange) => void
export type WsMessagesListener = (index: number, block: CapturedWsMessages) => void
export type LogEntriesListener = (block: CapturedLogEntries) => void

/** What `logEntries` is asked for (phase 15). */
export interface LogEntriesQuery {
    /** Only the entries linked to this exchange; its start bounds how far back the log is read */
    exchange?: Pick<CapturedExchange, 'id' | 'timestamp'>
    /** Only entries read at or after this time, ms since the epoch */
    since?: number
    /** Only entries of the file with this name */
    source?: string
    /** Only entries of this level */
    level?: LogLevel
    /** Only entries whose text contains this, case ignored */
    contains?: string
    /** Entries one answer holds at most; the newest are kept */
    limit: number
}

/** Answer of `logEntries`: blocks oldest first, each with only the entries that match. */
export interface LogEntriesSlice {
    blocks: CapturedLogEntries[]
    /** True when older entries matched than the answer holds */
    more: boolean
}

/** How many of the newest blocks a query for log entries reads at most. */
export const LOG_ENTRIES_SCAN_BLOCKS = 20_000
/**
 * Blocks are appended when they are complete, an exchange at its end and a batch of entries a moment after it was
 * read: a query stops at the first block that is this much older than what it asks for.
 */
const LOG_ENTRIES_SLACK_MS = 60_000
/** Captured text of log entry blocks kept in memory per log; past it they are read again when asked for. */
const LOG_ENTRIES_CACHE_BYTES = 64 * 1024 * 1024

/** What one block of a log is, as far as log entry queries need it. */
type BlockKind =
    { kind: 'log'; time: number | null; block: CapturedLogEntries | null } | { kind: 'other'; time: number | null }

/** Blocks of recorded messages one answer of `wsMessages` holds at most. */
export const WS_MESSAGES_PAGE_BLOCKS = 50

/** Answer of `wsMessages`. */
export interface WsMessagesSlice {
    /** In seq order */
    blocks: CapturedWsMessages[]
    /** True when more blocks of the WebSocket are known than this answer holds */
    more: boolean
}

/** What one WebSocket's recorded messages are known to be: where its blocks are and how far the log was read. */
interface WsSession {
    /** Indexes of its blocks, in log order */
    indexes: number[]
    /** The log was read up to (excluding) this index */
    scannedTo: number
    /** True once the block with the close was found */
    closed: boolean
}

/** How long a read waits for a block of a teammate's log that is not on this machine yet. */
const REMOTE_BLOCK_TIMEOUT_MS = 5_000
/** How long `follow` waits for a connected peer to report the length of the log. */
const REMOTE_UPDATE_TIMEOUT_MS = 10_000
/** How many of the newest blocks of a teammate's log `follow` fetches ahead; older ones only when they are read. */
const FOLLOW_WINDOW_BLOCKS = 1_000
/**
 * Bytes of a teammate's log one watch downloads at most. Past them the log is no longer followed: a sharer that
 * appends without end (a changed client) cannot fill the watcher's disk.
 */
export const REMOTE_LOG_BUDGET_BYTES = 1024 * 1024 * 1024
/** What one downloaded block counts against the budget on top of its bytes. */
const BLOCK_OVERHEAD_BYTES = 1024
/** How many of the newest blocks of a teammate's log a lookup by id walks through at most. */
const REMOTE_LOOKUP_BLOCKS = 100_000

/** Limits of a teammate's log on this machine. */
export interface RemoteLogLimits {
    /** Bytes one run downloads at most; REMOTE_LOG_BUDGET_BYTES by default */
    budgetBytes?: number
    /** Newest blocks a lookup by id walks through at most */
    lookupBlocks?: number
}

/**
 * A block that is not a captured exchange: a block of recorded WebSocket messages (spec decision 135), or one this
 * CLI does not know. In a teammate's log only a changed client writes the latter; in this machine's own log a newer
 * CLI that ran on the same data directory may have.
 */
export class InvalidBlockError extends Error {
    constructor(readonly index: number) {
        super(`Block ${index} of the log is not a captured exchange`)
    }
}

/**
 * The traffic log: an append-only Hypercore holding one CapturedExchange per
 * block, and the blocks of recorded WebSocket messages after their 101 exchange. The core lives in a Corestore under a fixed name, so the same storage
 * directory always reopens the same log (and the same key). A teammate's log
 * is opened by its key in the same Corestore and can only be read. Every
 * block is checked before it is used, in both logs, and a block that is not a
 * captured exchange is left out everywhere: in a teammate's log another
 * machine wrote it, and in this machine's own log a newer CLI may have written
 * blocks of a kind this one does not know.
 */
export class ExchangeLog {
    private readonly listeners = new Set<ExchangeListener>()
    private readonly wsListeners = new Set<WsMessagesListener>()
    /** Blocks below this index were handed to the listeners or appended before anyone listened */
    private delivered = 0
    private delivering: Promise<void> = Promise.resolve()
    private closed = false
    /** Appends that have not reached the core's storage yet; `close` lets them finish */
    private readonly appending = new Set<Promise<void>>()
    /** Ids of the blocks in [indexedFrom, indexedTo), filled on demand by `find` */
    private readonly ids = new Map<string, number>()
    private indexedFrom = 0
    private indexedTo = 0
    /** Blocks of a teammate's log inside the indexed range that were not on this machine when a lookup passed them */
    private readonly unread = new Set<number>()
    /** Lookups extend the id index one after the other; two at once would mix up the cursors */
    private indexing: Promise<void> = Promise.resolve()
    /** Blocks found to be neither an exchange nor recorded messages; a teammate's are not fetched again */
    private readonly invalid = new Set<number>()
    /** Blocks of recorded messages that were read or written, by index: the id of their 101 exchange */
    private readonly messageBlocks = new Map<number, string>()
    /** What the blocks examined by log entry queries are, by index */
    private readonly kinds = new Map<number, BlockKind>()
    private cachedLogBytes = 0
    private readonly logListeners = new Set<LogEntriesListener>()
    /** The WebSockets whose messages were asked for, by the id of their 101 exchange */
    private readonly sessions = new Map<string, WsSession>()
    /** Reads for `wsMessages` run one after the other; two at once would read the same blocks twice */
    private scanning: Promise<void> = Promise.resolve()
    /** What `follow` fetches ahead; null when it does not */
    private following: { destroy(): void } | null = null
    /** Bytes of a teammate's log that arrived from peers in this run */
    private downloaded = 0
    private overBudget = false
    private reportOverBudget: () => void = () => {}
    /**
     * Resolves when a teammate's log passed its download budget and is no longer followed: new blocks are neither
     * fetched nor delivered any more. Never resolves for this machine's own log.
     */
    readonly exhausted: Promise<void> = new Promise((resolve) => {
        this.reportOverBudget = resolve
    })
    private readonly onDownload = (_index: number, byteLength: number): void => {
        // A block costs more than its bytes (its tree nodes on disk, what this log remembers of it), so a log of
        // many tiny blocks reaches the budget as well
        this.downloaded += byteLength + BLOCK_OVERHEAD_BYTES
        if (this.downloaded > (this.limits.budgetBytes ?? REMOTE_LOG_BUDGET_BYTES) && !this.overBudget) {
            this.overBudget = true
            this.following?.destroy()
            this.following = null
            this.reportOverBudget()
        }
    }
    private readonly onAppend = (): void => {
        if (!this.hasListeners()) {
            return
        }
        this.delivering = this.delivering.then(() => this.deliver())
    }

    private constructor(
        /** The Corestore behind the log. Replicating it replicates every log opened in it. */
        readonly store: Corestore,
        /** Typed as the log's content; that only holds after `isCapturedExchange` or `isCapturedWsMessages` */
        private readonly core: Hypercore<LogBlock>,
        private readonly ownsStore: boolean,
        private readonly limits: RemoteLogLimits = {}
    ) {
        core.on('append', this.onAppend)
        if (!core.writable) {
            core.on('download', this.onDownload)
        }
    }

    /**
     * Opens (or creates) this machine's own log in the given storage directory.
     * The directory holds captured traffic and the key material of the log, so
     * it is kept readable for its owner only (directories that have to be
     * created on the way get the same mode).
     */
    static async open(storageDir: string): Promise<ExchangeLog> {
        await mkdir(storageDir, { recursive: true, mode: 0o700 })
        await chmod(storageDir, 0o700)

        const store = new Corestore(storageDir)
        try {
            const core = store.get<LogBlock>({ name: 'traffic', valueEncoding: 'json' })
            await core.ready()

            return new ExchangeLog(store, core, true)
        } catch (error) {
            // For example another process holds the lock on the directory
            await store.close().catch(() => {})
            throw error
        }
    }

    /**
     * Opens a teammate's log by its key (64 hex characters) in the same
     * Corestore. It is read-only and fills through replication of the store,
     * within its limits (the defaults unless a test lowers them).
     */
    async openRemote(key: string, limits: RemoteLogLimits = {}): Promise<ExchangeLog> {
        if (!/^[0-9a-f]{64}$/i.test(key)) {
            throw new Error('A log key is 64 hexadecimal characters')
        }
        const core = this.store.get<LogBlock>({ key: Buffer.from(key, 'hex'), valueEncoding: 'json' })
        await core.ready()

        return new ExchangeLog(this.store, core, false, limits)
    }

    /** Public key of the log as hex. Whoever holds it can read the whole log once it is shared. */
    get key(): string {
        return this.core.key.toString('hex')
    }

    /** Topic under which the log is announced; it does not reveal the key. */
    get discoveryKey(): Buffer {
        return this.core.discoveryKey
    }

    get length(): number {
        return this.core.length
    }

    get writable(): boolean {
        return this.core.writable
    }

    /**
     * Opens the core for log entries that are not shared (phase 15, decision 144): `logs-local` in the same Corestore,
     * never announced and never replicated. Only this machine's own log has one; it is closed with it.
     */
    async openLocalLogs(): Promise<ExchangeLog> {
        if (!this.core.writable) {
            throw new Error('Only the own log has a core for local log entries')
        }
        const core = this.store.get<LogBlock>({ name: 'logs-local', valueEncoding: 'json' })
        await core.ready()
        return new ExchangeLog(this.store, core, false)
    }

    /** Appends an exchange, a block of recorded WebSocket messages or a block of log entries. */
    async append(block: LogBlock): Promise<void> {
        const written = this.core.append(block).then(({ length }) => {
            if (isCapturedWsMessages(block)) {
                // Known without reading it back: lists skip it, the messages of its WebSocket find it
                this.messageBlocks.set(length - 1, block.exchangeId)
            } else if (isCapturedLogEntries(block)) {
                this.remember(length - 1, block)
            }
        })
        this.appending.add(written)
        try {
            await written
        } finally {
            this.appending.delete(written)
        }
    }

    /**
     * Reads one block. It rejects with InvalidBlockError when the block is
     * not a captured exchange. A block of a teammate's log that was not
     * replicated yet is waited for a few seconds; the read rejects when it
     * does not arrive (the teammate is offline). With `wait: false` a block
     * that is not on this machine rejects at once.
     */
    async get(index: number, options: { wait?: boolean } = {}): Promise<CapturedExchange> {
        if (this.invalid.has(index) || this.messageBlocks.has(index) || this.kinds.get(index)?.kind === 'log') {
            // Not read again: it was looked at and left out
            throw new InvalidBlockError(index)
        }
        let block: unknown
        if (this.core.writable) {
            block = await this.core.get(index)
        } else if (options.wait === false) {
            block = (await this.core.has(index)) ? await this.core.get(index, { wait: false }) : null
            if (block === null) {
                throw new Error(`Block ${index} of the log is not on this machine`)
            }
        } else {
            block = await this.core.get(index, { timeout: REMOTE_BLOCK_TIMEOUT_MS })
        }
        if (!isCapturedExchange(block)) {
            this.sortOut(index, block)
            throw new InvalidBlockError(index)
        }
        return block
    }

    /**
     * The blocks of recorded messages of one WebSocket, in seq order: the ones with a seq above `afterSeq`, at most
     * WS_MESSAGES_PAGE_BLOCKS. `handshakeIndex` is the place of its 101 exchange; its blocks follow it. The log is
     * read forward from there once, up to the block with the close, and what was read is remembered. In a teammate's
     * log a block that does not arrive ends the read for this time; a later call goes on from there.
     */
    async wsMessages(exchangeId: string, handshakeIndex: number, afterSeq = -1): Promise<WsMessagesSlice> {
        const scanned = this.scanning.then(() => this.scanSession(exchangeId, handshakeIndex))
        // A read that failed (the core was closed) must not fail the ones after it
        this.scanning = scanned.then(
            () => {},
            () => {}
        )
        const session = await scanned

        const blocks: CapturedWsMessages[] = []
        for (const index of session.indexes) {
            const block = await this.messageBlock(index)
            if (block === null || block.exchangeId !== exchangeId || block.seq <= afterSeq) {
                continue
            }
            if (blocks.length === WS_MESSAGES_PAGE_BLOCKS) {
                return { blocks, more: true }
            }
            blocks.push(block)
        }
        return { blocks, more: false }
    }

    private async scanSession(exchangeId: string, handshakeIndex: number): Promise<WsSession> {
        let session = this.sessions.get(exchangeId)
        if (session === undefined || session.scannedTo <= handshakeIndex) {
            session = { indexes: [], scannedTo: handshakeIndex + 1, closed: false }
            this.sessions.set(exchangeId, session)
        }
        const length = this.core.length
        while (!session.closed && session.scannedTo < length) {
            const index = session.scannedTo
            let owner = this.messageBlocks.get(index)
            if (owner === undefined && !this.invalid.has(index)) {
                const block = await this.readStored(index)
                if (block === undefined) {
                    // Not on this machine and did not arrive: read on from here next time
                    break
                }
                if (isCapturedWsMessages(block)) {
                    owner = block.exchangeId
                } else if (!isCapturedExchange(block)) {
                    this.sortOut(index, block)
                }
            }
            if (owner === exchangeId) {
                const block = await this.messageBlock(index)
                if (block !== null) {
                    session.indexes.push(index)
                    session.closed = block.close !== undefined
                }
            }
            session.scannedTo = index + 1
        }
        return session
    }

    /** One block of recorded messages; null when the block is no such block or cannot be read. */
    private async messageBlock(index: number): Promise<CapturedWsMessages | null> {
        const block = await this.readStored(index)
        if (!isCapturedWsMessages(block)) {
            return null
        }
        this.messageBlocks.set(index, block.exchangeId)
        return block
    }

    /**
     * A block as stored, whatever its kind. In a teammate's log a block that is not on this machine is waited for a
     * few seconds; undefined when it does not arrive or cannot be decoded.
     */
    private async readStored(index: number): Promise<unknown> {
        try {
            return this.core.writable
                ? await this.core.get(index)
                : await this.core.get(index, { timeout: REMOTE_BLOCK_TIMEOUT_MS })
        } catch (error) {
            if (this.closed) {
                throw error
            }
            return undefined
        }
    }

    /** Remembers what a block that is no exchange is: recorded messages, log entries, or a block that is used nowhere. */
    private sortOut(index: number, block: unknown): void {
        if (isCapturedWsMessages(block)) {
            this.messageBlocks.set(index, block.exchangeId)
        } else if (isCapturedLogEntries(block)) {
            this.remember(index, block)
        } else {
            this.discard(index)
        }
    }

    /** Remembers a block of log entries, and keeps it in memory while the cache has room. */
    private remember(index: number, block: CapturedLogEntries): void {
        if (this.kinds.get(index)?.kind === 'log') {
            return
        }
        const bytes = block.entries.reduce((sum, entry) => sum + entry.text.length, 0)
        const keep = this.cachedLogBytes + bytes <= LOG_ENTRIES_CACHE_BYTES
        if (keep) {
            this.cachedLogBytes += bytes
        }
        this.kinds.set(index, { kind: 'log', time: block.entries[0]?.readAt ?? null, block: keep ? block : null })
    }

    /**
     * What one block is, for log entry queries. A block of a teammate's log that is not on this machine is not waited
     * for: undefined, and it is looked at again by a later query.
     */
    private async examine(index: number): Promise<BlockKind | undefined> {
        const known = this.kinds.get(index)
        if (known !== undefined) {
            return known
        }
        if (this.invalid.has(index) || this.messageBlocks.has(index)) {
            return { kind: 'other', time: null }
        }
        let block: unknown
        if (this.core.writable) {
            block = await this.core.get(index).catch((error: unknown) => {
                if (this.closed) {
                    throw error
                }
                return null
            })
        } else if (await this.core.has(index)) {
            block = await this.core.get(index, { wait: false }).catch((error: unknown) => {
                if (this.closed) {
                    throw error
                }
                return null
            })
        } else {
            return undefined
        }
        if (isCapturedLogEntries(block)) {
            this.remember(index, block)
            return this.kinds.get(index)
        }
        const kind: BlockKind = {
            kind: 'other',
            // An exchange is appended when it ends
            time: isCapturedExchange(block) ? block.timestamp + block.response.durationMs : null,
        }
        if (isCapturedWsMessages(block)) {
            this.messageBlocks.set(index, block.exchangeId)
        } else if (!isCapturedExchange(block)) {
            this.discard(index)
        }
        this.kinds.set(index, kind)
        return kind
    }

    /**
     * Log entries of this log (phase 15), read from the newest block backwards within LOG_ENTRIES_SCAN_BLOCKS: the
     * ones linked to an exchange, or the newest ones that match the filters. Blocks come back oldest first, each with
     * only the entries that match.
     */
    async logEntries(query: LogEntriesQuery): Promise<LogEntriesSlice> {
        const length = this.core.length
        const floor = Math.max(0, length - LOG_ENTRIES_SCAN_BLOCKS)
        const from = Math.min(query.since ?? Infinity, query.exchange?.timestamp ?? Infinity)
        const stopBefore = Number.isFinite(from) ? from - LOG_ENTRIES_SLACK_MS : -Infinity
        const contains = query.contains?.toLowerCase()
        const blocks: CapturedLogEntries[] = []
        let count = 0
        for (let index = length - 1; index >= floor; index--) {
            const kind = await this.examine(index)
            if (kind === undefined) {
                continue
            }
            if (kind.time !== null && kind.time < stopBefore) {
                break
            }
            if (kind.kind !== 'log') {
                continue
            }
            const block = kind.block ?? (await this.readLogBlock(index))
            if (block === null) {
                continue
            }
            const entries = block.entries.filter(
                (entry) =>
                    (query.exchange === undefined || entry.exchangeIds.includes(query.exchange.id)) &&
                    (query.since === undefined || entry.readAt >= query.since) &&
                    (query.source === undefined || block.source === query.source) &&
                    (query.level === undefined || logEntryLevel(entry.text) === query.level) &&
                    (contains === undefined || entry.text.toLowerCase().includes(contains))
            )
            const showOmitted =
                block.omitted !== undefined && query.exchange === undefined && query.contains === undefined
            if (entries.length === 0 && !showOmitted) {
                continue
            }
            if (count + entries.length > query.limit) {
                const room = query.limit - count
                if (room > 0) {
                    blocks.unshift({ ...block, entries: entries.slice(entries.length - room) })
                }
                return { blocks, more: true }
            }
            count += entries.length
            blocks.unshift(entries.length === block.entries.length ? block : { ...block, entries })
        }
        return { blocks, more: false }
    }

    private async readLogBlock(index: number): Promise<CapturedLogEntries | null> {
        const block = await this.readStored(index)
        return isCapturedLogEntries(block) ? block : null
    }

    /**
     * Reads one block of this machine's own log as it is stored, whatever its
     * kind: what `hopwire rotate` copies, so that blocks a newer CLI wrote
     * survive a rotation by this one. A block that cannot be decoded is null.
     */
    async block(index: number): Promise<unknown> {
        if (!this.core.writable) {
            throw new Error('Only the own log is read block by block as stored')
        }
        return this.core.get(index).catch((error: unknown) => {
            if (this.closed) {
                throw error
            }
            return null
        })
    }

    /** Appends a block as it was read with `block`; for `hopwire rotate` only. */
    async appendBlock(block: unknown): Promise<void> {
        // The core is typed with the shapes this CLI knows; a copied block of another kind is stored as it came
        await this.append(block as LogBlock)
    }

    /**
     * Replicates this one log over a connection to a peer. Other logs in the
     * same Corestore (this machine's own next to a teammate's, or the other
     * way round) are not offered on that connection.
     */
    replicate(connection: NoiseStream): void {
        this.core.replicate(connection)
    }

    /**
     * For a teammate's log, once a peer is connected: learns the current
     * length from it and keeps fetching the newest FOLLOW_WINDOW_BLOCKS blocks
     * and every block appended from now on, until the download budget is
     * used up. Older blocks are fetched when they are read.
     */
    async follow(): Promise<void> {
        let timer: NodeJS.Timeout | undefined
        await Promise.race([
            // Rejects when the log is closed while it waits
            this.core.update({ wait: true }).catch(() => false),
            new Promise((resolve) => {
                timer = setTimeout(resolve, REMOTE_UPDATE_TIMEOUT_MS)
            }),
        ])
        clearTimeout(timer)
        if (!this.closed && !this.overBudget && this.following === null) {
            this.following = this.core.download({
                start: Math.max(0, this.core.length - FOLLOW_WINDOW_BLOCKS),
                end: -1,
            })
        }
    }

    /** The exchanges among the newest `limit` blocks, oldest first; a block that is no exchange is left out. */
    async recent(limit: number): Promise<CapturedExchange[]> {
        const length = this.core.length
        const exchanges: CapturedExchange[] = []
        for (let index = Math.max(0, length - limit); index < length; index++) {
            try {
                exchanges.push(await this.get(index))
            } catch (error) {
                if (!(error instanceof InvalidBlockError)) {
                    throw error
                }
            }
        }
        return exchanges
    }

    /**
     * Looks an exchange up by its id, newest blocks first. Resolves with null
     * when the log does not hold it. In a teammate's log only the blocks that
     * are on this machine are looked at, without waiting for the network: a
     * block that has not arrived yet cannot be replayed, and it is looked at
     * again by a later lookup.
     */
    async find(id: string): Promise<{ index: number; exchange: CapturedExchange } | null> {
        const indexed = this.indexing.then(() => this.indexUntil(id))
        // A lookup that failed (the core was closed) must not fail the ones after it
        this.indexing = indexed.catch(() => {})
        await indexed

        const index = this.ids.get(id)
        if (index === undefined) {
            return null
        }
        const exchange = await this.get(index)
        // A teammate's changed client can cut its log back and write it again; then the index no longer fits the block
        return exchange.id === id ? { index, exchange } : null
    }

    /**
     * Extends the id index until the id is known or the log is exhausted:
     * first the blocks appended since the last lookup, then the ones that
     * were missing before, then backwards from the oldest indexed block.
     */
    private async indexUntil(id: string): Promise<void> {
        if (this.ids.has(id)) {
            return
        }
        const length = this.core.length
        // In a teammate's log only the newest blocks are looked at: its writer decides how long it is
        const lookupBlocks = this.limits.lookupBlocks ?? REMOTE_LOOKUP_BLOCKS
        const floor = this.core.writable ? 0 : Math.max(0, length - lookupBlocks)
        if (this.indexedTo < floor || this.ids.size > 2 * lookupBlocks) {
            // What is indexed lies below the newest blocks, or the index has grown past what it may hold: anew
            this.ids.clear()
            this.unread.clear()
            this.indexedFrom = this.indexedTo = length
        }
        if (this.indexedFrom === this.indexedTo) {
            // Nothing is indexed yet: the walk starts at the end of the log, with the newest block
            this.indexedFrom = this.indexedTo = length
        }
        while (this.indexedTo < length) {
            await this.index(this.indexedTo)
            this.indexedTo += 1
        }
        for (const index of [...this.unread]) {
            if (this.ids.has(id)) {
                return
            }
            await this.index(index)
        }
        while (!this.ids.has(id) && this.indexedFrom > floor) {
            await this.index(this.indexedFrom - 1)
            this.indexedFrom -= 1
        }
    }

    /** Puts the id of one block into the index. Never waits for a peer and never fails on what a block holds. */
    private async index(index: number): Promise<void> {
        let block: unknown
        if (this.invalid.has(index) || this.messageBlocks.has(index) || this.kinds.get(index)?.kind === 'log') {
            return
        } else if (this.core.writable) {
            block = await this.core.get(index)
        } else if (await this.core.has(index)) {
            this.unread.delete(index)
            // A block that cannot even be decoded is as unusable as one with the wrong shape
            block = await this.core.get(index, { wait: false }).catch((error: unknown) => {
                if (this.closed) {
                    throw error
                }
                return null
            })
        } else {
            this.unread.add(index)
            return
        }
        if (this.usable(block)) {
            this.ids.set(block.id, index)
        } else {
            this.sortOut(index, block)
        }
    }

    /**
     * A block that is no captured exchange is remembered as such and never read again. It stays on disk: in a
     * teammate's log within the download budget (removing it with `clear` while other reads wait for blocks stalled
     * them), in this machine's own log because a newer CLI may read it.
     */
    private discard(index: number): void {
        this.invalid.add(index)
    }

    /** Whether a block is used: in both logs it has to be a captured exchange. */
    private usable(block: unknown): block is CapturedExchange {
        return isCapturedExchange(block)
    }

    /**
     * Calls the listener for every block appended from now on, in log order,
     * whether it was written here or arrived through replication. Returns the
     * function that ends the subscription.
     */
    subscribe(listener: ExchangeListener): () => void {
        this.startDelivering()
        this.listeners.add(listener)

        return () => {
            this.listeners.delete(listener)
        }
    }

    /** Like `subscribe`, for the blocks of recorded WebSocket messages. */
    subscribeWsMessages(listener: WsMessagesListener): () => void {
        this.startDelivering()
        this.wsListeners.add(listener)

        return () => {
            this.wsListeners.delete(listener)
        }
    }

    /** Like `subscribe`, for the blocks of log entries (phase 15). */
    subscribeLogEntries(listener: LogEntriesListener): () => void {
        this.startDelivering()
        this.logListeners.add(listener)

        return () => {
            this.logListeners.delete(listener)
        }
    }

    private hasListeners(): boolean {
        return this.listeners.size > 0 || this.wsListeners.size > 0 || this.logListeners.size > 0
    }

    private startDelivering(): void {
        if (!this.hasListeners()) {
            this.delivered = this.core.length
        }
    }

    async close(): Promise<void> {
        // An exchange that was answered and is on its way into the log is written before the log closes
        await Promise.allSettled([...this.appending])
        this.closed = true
        this.listeners.clear()
        this.wsListeners.clear()
        this.logListeners.clear()
        this.core.off('append', this.onAppend)
        this.core.off('download', this.onDownload)
        this.following?.destroy()
        this.following = null
        // Closing the core first ends a read that still waits for a block from a peer
        await this.core.close()
        await this.delivering
        if (this.ownsStore) {
            await this.store.close()
        }
    }

    private async deliver(): Promise<void> {
        // A teammate's log past its budget is not fetched any more, block by block for the listeners neither
        while (!this.closed && !this.overBudget && this.hasListeners() && this.delivered < this.core.length) {
            const index = this.delivered
            let block: unknown
            try {
                block = await this.core.get(index)
            } catch {
                if (this.closed) {
                    // The core was closed underneath us; nothing more can be delivered
                    return
                }
                // A block that cannot be decoded: skipped like one with the wrong shape
                block = null
            }
            this.delivered = index + 1
            if (isCapturedWsMessages(block)) {
                this.messageBlocks.set(index, block.exchangeId)
                for (const listener of this.wsListeners) {
                    try {
                        listener(index, block)
                    } catch {
                        // One failing listener must not keep the block from the others
                    }
                }
                continue
            }
            if (isCapturedLogEntries(block)) {
                this.remember(index, block)
                for (const listener of this.logListeners) {
                    try {
                        listener(block)
                    } catch {
                        // One failing listener must not keep the block from the others
                    }
                }
                continue
            }
            if (!this.usable(block)) {
                this.discard(index)
                continue
            }
            const exchange = block
            for (const listener of this.listeners) {
                try {
                    listener(index, exchange)
                } catch {
                    // One failing listener must not keep the block from the others
                }
            }
        }
    }
}
