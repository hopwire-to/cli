import type { ConnectToken } from './control-plane-client.js'
import { printable } from './output.js'

/**
 * The notice of a newer release, in public mode only. The CLI never asks anyone whether there is a newer version
 * and sends its own version nowhere. A public tunnel of a logged-in user asks the control plane for a connect
 * token anyway, and the answer to that request names the newest release; the comparison happens here, on this
 * machine. Private mode, and a public tunnel with a dev token, make no such request, so they never say anything.
 */

/** A release as the control plane names it: MAJOR.MINOR.PATCH and nothing else. */
const RELEASE = /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})$/
/** The version of this package: a release, or one with a pre-release or build suffix. */
const OWN_VERSION = /^(\d{1,5})\.(\d{1,5})\.(\d{1,5})(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/

/**
 * Whether `latest` is a release newer than `current`. False for anything that is not a version: what a control
 * plane says is never trusted to be one. A pre-release of a version is older than that version.
 */
export function isNewerRelease(latest: string, current: string): boolean {
    const theirs = RELEASE.exec(latest)
    const ours = OWN_VERSION.exec(current)
    if (theirs === null || ours === null) {
        return false
    }
    for (const part of [1, 2, 3]) {
        const difference = Number(theirs[part]) - Number(ours[part])
        if (difference !== 0) {
            return difference > 0
        }
    }
    return ours[4] !== undefined
}

/** The one line a tunnel prints after its start when a newer release exists. */
export function updateLine(latest: string, current: string): string {
    return printable(
        `Update       hopwire ${latest} is out (this is ${current}); install it with: npm install -g hopwire`
    )
}

/** Something that hands out connect tokens, as a public tunnel uses it. */
interface TokenSource {
    connectToken(subdomain: string | null, signal?: AbortSignal): Promise<ConnectToken>
}

export interface UpdateNotice {
    /** The same options, with a token source that remembers the release the first answer names. */
    watch<T extends object>(options: T): T
    /** Prints the line once, when the first connect token named a newer release; otherwise nothing. */
    print(print: (line: string) => void): void
}

/** `current` is the version of this CLI. */
export function createUpdateNotice(current: string): UpdateNotice {
    let asked = false
    let latest: string | null = null
    let printed = false

    return {
        watch(options) {
            // A tunnel with a dev token has no token source, and nothing to learn a release from
            const source: TokenSource | undefined =
                'connectTokens' in options ? (options.connectTokens as TokenSource | undefined) : undefined
            if (source === undefined) {
                return options
            }
            const watched: TokenSource = {
                async connectToken(subdomain, signal) {
                    const issued = await source.connectToken(subdomain, signal)
                    // Only the first answer counts: a tunnel that runs for days says it once, at its start
                    if (!asked) {
                        asked = true
                        latest = issued.latestVersion
                    }
                    return issued
                },
            }
            return { ...options, connectTokens: watched }
        },
        print(print) {
            if (printed || latest === null || !isNewerRelease(latest, current)) {
                return
            }
            printed = true
            print(updateLine(latest, current))
        },
    }
}
