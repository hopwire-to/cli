import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { HopwireError, errorCode } from './errors.js'
import { parseControlPlaneUrl, parseEdgeUrl } from './urls.js'

/**
 * What `hopwire login` leaves on this machine: `config.json` in the data directory with the API token and the URL of
 * the control plane it was verified against, readable for its owner only. Only public mode reads it; reading or
 * writing it opens no network connection.
 *
 * `hopwire logout` takes the token out of the file and leaves the URL, so the next `hopwire login` needs no --api.
 *
 * The file also names the edge the account's connect tokens go to (`edgeUrl`, see `bindEdge`): the one the control
 * plane named at login, or the one of the first public start. A new login replaces it.
 */
export interface Account {
    /** Sent to the control plane as `Authorization: Bearer <token>`; never printed */
    apiToken: string
    /** Origin of the control plane the token belongs to */
    controlPlaneUrl: URL
}

const ACCOUNT_FILE = 'config.json'

/**
 * The hosted control plane (website and account pages on one host, decision 70 of the spec): what `hopwire login`
 * uses when neither --api nor an earlier login names one. Only `hopwire login` reads it; nothing else contacts it.
 */
export const DEFAULT_CONTROL_PLANE_URL = 'https://hopwire.to'

/** An API token of the control plane: hw_ followed by 40 base62 characters. */
const API_TOKEN_PATTERN = /^hw_[0-9A-Za-z]{40}$/

export function isApiToken(value: string): boolean {
    return API_TOKEN_PATTERN.test(value)
}

export function accountFile(dataDir: string): string {
    return path.join(dataDir, ACCOUNT_FILE)
}

/** The stored account, null when nobody is logged in. A file that is not what `hopwire login` wrote is refused. */
export async function readAccount(dataDir: string): Promise<Account | null> {
    const stored = await readStored(dataDir)
    return stored === null || stored.apiToken === null
        ? null
        : { apiToken: stored.apiToken, controlPlaneUrl: stored.controlPlaneUrl }
}

/**
 * The control plane of the last login, also after a logout; null when this machine was never logged in. A file that
 * is not what `hopwire login` wrote is refused.
 */
export async function readControlPlaneUrl(dataDir: string): Promise<URL | null> {
    return (await readStored(dataDir))?.controlPlaneUrl ?? null
}

/** What config.json holds: the control plane, the API token while someone is logged in, and the bound edge. */
interface Stored {
    apiToken: string | null
    controlPlaneUrl: URL
    /** Origin of the edge the connect tokens of this account go to; null until the first public start */
    edgeUrl: URL | null
}

async function readStored(dataDir: string): Promise<Stored | null> {
    const file = accountFile(dataDir)
    let text: string
    try {
        text = await readFile(file, 'utf8')
    } catch (error) {
        if (errorCode(error) === 'ENOENT') {
            return null
        }
        throw error
    }

    const stored = parse(text)
    if (stored === null) {
        throw new HopwireError(
            `The file ${file} is damaged; run hopwire login again to replace it, or hopwire logout to remove it.`
        )
    }
    // Repairs a file that was copied or restored with wider permissions
    await chmod(file, 0o600)
    return stored
}

/**
 * Stores the account, replacing an earlier one. The file is complete and owner-only from the moment it exists. A new
 * login binds the account to the edge its control plane names; without one, the next public start binds it.
 */
export async function writeAccount(dataDir: string, account: Account, edgeUrl: URL | null = null): Promise<void> {
    await writeStored(dataDir, { ...account, edgeUrl: edgeUrl === null ? null : new URL(edgeUrl.origin) })
}

/** The edge the logged-in account is bound to; null when nobody is logged in or no edge is bound yet. */
export async function boundEdge(dataDir: string): Promise<URL | null> {
    const stored = await readStored(dataDir)
    return stored === null || stored.apiToken === null ? null : stored.edgeUrl
}

/**
 * Binds the connect tokens of the logged-in account to one edge. The first public start that uses the account
 * stores the origin of its edge; every later one gets that origin back and has to use the same edge, so a project
 * file or an environment cannot send the account's tokens (and a channel into this machine's services) to an edge
 * of its choosing. The caller of a first start passes the edge the control plane of the account names when it names
 * one (cli.ts, accountEdge). Resolves with the bound edge. A new `hopwire login` clears the binding.
 */
export async function bindEdge(dataDir: string, edgeUrl: URL): Promise<URL> {
    const stored = await readStored(dataDir)
    if (stored === null || stored.apiToken === null) {
        throw new HopwireError('This machine is not logged in; run hopwire login first.')
    }
    if (stored.edgeUrl !== null) {
        return stored.edgeUrl
    }
    await writeStored(dataDir, { ...stored, edgeUrl: new URL(edgeUrl.origin) })
    return edgeUrl
}

async function writeStored(dataDir: string, stored: Stored): Promise<void> {
    // A data directory that has to be created holds key material and traffic: owner only
    await mkdir(dataDir, { recursive: true, mode: 0o700 })
    const file = accountFile(dataDir)
    const content = JSON.stringify(
        {
            ...(stored.apiToken === null ? {} : { apiToken: stored.apiToken }),
            controlPlaneUrl: stored.controlPlaneUrl.origin,
            ...(stored.edgeUrl === null ? {} : { edgeUrl: stored.edgeUrl.origin }),
        },
        null,
        4
    )
    const draft = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    await writeFile(draft, `${content}\n`, { mode: 0o600, flag: 'wx' })
    try {
        await rename(draft, file)
    } catch (error) {
        await unlink(draft).catch(() => {})
        throw error
    }
}

/**
 * Removes the stored API token and keeps the URL of the control plane it belonged to. A damaged file is removed as
 * a whole. Resolves with false when no token was stored.
 */
export async function removeAccount(dataDir: string): Promise<boolean> {
    let stored: Stored | null
    try {
        stored = await readStored(dataDir)
    } catch (error) {
        if (!(error instanceof HopwireError)) {
            throw error
        }
        // Damaged: whatever it holds, a token included, goes
        await unlink(accountFile(dataDir)).catch((failure: unknown) => {
            if (errorCode(failure) !== 'ENOENT') {
                throw failure
            }
        })
        return true
    }
    if (stored === null || stored.apiToken === null) {
        return false
    }
    // Written anew and renamed into place: the token is in no file any more once this resolves
    await writeStored(dataDir, { ...stored, apiToken: null })
    return true
}

function parse(text: string): Stored | null {
    let value: unknown
    try {
        value = JSON.parse(text)
    } catch {
        return null
    }
    if (
        typeof value !== 'object' ||
        value === null ||
        Array.isArray(value) ||
        !('controlPlaneUrl' in value) ||
        typeof value.controlPlaneUrl !== 'string'
    ) {
        return null
    }
    // Without a token: logged out. With one, it has to be a token
    let apiToken: string | null = null
    if ('apiToken' in value) {
        if (typeof value.apiToken !== 'string' || !isApiToken(value.apiToken)) {
            return null
        }
        apiToken = value.apiToken
    }
    // The same rule as at login: the token only ever travels over https, or to this machine
    const controlPlaneUrl = parseControlPlaneUrl(value.controlPlaneUrl)
    if (typeof controlPlaneUrl === 'string') {
        return null
    }
    let edgeUrl: URL | null = null
    if ('edgeUrl' in value) {
        const parsed = typeof value.edgeUrl === 'string' ? parseEdgeUrl(value.edgeUrl) : 'malformed'
        if (typeof parsed === 'string') {
            return null
        }
        edgeUrl = parsed
    }
    return { apiToken, controlPlaneUrl, edgeUrl }
}
