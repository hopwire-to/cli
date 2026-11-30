<script setup lang="ts">
import { MARK_VIEW_BOX, RABBIT_STROKES, RABBIT_STROKE_WIDTH } from '../../brand/logo'

// The small loading mark for buttons and rows: the mark draws itself every 2.4 s, in the colour of the text
// around it. Render it only while something is loading; the label next to it says what.
</script>

<template>
    <svg :viewBox="MARK_VIEW_BOX" aria-hidden="true" focusable="false" class="block w-auto shrink-0">
        <g
            class="stroke-current"
            fill="none"
            :stroke-width="RABBIT_STROKE_WIDTH"
            stroke-linecap="round"
            stroke-linejoin="round"
        >
            <path
                v-for="(stroke, index) in RABBIT_STROKES"
                :key="index"
                :d="stroke"
                pathLength="1"
                :class="`hwl hwl-${index + 1}`"
            />
        </g>
    </svg>
</template>
