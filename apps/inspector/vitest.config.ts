import path from 'node:path'
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vitest/config'

export default defineConfig({
    // Compiles the single-file components for the component tests, which run in jsdom (see the file comment)
    plugins: [vue()],
    resolve: {
        alias: {
            '@hopwire/protocol': path.resolve(import.meta.dirname, '../../packages/protocol/src/index.ts'),
        },
    },
    test: {
        environment: 'node',
        include: ['tests/**/*.test.ts'],
    },
})
