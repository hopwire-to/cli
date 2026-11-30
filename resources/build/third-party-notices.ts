import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import type { Plugin } from 'vite'

/**
 * The licences of the third-party code and fonts a Vite build puts into its output. The build compiles libraries
 * into its bundles and copies font files as they are, without their copyright notices and licence texts; MIT and the
 * SIL Open Font License both ask that these travel with every copy. This plugin writes them next to the output.
 *
 * The packages are taken from the build itself, not from a list: every module of a chunk and every asset that
 * comes from node_modules names its package. What reaches the output through another plugin (Tailwind CSS writes
 * its styles into ours) is named with `include`.
 *
 * Used by the website and account pages (vite.config.js, read by /licenses) and by the inspector
 * (apps/inspector/vite.config.ts, shipped in the npm package of the CLI).
 */

export interface ThirdPartyNotice {
    name: string
    version: string
    licence: string
    text: string
}

export interface ThirdPartyNoticesOptions {
    /** Name of the file in the output, for example THIRD-PARTY-NOTICES.txt */
    fileName: string
    /** `text` for people, `json` for a page that shows the notices */
    format: 'text' | 'json'
    /** Packages that are in the output although no module or asset names them */
    include?: readonly string[]
    /** Directory the packages are looked up from; the root of the build by default */
    root?: string
}

/** The package a module id or a file path belongs to, null when it is not in node_modules. */
export function packageOf(file: string): string | null {
    if (file.startsWith('\0')) {
        return null
    }
    // The last node_modules of the path holds the package; earlier ones hold the packages that depend on it
    const parts = file.split(/[\\/]/)
    const at = parts.lastIndexOf('node_modules')
    if (at === -1) {
        return null
    }
    const [first, second] = parts.slice(at + 1)
    if (first === undefined || second === undefined) {
        return null
    }
    return first.startsWith('@') ? `${first}/${second}` : first
}

/** Every package a build output holds code, styles or files of, sorted by name. */
export function bundledPackages(
    bundle: Record<
        string,
        { type: 'chunk'; modules: Record<string, unknown> } | { type: 'asset'; originalFileNames?: readonly string[] }
    >,
    include: readonly string[] = []
): string[] {
    const found = new Set(include)
    for (const output of Object.values(bundle)) {
        const files = output.type === 'chunk' ? Object.keys(output.modules) : (output.originalFileNames ?? [])
        for (const file of files) {
            const name = packageOf(file)
            if (name !== null) {
                found.add(name)
            }
        }
    }
    return [...found].sort()
}

/** The directory of an installed package, looked for the way Node does: in every node_modules up the tree. */
function packageDirectory(name: string, from: string): string {
    for (let directory = path.resolve(from); ; directory = path.dirname(directory)) {
        const candidate = path.join(directory, 'node_modules', name)
        if (existsSync(path.join(candidate, 'package.json'))) {
            return candidate
        }
        if (path.dirname(directory) === directory) {
            throw new Error(`The package ${name} is not installed; run npm install before building.`)
        }
    }
}

/** Name, version, licence and the text of the licence file of an installed package. */
export function noticeOf(name: string, from: string): ThirdPartyNotice {
    const directory = packageDirectory(name, from)
    const manifest = JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8')) as {
        version?: unknown
        license?: unknown
    }
    const file = readdirSync(directory).find((entry) => /^licen[cs]e(\.(md|txt))?$/i.test(entry))
    if (file === undefined || typeof manifest.version !== 'string' || typeof manifest.license !== 'string') {
        // A package without a licence file must not reach a release unnoticed: its notice cannot be written
        throw new Error(`The package ${name} has no licence file or names no licence; its notice cannot be written.`)
    }
    return {
        name,
        version: manifest.version,
        licence: manifest.license,
        text: readFileSync(path.join(directory, file), 'utf8').replace(/\r\n/g, '\n').trim(),
    }
}

/** The notices as a text file for people. */
export function noticesText(notices: readonly ThirdPartyNotice[], what: string): string {
    const rule = '='.repeat(78)
    return [
        'Third-party notices',
        '',
        `${what} contains the software and the fonts listed below. Each is the work of`,
        'its authors and is distributed under its own licence, which follows its name.',
        '',
        ...notices.map(
            (notice) => `${rule}\n${notice.name} ${notice.version} (${notice.licence})\n${rule}\n\n${notice.text}\n`
        ),
    ].join('\n')
}

/** Writes the notices of what the build output contains into the output. */
export function thirdPartyNotices(options: ThirdPartyNoticesOptions & { what: string }): Plugin {
    let root = options.root ?? process.cwd()
    return {
        name: 'hopwire-third-party-notices',
        apply: 'build',
        configResolved(config) {
            root = options.root ?? config.root
        },
        generateBundle(_, bundle) {
            const notices = bundledPackages(bundle, options.include).map((name) => noticeOf(name, root))
            this.emitFile({
                type: 'asset',
                fileName: options.fileName,
                source:
                    options.format === 'json'
                        ? `${JSON.stringify({ packages: notices }, null, 2)}\n`
                        : noticesText(notices, options.what),
            })
        },
    }
}
