<script setup lang="ts">
import { computed } from 'vue'
import type { InspectorStatus } from '@hopwire/protocol'
import { streamWaiting, type StreamState } from '../lib/stream'
import HopLoader from './brand/HopLoader.vue'
import CopyButton from './CopyButton.vue'

interface Props {
    status: InspectorStatus | null
    /** The drawing loops only while the stream is on its way back; live and closed are a still frame */
    stream: StreamState
}

const props = defineProps<Props>()

const service = computed(() => props.status?.services.find((candidate) => candidate.entryUrl !== null) ?? null)

const curlLine = computed(() =>
    service.value === null
        ? null
        : `curl -X POST ${service.value.entryUrl}/hello -H 'content-type: application/json' -d '{"hello":"hopwire"}'`
)
</script>

<template>
    <div class="flex h-full items-center justify-center overflow-y-auto p-8">
        <div class="w-full max-w-2xl">
            <HopLoader class="mb-6 w-44" :active="streamWaiting(stream)" />
            <h2 class="text-subheading">No requests yet</h2>

            <template v-if="status?.watching">
                <p class="mt-2 text-sm text-muted">
                    This inspector follows a shared traffic log. Requests show up here as soon as your teammate's tunnel
                    receives them.
                </p>
            </template>

            <template v-else-if="service && curlLine">
                <p class="mt-2 text-sm text-muted">
                    Send a request to the entry point and it appears here right away, no reload needed:
                </p>
                <div class="mt-4 flex items-start gap-2 rounded-md border border-hairline bg-well p-3">
                    <!-- prettier-ignore -->
                    <code class="min-w-0 flex-1 text-xs leading-5 break-all text-ink"><span class="text-muted select-none">$ </span>{{ curlLine }}</code>
                    <CopyButton :text="curlLine" label="Copy curl command" />
                </div>
                <p class="mt-4 text-sm text-muted">
                    Everything sent to
                    <span class="font-mono text-xs text-ink">{{ service.entryUrl }}</span>
                    is forwarded to
                    <span class="font-mono text-xs text-ink">{{ service.target }}</span>
                    and recorded in the traffic log. Point your webhook sender or client at the entry point instead of
                    the service.
                </p>
            </template>

            <p v-else class="mt-2 text-sm text-muted">Waiting for the tunnel.</p>
        </div>
    </div>
</template>
