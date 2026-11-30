<script setup lang="ts">
import { useCopy } from '../composables/useCopy'

interface Props {
    /** What ends up in the clipboard */
    text: string
    /** Names what is copied, for screen readers: "Copy log key" */
    label: string
}

defineProps<Props>()

const { copied, copy } = useCopy()
</script>

<template>
    <button
        type="button"
        class="shrink-0 cursor-pointer rounded-sm px-1.5 py-0.5 text-xs font-medium text-tag-fg transition-colors duration-150 ease-out hover:bg-ink/8 hover:text-ink"
        :aria-label="label"
        @click="copy(text)"
    >
        <span aria-live="polite">{{ copied ? 'Copied' : 'Copy' }}</span>
    </button>
</template>
