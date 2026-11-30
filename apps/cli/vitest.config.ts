import path from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
    resolve: {
        alias: {
            // Tests run against the protocol sources, so no build step is needed first
            '@hopwire/protocol': path.resolve(import.meta.dirname, '../../packages/protocol/src/index.ts'),
        },
    },
    test: {
        environment: 'node',
        include: ['tests/**/*.test.ts'],
    },
})
