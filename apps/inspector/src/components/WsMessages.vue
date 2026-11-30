<script setup lang="ts">
import { computed, ref } from 'vue'
import type { CapturedWsMessages, WsDirection } from '@hopwire/protocol'
import { formatBytes } from '../lib/format'
import { closedByLabel, describePayload, filterMessages, timeline } from '../lib/ws-messages'
import CopyButton from './CopyButton.vue'

interface Props {
    /** The recorded blocks of the WebSocket, null while they load */
    blocks: CapturedWsMessages[] | null
    /** Why they could not be loaded */
    failure: string | null
}

const props = defineProps<Props>()

const text = ref('')
const direction = ref<WsDirection | ''>('')

const session = computed(() => timeline(props.blocks ?? []))
const visible = computed(() =>
    filterMessages(session.value.messages, { text: text.value, direction: direction.value }).map((message) => ({
        message,
        view: describePayload(message),
    }))
)
const filtering = computed(() => text.value.trim() !== '' || direction.value !== '')
const closeSentence = computed(() => {
    const close = session.value.close
    if (close === null) {
        return ''
    }
    const reason = close.reason === '' ? '' : ` and reason "${close.reason}"`
    return `Closed by ${closedByLabel(close.by)} with code ${close.code}${reason}.`
})

const DIRECTIONS = [
    { value: '', label: 'Both directions' },
    { value: 'in', label: 'Client to service' },
    { value: 'out', label: 'Service to client' },
] as const
</script>

<template>
    <section class="space-y-3" aria-label="WebSocket messages">
        <div class="flex gap-2">
            <label class="sr-only" for="ws-filter">Filter messages</label>
            <input
                id="ws-filter"
                v-model="text"
                type="search"
                placeholder="Filter by text"
                autocomplete="off"
                spellcheck="false"
                class="min-w-0 flex-1 rounded-sm border border-line-strong bg-well px-2.5 py-1.5 text-sm text-ink placeholder:text-muted"
            />
            <label class="sr-only" for="ws-direction">Filter by direction</label>
            <select
                id="ws-direction"
                v-model="direction"
                class="rounded-sm border border-line-strong bg-well px-2 py-1.5 text-sm text-ink"
            >
                <option v-for="option in DIRECTIONS" :key="option.value" :value="option.value">
                    {{ option.label }}
                </option>
            </select>
        </div>

        <p v-if="failure" class="rounded-sm bg-err-bg px-3 py-2 text-sm text-err-fg" role="alert">{{ failure }}</p>
        <p v-else-if="blocks === null" class="text-sm text-muted">Loading messages.</p>
        <p v-else-if="session.messages.length === 0 && session.close === null" class="text-sm text-muted">
            No messages yet. New ones appear here as they pass.
        </p>
        <p v-else-if="visible.length === 0 && filtering" class="text-sm text-muted">No message matches the filter.</p>

        <ol class="space-y-2" aria-live="polite">
            <li
                v-for="{ message, view } in visible"
                :key="message.position"
                class="rounded-sm border border-hairline bg-surface p-3"
                :aria-label="`Message ${message.position + 1}, ${message.direction === 'in' ? 'client to service' : 'service to client'}`"
            >
                <div class="flex items-center gap-3 text-xs text-muted">
                    <span
                        class="font-mono font-medium"
                        :class="message.direction === 'in' ? 'text-cyan-text' : 'text-green-text'"
                        aria-hidden="true"
                    >
                        {{ message.direction === 'in' ? 'Client → service' : 'Service → client' }}
                    </span>
                    <span class="tabular-nums">+{{ message.atMs }} ms</span>
                    <span class="tabular-nums">{{ formatBytes(message.length) }}</span>
                    <span>{{ view.kind === 'json' ? 'JSON' : view.kind === 'text' ? 'Text' : 'Binary' }}</span>
                    <CopyButton
                        v-if="view.kind === 'binary'"
                        class="ml-auto"
                        :text="message.dataBase64"
                        label="Copy message as Base64"
                    />
                    <CopyButton
                        v-else
                        class="ml-auto"
                        :text="view.kind === 'json' ? view.formatted : view.text"
                        label="Copy message"
                    />
                </div>
                <p
                    v-if="message.truncated"
                    class="mt-2 rounded-sm bg-warn-bg px-3 py-2 text-sm text-warn-fg"
                    role="note"
                >
                    Truncated: the log keeps the first {{ formatBytes(64 * 1024) }} of this message of
                    {{ formatBytes(message.length) }}. The full message was carried.
                </p>
                <pre
                    class="mt-2 max-h-80 overflow-auto font-mono text-xs leading-5 break-words whitespace-pre-wrap text-ink"
                    >{{
                        view.kind === 'json'
                            ? view.formatted
                            : view.kind === 'text'
                              ? view.text
                              : `${view.hex}${view.more ? ' ...' : ''}`
                    }}</pre>
            </li>
        </ol>

        <div
            v-if="session.close"
            class="space-y-1 rounded-sm border border-hairline px-3 py-2 text-sm text-muted"
            aria-label="Close of the WebSocket"
        >
            <p>{{ closeSentence }}</p>
            <p v-if="session.close.omittedMessages > 0" class="text-warn-fg">
                {{ session.close.omittedMessages }}
                {{ session.close.omittedMessages === 1 ? 'message was' : 'messages were' }} not captured: the log keeps
                up to 2 MB or 10,000 messages per WebSocket. Every message was carried in full.
            </p>
        </div>
        <p v-else-if="blocks !== null" class="text-xs text-muted">Open. New messages appear here as they pass.</p>
    </section>
</template>
