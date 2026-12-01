/**
 * The exchange a link names after its #: `hopwire` opens the inspector at `#exchange=<id>` when its i key is pressed
 * on a row. The fragment stays in the browser; it is never sent to the inspector's server. Null for any other hash.
 */
export function exchangeFromHash(hash: string): string | null {
    const match = /^#exchange=([^&]+)$/.exec(hash)
    if (match?.[1] === undefined) {
        return null
    }
    try {
        return decodeURIComponent(match[1])
    } catch {
        return null
    }
}
