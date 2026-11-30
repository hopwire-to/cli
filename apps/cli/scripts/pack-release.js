// Builds the npm package "hopwire" from the compiled CLI (spec decision 119): a clean directory with
// dist/, a README, the Apache-2.0 licence with its NOTICE (spec decision 123) and a package.json of its own, plus @hopwire/protocol bundled
// under node_modules (it is not published on its own), then packs it with `npm pack`.
//
//   npm run build:hopwire && node apps/cli/scripts/pack-release.js [--version 0.2.0]
//
// Writes apps/cli/release/hopwire-<version>.tgz (git-ignored) and prints its path.
import { execFileSync } from 'node:child_process'
import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const cliRoot = fileURLToPath(new URL('..', import.meta.url))
const protocolRoot = fileURLToPath(new URL('../../../packages/protocol', import.meta.url))
const releaseRoot = path.join(cliRoot, 'release')
const stage = path.join(releaseRoot, 'package')

const cli = JSON.parse(await readFile(path.join(cliRoot, 'package.json'), 'utf8'))
const protocol = JSON.parse(await readFile(path.join(protocolRoot, 'package.json'), 'utf8'))
const versionFlag = process.argv.indexOf('--version')
const version = versionFlag === -1 ? cli.version : process.argv[versionFlag + 1]
if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(version)) {
    throw new Error(`Not a version: ${String(version)}`)
}

for (const required of [
    path.join(cliRoot, 'dist', 'bin.js'),
    path.join(cliRoot, 'dist', 'inspector', 'index.html'),
    // the licences of what the inspector's bundles contain (Vue, Tailwind, the fonts); never packed without them
    path.join(cliRoot, 'dist', 'inspector', 'THIRD-PARTY-NOTICES.txt'),
    path.join(protocolRoot, 'dist', 'index.js'),
]) {
    await stat(required).catch(() => {
        throw new Error(`${required} is missing: run "npm run build:hopwire" from the repository root first.`)
    })
}

await rm(releaseRoot, { recursive: true, force: true })
await mkdir(stage, { recursive: true })
await cp(path.join(cliRoot, 'dist'), path.join(stage, 'dist'), { recursive: true })
await cp(path.join(cliRoot, 'README.md'), path.join(stage, 'README.md'))
await cp(path.join(cliRoot, 'LICENSE'), path.join(stage, 'LICENSE'))
await cp(path.join(cliRoot, 'NOTICE'), path.join(stage, 'NOTICE'))

// the shared protocol code travels inside the package (bundleDependencies): npm installs this copy
const bundled = path.join(stage, 'node_modules', '@hopwire', 'protocol')
await mkdir(bundled, { recursive: true })
await cp(path.join(protocolRoot, 'dist'), path.join(bundled, 'dist'), { recursive: true })
const protocolManifest = {
    name: protocol.name,
    version: protocol.version,
    description: protocol.description,
    license: 'Apache-2.0',
    type: protocol.type,
    exports: protocol.exports,
}
await writeFile(path.join(bundled, 'package.json'), `${JSON.stringify(protocolManifest, null, 4)}\n`)
await cp(path.join(protocolRoot, 'LICENSE'), path.join(bundled, 'LICENSE'))
await cp(path.join(protocolRoot, 'NOTICE'), path.join(bundled, 'NOTICE'))

// The name of the MCP server in the official MCP Registry (registry.modelcontextprotocol.io): the registry
// checks that the npm package names it, and the namespace is proven by a DNS record on hopwire.to
const serverJson = JSON.parse(await readFile(path.join(cliRoot, 'server.json'), 'utf8'))

const manifest = {
    name: 'hopwire',
    version,
    mcpName: serverJson.name,
    description:
        'Record, share and replay the HTTP traffic of your local services: private P2P sharing with teammates, and public HTTPS URLs.',
    license: 'Apache-2.0',
    homepage: 'https://hopwire.to',
    // The public repository the package is built and published from; npm checks it against the provenance
    repository: { type: 'git', url: 'git+https://github.com/hopwire-to/cli.git', directory: 'apps/cli' },
    keywords: ['tunnel', 'webhooks', 'http', 'inspector', 'replay', 'p2p', 'localhost'],
    type: 'module',
    bin: { hopwire: './dist/bin.js' },
    // npm adds README and LICENSE by itself, the NOTICE of the Apache licence has to be named
    files: ['dist', 'NOTICE'],
    engines: cli.engines,
    dependencies: { ...cli.dependencies, '@hopwire/protocol': protocol.version },
    bundleDependencies: ['@hopwire/protocol'],
}
await writeFile(path.join(stage, 'package.json'), `${JSON.stringify(manifest, null, 4)}\n`)

const tarball = execFileSync('npm', ['pack', '--pack-destination', releaseRoot, '--json'], {
    cwd: stage,
    encoding: 'utf8',
})
const [{ filename }] = JSON.parse(tarball)
console.log(path.join(releaseRoot, filename))
