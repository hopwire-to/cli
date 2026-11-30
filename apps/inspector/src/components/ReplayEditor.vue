<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import type { CapturedExchange, ReplayOverrides } from '@hopwire/protocol'
import { formatJson } from '../lib/body'
import { COMMON_METHODS, draftFromExchange, overridesFromDraft, validateDraft } from '../lib/replay'
import UiButton from './UiButton.vue'

interface Props {
    exchange: CapturedExchange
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

const draft = reactive(draftFromExchange(props.exchange))
const invalid = ref<string | null>(null)

const methods = computed(() => {
    const original = props.exchange.request.method.toUpperCase()
    return COMMON_METHODS.includes(original as (typeof COMMON_METHODS)[number])
        ? [...COMMON_METHODS]
        : [...COMMON_METHODS, original]
})

const canFormat = computed(() => draft.bodyEditable && formatJson(draft.body) !== null)

function formatBody(): void {
    draft.body = formatJson(draft.body) ?? draft.body
}

function addHeader(): void {
    draft.headers.push({ name: '', value: '' })
}

function removeHeader(index: number): void {
    draft.headers.splice(index, 1)
}

function submit(): void {
    invalid.value = validateDraft(draft, props.exchange)
    if (invalid.value === null) {
        emit('send', overridesFromDraft(draft))
    }
}

const fieldClass =
    'w-full rounded-sm border border-line-strong bg-well px-2.5 py-1.5 font-mono text-xs text-ink placeholder:text-muted'
</script>

<template>
    <form class="space-y-6 px-4 pt-4" aria-label="Edit and replay" novalidate @submit.prevent="submit">
        <div class="flex gap-3">
            <div class="w-32 shrink-0">
                <label class="text-xs font-medium tracking-wider text-muted uppercase" for="replay-method">
                    Method
                </label>
                <select id="replay-method" v-model="draft.method" class="mt-1.5" :class="fieldClass">
                    <option v-for="method in methods" :key="method" :value="method">{{ method }}</option>
                </select>
            </div>
            <div class="min-w-0 flex-1">
                <label class="text-xs font-medium tracking-wider text-muted uppercase" for="replay-path">Path</label>
                <input
                    id="replay-path"
                    v-model="draft.path"
                    type="text"
                    autocomplete="off"
                    spellcheck="false"
                    class="mt-1.5"
                    :class="fieldClass"
                />
            </div>
        </div>

        <fieldset>
            <legend class="text-xs font-medium tracking-wider text-muted uppercase">Headers</legend>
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
                <span class="text-xs text-muted">Content-Length is set to match the body.</span>
            </div>
        </fieldset>

        <div>
            <div class="flex items-center gap-3">
                <label class="text-xs font-medium tracking-wider text-muted uppercase" for="replay-body">Body</label>
                <UiButton v-if="canFormat" class="ml-auto" variant="quiet" @click="formatBody">Format JSON</UiButton>
            </div>
            <p
                v-if="exchange.request.bodyTruncated && draft.bodyEditable"
                class="mt-1.5 rounded-sm bg-warn-bg px-3 py-2 text-sm text-warn-fg"
                role="note"
            >
                The log holds only the first part of this body. What you send is exactly the text below.
            </p>
            <textarea
                v-if="draft.bodyEditable"
                id="replay-body"
                v-model="draft.body"
                rows="12"
                spellcheck="false"
                class="mt-1.5 leading-5"
                :class="fieldClass"
            ></textarea>
            <p v-else class="mt-1.5 text-sm text-muted">
                The body is binary and cannot be edited here. It is sent as captured.
            </p>
        </div>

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
