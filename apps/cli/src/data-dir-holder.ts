import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { HopwireError, storeError } from './errors.js'
import { ExchangeLog } from './log.js'
import { printable } from './output.js'

/**
 * Which process holds a data directory. Only one tunnel can use a data directory at a time (the traffic log is
 * locked), and the lock alone does not say who holds it. So the tunnel that holds it writes holder.json next to
 * the store: its process id and when it took the directory. The next start names that process when it finds the
 * directory taken, and with --force asks it to stop the way Ctrl+C does.
 *
 * A process id can be reused after its process ended, so the record is never trusted on its own: before anything
 * is said about the process or sent to it, `ps` has to show a process with that id whose command line ends with the
 * arguments the record holds and which was already running when the record was written. Windows has no such check
 * here, and --force says so instead of stopping anything.
 */

const FILE = 'holder.json'

/** How long --force waits for the other tunnel to stop after asking it. */
export const STOP_TIMEOUT_MS = 15_000

export interface HolderRecord {
    pid: number
    /** When the process took the data directory, ISO 8601 */
    since: string
    /** Its arguments after the script (process.argv from the third on), how `ps` shows the end of its command line */
    args: string[]
}

/** A process that holds the data directory, as `ps` shows it now. */
export interface Holder {
    pid: number
    since: Date
    /** Its command line, one line of printable text */
    command: string
}

/** Writes this process into the data directory as its holder; the function it returns removes the record again. */
export async function recordHolder(
    dataDir: string,
    args: readonly string[] = process.argv.slice(2),
    now: () => Date = () => new Date()
): Promise<() => Promise<void>> {
    const file = path.join(dataDir, FILE)
    const record: HolderRecord = { pid: process.pid, since: now().toISOString(), args: [...args] }
    const draft = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(draft, `${JSON.stringify(record)}\n`, { mode: 0o600 })
    await rename(draft, file)
    return async () => {
        // Only its own record: a later tunnel that took over the directory keeps its own
        if ((await readRecord(dataDir))?.pid === process.pid) {
            await rm(file, { force: true })
        }
    }
}

export async function readRecord(dataDir: string): Promise<HolderRecord | null> {
    try {
        const parsed: unknown = JSON.parse(await readFile(path.join(dataDir, FILE), 'utf8'))
        if (
            typeof parsed === 'object' &&
            parsed !== null &&
            'pid' in parsed &&
            'since' in parsed &&
            'args' in parsed &&
            Number.isSafeInteger(parsed.pid) &&
            (parsed.pid as number) > 0 &&
            typeof parsed.since === 'string' &&
            !Number.isNaN(Date.parse(parsed.since)) &&
            Array.isArray(parsed.args) &&
            parsed.args.every((arg) => typeof arg === 'string')
        ) {
            return { pid: parsed.pid as number, since: parsed.since, args: parsed.args as string[] }
        }
        return null
    } catch {
        return null
    }
}

/**
 * Elapsed time as `ps -o etime` prints it, [[dd-]hh:]mm:ss, in seconds; null for anything else.
 */
export function parseElapsed(text: string): number | null {
    const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(text.trim())
    if (match === null) {
        return null
    }
    const [, days, hours, minutes, seconds] = match
    return Number(days ?? 0) * 86_400 + Number(hours ?? 0) * 3_600 + Number(minutes) * 60 + Number(seconds)
}

/** What `ps` says about a process now: when it started and its command line; null when there is no such process. */
export type ProcessInfo = (pid: number) => Promise<{ startedAt: Date; command: string } | null>

const psInfo: ProcessInfo = (pid) =>
    new Promise((resolve) => {
        if (process.platform === 'win32') {
            resolve(null)
            return
        }
        execFile('ps', ['-o', 'etime=', '-o', 'command=', '-p', String(pid)], { timeout: 5_000 }, (error, stdout) => {
            const line = error === null ? stdout.trim() : ''
            const space = line.indexOf(' ')
            const elapsed = space === -1 ? null : parseElapsed(line.slice(0, space))
            if (elapsed === null) {
                resolve(null)
                return
            }
            resolve({ startedAt: new Date(Date.now() - elapsed * 1000), command: line.slice(space + 1).trim() })
        })
    })

/**
 * The process the record names, if it is still the process that wrote it: it exists, its command line ends with the
 * arguments it recorded, and it was running when the record was written (with a few seconds of slack for the
 * rounding of `ps`). Anything else is null: an old record, or a process id that now belongs to something else.
 */
export async function currentHolder(dataDir: string, info: ProcessInfo = psInfo): Promise<Holder | null> {
    const record = await readRecord(dataDir)
    if (record === null || record.pid === process.pid) {
        return null
    }
    const found = await info(record.pid)
    const since = new Date(record.since)
    const tail = record.args.join(' ')
    if (
        found === null ||
        // Without arguments there is nothing to tell the process from another one
        tail === '' ||
        !(found.command === tail || found.command.endsWith(` ${tail}`)) ||
        found.startedAt.getTime() > since.getTime() + 5_000
    ) {
        return null
    }
    return { pid: record.pid, since, command: printable(found.command).slice(0, 200) }
}

function describe(holder: Holder): string {
    return `${holder.command} (process ${holder.pid}, since ${holder.since.toLocaleString('en-GB')})`
}

function running(pid: number): boolean {
    try {
        process.kill(pid, 0)
        return true
    } catch (error) {
        // EPERM: it exists, but belongs to someone else
        return typeof error === 'object' && error !== null && 'code' in error && error.code === 'EPERM'
    }
}

export interface OpenOwnLogOptions {
    dataDir: string
    /** --force: ask the tunnel that holds the directory to stop, then take it */
    force: boolean
    /** One line about the tunnel that --force stopped */
    print: (line: string) => void
    signal?: AbortSignal
    /** For tests: what `ps` says, and how long to wait */
    processInfo?: ProcessInfo
    stopTimeoutMs?: number
}

/**
 * Opens this machine's traffic log in the data directory and records this process as its holder. When another
 * tunnel holds the directory, the error names it; with --force that tunnel is asked to stop (SIGINT, the same as
 * Ctrl+C, so it closes its log and leaves nothing half written) and the directory is taken once it has.
 * Resolves with the log and the function that removes the record again on close.
 */
export async function openOwnLog(
    options: OpenOwnLogOptions
): Promise<{ log: ExchangeLog; release: () => Promise<void> }> {
    const store = path.join(options.dataDir, 'store')
    let log: ExchangeLog
    try {
        log = await ExchangeLog.open(store)
    } catch (error) {
        const taken = storeError(error, options.dataDir)
        if (!(taken instanceof HopwireError)) {
            throw taken
        }
        const holder = await currentHolder(options.dataDir, options.processInfo)
        if (!options.force) {
            throw new HopwireError(
                holder === null
                    ? `${taken.message.replace(/\.$/, '')}, or start with --force to stop it.`
                    : `The data directory ${options.dataDir} is in use by ${describe(holder)}; stop that one, start with --force to stop it, or choose another directory with --data-dir <path>.`
            )
        }
        if (holder === null) {
            throw new HopwireError(
                process.platform === 'win32'
                    ? `The data directory ${options.dataDir} is in use by another tunnel, and --force cannot stop it on Windows; stop that one yourself or choose another directory with --data-dir <path>.`
                    : `The data directory ${options.dataDir} is in use by another tunnel that --force cannot identify (an older version of Hopwire, or a program that is not Hopwire); stop that one yourself or choose another directory with --data-dir <path>.`
            )
        }
        log = await stopAndTake(holder, store, options)
        options.print(`Stopped      ${describe(holder)}, which held ${options.dataDir}`)
    }
    try {
        return { log, release: await recordHolder(options.dataDir) }
    } catch (error) {
        await log.close().catch(() => {})
        throw error
    }
}

async function stopAndTake(holder: Holder, store: string, options: OpenOwnLogOptions): Promise<ExchangeLog> {
    process.kill(holder.pid, 'SIGINT')
    const deadline = Date.now() + (options.stopTimeoutMs ?? STOP_TIMEOUT_MS)
    for (;;) {
        options.signal?.throwIfAborted()
        if (!running(holder.pid)) {
            try {
                return await ExchangeLog.open(store)
            } catch {
                // The lock goes with the process; a moment later at most
            }
        }
        if (Date.now() > deadline) {
            throw new HopwireError(
                `${describe(holder)} did not stop within ${Math.round((options.stopTimeoutMs ?? STOP_TIMEOUT_MS) / 1000)} s of being asked; stop it yourself, then start again.`
            )
        }
        await sleep(200)
    }
}
