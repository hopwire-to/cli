/** A failure the user can act on. The message is one sentence: what happened and what to do. */
export class HopwireError extends Error {}

/** A wrong command line; the CLI exits with code 2. */
export class UsageError extends HopwireError {}

/** Checks that ran and found what they look for (hopwire verify, chaos): exit code 1, no troubleshooting hint. */
export class ChecksFailed extends HopwireError {}

/**
 * A failure that may pass by itself: a server that cannot be reached, answers with a server error or limits the
 * rate. Whoever can wait tries again later; whoever cannot reports the sentence like any other HopwireError.
 */
export class TemporaryError extends HopwireError {}

/** Turns a failed `listen` into a sentence that names the port and the option that changes it. */
export function listenError(error: unknown, port: number, what: string, option: string): unknown {
    const code = errorCode(error)
    if (code === 'EADDRINUSE') {
        return new HopwireError(`Port ${port} for the ${what} is already in use; choose another one with ${option}.`)
    }
    if (code === 'EACCES') {
        return new HopwireError(
            `Port ${port} for the ${what} needs privileges this user does not have; choose a port above 1023 with ${option}.`
        )
    }
    return error
}

/** Turns a store that another process holds into a sentence that names the directory and the option that changes it. */
export function storeError(error: unknown, dataDir: string): unknown {
    // fd-lock, which Corestore locks its directory with, reports this without an error code
    if (error instanceof Error && error.message === 'File descriptor could not be locked') {
        return new HopwireError(
            `The data directory ${dataDir} is in use by another tunnel; stop that one or choose another directory with --data-dir <path>.`
        )
    }
    return error
}

/** Codes of a file or directory that cannot be read, written or created. */
const FILE_SYSTEM_CODES = new Set(['EACCES', 'EPERM', 'ENOTDIR', 'EISDIR', 'EROFS', 'ENOSPC', 'ENOENT', 'EEXIST'])

/**
 * The sentence for a failure no command has its own sentence for. A file or directory that cannot be used is
 * named; everything else is reported with its error code.
 */
export function unexpectedFailure(error: unknown): string {
    const code = errorCode(error)
    const file =
        typeof error === 'object' && error !== null && 'path' in error && typeof error.path === 'string'
            ? error.path
            : null
    if (file !== null && FILE_SYSTEM_CODES.has(code)) {
        return `Hopwire cannot use ${file} (${code}); check that it exists and that this user may write to it, or choose another data directory with --data-dir <path>.`
    }
    return `Hopwire stopped on an unexpected error (${code}); run the command again and report the problem if it happens again.`
}

/** The `code` of a Node error, UNKNOWN for anything without one. */
export function errorCode(error: unknown): string {
    return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
        ? error.code
        : 'UNKNOWN'
}
