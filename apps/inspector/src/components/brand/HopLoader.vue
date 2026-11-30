<script setup lang="ts">
import { useId } from 'vue'
import { RABBIT_STROKES, RABBIT_STROKE_WIDTH } from '../../brand/logo'

interface Props {
    /**
     * True only while something is really loading or connecting: the rabbit hops along the wire. False
     * is the still frame, and the animation stops the moment the flag falls.
     */
    active: boolean
}

defineProps<Props>()

/** The wire: a node every 64 units, more than the frame shows, so the wire can slide by one step */
const NODES = Array.from({ length: 9 }, (_, index) => -128 + index * 64)

const maskId = useId()
const fadeId = useId()

// The loading animation of the brand (hopwire-loading.svg), for full views and panels from about 72px wide.
// Decoration: the text next to it says what is going on.
</script>

<template>
    <svg
        viewBox="0 0 256 150"
        aria-hidden="true"
        focusable="false"
        class="block h-auto"
        :class="active ? 'hwx-run' : undefined"
    >
        <defs>
            <!-- Luminance for the mask: the wire fades out at both ends of the frame -->
            <linearGradient :id="fadeId" x1="0" x2="1" y1="0" y2="0">
                <stop offset="0" stop-color="#000" />
                <stop offset=".22" stop-color="#fff" />
                <stop offset=".78" stop-color="#fff" />
                <stop offset="1" stop-color="#000" />
            </linearGradient>
            <mask :id="maskId" maskUnits="userSpaceOnUse" x="0" y="0" width="256" height="150">
                <rect width="256" height="150" :fill="`url(#${fadeId})`" />
            </mask>
        </defs>
        <g :mask="`url(#${maskId})`">
            <g class="hwx-wire">
                <line class="stroke-muted" x1="-192" y1="122" x2="448" y2="122" stroke-width="1.5" />
                <circle
                    v-for="x in NODES"
                    :key="x"
                    class="fill-ground stroke-muted"
                    :cx="x"
                    cy="122"
                    r="3.4"
                    stroke-width="1.5"
                />
            </g>
            <circle class="hwx-lit1 fill-hop-green" cx="128" cy="122" r="4.6" />
            <circle class="hwx-lit2 fill-hop-green" cx="64" cy="122" r="4.6" />
            <circle class="hwx-lit3 fill-hop-green" cx="0" cy="122" r="4.6" />
        </g>
        <circle class="hwx-ring stroke-green-text" cx="128" cy="122" r="5" fill="none" stroke-width="1.5" />
        <g class="hwx-hop">
            <g
                transform="translate(-132.64 10.80) scale(0.72)"
                class="stroke-mark"
                fill="none"
                :stroke-width="RABBIT_STROKE_WIDTH"
                stroke-linecap="round"
                stroke-linejoin="round"
            >
                <path v-for="(stroke, index) in RABBIT_STROKES" :key="index" :d="stroke" />
            </g>
        </g>
    </svg>
</template>
