import path from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vite'
import { thirdPartyNotices } from '../../resources/build/third-party-notices.js'

/** Where a running `hopwire http` serves the inspector API; `npm run dev` proxies to it. */
const INSPECTOR_API = 'http://127.0.0.1:4040'

export default defineConfig({
    plugins: [
        vue(),
        tailwindcss(),
        // The licences of what the bundles contain, next to them; the npm package of the CLI carries the file.
        // Tailwind CSS writes its styles into ours, so no module names it
        thirdPartyNotices({
            fileName: 'THIRD-PARTY-NOTICES.txt',
            format: 'text',
            include: ['tailwindcss'],
            what: 'The Hopwire inspector',
        }),
    ],
    // The CLI serves the UI under the access key of its run (/<key>/), so every file is loaded relative to the page
    base: './',
    resolve: {
        alias: {
            // The UI is built against the protocol sources, so no build step is needed first
            '@hopwire/protocol': path.resolve(import.meta.dirname, '../../packages/protocol/src/index.ts'),
        },
    },
    build: {
        outDir: 'dist',
        emptyOutDir: true,
        target: 'es2022',
        // The inspector answers with `default-src 'self'`: a font or image inlined as a data: URL would be blocked,
        // so every asset stays a file the inspector serves itself
        assetsInlineLimit: 0,
    },
    server: {
        host: '127.0.0.1',
        port: 5175,
        proxy: {
            // Open http://127.0.0.1:5175/<key>/ with the key the CLI printed: the API is /<key>/api/... and goes to the
            // inspector as it is. The inspector checks Host and Origin, so the dev server presents itself as its page
            '^/[^/]+/api/': { target: INSPECTOR_API, changeOrigin: true, headers: { origin: INSPECTOR_API } },
        },
    },
})
