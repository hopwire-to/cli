<script setup lang="ts">
import { reactive, ref } from 'vue'
import type { CapturedExchange, CapturedWsMessage, ReplayOverrides } from '@hopwire/protocol'
import { formatBytes } from '../lib/format'
import { draftMessage, validateWsDraft, wsDraft, wsOverridesFromDraft } from '../lib/ws-messages'
import UiButton from './UiButton.vue'

interface Props {
    exchange: CapturedExchange
    /** The recorded messages of the WebSocket */
    messages: CapturedWsMessage[]
    /** Where the replay goes, shown next to the send button */
    target: string | null
    sending: boolean
    /** The answer of a failed replay, as one sentence */
    error: string | null
}

const props = defineProps<Props>()

const emit = defineEmits<{
    send: [overrides: ReplayOverrides]
    cancel: []
}>()

const draft = reactive(wsDraft(props.exchange.request.path, props.exchange.request.headers, props.messages))
const invalid = ref<string | null>(null)

function addHeader(): void {
    draft.headers.push({ name: '', value: '' })
}

function removeHeader(index: number): void {
    draft.headers.splice(index, 1)
}

function addMessage(): void {
    draft.messages.push(draftMessage())
}

function removeMessage(index: number): void {
    draft.messages.splice(index, 1)
}

function move(index: number, by: -1 | 1): void {
    const [message] = draft.messages.splice(index, 1)
    if (message !== undefined) {
        draft.messages.splice(index + by, 0, message)
    }
}

function submit(): void {
    invalid.value = validateWsDraft(draft)
    if (invalid.value === null) {
        emit('send', wsOverridesFromDraft(draft))
    }
}

const fieldClass =
    'w-full rounded-sm border border-line-strong bg-well px-2.5 py-1.5 font-mono text-xs text-ink placeholder:text-muted'
const labelClass = 'text-xs font-medium tracking-wider text-muted uppercase'
</script>

<template>
    <form class="space-y-6 px-4 pt-4" aria-label="Edit and replay the WebSocket" novalidate @submit.prevent="submit">
        <div>
            <label :class="labelClass" for="ws-replay-path">Path</label>
            <input
                id="ws-replay-path"
                v-model="draft.path"
                type="text"
                autocomplete="off"
                spellcheck="false"
                class="mt-1.5"
                :class="fieldClass"
            />
        </div>

        <fieldset>
            <legend :class="labelClass">Headers</legend>
            <ul class="mt-1.5 space-y-1.5">
                <li v-for="(row, index) in draft.headers" :key="index" class="flex gap-1.5">
                    <input
                        v-model="row.name"
                        type="text"
                        autocomplete="off"
                        spellcheck="false"
                        placeholder="Name"
                        :aria-label="`Header ${index + 1} name`"
                        class="basis-2/5"
                        :class="fieldClass"
                    />
                    <input
                        v-model="row.value"
                        type="text"
                        autocomplete="off"
                        spellcheck="false"
                        placeholder="Value"
                        :aria-label="`Header ${index + 1} value`"
                        class="basis-3/5"
                        :class="fieldClass"
                    />
                    <UiButton
                        variant="quiet"
                        :aria-label="`Remove header ${row.name || index + 1}`"
                        @click="removeHeader(index)"
                    >
                        Remove
                    </UiButton>
                </li>
            </ul>
            <div class="mt-2 flex items-center gap-3">
                <UiButton @click="addHeader">Add header</UiButton>
                <span class="text-xs text-muted">The handshake headers of the WebSocket are made anew.</span>
            </div>
        </fieldset>

        <fieldset>
            <legend :class="labelClass">Messages from the client</legend>
            <p v-if="draft.messages.length === 0" class="mt-1.5 text-sm text-muted">
                No messages. The WebSocket opens, waits 5 s for the service and closes.
            </p>
            <ol class="mt-1.5 space-y-2">
                <li
                    v-for="(message, index) in draft.messages"
                    :key="message.key"
                    class="rounded-sm border border-hairline bg-surface p-3"
                >
                    <div class="flex items-center gap-2 text-xs text-muted">
                        <span class="font-medium text-ink">{{ index + 1 }}</span>
                        <span>{{ message.binary ? 'Binary' : 'Text' }}</span>
                        <span v-if="message.atMs !== undefined" class="tabular-nums">+{{ message.atMs }} ms</span>
                        <span v-else>Added</span>
                        <UiButton
                            class="ml-auto"
                            variant="quiet"
                            :disabled="index === 0"
                            :aria-label="`Move message ${index + 1} up`"
                            @click="move(index, -1)"
                        >
                            Up
                        </UiButton>
                        <UiButton
                            variant="quiet"
                            :disabled="index === draft.messages.length - 1"
                            :aria-label="`Move message ${index + 1} down`"
                            @click="move(index, 1)"
                        >
                            Down
                        </UiButton>
                        <UiButton
                            variant="quiet"
                            :aria-label="`Remove message ${index + 1}`"
                            @click="removeMessage(index)"
                        >
                            Remove
                        </UiButton>
                    </div>
                    <p
                        v-if="message.truncated"
                        class="mt-2 rounded-sm bg-warn-bg px-3 py-2 text-sm text-warn-fg"
                        role="note"
                    >
                        <template v-if="message.binary">
                            Captured only in part ({{ formatBytes(message.length) }} in full), so it cannot be sent.
                            Remove it to replay the rest.
                        </template>
                        <template v-else>
                            The log holds only the first part of this message. What you send is exactly the text below.
                        </template>
                    </p>
                    <p v-if="message.binary && !message.truncated" class="mt-2 text-sm text-muted">
                        Binary, {{ formatBytes(message.length) }}. It cannot be edited here and is sent as captured.
                    </p>
                    <textarea
                        v-else-if="!message.binary"
                        v-model="message.text"
                        rows="3"
                        spellcheck="false"
                        class="mt-2 leading-5"
                        :class="fieldClass"
                        :aria-label="`Text of message ${index + 1}`"
                    ></textarea>
                </li>
            </ol>
            <UiButton class="mt-2" @click="addMessage">Add text message</UiButton>
        </fieldset>

        <fieldset>
            <legend :class="labelClass">Timing</legend>
            <div class="mt-1.5 space-y-1.5 text-sm text-ink">
                <label class="flex items-center gap-2">
                    <input v-model="draft.timing" type="radio" name="ws-timing" value="recorded" />
                    As recorded: the gaps between the messages, each at most 5 s
                </label>
                <label class="flex items-center gap-2">
                    <input v-model="draft.timing" type="radio" name="ws-timing" value="fast" />
                    Fast: one message after the other
                </label>
            </div>
            <p class="mt-1.5 text-xs text-muted">
                After the last message the WebSocket stays open 5 s for the answers, then it is closed with 1000.
            </p>
        </fieldset>

        <div class="sticky bottom-0 -mx-4 space-y-3 border-t border-hairline bg-ground px-4 py-3">
            <p v-if="invalid || error" class="rounded-sm bg-err-bg px-3 py-2 text-sm text-err-fg" role="alert">
                {{ invalid ?? error }}
            </p>

            <div class="flex items-center gap-3">
                <UiButton type="submit" variant="primary" :loading="sending">
                    {{ sending ? 'Sending' : 'Send replay' }}
                </UiButton>
                <UiButton :disabled="sending" @click="emit('cancel')">Cancel</UiButton>
                <span v-if="target" class="truncate text-xs text-muted">
                    Goes to
                    <span class="font-mono">{{ target }}</span>
                </span>
            </div>
        </div>
    </form>
</template>
