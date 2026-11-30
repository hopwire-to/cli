import type { HopwireError } from './errors.js'

/**
 * The supervisor: it keeps track of everything a command started and stops it again, and it turns the signals of
 * the process into a shutdown.
 *
 * Shutdown order, whatever the order things were started in: servers (entry points, inspector), sockets (the
 * connections to the edge), swarm and DHT, and last the Corestore that holds the traffic log.
 */

const STAGES = ['servers', 'sockets', 'p2p', 'store'] as const

/** What kind of thing a closer stops; it decides when the closer runs during shutdown. */
export type Stage = (typeof STAGES)[number]

export class Supervisor {
    private readonly closers: Array<{ stage: Stage; close: () => Promise<void> }> = []
    private closing: Promise<void> | null = null

    /** Registers what stops something that was just started. */
    add(stage: Stage, close: () => Promise<void>): void {
        this.closers.push({ stage, close })
    }

    /**
     * Stops everything: stage by stage, and within a stage what was started last goes first. A closer that fails
     * does not keep the others from running; the first failure is what the returned promise rejects with. A second
     * call returns the shutdown that is already under way.
     */
    close = (): Promise<void> => {
        this.closing ??= this.closeAll()
        return this.closing
    }

    private async closeAll(): Promise<void> {
        const failures: unknown[] = []
        for (const stage of STAGES) {
            const closers = this.closers.filter((closer) => closer.stage === stage).reverse()
            for (const { close } of closers) {
                try {
                    await close()
                } catch (error) {
                    failures.push(error)
                }
            }
        }
        this.closers.length = 0
        if (failures.length > 0) {
            throw failures[0]
        }
    }
}

/** What a command leaves running, as far as the process is concerned. */
export interface Supervised {
    close(): Promise<void>
    /** Settles when the command can no longer do what it was started for; the process then stops with exit code 1 */
    ended?: Promise<HopwireError>
    /** Settles when the command is done by itself (hopwire mcp at the end of its input); the process then stops with exit code 0 */
    finished?: Promise<void>
}

export type ShutdownSignal = 'SIGINT' | 'SIGTERM'

/** The part of `process` the supervisor uses; a test passes its own. */
export interface ProcessHooks {
    on(signal: ShutdownSignal, listener: () => void): unknown
    exit(code: number): void
    /** Writes one line to stderr */
    error(line: string): void
    /** How long a shutdown may take before the process exits without waiting for the rest */
    graceMs?: number
}

/** A shutdown that is not through after this time is cut short, so Ctrl-C always ends the process within 5 s. */
export const SHUTDOWN_GRACE_MS = 4_000

/** Exit code of a process that was told twice to stop: 128 plus the number of the signal, as shells report it. */
const FORCED_EXIT_CODE: Record<ShutdownSignal, number> = { SIGINT: 130, SIGTERM: 143 }

/**
 * Settles as `work` does, unless the signal fires first: then it rejects at once with the reason of the signal.
 * `work` itself goes on; whoever started it stops it when this rejects.
 */
export function unlessAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    if (signal === undefined) {
        return work
    }
    return new Promise<T>((resolve, reject) => {
        const abort = (): void => reject(abortReason(signal))
        if (signal.aborted) {
            abort()
        } else {
            signal.addEventListener('abort', abort, { once: true })
        }
        void work.then(resolve, reject).then(() => signal.removeEventListener('abort', abort))
    })
}

/** What a start rejects with when its signal fired. */
function abortReason(signal: AbortSignal): Error {
    const reason: unknown = signal.reason
    return reason instanceof Error ? reason : new Error('The start was stopped')
}

/**
 * Runs a command under the signals of the process, from its first step on: SIGINT or SIGTERM closes everything in
 * order and exits 0; a second signal exits at once, whatever the shutdown is still waiting for. A command that ended
 * by itself (a public tunnel that lost its subdomain or its token for good) says why on stderr and exits 1.
 *
 * `start` gets a signal that fires when the process is told to stop while the command is still starting. It then
 * has to stop what it waits for, close what it had started and reject; the exit follows once it has. Without a signal
 * a start that fails rejects the returned promise with its error.
 */
export async function superviseProcess(
    start: (signal: AbortSignal) => Promise<Supervised | null>,
    hooks: ProcessHooks
): Promise<void> {
    const starting = new AbortController()
    let running: Supervised | null = null
    let stopping = false

    const started = start(starting.signal)

    const stop = (code: number): void => {
        stopping = true
        const grace = setTimeout(() => {
            hooks.error('Shutdown took too long; exiting without waiting for the rest.')
            hooks.exit(code)
        }, hooks.graceMs ?? SHUTDOWN_GRACE_MS)

        let closing: Promise<void>
        if (running !== null) {
            closing = running.close()
        } else {
            // Still starting: the start is told to stop. One that fails has closed what it had begun, whatever it
            // failed with; one that was just through is closed like a running command
            starting.abort()
            closing = started.then(
                (command) => command?.close(),
                () => {}
            )
        }
        closing.then(
            () => {
                clearTimeout(grace)
                hooks.exit(code)
            },
            () => {
                clearTimeout(grace)
                hooks.exit(1)
            }
        )
    }

    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
        hooks.on(signal, () => {
            if (stopping) {
                hooks.exit(FORCED_EXIT_CODE[signal])
                return
            }
            stop(0)
        })
    }

    let command: Supervised | null
    try {
        command = await started
    } catch (error) {
        if (stopping) {
            // The user stopped the start; what it failed with is no longer of interest
            return
        }
        throw error
    }
    if (command === null || stopping) {
        return
    }
    running = command

    void command.ended?.then((error) => {
        if (stopping) {
            return
        }
        hooks.error(error.message)
        stop(1)
    })
    void command.finished?.then(() => {
        if (!stopping) {
            stop(0)
        }
    })
}
