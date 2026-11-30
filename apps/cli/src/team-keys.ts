import type { ControlPlaneClient } from './control-plane-client.js'
import { HopwireError, TemporaryError } from './errors.js'
import type { Admission } from './p2p.js'

/**
 * --team: the list of who is let in is the machines of the members of the user's organisation, as its control plane
 * names them. This is the one thing private mode asks a server of ours, and only with that option: the request
 * carries the API token and the public key of this machine, and the answer is public keys. The connections stay
 * direct between the machines, and nothing of the traffic goes anywhere else.
 *
 * The list is fetched before the tunnel shares, again every minute, and when a key knocks that is not on it (a
 * teammate who registered a moment ago). A member who left the organisation, or whose API token was revoked, is off
 * the list with the next fetch, and the connections of that key are closed then.
 */

/** How often the list is fetched while the tunnel runs. */
const REFRESH_MS = 60_000
/** Fetches a minute that keys which are not on the list may cause, whoever knocks how often. */
const KNOCK_FETCHES_PER_MINUTE = 6

/** Where the keys come from: the control plane, asked with the stored API token. */
export type TeamKeySource = Pick<ControlPlaneClient, 'teamKeys'>

export type TeamEvent =
    /** The list has another number of keys, or other ones */
    | { type: 'changed'; keys: number }
    /** The control plane could not be asked; the last list stays in force */
    | { type: 'stale'; error: HopwireError }
    /** It answers again */
    | { type: 'fresh' }

export interface TeamKeysOptions {
    source: TeamKeySource
    /** Public key of this machine as hex; registered with every fetch */
    peerKey: string
    onEvent?: (event: TeamEvent) => void
    /** Stops the first fetch (the process was told to stop) */
    signal?: AbortSignal
    /** The defaults unless a test shortens them */
    refreshMs?: number
    knockFetchesPerMinute?: number
}

export interface TeamKeys extends Admission {
    /** Name of the organisation; text of the control plane */
    organisation: string
    /** Keys on the list now */
    readonly size: number
    /**
     * Settles when the control plane refuses the list for good (the organisation left the Team plan, the API token
     * was revoked): from then on nobody is let in. Never rejects.
     */
    ended: Promise<HopwireError>
    close(): void
}

/** Fetches the list once, which registers this machine, and keeps it current until closed. */
export async function startTeamKeys(options: TeamKeysOptions): Promise<TeamKeys> {
    const { source, peerKey } = options
    const first = await source.teamKeys(peerKey, options.signal)
    let allowed: ReadonlySet<string> = new Set(first.keys)
    const listeners: Array<() => void> = []
    let closed = false
    let stale = false
    let end: (error: HopwireError) => void = () => {}
    const ended = new Promise<HopwireError>((resolve) => {
        end = resolve
    })

    const replace = (keys: readonly string[]): void => {
        const next = new Set(keys)
        const same = next.size === allowed.size && [...next].every((key) => allowed.has(key))
        allowed = next
        if (!same) {
            options.onEvent?.({ type: 'changed', keys: next.size })
            for (const listener of listeners) {
                listener()
            }
        }
    }

    let fetching: Promise<void> | null = null
    /** One fetch at a time; never rejects. */
    const fetch = (): Promise<void> => {
        fetching ??= (async () => {
            try {
                const list = await source.teamKeys(peerKey)
                if (closed) {
                    return
                }
                if (stale) {
                    stale = false
                    options.onEvent?.({ type: 'fresh' })
                }
                replace(list.keys)
            } catch (error) {
                if (closed) {
                    return
                }
                if (error instanceof HopwireError && !(error instanceof TemporaryError)) {
                    // Refused: the list is no longer this machine's to use. Nobody is let in from here on
                    closed = true
                    clearInterval(timer)
                    allowed = new Set()
                    for (const listener of listeners) {
                        listener()
                    }
                    end(error)
                    return
                }
                if (!stale) {
                    stale = true
                    options.onEvent?.({
                        type: 'stale',
                        error:
                            error instanceof HopwireError
                                ? error
                                : new TemporaryError('The keys of your team could not be fetched.'),
                    })
                }
            } finally {
                fetching = null
            }
        })()
        return fetching
    }

    const timer = setInterval(() => void fetch(), options.refreshMs ?? REFRESH_MS)
    // The tunnel keeps the process alive, not this timer
    timer.unref()

    /** When keys that were not on the list caused a fetch, within the last minute */
    let knocks: number[] = []
    const perMinute = options.knockFetchesPerMinute ?? KNOCK_FETCHES_PER_MINUTE

    return {
        organisation: first.organisation.name,
        get size() {
            return allowed.size
        },
        ended,
        has: (key) => allowed.has(key),
        async admits(key) {
            if (allowed.has(key) || closed) {
                return allowed.has(key)
            }
            // A fetch under way may have been answered before this key was registered: it is waited for, and
            // when the key is still missing the list is fetched once more
            if (fetching !== null) {
                await fetching
                if (allowed.has(key) || closed) {
                    return allowed.has(key)
                }
            }
            const now = Date.now()
            knocks = knocks.filter((at) => now - at < 60_000)
            if (fetching === null) {
                if (knocks.length >= perMinute) {
                    return false
                }
                knocks.push(now)
            }
            await fetch()
            return allowed.has(key)
        },
        onChange(listener) {
            listeners.push(listener)
        },
        close() {
            closed = true
            clearInterval(timer)
        },
    }
}
