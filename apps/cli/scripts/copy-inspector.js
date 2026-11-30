// Copies the built inspector UI next to the compiled CLI, so `dist` holds everything the CLI serves.
import { cp, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const source = fileURLToPath(new URL('../../inspector/dist', import.meta.url))
const destination = fileURLToPath(new URL('../dist/inspector', import.meta.url))

try {
    await stat(path.join(source, 'index.html'))
    await rm(destination, { recursive: true, force: true })
    await cp(source, destination, { recursive: true })
} catch (error) {
    const missing = typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
    console.error(
        missing
            ? 'The inspector UI is not built. Run "npm run build:hopwire" from the repository root, which builds it before the CLI.'
            : error
    )
    process.exitCode = 1
}
