<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import type { LogLevel } from '@hopwire/protocol'
import { formatBytes } from '../lib/format'
import { LEVEL_LABELS, filterLogItems, type LogItem } from '../lib/log-entries'
import LogEntryList from './LogEntryList.vue'

interface Props {
    items: LogItem[]
    /** Entries and bytes the limits left out */
    omitted: { entries: number; bytes: number }
}

const props = defineProps<Props>()

const emit = defineEmits<{
    select: [item: LogItem]
}>()

const text = ref('')
const source = ref('')
const level = ref<LogLevel | ''>('')

const sources = computed(() => [...new Set(props.items.map((item) => item.source))].sort())
const visible = computed(() =>
    filterLogItems(props.items, { text: text.value, source: source.value, level: level.value })
)
const filtering = computed(() => text.value.trim() !== '' || source.value !== '' || level.value !== '')
const LEVELS: LogLevel[] = ['error', 'warning', 'info', 'debug']

/** The pane starts at the newest entry and follows new ones while it is scrolled to the end */
const scroller = ref<HTMLElement | null>(null)
let following = true

function onScroll(): void {
    const element = scroller.value
    if (element !== null) {
        following = element.scrollHeight - element.scrollTop - element.clientHeight < 40
    }
}

async function toEnd(): Promise<void> {
    await nextTick()
    if (following && scroller.value !== null) {
        scroller.value.scrollTop = scroller.value.scrollHeight
    }
}

onMounted(toEnd)
watch(() => visible.value.length, toEnd)
</script>

<template>
    <section class="flex h-full min-h-0 flex-col" aria-label="Application logs">
        <div class="flex flex-wrap gap-2 border-b border-hairline px-4 py-2">
            <label class="sr-only" for="log-filter">Filter log entries</label>
            <input
                id="log-filter"
                v-model="text"
                type="search"
                placeholder="Filter by text"
                autocomplete="off"
                spellcheck="false"
                class="min-w-0 flex-1 rounded-sm border border-line-strong bg-well px-2.5 py-1.5 text-sm text-ink placeholder:text-muted"
            />
            <label class="sr-only" for="log-source">Filter by file</label>
            <select
                id="log-source"
                v-model="source"
                class="rounded-sm border border-line-strong bg-well px-2 py-1.5 text-sm text-ink"
            >
                <option value="">All files</option>
                <option v-for="name in sources" :key="name" :value="name">{{ name }}</option>
            </select>
            <label class="sr-only" for="log-level">Filter by level</label>
            <select
                id="log-level"
                v-model="level"
                class="rounded-sm border border-line-strong bg-well px-2 py-1.5 text-sm text-ink"
            >
                <option value="">All levels</option>
                <option v-for="name in LEVELS" :key="name" :value="name">{{ LEVEL_LABELS[name] }}</option>
            </select>
        </div>
        <div ref="scroller" class="min-h-0 flex-1 space-y-3 overflow-y-auto p-4" @scroll="onScroll">
            <p v-if="omitted.entries > 0" class="rounded-sm bg-warn-bg px-3 py-2 text-sm text-warn-fg" role="note">
                {{ omitted.entries }} {{ omitted.entries === 1 ? 'entry was' : 'entries were' }} ({{
                    formatBytes(omitted.bytes)
                }}) not captured: a log file is captured up to 200 entries per second and 10 MB per run.
            </p>
            <p v-if="items.length === 0" class="text-sm text-muted">
                No log entries yet. Start the tunnel with --log &lt;path&gt; (or logs: in hopwire.yaml) and new entries
                of the file appear here as they are written.
            </p>
            <p v-else-if="visible.length === 0 && filtering" class="text-sm text-muted">No entry matches the filter.</p>
            <LogEntryList :items="visible" selectable @select="emit('select', $event)" />
        </div>
    </section>
</template>
