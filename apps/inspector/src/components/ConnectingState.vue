<script setup lang="ts">
import HopLoader from './brand/HopLoader.vue'

interface Props {
    /** False once the attempt has failed: the drawing stands still and the error bar says why */
    connecting: boolean
}

defineProps<Props>()
</script>

<template>
    <div class="flex h-full flex-col items-center justify-center gap-4 p-8 text-center" role="status">
        <HopLoader class="w-44" :active="connecting" />
        <p class="text-sm text-muted">
            {{ connecting ? 'Connecting to the tunnel' : 'Not connected to the tunnel' }}
        </p>
    </div>
</template>
