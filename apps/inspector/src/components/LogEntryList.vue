<script setup lang="ts">
import type { LogLevel } from '@hopwire/protocol'
import { formatBytes, formatTime } from '../lib/format'
import { LEVEL_LABELS, logLines, type LogItem } from '../lib/log-entries'

interface Props {
    items: LogItem[]
    /** The exchange the list belongs to; its entries do not repeat it as a link */
    exchangeId?: string | null
    /** True in the log pane: an entry linked to a request can be clicked to open it */
    selectable?: boolean
}

withDefaults(defineProps<Props>(), { exchangeId: null, selectable: false })

const emit = defineEmits<{
    /** The first exchange an entry is linked to, in the log of the entry */
    select: [item: LogItem]
}>()

const LEVEL_CLASSES: Record<LogLevel, string> = {
    error: 'bg-err-bg text-err-fg',
    warning: 'bg-warn-bg text-warn-fg',
    info: 'bg-info-bg text-info-fg',
    debug: 'bg-tag-bg text-tag-fg',
}

function others(item: LogItem, exchangeId: string | null): number {
    return item.entry.exchangeIds.filter((id) => id !== exchangeId).length
}
</script>

<template>
    <ol class="space-y-2" aria-live="polite">
        <li
            v-for="item in items"
            :key="item.key"
            class="rounded-sm border border-hairline bg-surface p-3"
            :class="selectable && item.entry.exchangeIds.length > 0 ? 'cursor-pointer hover:border-line-strong' : ''"
            @click="selectable && item.entry.exchangeIds.length > 0 && emit('select', item)"
        >
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
                <span v-if="item.level" class="rounded-sm px-1.5 py-0.5 font-medium" :class="LEVEL_CLASSES[item.level]">
                    {{ LEVEL_LABELS[item.level] }}
                </span>
                <span class="font-mono text-tag-fg">{{ item.source }}</span>
                <span class="tabular-nums">{{ formatTime(item.entry.readAt) }}</span>
                <span v-if="item.origin === 'remote'" class="rounded-full bg-info-bg px-2 py-0.5 text-info-fg">
                    watching
                </span>
                <span v-if="item.entry.ambiguous && exchangeId !== null" class="text-warn-fg">
                    also linked to {{ others(item, exchangeId) }} other
                    {{ others(item, exchangeId) === 1 ? 'request' : 'requests' }}
                </span>
                <span v-else-if="item.entry.ambiguous" class="text-warn-fg">
                    logged while {{ item.entry.exchangeIds.length }} requests were in flight
                </span>
                <span v-else-if="selectable && item.entry.exchangeIds.length === 0">not linked to a request</span>
            </div>
            <p
                v-if="item.entry.truncated"
                class="mt-2 rounded-sm bg-warn-bg px-3 py-2 text-sm text-warn-fg"
                role="note"
            >
                Truncated: the log keeps the first {{ formatBytes(16 * 1024) }} of this entry of
                {{ formatBytes(item.entry.length) }}.
            </p>
            <pre
                class="mt-2 max-h-80 overflow-auto font-mono text-xs leading-5 break-words whitespace-pre-wrap text-muted"
            ><span
                v-for="(line, index) in logLines(item.entry.text)"
                :key="index"
                :class="line.appFrame || index === 0 ? 'text-ink' : ''"
            >{{ line.text }}{{ '\n' }}</span></pre>
        </li>
    </ol>
</template>
