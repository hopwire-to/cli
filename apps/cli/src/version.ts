import { readFileSync } from 'node:fs'

/** The version of the package this file ships in; package.json lies next to `src` and `dist` alike. */
export function readVersion(): string {
    const manifest: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    if (
        typeof manifest === 'object' &&
        manifest !== null &&
        'version' in manifest &&
        typeof manifest.version === 'string'
    ) {
        return manifest.version
    }
    throw new Error('package.json carries no version')
}
