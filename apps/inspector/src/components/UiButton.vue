<script setup lang="ts">
import MarkLoader from './brand/MarkLoader.vue'

interface Props {
    /** primary is the one green action of a view; secondary is the line button; quiet has no edge */
    variant?: 'primary' | 'secondary' | 'quiet'
    type?: 'button' | 'submit'
    disabled?: boolean
    /** True while the action runs: the button is disabled and shows the small loading mark */
    loading?: boolean
}

withDefaults(defineProps<Props>(), { variant: 'secondary', type: 'button', disabled: false, loading: false })

const VARIANTS = {
    primary:
        'border border-transparent bg-hop-green text-on-green hover:bg-ink hover:text-ground disabled:hover:bg-hop-green disabled:hover:text-on-green',
    secondary: 'border border-line-strong text-ink hover:border-ink disabled:hover:border-line-strong',
    quiet: 'border border-transparent text-muted hover:bg-ink/8 hover:text-ink disabled:hover:bg-transparent disabled:hover:text-muted',
} as const
</script>

<template>
    <button
        :type="type"
        :disabled="disabled || loading"
        :aria-busy="loading ? 'true' : undefined"
        class="inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium transition-colors duration-150 ease-out disabled:cursor-not-allowed disabled:opacity-60"
        :class="VARIANTS[variant]"
    >
        <MarkLoader v-if="loading" class="h-4" />
        <slot />
    </button>
</template>
