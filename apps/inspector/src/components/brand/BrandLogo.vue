<script setup lang="ts">
import { LOCKUP_VIEW_BOX, RABBIT_STROKES, RABBIT_STROKE_WIDTH, WORDMARK_PATH } from '../../brand/logo'

interface Props {
    /**
     * Plays the draw-on once when the logo appears. Only where the product starts,
     * never in a navigation bar (docs/design_system.md, Motion).
     */
    animated?: boolean
}

withDefaults(defineProps<Props>(), { animated: false })

// The lockup: the mark is green on dark and ink on light, the wordmark is ink. The parent sets the height
</script>

<template>
    <svg :viewBox="LOCKUP_VIEW_BOX" role="img" aria-label="Hopwire" class="block w-auto">
        <g
            class="stroke-mark"
            fill="none"
            :stroke-width="RABBIT_STROKE_WIDTH"
            stroke-linecap="round"
            stroke-linejoin="round"
        >
            <path
                v-for="(stroke, index) in RABBIT_STROKES"
                :key="index"
                :d="stroke"
                :pathLength="animated ? 1 : undefined"
                :class="animated ? `hwd-s hwd-s${index + 1}` : undefined"
            />
        </g>
        <g :class="animated ? 'hwd-w' : undefined">
            <path class="fill-ink" :d="WORDMARK_PATH" />
        </g>
    </svg>
</template>
