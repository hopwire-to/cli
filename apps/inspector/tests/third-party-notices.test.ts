import { describe, expect, it } from 'vitest'
import { bundledPackages, noticeOf, noticesText, packageOf } from '../../../resources/build/third-party-notices'

/**
 * The licence notices a build writes (resources/build/third-party-notices.ts): the packages come from the build
 * output itself, so a library that a dependency starts to pull in is covered without anyone listing it.
 */
describe('third-party notices', () => {
    it.each([
        ['/repo/node_modules/vue/dist/vue.runtime.esm-bundler.js', 'vue'],
        ['/repo/node_modules/@vue/runtime-core/dist/runtime-core.esm-bundler.js', '@vue/runtime-core'],
        [
            'node_modules/@fontsource/space-grotesk/files/space-grotesk-latin-400-normal.woff2',
            '@fontsource/space-grotesk',
        ],
        ['/repo/node_modules/a/node_modules/@scope/b/index.js', '@scope/b'],
        ['C:\\repo\\node_modules\\primeicons\\fonts\\primeicons.woff2', 'primeicons'],
        ['/repo/apps/inspector/src/App.vue', null],
        ['/repo/packages/protocol/src/index.ts', null],
        ['\0vite/preload-helper.js', null],
    ])('takes %s for the package %s', (file, name) => {
        expect(packageOf(file)).toBe(name)
    })

    it('finds the packages in the chunks and assets of a build, plus the ones named', () => {
        const bundle = {
            'index.js': {
                type: 'chunk' as const,
                modules: {
                    '/repo/apps/inspector/src/main.ts': {},
                    '/repo/node_modules/@vue/shared/dist/shared.esm-bundler.js': {},
                    '/repo/node_modules/vue/dist/vue.runtime.esm-bundler.js': {},
                },
            },
            'font.woff2': {
                type: 'asset' as const,
                originalFileNames: [
                    'node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2',
                ],
            },
            'index.css': { type: 'asset' as const, originalFileNames: ['src/style.css'] },
        }

        expect(bundledPackages(bundle, ['tailwindcss'])).toEqual([
            '@fontsource/jetbrains-mono',
            '@vue/shared',
            'tailwindcss',
            'vue',
        ])
    })

    it('carries the version, the licence, the copyright notice and the licence text of an installed package', () => {
        const vue = noticeOf('vue', import.meta.dirname)
        const font = noticeOf('@fontsource/space-grotesk', import.meta.dirname)

        expect(vue).toMatchObject({ name: 'vue', licence: 'MIT' })
        expect(vue.version).toMatch(/^\d+\.\d+\.\d+/)
        expect(vue.text).toContain('Yuxi (Evan) You')
        expect(vue.text).toContain('Permission is hereby granted, free of charge')
        expect(font.licence).toBe('OFL-1.1')
        expect(font.text).toContain('The Space Grotesk Project Authors')
        expect(font.text).toContain('SIL OPEN FONT LICENSE Version 1.1')

        const text = noticesText([vue, font], 'The Hopwire inspector')
        expect(text).toMatch(/^vue \d+\.\d+\.\d+\S* \(MIT\)$/m)
        expect(text).toMatch(/^@fontsource\/space-grotesk \S+ \(OFL-1\.1\)$/m)
    })

    it('refuses a package that is not installed', () => {
        expect(() => noticeOf('hopwire-no-such-package', import.meta.dirname)).toThrow(/is not installed/)
    })
})
