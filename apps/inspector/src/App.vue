<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ConnectingState from './components/ConnectingState.vue'
import EmptyState from './components/EmptyState.vue'
import ExchangeDetail from './components/ExchangeDetail.vue'
import ExchangeList from './components/ExchangeList.vue'
import LogPane from './components/LogPane.vue'
import StatusBar from './components/StatusBar.vue'
import { useTraffic } from './composables/useTraffic'
import { exchangeFromHash } from './lib/deep-link'
import { itemsOf, type LogItem } from './lib/log-entries'
import { recordKey, serviceNames } from './lib/records'
import { sessionKey } from './lib/ws-messages'

const {
    status,
    records,
    stream,
    connecting,
    loaded,
    loadingOlder,
    problem,
    hasOlder,
    start,
    loadOlder,
    replay,
    wsSessions,
    wsFailures,
    loadWsMessages,
    logs,
    logsOmitted,
    loadExchangeLogs,
} = useTraffic()

const logsOpen = ref(false)

/** The selected block by its place in its log (recordKey): the writer of a log chooses its ids, and can repeat one */
const selectedKey = ref<string | null>(null)

const selected = computed(() => records.value.find((record) => recordKey(record) === selectedKey.value) ?? null)

/** Opens the exchange with this id: the result of a replay, or the exchange a replay was made from. */
function selectById(id: string): void {
    const found = records.value.find((record) => record.exchange.id === id)
    selectedKey.value = found === undefined ? null : recordKey(found)
}

const services = computed(() =>
    serviceNames(
        records.value,
        (status.value?.services ?? []).map((service) => service.name)
    )
)

const selectedSession = computed(() =>
    selected.value === null ? null : sessionKey(selected.value.origin, selected.value.exchange.id)
)
const wsBlocks = computed(() =>
    selectedSession.value === null ? null : (wsSessions.value.get(selectedSession.value) ?? null)
)
const wsFailure = computed(() =>
    selectedSession.value === null ? null : (wsFailures.value.get(selectedSession.value) ?? null)
)

const selectedLogs = computed(() =>
    selected.value === null ? [] : itemsOf(logs.value, selected.value.origin, selected.value.exchange.id)
)

/** An entry clicked in the log pane opens the request it is linked to, in its own log. */
function selectLogged(item: LogItem): void {
    const found = records.value.find(
        (record) => record.origin === item.origin && item.entry.exchangeIds.includes(record.exchange.id)
    )
    if (found !== undefined) {
        selectedKey.value = recordKey(found)
    }
}

const originalLoaded = computed(() => {
    const original = selected.value?.exchange.replayOf
    return original !== undefined && records.value.some((record) => record.exchange.id === original)
})

/** The exchange a link from the terminal names (#exchange=<id>): opened as soon as it is in the list */
const linked = ref<string | null>(exchangeFromHash(window.location.hash))
watch(
    [records, linked],
    () => {
        const id = linked.value
        if (id !== null && records.value.some((record) => record.exchange.id === id)) {
            selectById(id)
            linked.value = null
        }
    },
    { immediate: true }
)
const onHashChange = (): void => {
    linked.value = exchangeFromHash(window.location.hash)
}

onMounted(() => {
    window.addEventListener('hashchange', onHashChange)
    start()
})
onBeforeUnmount(() => window.removeEventListener('hashchange', onHashChange))
</script>

<template>
    <div class="flex h-dvh flex-col bg-ground text-ink">
        <StatusBar
            :status="status"
            :stream="stream"
            :log-count="logs.length"
            :logs-open="logsOpen"
            @toggle-logs="logsOpen = !logsOpen"
        />

        <p v-if="problem" class="border-b border-hairline bg-err-bg px-4 py-2 text-sm text-err-fg" role="alert">
            {{ problem }}
        </p>

        <main class="min-h-0 flex-1">
            <!-- Until status and list have arrived there is nothing to show but that it is connecting, or that it failed -->
            <ConnectingState v-if="!loaded" :connecting="connecting" />

            <EmptyState v-else-if="records.length === 0" :status="status" :stream="stream" />

            <div v-else class="flex h-full min-h-0 flex-col md:flex-row">
                <section
                    class="h-2/5 min-h-0 shrink-0 border-b border-hairline md:h-full md:w-2/5 md:max-w-xl md:min-w-80 md:border-r md:border-b-0"
                    aria-label="Traffic"
                >
                    <ExchangeList
                        :records="records"
                        :services="services"
                        :selected-key="selectedKey"
                        :has-older="hasOlder"
                        :loading-older="loadingOlder"
                        @select="selectedKey = $event"
                        @load-older="loadOlder"
                    />
                </section>

                <section class="min-h-0 min-w-0 flex-1">
                    <ExchangeDetail
                        v-if="selected"
                        :record="selected"
                        :status="status"
                        :original-loaded="originalLoaded"
                        :replay="replay"
                        :ws-blocks="wsBlocks"
                        :ws-failure="wsFailure"
                        :logs="selectedLogs"
                        @select="selectById"
                        @load-messages="loadWsMessages"
                        @load-logs="loadExchangeLogs"
                    />
                    <div v-else class="flex h-full items-center justify-center p-8 text-sm text-muted">
                        Select a request to see its headers and body.
                    </div>
                </section>
            </div>
        </main>

        <!-- Phase 15: every entry of the followed log files, below the one Traffic screen -->
        <div v-if="logsOpen" id="log-pane" class="h-2/5 min-h-0 shrink-0 border-t border-hairline">
            <LogPane :items="logs" :omitted="logsOmitted" @select="selectLogged" />
        </div>
    </div>
</template>
