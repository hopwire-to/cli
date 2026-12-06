import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, type TestContext } from 'vitest'

/** The built binary as npm would link it; this test builds nothing, the checks of the repository do (build:hopwire) */
const BIN = fileURLToPath(new URL('../dist/bin.js', import.meta.url))
const MISSING = 'apps/cli/dist/bin.js is missing: run npm run build:hopwire first, this test only runs the built binary'

interface Outcome {
    code: number | null
    stdout: string
    stderr: string
}

/**
 * The built CLI as a process of its own: what `hopwire` on the command line runs, with the exit code and the two
 * streams. The tests in the rest of the suite run the sources in-process; only this one runs dist/bin.js.
 */
describe('the built binary', { timeout: 30_000 }, () => {
    let home: string

    function hopwire(context: TestContext, ...argv: string[]): Promise<Outcome> {
        if (!existsSync(BIN)) {
            context.skip(MISSING)
        }
        return new Promise((resolve) => {
            execFile(
                process.execPath,
                [BIN, ...argv],
                // Its own data directory, and nothing of the developer's environment
                { env: { PATH: process.env.PATH, HOPWIRE_HOME: home }, timeout: 20_000 },
                (error, stdout, stderr) => {
                    const code = error === null ? 0 : typeof error.code === 'number' ? error.code : null
                    resolve({ code, stdout, stderr })
                }
            )
        })
    }

    beforeAll(async () => {
        home = await mkdtemp(path.join(os.tmpdir(), 'hopwire-bin-test-'))
    })

    afterAll(async () => {
        await rm(home, { recursive: true, force: true })
    })

    it('prints the help on stdout and exits 0', async (context) => {
        const { code, stdout, stderr } = await hopwire(context, '--help')

        expect(code).toBe(0)
        // The first line names the docs after the usage
        expect(stdout.startsWith('Usage: hopwire <command>   Guides and docs: https://hopwire.to/docs\n')).toBe(true)
        expect(stdout).toContain('  http <port>')
        expect(stdout).toContain('hopwire help --all')
        expect(stderr).toBe('')
    })

    it('prints the version of the package and exits 0', async (context) => {
        const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
            version: string
        }

        const { code, stdout, stderr } = await hopwire(context, '--version')

        expect(code).toBe(0)
        expect(stdout).toBe(`${manifest.version}\n`)
        expect(stderr).toBe('')
    })

    it('says what is wrong with a command line on stderr and exits 2', async (context) => {
        const { code, stdout, stderr } = await hopwire(context, 'bogus')

        expect(code).toBe(2)
        expect(stdout).toBe('')
        expect(stderr).toBe('Unknown command "bogus"\nRun "hopwire --help" for usage.\n')
    })
})
