<script setup lang="ts">
import { computed } from 'vue'
import type { HeaderList } from '@hopwire/protocol'
import { describeBody } from '../lib/body'
import { binaryBodyNote, formatBytes } from '../lib/format'
import CopyButton from './CopyButton.vue'

interface Props {
    headers: HeaderList
    bodyBase64: string
    bodyTruncated: boolean
}

const props = defineProps<Props>()

const body = computed(() => describeBody(props.bodyBase64, props.bodyTruncated))

const bodyText = computed(() => {
    if (body.value.kind === 'json') {
        return body.value.formatted
    }
    return body.value.kind === 'text' ? body.value.text : null
})

const bodyNote = computed(() => {
    switch (body.value.kind) {
        case 'empty':
            return ''
        case 'json':
            return `JSON, ${formatBytes(body.value.bytes)}`
        case 'text':
            return `Text, ${formatBytes(body.value.bytes)}`
        case 'binary':
            return `Binary, ${formatBytes(body.value.bytes)}`
    }
    return ''
})
</script>

<template>
    <div class="space-y-6">
        <section>
            <h3 class="text-xs font-medium tracking-wider text-muted uppercase">Headers</h3>
            <p v-if="headers.length === 0" class="mt-2 text-sm text-muted">No headers.</p>
            <table v-else class="mt-2 w-full table-fixed border-collapse text-left font-mono text-xs">
                <thead class="sr-only">
                    <tr>
                        <th scope="col">Name</th>
                        <th scope="col">Value</th>
                    </tr>
                </thead>
                <tbody>
                    <tr v-for="(header, index) in headers" :key="index" class="border-b border-hairline align-top">
                        <th scope="row" class="w-2/5 py-1.5 pr-3 font-normal break-words text-muted">
                            {{ header[0] }}
                        </th>
                        <td class="py-1.5 break-all text-ink">{{ header[1] }}</td>
                    </tr>
                </tbody>
            </table>
        </section>

        <section>
            <div class="flex items-center gap-3">
                <h3 class="text-xs font-medium tracking-wider text-muted uppercase">Body</h3>
                <span v-if="bodyNote" class="text-xs text-muted">{{ bodyNote }}</span>
                <CopyButton v-if="bodyText !== null" class="ml-auto" :text="bodyText" label="Copy body" />
            </div>

            <p v-if="bodyTruncated" class="mt-2 rounded-sm bg-warn-bg px-3 py-2 text-sm text-warn-fg" role="note">
                Truncated: the log keeps only the first {{ formatBytes(body.kind === 'empty' ? 0 : body.bytes) }} of
                this body. The full body was forwarded.
            </p>

            <p v-if="body.kind === 'empty'" class="mt-2 text-sm text-muted">No body.</p>
            <p v-else-if="body.kind === 'binary'" class="mt-2 text-sm text-muted">
                {{ binaryBodyNote(body.bytes, bodyTruncated) }}
            </p>
            <pre
                v-else
                class="mt-2 max-h-[60vh] overflow-auto rounded-sm border border-hairline bg-surface p-3 font-mono text-xs leading-5 break-words whitespace-pre-wrap text-ink"
                >{{ bodyText }}</pre>
        </section>
    </div>
</template>
