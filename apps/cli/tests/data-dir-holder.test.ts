import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
    currentHolder,
    openOwnLog,
    parseElapsed,
    readRecord,
    recordHolder,
    type ProcessInfo,
} from '../src/data-dir-holder.js'
import { run } from '../src/cli.js'
import { HopwireError } from '../src/errors.js'
import { ExchangeLog } from '../src/log.js'
import { MODE_LOCAL } from '../src/output.js'

/**
 * Who holds a data directory, and --force: the tunnel that holds it is named, and with --force asked to stop as
 * Ctrl+C asks it. The other tunnel is played by a child process whose command line names hopwire; the lock it
 * would hold is held here and let go when the child exits.
 */
describe('the holder of a data directory', { timeout: 30_000 }, () => {
    let dir: string
    let children: ChildProcess[]
    let held: ExchangeLog | null

    beforeEach(async () => {
        dir = await mkdtemp(path.join(os.tmpdir(), 'hopwire-holder-test-'))
        children = []
        held = null
    })

    afterEach(async () => {
        for (const child of children) {
            child.kill('SIGKILL')
        }
        await held?.close().catch(() => {})
        await rm(dir, { recursive: true, force: true })
    })

    /** A process named like a tunnel; it exits on SIGINT unless told to ignore it. */
    async function fakeTunnel(ignoreInterrupt = false): Promise<ChildProcess> {
        const script = ignoreInterrupt
            ? "process.on('SIGINT', () => {}); setInterval(() => {}, 1000)"
            : "process.on('SIGINT', () => process.exit(0)); setInterval(() => {}, 1000)"
        const child = spawn(process.execPath, ['-e', script, 'hopwire', 'http', '3000', '--share'], { stdio: 'ignore' })
        children.push(child)
        await new Promise((resolve) => setTimeout(resolve, 300))
        return child
    }

    /** The child holds the directory: the lock here, its record in holder.json, let go when the child exits. */
    async function holdFor(child: ChildProcess, since = new Date()): Promise<void> {
        held = await ExchangeLog.open(path.join(dir, 'store'))
        await writeFile(
            path.join(dir, 'holder.json'),
            JSON.stringify({ pid: child.pid, since: since.toISOString(), args: ['hopwire', 'http', '3000', '--share'] })
        )
        child.once('exit', () => {
            void held?.close()
            held = null
        })
    }

    it.each([
        ['05:03', 303],
        ['1:00:00', 3600],
        ['2-03:04:05', 2 * 86_400 + 3 * 3600 + 4 * 60 + 5],
        ['', null],
        ['abc', null],
    ])('reads the elapsed time %j of ps as %s seconds', (text, seconds) => {
        expect(parseElapsed(text)).toBe(seconds)
    })

    it('writes its own record for the owner only and removes only that one', async () => {
        const release = await recordHolder(dir, ['http', '3000'])

        expect(await readRecord(dir)).toMatchObject({ pid: process.pid, args: ['http', '3000'] })
        if (process.platform !== 'win32') {
            expect((await stat(path.join(dir, 'holder.json'))).mode & 0o777).toBe(0o600)
        }
        await release()
        expect(await readRecord(dir)).toBeNull()

        // A record another tunnel wrote after this one stays
        const again = await recordHolder(dir, ['http', '3000'])
        await writeFile(
            path.join(dir, 'holder.json'),
            JSON.stringify({ pid: 999_999, since: new Date().toISOString(), args: ['http', '80'] })
        )
        await again()
        expect(await readRecord(dir)).toMatchObject({ pid: 999_999 })
    })

    it('trusts a record only for a running hopwire process that was there when it was written', async () => {
        const since = new Date('2026-11-28T10:00:00Z')
        await writeFile(
            path.join(dir, 'holder.json'),
            JSON.stringify({ pid: 4242, since: since.toISOString(), args: ['http', '80'] })
        )
        const info =
            (startedAt: string, command: string): ProcessInfo =>
            async () => ({ startedAt: new Date(startedAt), command })

        expect(await currentHolder(dir, info('2026-11-28T09:59:58Z', 'node /usr/bin/hopwire http 80'))).toMatchObject({
            pid: 4242,
            command: 'node /usr/bin/hopwire http 80',
        })
        // Another command line, a process that started after the record, or no process at all
        expect(await currentHolder(dir, info('2026-11-28T09:59:58Z', 'node /usr/bin/hopwire http 8080'))).toBeNull()
        expect(await currentHolder(dir, info('2026-11-28T09:59:58Z', '/usr/bin/vim notes.txt'))).toBeNull()
        expect(await currentHolder(dir, info('2026-11-28T12:00:00Z', 'node /usr/bin/hopwire http 80'))).toBeNull()
        expect(await currentHolder(dir, async () => null)).toBeNull()
        // No record, or a broken one
        await writeFile(path.join(dir, 'holder.json'), 'not json')
        expect(await currentHolder(dir, info('2026-11-28T09:59:58Z', 'hopwire'))).toBeNull()
    })

    it.skipIf(process.platform === 'win32')('names the tunnel that holds the directory', async () => {
        const child = await fakeTunnel()
        await holdFor(child)

        const failure = await openOwnLog({ dataDir: dir, force: false, print: () => {} }).catch(
            (error: unknown) => error
        )

        expect(failure).toBeInstanceOf(HopwireError)
        expect((failure as Error).message).toMatch(
            new RegExp(
                `^The data directory .* is in use by .*hopwire http 3000 --share \\(process ${child.pid}, since .*\\); stop that one, start with --force to stop it, or choose another directory with --data-dir <path>\\.$`
            )
        )
        expect(child.exitCode).toBeNull()
    })

    it.skipIf(process.platform === 'win32')(
        'stops it with --force as Ctrl+C does, takes the directory and records itself',
        async () => {
            const child = await fakeTunnel()
            await holdFor(child)
            const lines: string[] = []

            const { log, release } = await openOwnLog({ dataDir: dir, force: true, print: (line) => lines.push(line) })

            try {
                expect(child.signalCode ?? child.exitCode).not.toBeNull()
                expect(lines).toHaveLength(1)
                expect(lines[0]).toMatch(
                    new RegExp(
                        `^Stopped {6}.*hopwire http 3000 --share \\(process ${child.pid}, since .*\\), which held `
                    )
                )
                expect(await readRecord(dir)).toMatchObject({ pid: process.pid })
            } finally {
                await release()
                await log.close()
            }
        }
    )

    it.skipIf(process.platform === 'win32')(
        'hopwire http --force keeps the mode as its first line and says what it stopped after the startup lines',
        async () => {
            const child = await fakeTunnel()
            await holdFor(child)
            const lines: string[] = []

            const tunnel = await run(['http', '3000', '--listen', '0', '--no-inspect', '--force'], {
                print: (line) => lines.push(line),
                env: { HOPWIRE_HOME: dir },
            })

            try {
                expect(lines[0]).toBe(MODE_LOCAL)
                const stopped = lines.findIndex((line) => line.startsWith('Stopped '))
                expect(stopped).toBe(lines.length - 1)
                expect(lines[stopped]).toContain(`(process ${child.pid}, since `)
            } finally {
                await tunnel?.close()
            }
            // Its record goes with it
            expect(await readRecord(dir)).toBeNull()
        }
    )

    it.skipIf(process.platform === 'win32')(
        'gives up when the other tunnel does not stop, and leaves it running',
        async () => {
            const child = await fakeTunnel(true)
            await holdFor(child)

            const failure = await openOwnLog({
                dataDir: dir,
                force: true,
                print: () => {},
                stopTimeoutMs: 1_000,
            }).catch((error: unknown) => error)

            expect((failure as Error).message).toMatch(
                /did not stop within 1 s of being asked; stop it yourself, then start again\.$/
            )
            expect(child.exitCode).toBeNull()
        }
    )

    it.skipIf(process.platform === 'win32')(
        'never stops a process whose id the record names when it is not that tunnel',
        async () => {
            // A program that is not hopwire, under the id of an old record
            const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
            children.push(other)
            await new Promise((resolve) => setTimeout(resolve, 300))
            held = await ExchangeLog.open(path.join(dir, 'store'))
            await writeFile(
                path.join(dir, 'holder.json'),
                JSON.stringify({ pid: other.pid, since: new Date().toISOString(), args: ['http', '3000'] })
            )

            await expect(openOwnLog({ dataDir: dir, force: true, print: () => {} })).rejects.toThrow(
                'that --force cannot identify'
            )
            expect(other.exitCode).toBeNull()
            expect(other.signalCode).toBeNull()
            expect(JSON.parse(await readFile(path.join(dir, 'holder.json'), 'utf8'))).toMatchObject({ pid: other.pid })
        }
    )
})
