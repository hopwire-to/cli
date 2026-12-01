<script setup lang="ts">
import { computed } from 'vue'
import type { InspectorStatus } from '@hopwire/protocol'
import { useTheme } from '../composables/useTheme'
import { shortKey } from '../lib/format'
import { replayTargetLabel } from '../lib/replay'
import { STREAM_LABELS, streamWaiting, type StreamState } from '../lib/stream'
import BrandLogo from './brand/BrandLogo.vue'
import MarkLoader from './brand/MarkLoader.vue'
import CopyButton from './CopyButton.vue'
import UiButton from './UiButton.vue'

interface Props {
    status: InspectorStatus | null
    stream: StreamState
    /** Entries of the service's log files that are known; the Logs button shows once there are any (phase 15) */
    logCount?: number
    logsOpen?: boolean
}

const props = withDefaults(defineProps<Props>(), { logCount: 0, logsOpen: false })

const emit = defineEmits<{
    'toggle-logs': []
}>()

const { theme, toggleTheme } = useTheme()

const replayTarget = computed(() => (props.status === null ? null : replayTargetLabel(props.status)))
</script>

<template>
    <header class="flex flex-wrap items-center gap-x-5 gap-y-2 border-b border-hairline bg-surface px-4 py-2.5 text-sm">
        <h1 class="flex items-center gap-2.5 font-normal">
            <BrandLogo class="h-6" />
            <span class="text-muted">Inspector</span>
        </h1>

        <!--
            The mode of the tunnel, once the status has said it; until then the main view shows that it is
            connecting. The dot carries the accent: cyan for private (P2P), blue for public (edge)
        -->
        <span
            v-if="status"
            class="inline-flex items-center gap-1.5 rounded-full bg-tag-bg px-2 py-0.5 text-xs font-medium text-tag-fg"
        >
            <span
                class="size-2 rounded-full border-[1.5px]"
                :class="status.mode === 'public' ? 'border-link-blue bg-link-blue' : 'border-cyan-text bg-wire-cyan'"
                aria-hidden="true"
            ></span>
            {{ status.mode === 'public' ? 'Public mode' : 'Private mode' }}
        </span>

        <span v-if="status?.watching" class="rounded-full bg-info-bg px-2 py-0.5 text-xs font-medium text-info-fg">
            Watching a shared log
        </span>

        <!-- Below lg the keys take a row of their own under the bar, so nothing is pushed off a narrow screen -->
        <dl
            v-if="status"
            class="order-last flex w-full min-w-0 flex-wrap items-center gap-x-5 gap-y-1 lg:order-none lg:w-auto lg:flex-1"
        >
            <div v-for="url in status.publicUrls" :key="url" class="flex min-w-0 items-center gap-1.5">
                <dt class="text-muted">Public URL</dt>
                <dd class="truncate font-mono text-xs text-ink">{{ url }}</dd>
                <CopyButton :text="url" label="Copy public URL" />
            </div>
            <div v-if="status.peerKey" class="flex items-center gap-1.5">
                <dt class="text-muted">Peer key</dt>
                <dd class="font-mono text-xs text-ink" :title="status.peerKey">{{ shortKey(status.peerKey) }}</dd>
                <CopyButton :text="status.peerKey" label="Copy peer key" />
            </div>
            <div class="flex items-center gap-1.5">
                <dt class="text-muted">Log key</dt>
                <dd class="font-mono text-xs text-ink" :title="status.logKey">{{ shortKey(status.logKey) }}</dd>
                <CopyButton :text="status.logKey" label="Copy log key" />
            </div>
            <div class="flex min-w-0 items-center gap-1.5">
                <dt class="text-muted">Replay target</dt>
                <dd v-if="status.replayTarget" class="truncate font-mono text-xs text-ink">
                    {{ status.replayTarget }}
                </dd>
                <dd
                    v-else-if="replayTarget"
                    class="text-xs"
                    :class="replayTarget.missing ? 'text-warn-fg' : 'text-tag-fg'"
                >
                    {{ replayTarget.text }}
                </dd>
            </div>
        </dl>

        <div class="ml-auto flex items-center gap-3">
            <!--
                Live is the one place the brand green marks a state. The small mark loops only while the stream
                is on its way (connecting, reconnecting); a stream closed for good is a hollow dot, standing still
            -->
            <span class="flex items-center gap-1.5 text-xs text-tag-fg" role="status">
                <MarkLoader v-if="streamWaiting(stream)" class="h-3.5" />
                <span
                    v-else
                    class="size-2 rounded-full"
                    :class="stream === 'live' ? 'bg-hop-green' : 'border-[1.5px] border-muted'"
                    aria-hidden="true"
                ></span>
                {{ STREAM_LABELS[stream] }}
            </span>
            <UiButton
                v-if="logCount > 0 || logsOpen"
                variant="quiet"
                :aria-pressed="logsOpen"
                aria-controls="log-pane"
                @click="emit('toggle-logs')"
            >
                {{ logsOpen ? 'Hide logs' : `Logs ${logCount}` }}
            </UiButton>
            <UiButton
                variant="quiet"
                :aria-label="`Switch to ${theme === 'dark' ? 'light' : 'dark'} mode`"
                @click="toggleTheme"
            >
                {{ theme === 'dark' ? 'Light' : 'Dark' }}
            </UiButton>
        </div>
    </header>
</template>
