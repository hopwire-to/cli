<script setup lang="ts">
import { computed } from 'vue'
import { TONE_CLASSES, statusTone } from '../lib/format'

interface Props {
    status: number
}

const props = defineProps<Props>()

const tone = computed(() => TONE_CLASSES[statusTone(props.status)])
</script>

<template>
    <span
        class="inline-flex shrink-0 rounded-sm px-1.5 py-0.5 font-mono text-xs font-medium tabular-nums"
        :class="tone"
    >
        {{ status }}
    </span>
</template>
