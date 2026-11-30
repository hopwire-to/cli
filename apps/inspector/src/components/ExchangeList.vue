<script setup lang="ts">
import { computed, ref } from 'vue'
import { isWebSocketHandshake, type ExchangeRecord } from '@hopwire/protocol'
import { formatDuration, formatTime, sourceLabel } from '../lib/format'
import { filterRecords, recordKey } from '../lib/records'
import MethodBadge from './MethodBadge.vue'
import StatusBadge from './StatusBadge.vue'
import UiButton from './UiButton.vue'

interface Props {
    records: ExchangeRecord[]
    /** Every known service name; names and the service filter show only when there are several */
    services: string[]
    /** The key of the selected block (recordKey): an id alone can occur twice in a teammate's log */
    selectedKey: string | null
    hasOlder: boolean
    loadingOlder: boolean
}

const props = defineProps<Props>()

const emit = defineEmits<{
    select: [key: string]
    'load-older': []
}>()

const text = ref('')
const service = ref('')

const severalServices = computed(() => props.services.length > 1)
const visible = computed(() => filterRecords(props.records, { text: text.value, service: service.value }))
const filtering = computed(() => text.value.trim() !== '' || service.value !== '')
</script>

<template>
    <div class="flex h-full min-h-0 flex-col">
        <div class="flex gap-2 border-b border-hairline p-2">
            <label class="sr-only" for="traffic-filter">Filter requests</label>
            <input
                id="traffic-filter"
                v-model="text"
                type="search"
                placeholder="Filter by method, path or status"
                autocomplete="off"
                spellcheck="false"
                class="min-w-0 flex-1 rounded-sm border border-line-strong bg-well px-2.5 py-1.5 text-sm text-ink placeholder:text-muted"
            />
            <template v-if="severalServices">
                <label class="sr-only" for="traffic-service">Filter by service</label>
                <select
                    id="traffic-service"
                    v-model="service"
                    class="rounded-sm border border-line-strong bg-well px-2 py-1.5 text-sm text-ink"
                >
                    <option value="">All services</option>
                    <option v-for="name in services" :key="name" :value="name">{{ name }}</option>
                </select>
            </template>
        </div>

        <p v-if="visible.length === 0" class="p-4 text-sm text-muted">
            {{ filtering ? 'No request matches the filter.' : 'No requests yet.' }}
        </p>

        <ul class="min-h-0 flex-1 overflow-y-auto" aria-label="Requests, newest first">
            <li v-for="record in visible" :key="recordKey(record)">
                <button
                    type="button"
                    class="block w-full cursor-pointer border-b border-l-2 border-b-hairline px-3 py-2 text-left transition-colors duration-150 ease-out focus-visible:-outline-offset-2"
                    :class="
                        recordKey(record) === selectedKey
                            ? 'border-l-ink bg-surface'
                            : 'border-l-transparent hover:bg-surface/60'
                    "
                    :aria-current="recordKey(record) === selectedKey ? 'true' : undefined"
                    @click="emit('select', recordKey(record))"
                >
                    <span class="flex items-center gap-2">
                        <MethodBadge :method="record.exchange.request.method" />
                        <span
                            class="min-w-0 flex-1 truncate font-mono text-sm text-ink"
                            :title="record.exchange.request.path"
                        >
                            {{ record.exchange.request.path }}
                        </span>
                        <StatusBadge :status="record.exchange.response.status" />
                    </span>
                    <span class="mt-1 flex items-center gap-2 text-xs text-muted">
                        <span class="tabular-nums">{{ formatTime(record.exchange.timestamp) }}</span>
                        <span class="tabular-nums">{{ formatDuration(record.exchange.response.durationMs) }}</span>
                        <span
                            class="rounded-sm px-1.5 py-px font-medium"
                            :class="
                                record.exchange.source === 'replay'
                                    ? 'bg-warn-bg text-warn-fg'
                                    : 'bg-tag-bg text-tag-fg'
                            "
                        >
                            {{ sourceLabel(record.exchange.source) }}
                        </span>
                        <span
                            v-if="isWebSocketHandshake(record.exchange)"
                            class="rounded-sm bg-tag-bg px-1.5 py-px font-medium text-tag-fg"
                            title="WebSocket handshake; its messages are in the Messages tab"
                        >
                            ws
                        </span>
                        <span
                            v-if="record.origin === 'remote'"
                            class="rounded-sm bg-info-bg px-1.5 py-px font-medium text-info-fg"
                        >
                            remote
                        </span>
                        <span v-if="severalServices" class="truncate">{{ record.exchange.serviceName }}</span>
                    </span>
                </button>
            </li>
            <li v-if="hasOlder" class="p-2 text-center">
                <UiButton variant="quiet" :loading="loadingOlder" @click="emit('load-older')">
                    {{ loadingOlder ? 'Loading' : 'Load older requests' }}
                </UiButton>
            </li>
        </ul>
    </div>
</template>
