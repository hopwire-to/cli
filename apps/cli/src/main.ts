import type { CliIo, Running } from './cli.js'
import { ChecksFailed, HopwireError, UsageError, unexpectedFailure } from './errors.js'
import { DOCS_URL } from './output.js'
import { superviseProcess, type ShutdownSignal } from './supervisor.js'

/** The line after a wrong command line. */
const USAGE_HINT = 'Run "hopwire --help" for usage.'

/** The line a terminal shows under a failed start; plain output keeps the one sentence. */
export const TROUBLESHOOTING_HINT = `Troubleshooting: ${DOCS_URL}/troubleshooting`

/** The part of the Node process the command line uses; a test passes its own. */
export interface MainProcess {
    /** The arguments after the name of the binary */
    argv: string[]
    env: NodeJS.ProcessEnv
    /** Writes one line to stdout */
    print(line: string): void
    /** Writes one line to stderr */
    error(line: string): void
    on(signal: ShutdownSignal, listener: () => void): unknown
    exit(code: number): void
    /** Standard input; hopwire mcp reads its JSON-RPC messages from it */
    input?: () => NodeJS.ReadableStream
    /** Asks on the terminal without showing the answer; undefined when there is no terminal to ask on */
    promptSecret?: CliIo['promptSecret']
    /** Asks on the terminal and shows the answer (hopwire init); undefined when there is no terminal to ask on */
    promptLine?: CliIo['promptLine']
    /** Opens a page in the user's browser (hopwire login); undefined opens nothing */
    openBrowser?: CliIo['openBrowser']
    /** Shows an exchange of a running tunnel as a row of the terminal; undefined prints the plain line */
    exchange?: CliIo['exchange']
    /** Told what the command left running, once it started; the terminal takes its keys from then on */
    started?: (running: Running) => void
    /** Reports a start that failed: the sentence and what to do about it; undefined writes both to stderr as lines */
    failure?: (message: string, hint: string | null) => void
    /** Loads the commands; the real ones by default */
    load?: () => Promise<{ run(argv: string[], io: CliIo): Promise<Running | null> }>
}

/**
 * The whole run of the binary: the command under the signals of the process, and the exit code of a start that
 * failed. A wrong command line exits with 2 and points to the help, every other failure with 1; each is one
 * sentence on stderr. A command that is done, or that keeps running, leaves the exit to the process.
 */
export async function main(proc: MainProcess): Promise<void> {
    try {
        // SIGINT and SIGTERM close everything in order and exit 0, also while the command is still starting; a
        // second signal exits at once
        await superviseProcess(
            async (signal) => {
                // Loaded under the signal handlers: the commands and what they need take longer to load than all
                // the rest
                const { run } = await (proc.load ?? (() => import('./cli.js')))()
                signal.throwIfAborted()
                const running = await run(proc.argv, {
                    print: proc.print,
                    notice: proc.error,
                    env: proc.env,
                    signal,
                    promptSecret: proc.promptSecret,
                    promptLine: proc.promptLine,
                    openBrowser: proc.openBrowser,
                    input: proc.input,
                    exchange: proc.exchange,
                })
                if (running !== null && !signal.aborted) {
                    proc.started?.(running)
                }
                return running
            },
            { on: proc.on, exit: proc.exit, error: proc.error }
        )
    } catch (error) {
        // UsageError is a HopwireError: it is asked for first
        const fail = proc.failure ?? ((message, hint) => proc.error(hint === null ? message : `${message}\n${hint}`))
        if (error instanceof UsageError) {
            fail(error.message, USAGE_HINT)
            proc.exit(2)
            return
        }
        fail(
            error instanceof HopwireError ? error.message : unexpectedFailure(error),
            proc.failure !== undefined && error instanceof HopwireError && !(error instanceof ChecksFailed)
                ? TROUBLESHOOTING_HINT
                : null
        )
        proc.exit(1)
    }
}
