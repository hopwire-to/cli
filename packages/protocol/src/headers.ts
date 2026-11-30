/**
 * HTTP headers as an ordered list of pairs. A record cannot carry repeated
 * headers (several Set-Cookie in one response), so the wire format and the
 * traffic log both use this list.
 */
export type HeaderList = Array<[name: string, value: string]>

/** Headers that describe one connection and must not travel through a proxy. */
const HOP_BY_HOP = new Set([
    'connection',
    'keep-alive',
    'proxy-authenticate',
    'proxy-authorization',
    'proxy-connection',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
])

/** Turns Node's flat `rawHeaders` array (`[name, value, name, value, ...]`) into a header list. */
export function headerListFromRaw(raw: readonly string[]): HeaderList {
    const headers: HeaderList = []
    for (let i = 0; i + 1 < raw.length; i += 2) {
        headers.push([raw[i] as string, raw[i + 1] as string])
    }
    return headers
}

/** The inverse of `headerListFromRaw`. */
export function headerListToRaw(headers: HeaderList): string[] {
    return headers.flat()
}

/** First value of a header, compared case-insensitively. */
export function getHeader(headers: HeaderList, name: string): string | undefined {
    const wanted = name.toLowerCase()
    return headers.find(([key]) => key.toLowerCase() === wanted)?.[1]
}

/** All values of a header, compared case-insensitively. */
export function getHeaderValues(headers: HeaderList, name: string): string[] {
    const wanted = name.toLowerCase()
    return headers.filter(([key]) => key.toLowerCase() === wanted).map(([, value]) => value)
}

/**
 * Removes hop-by-hop headers, including the ones named in `Connection`, plus any in `extra`. With `keepUpgrade` the
 * headers `Connection` and `Upgrade` stay, so that the request for a WebSocket is still one on the other side.
 */
export function withoutHopByHopHeaders(
    headers: HeaderList,
    extra: readonly string[] = [],
    keepUpgrade = false
): HeaderList {
    const dropped = new Set(HOP_BY_HOP)
    for (const name of extra) {
        dropped.add(name.toLowerCase())
    }
    for (const value of getHeaderValues(headers, 'connection')) {
        for (const token of value.split(',')) {
            dropped.add(token.trim().toLowerCase())
        }
    }
    if (keepUpgrade) {
        dropped.delete('connection')
        dropped.delete('upgrade')
    }
    return headers.filter(([key]) => !dropped.has(key.toLowerCase()))
}

export function isHeaderList(value: unknown): value is HeaderList {
    return (
        Array.isArray(value) &&
        value.every(
            (pair) =>
                Array.isArray(pair) && pair.length === 2 && typeof pair[0] === 'string' && typeof pair[1] === 'string'
        )
    )
}
