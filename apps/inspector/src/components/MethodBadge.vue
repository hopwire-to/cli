<script setup lang="ts">
interface Props {
    method: string
}

defineProps<Props>()
</script>

<template>
    <span class="inline-flex shrink-0 rounded-sm bg-tag-bg px-1.5 py-0.5 font-mono text-xs font-medium text-tag-fg">
        {{ method }}
    </span>
</template>
