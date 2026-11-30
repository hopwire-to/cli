import js from '@eslint/js'
import tseslint from 'typescript-eslint'
import pluginVue from 'eslint-plugin-vue'
import eslintConfigPrettier from 'eslint-config-prettier'
import globals from 'globals'

export default [
    js.configs.recommended,
    ...tseslint.configs.recommended,
    ...pluginVue.configs['flat/recommended'],
    eslintConfigPrettier,
    {
        languageOptions: {
            globals: {
                ...globals.browser,
            },
        },
    },
    {
        files: ['**/*.vue'],
        languageOptions: {
            parserOptions: {
                parser: tseslint.parser,
            },
        },
    },
    {
        // The CLI and the protocol package run on Node. The inspector (apps/inspector) is browser code; only its
        // build configuration runs on Node.
        files: [
            'apps/cli/**/*.ts',
            'apps/cli/scripts/*.js',
            'apps/inspector/*.config.ts',
            'packages/**/*.ts',
            'resources/build/*.ts',
        ],
        languageOptions: {
            globals: {
                ...globals.node,
            },
        },
    },
    {
        rules: {
            'vue/multi-word-component-names': 'off',
            'vue/attribute-hyphenation': 'off',
            '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
        },
    },
    {
        ignores: ['node_modules/', '**/dist/', 'apps/cli/release/'],
    },
]
