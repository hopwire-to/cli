/** The URL rules the command line and hopwire.yaml share. */

export function isLoopbackHost(hostname: string): boolean {
    return /^127(\.\d{1,3}){3}$/.test(hostname) || hostname === 'localhost' || hostname === '[::1]'
}

function parseUrl(value: string): URL | null {
    try {
        return new URL(value)
    } catch {
        return null
    }
}

/** Nothing but scheme, host and port: no path, query, fragment or credentials. */
function isBareOrigin(url: URL): boolean {
    return url.pathname === '/' && url.search === '' && url.hash === '' && url.username === '' && url.password === ''
}

/**
 * A local service: an http URL on a loopback host without a path, as `services.<name>.local` and --replay-target
 * take it. null for anything else.
 */
export function parseLocalTarget(value: string): URL | null {
    const url = parseUrl(value)
    return url !== null && url.protocol === 'http:' && isLoopbackHost(url.hostname) && isBareOrigin(url) ? url : null
}

/** Why a URL is not taken: it is not a URL of the kind asked for, or it would send a token over an open connection. */
export type UrlProblem = 'malformed' | 'insecure'

/**
 * The edge: a ws:// or wss:// URL without a path. ws:// is only taken for a loopback host, because the token
 * travels in a header of the connect request.
 */
export function parseEdgeUrl(value: string): URL | UrlProblem {
    return parseRemote(value, 'wss:', 'ws:')
}

/** The control plane: an http:// or https:// URL without a path; http:// only for a loopback host (API token). */
export function parseControlPlaneUrl(value: string): URL | UrlProblem {
    return parseRemote(value, 'https:', 'http:')
}

function parseRemote(value: string, secure: string, plain: string): URL | UrlProblem {
    const url = parseUrl(value)
    if (url === null || (url.protocol !== secure && url.protocol !== plain) || !isBareOrigin(url)) {
        return 'malformed'
    }
    if (url.protocol === plain && !isLoopbackHost(url.hostname)) {
        return 'insecure'
    }
    return url
}
