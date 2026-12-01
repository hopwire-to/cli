import { computed, onBeforeUnmount, ref, shallowRef } from 'vue'
import type {
    CapturedExchange,
    CapturedWsMessages,
    ExchangeRecord,
    InspectorStatus,
    LogEntriesRecord,
    ReplayOverrides,
    WsMessagesRecord,
} from '@hopwire/protocol'
import {
    API_BASE,
    ApiError,
    fetchExchanges,
    fetchLogEntries,
    fetchStatus,
    fetchWsMessages,
    replayExchange,
} from '../lib/api'
import { logItems as toLogItems, mergeLogItems, omittedOf, type LogItem } from '../lib/log-entries'
import { mergeRecords, olderPages, shownOrigins } from '../lib/records'
import { mergeBlocks, sessionKey } from '../lib/ws-messages'
import { STREAM_CLOSED_MESSAGE, streamStateAfterError, type StreamState } from '../lib/stream'

const PAGE_SIZE = 100

/**
 * The traffic the inspector shows: the tunnel's status, the newest exchanges
 * and every new one as it arrives on the event stream. The browser reconnects
 * the stream by itself; each time it opens, status and list are loaded again,
 * so nothing is missing after a gap.
 *
 * `stream` and `connecting` say what is really on its way, and the loading animations follow them alone:
 * a failed load and a stream the browser has closed for good are an end, not a wait.
 */
export function createTraffic() {
    const status = ref<InspectorStatus | null>(null)
    const records = shallowRef<ExchangeRecord[]>([])
    const stream = ref<StreamState>('connecting')
    const loaded = ref(false)
    const loadingOlder = ref(false)
    /** What the last load answered, if it failed */
    const failure = ref<string | null>(null)
    let source: EventSource | null = null
    let opened = false
    /**
     * The recorded messages of the WebSockets that were opened in the detail pane, by sessionKey. Only those are kept:
     * a new block of another WebSocket is loaded with the rest once that one is opened
     */
    const wsSessions = shallowRef(new Map<string, CapturedWsMessages[]>())
    /** Why the messages of a WebSocket could not be loaded, by sessionKey */
    const wsFailures = shallowRef(new Map<string, string>())
    /** Entries of the local service's log files (phase 15), oldest first */
    const logs = shallowRef<LogItem[]>([])
    /** Entries and bytes the limits of the log files left out */
    const logsOmitted = ref({ entries: 0, bytes: 0 })

    function addLogRecords(records: LogEntriesRecord[]): void {
        logs.value = mergeLogItems(logs.value, toLogItems(records))
        const omitted = omittedOf(records)
        if (omitted.entries > 0) {
            logsOmitted.value = {
                entries: logsOmitted.value.entries + omitted.entries,
                bytes: logsOmitted.value.bytes + omitted.bytes,
            }
        }
    }

    /** The entries linked to an exchange that lies before what the first load brought */
    async function loadExchangeLogs(record: ExchangeRecord): Promise<void> {
        try {
            const page = await fetchLogEntries({ exchangeId: record.exchange.id, origin: record.origin })
            logs.value = mergeLogItems(logs.value, toLogItems(page.blocks))
        } catch {
            // A tunnel before phase 15 has no such route: the exchange simply shows no entries
        }
    }

    async function loadLogs(): Promise<void> {
        try {
            const page = await fetchLogEntries({ limit: 500 })
            logs.value = mergeLogItems(logs.value, toLogItems(page.blocks))
        } catch {
            // As above
        }
    }

    function setSession(key: string, blocks: CapturedWsMessages[]): void {
        const next = new Map(wsSessions.value)
        next.set(key, blocks)
        wsSessions.value = next
    }

    /** Loads the recorded messages of a handshake; new ones arrive on the stream from then on. */
    async function loadWsMessages(record: ExchangeRecord): Promise<void> {
        const key = sessionKey(record.origin, record.exchange.id)
        if (!wsSessions.value.has(key)) {
            // Kept from now on, so blocks that arrive while the load runs are not lost
            setSession(key, [])
        }
        try {
            const blocks = await fetchWsMessages(record.origin, record.exchange.id)
            setSession(key, mergeBlocks(wsSessions.value.get(key) ?? [], blocks))
            if (wsFailures.value.has(key)) {
                const failures = new Map(wsFailures.value)
                failures.delete(key)
                wsFailures.value = failures
            }
        } catch (error) {
            const failures = new Map(wsFailures.value)
            failures.set(key, error instanceof ApiError ? error.message : 'The messages could not be loaded.')
            wsFailures.value = failures
        }
    }

    const hasOlder = computed(() => olderPages(records.value).length > 0)

    /** The sentence of the error bar. A closed stream is one as long as it lasts: nothing arrives any more */
    const problem = computed(() => failure.value ?? (stream.value === 'closed' ? STREAM_CLOSED_MESSAGE : null))

    /** True until status and list have arrived, and only while nothing has ended the attempt */
    const connecting = computed(() => !loaded.value && problem.value === null)

    async function refresh(): Promise<void> {
        if (!loaded.value) {
            // A new attempt at the first load: what the last one answered no longer says where it stands
            failure.value = null
        }
        try {
            const nextStatus = await fetchStatus()
            // Each log is loaded and paged on its own: while watching, the teammate's log and this machine's replays
            const newest = (
                await Promise.all(
                    shownOrigins(nextStatus.watching).map((origin) => fetchExchanges({ origin, limit: PAGE_SIZE }))
                )
            ).flat()
            // Another log behind the same address (the tunnel was restarted with another data directory)
            const sameLog = status.value === null || status.value.logKey === nextStatus.logKey
            status.value = nextStatus
            records.value = mergeRecords(sameLog ? records.value : [], newest)
            loaded.value = true
            failure.value = null
            if (!sameLog) {
                wsSessions.value = new Map()
                logs.value = []
                logsOmitted.value = { entries: 0, bytes: 0 }
            }
            void loadLogs()
            // What arrived on the stream while it was away: the open WebSockets are loaded again
            for (const key of wsSessions.value.keys()) {
                const found = records.value.find((record) => sessionKey(record.origin, record.exchange.id) === key)
                if (found !== undefined) {
                    void loadWsMessages(found)
                }
            }
        } catch (error) {
            failure.value = error instanceof ApiError ? error.message : 'The traffic could not be loaded.'
        }
    }

    function start(): void {
        const opening = new EventSource(`${API_BASE}stream`)
        source = opening
        opening.addEventListener('open', () => {
            opened = true
            stream.value = 'live'
            void refresh()
        })
        opening.addEventListener('exchange', (event) => {
            const record = JSON.parse((event as MessageEvent<string>).data) as ExchangeRecord
            records.value = mergeRecords(records.value, [record])
        })
        opening.addEventListener('ws_messages', (event) => {
            const { origin, block } = JSON.parse((event as MessageEvent<string>).data) as WsMessagesRecord
            const key = sessionKey(origin, block.exchangeId)
            const known = wsSessions.value.get(key)
            if (known !== undefined) {
                setSession(key, mergeBlocks(known, [block]))
            }
        })
        opening.addEventListener('log_entries', (event) => {
            addLogRecords([JSON.parse((event as MessageEvent<string>).data) as LogEntriesRecord])
        })
        opening.addEventListener('error', () => {
            // After an error the browser either tries again by itself or has closed the stream for good
            stream.value = streamStateAfterError(opening.readyState === EventSource.CLOSED, opened)
        })
    }

    function stop(): void {
        source?.close()
        source = null
        stream.value = 'closed'
    }

    async function loadOlder(): Promise<void> {
        const pages = olderPages(records.value)
        if (pages.length === 0 || loadingOlder.value) {
            return
        }
        loadingOlder.value = true
        try {
            const older = await Promise.all(pages.map((page) => fetchExchanges({ ...page, limit: PAGE_SIZE })))
            records.value = mergeRecords(records.value, older.flat())
        } catch (error) {
            failure.value = error instanceof ApiError ? error.message : 'Older requests could not be loaded.'
        } finally {
            loadingOlder.value = false
        }
    }

    /** Replays an exchange and makes sure the result is in the list, even before the stream delivers it. */
    async function replay(record: ExchangeRecord, overrides?: ReplayOverrides): Promise<CapturedExchange> {
        const exchange = await replayExchange(record, overrides)
        if (!records.value.some((record) => record.exchange.id === exchange.id)) {
            await refresh()
        }
        return exchange
    }

    return {
        status,
        records,
        stream,
        connecting,
        loaded,
        loadingOlder,
        problem,
        hasOlder,
        start,
        stop,
        loadOlder,
        replay,
        wsSessions,
        wsFailures,
        loadWsMessages,
        logs,
        logsOmitted,
        loadExchangeLogs,
    }
}

/** The traffic of one inspector page: the stream ends with the component that uses it. */
export function useTraffic() {
    const traffic = createTraffic()
    onBeforeUnmount(traffic.stop)
    return traffic
}
