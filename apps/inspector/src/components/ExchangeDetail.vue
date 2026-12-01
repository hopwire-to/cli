<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
    isWebSocketHandshake,
    type CapturedExchange,
    type CapturedWsMessages,
    type ExchangeRecord,
    type InspectorStatus,
    type ReplayOverrides,
} from '@hopwire/protocol'
import { ApiError } from '../lib/api'
import type { LogItem } from '../lib/log-entries'
import { formatDuration, formatTime, sourceLabel } from '../lib/format'
import { replayActions, replayTargetFor } from '../lib/replay'
import { timeline } from '../lib/ws-messages'
import LogEntryList from './LogEntryList.vue'
import MessageView from './MessageView.vue'
import MethodBadge from './MethodBadge.vue'
import ReplayEditor from './ReplayEditor.vue'
import StatusBadge from './StatusBadge.vue'
import UiButton from './UiButton.vue'
import WsMessages from './WsMessages.vue'
import WsReplayEditor from './WsReplayEditor.vue'

interface Props {
    record: ExchangeRecord
    status: InspectorStatus | null
    /** True when the exchange this one replays is in the list and can be opened */
    originalLoaded: boolean
    replay: (record: ExchangeRecord, overrides?: ReplayOverrides) => Promise<CapturedExchange>
    /** For the handshake of a WebSocket: its recorded blocks, null while they are not loaded */
    wsBlocks?: CapturedWsMessages[] | null
    /** Why the messages could not be loaded */
    wsFailure?: string | null
    /** Entries of the service's log files linked to this exchange (phase 15) */
    logs?: LogItem[]
}

const props = withDefaults(defineProps<Props>(), { wsBlocks: null, wsFailure: null, logs: () => [] })

const emit = defineEmits<{
    select: [id: string]
    /** The detail shows a WebSocket whose messages are to be loaded */
    'load-messages': [record: ExchangeRecord]
    /** The detail shows an exchange whose log entries are to be loaded */
    'load-logs': [record: ExchangeRecord]
}>()

type Tab = 'request' | 'response' | 'messages' | 'logs'

const tab = ref<Tab>('request')
const editing = ref(false)
const sending = ref(false)
const error = ref<string | null>(null)

const exchange = computed(() => props.record.exchange)
const websocket = computed(() => isWebSocketHandshake(exchange.value))
const tabs = computed<Tab[]>(() => [
    'request',
    'response',
    ...(websocket.value ? (['messages'] as const) : []),
    ...(props.logs.length > 0 ? (['logs'] as const) : []),
])
/** True once the user picked a tab for this exchange: entries that arrive later do not take it away */
const tabChosen = ref(false)

function tabLabel(name: Tab): string {
    return name === 'logs' ? `Logs ${props.logs.length}` : name
}

function choose(name: Tab): void {
    tab.value = name
    tabChosen.value = true
}
const messages = computed(() => timeline(props.wsBlocks ?? []).messages)
const target = computed(() => replayTargetFor(props.status, exchange.value))
/** Why Replay and why Edit & Replay cannot be used, each null when it can */
const actions = computed(() => {
    const reasons = replayActions(props.status, exchange.value, messages.value)
    if (websocket.value && props.wsBlocks === null && reasons.replay === null) {
        // Until the messages are loaded it is not known whether they can be sent again
        const loading = 'The messages of this WebSocket are still loading.'
        return { replay: loading, editAndReplay: reasons.editAndReplay ?? loading }
    }
    return reasons
})
const plainReplayBlocked = computed(() => actions.value.replay)

watch(
    () => [exchange.value.id, props.record.origin] as const,
    () => {
        editing.value = false
        error.value = null
        tabChosen.value = false
        if (!tabs.value.includes(tab.value)) {
            tab.value = 'request'
        }
        if (websocket.value) {
            emit('load-messages', props.record)
        }
        emit('load-logs', props.record)
    },
    { immediate: true }
)

// A server error with linked entries opens on them: the log usually says why
watch(
    () => [exchange.value.id, props.logs.length > 0] as const,
    ([, hasLogs]) => {
        if (hasLogs && !tabChosen.value && exchange.value.response.status >= 500) {
            tab.value = 'logs'
        } else if (!hasLogs && tab.value === 'logs') {
            tab.value = 'request'
        }
    },
    { immediate: true }
)

async function send(overrides?: ReplayOverrides): Promise<void> {
    sending.value = true
    error.value = null
    try {
        const result = await props.replay(props.record, overrides)
        editing.value = false
        // A WebSocket replay is followed in its messages, a request in its response
        tab.value = websocket.value && isWebSocketHandshake(result) ? 'messages' : 'response'
        emit('select', result.id)
    } catch (failure) {
        error.value = failure instanceof ApiError ? failure.message : 'The replay could not be sent.'
    } finally {
        sending.value = false
    }
}

function startEditing(): void {
    error.value = null
    editing.value = true
}
</script>

<template>
    <article class="flex h-full min-h-0 flex-col" aria-label="Request details">
        <header class="border-b border-hairline p-4">
            <div class="flex items-start gap-2">
                <MethodBadge :method="exchange.request.method" />
                <h2 class="min-w-0 flex-1 font-mono text-sm leading-5 font-normal break-all text-ink">
                    {{ exchange.request.path }}
                </h2>
                <StatusBadge :status="exchange.response.status" />
            </div>

            <dl class="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted">
                <div class="flex gap-1">
                    <dt>Time</dt>
                    <dd class="text-tag-fg tabular-nums">{{ formatTime(exchange.timestamp) }}</dd>
                </div>
                <div class="flex gap-1">
                    <dt>Duration</dt>
                    <dd class="text-tag-fg tabular-nums">{{ formatDuration(exchange.response.durationMs) }}</dd>
                </div>
                <div class="flex gap-1">
                    <dt>Source</dt>
                    <dd class="text-tag-fg">{{ sourceLabel(exchange.source) }}</dd>
                </div>
                <div class="flex gap-1">
                    <dt>Service</dt>
                    <dd class="text-tag-fg">{{ exchange.serviceName }}</dd>
                </div>
                <div v-if="record.origin === 'remote'" class="flex gap-1">
                    <dt>Origin</dt>
                    <dd class="text-tag-fg">remote log</dd>
                </div>
                <div v-if="exchange.replayOf" class="flex gap-1">
                    <dt>Replay of</dt>
                    <dd>
                        <button
                            v-if="originalLoaded"
                            type="button"
                            class="cursor-pointer rounded-sm font-mono text-ink underline decoration-line-strong underline-offset-2 transition-colors duration-150 ease-out hover:decoration-ink"
                            @click="emit('select', exchange.replayOf)"
                        >
                            {{ exchange.replayOf.slice(0, 8) }}
                        </button>
                        <span v-else class="font-mono text-tag-fg">{{ exchange.replayOf.slice(0, 8) }}</span>
                    </dd>
                </div>
            </dl>

            <div v-if="!editing" class="mt-3 flex flex-wrap items-center gap-2">
                <UiButton variant="primary" :loading="sending" :disabled="plainReplayBlocked !== null" @click="send()">
                    {{ sending ? 'Sending' : 'Replay' }}
                </UiButton>
                <UiButton :disabled="sending || actions.editAndReplay !== null" @click="startEditing">
                    Edit &amp; Replay
                </UiButton>
                <span v-if="target && plainReplayBlocked === null" class="truncate text-xs text-muted">
                    Goes to
                    <span class="font-mono">{{ target }}</span>
                </span>
            </div>
            <p v-if="!editing && plainReplayBlocked" class="mt-2 text-sm text-warn-fg" role="note">
                {{ plainReplayBlocked }}
            </p>
            <p v-if="!editing && error" class="mt-2 rounded-sm bg-err-bg px-3 py-2 text-sm text-err-fg" role="alert">
                {{ error }}
            </p>
        </header>

        <div v-if="editing" class="min-h-0 flex-1 overflow-y-auto">
            <WsReplayEditor
                v-if="websocket"
                :key="`ws-${exchange.id}`"
                :exchange="exchange"
                :messages="messages"
                :target="target"
                :sending="sending"
                :error="error"
                @send="send"
                @cancel="editing = false"
            />
            <ReplayEditor
                v-else
                :key="exchange.id"
                :exchange="exchange"
                :target="target"
                :sending="sending"
                :error="error"
                @send="send"
                @cancel="editing = false"
            />
        </div>

        <template v-else>
            <div class="flex gap-1 border-b border-hairline px-4" role="tablist" aria-label="Message">
                <button
                    v-for="name in tabs"
                    :id="`tab-${name}`"
                    :key="name"
                    type="button"
                    role="tab"
                    :aria-selected="tab === name"
                    aria-controls="message-panel"
                    class="-mb-px cursor-pointer border-b-2 px-3 py-2 text-sm font-medium capitalize transition-colors duration-150 ease-out focus-visible:-outline-offset-2"
                    :class="tab === name ? 'border-ink text-ink' : 'border-transparent text-muted hover:text-ink'"
                    @click="choose(name)"
                >
                    {{ tabLabel(name) }}
                </button>
            </div>

            <div
                id="message-panel"
                class="min-h-0 flex-1 overflow-y-auto p-4"
                role="tabpanel"
                :aria-labelledby="`tab-${tab}`"
            >
                <MessageView
                    v-if="tab === 'request'"
                    :headers="exchange.request.headers"
                    :body-base64="exchange.request.bodyBase64"
                    :body-truncated="exchange.request.bodyTruncated"
                />
                <WsMessages v-else-if="tab === 'messages'" :blocks="wsBlocks" :failure="wsFailure" />
                <LogEntryList v-else-if="tab === 'logs'" :items="logs" :exchange-id="exchange.id" />
                <MessageView
                    v-else
                    :headers="exchange.response.headers"
                    :body-base64="exchange.response.bodyBase64"
                    :body-truncated="exchange.response.bodyTruncated"
                />
            </div>
        </template>
    </article>
</template>
