import http from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import { HopwireError } from './errors.js'

/**
 * An HTTP proxy that the CLI's own connections to the edge and the control plane go through, as the environment names
 * it (HTTPS_PROXY for https and wss, HTTP_PROXY for http and ws, NO_PROXY for exceptions). Only public mode uses it:
 * private mode is HyperDHT over UDP, which an HTTP proxy cannot carry, and the requests to the local service never
 * leave the machine.
 */
export interface OutboundProxy {
    /** The proxy, without user name and password */
    url: URL
    /** The environment variable it came from, for messages */
    source: string
    /** Basic credentials for Proxy-Authorization, from the user info of the proxy URL; null without */
    authorization: string | null
}

/** How long the proxy may take to open the tunnel to the target; the handshake timeout of the caller starts after it. */
const CONNECT_TIMEOUT_MS = 10_000

/** The variables a proxy for a target of this scheme is read from, in this order (lower case first, as curl does). */
function variablesFor(protocol: string): string[] | null {
    if (protocol === 'https:' || protocol === 'wss:') {
        return ['https_proxy', 'HTTPS_PROXY']
    }
    if (protocol === 'http:' || protocol === 'ws:') {
        return ['http_proxy', 'HTTP_PROXY']
    }
    return null
}

/** The default port of a scheme, for NO_PROXY entries with a port. */
function portOf(target: URL): string {
    if (target.port !== '') {
        return target.port
    }
    return target.protocol === 'https:' || target.protocol === 'wss:' ? '443' : '80'
}

/** The host of a URL without the brackets of an IPv6 address, in lower case. */
function hostOf(target: URL): string {
    return target.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase()
}

function isLoopback(host: string): boolean {
    return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host)
}

/**
 * Whether NO_PROXY exempts the target: `*` exempts everything; an entry exempts its host and every subdomain of it
 * (a leading dot or `*.` changes nothing); an entry with a port only that port. IP addresses match exactly.
 */
function exempted(target: URL, noProxy: string): boolean {
    const host = hostOf(target)
    const port = portOf(target)
    for (const raw of noProxy.split(/[\s,]+/)) {
        let entry = raw.trim().toLowerCase()
        if (entry === '') {
            continue
        }
        if (entry === '*') {
            return true
        }
        let entryPort: string | null = null
        const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry)
        if (bracketed !== null) {
            entry = bracketed[1] ?? ''
            entryPort = bracketed[2] ?? null
        } else if (net.isIP(entry) === 0) {
            const withPort = /^(.*):(\d+)$/.exec(entry)
            if (withPort !== null) {
                entry = withPort[1] ?? ''
                entryPort = withPort[2] ?? null
            }
        }
        if (entryPort !== null && entryPort !== port) {
            continue
        }
        entry = entry.replace(/^\*?\./, '')
        if (host === entry || (net.isIP(host) === 0 && host.endsWith(`.${entry}`))) {
            return true
        }
    }
    return false
}

/**
 * The proxy for a connection to `target`, or null for a direct connection: without a proxy variable, for a loopback
 * target (a local edge or control plane is never reached through a proxy) and for a target NO_PROXY exempts.
 * A proxy URL that is not http:// is refused with the variable named.
 */
export function proxyFor(target: URL, env: NodeJS.ProcessEnv = process.env): OutboundProxy | null {
    const variables = variablesFor(target.protocol)
    if (variables === null || isLoopback(hostOf(target))) {
        return null
    }
    let source: string | null = null
    let value = ''
    for (const name of variables) {
        const candidate = env[name]?.trim() ?? ''
        if (candidate !== '') {
            source = name
            value = candidate
            break
        }
    }
    if (source === null) {
        return null
    }
    if (exempted(target, env.no_proxy ?? env.NO_PROXY ?? '')) {
        return null
    }

    let url: URL
    try {
        // A bare host:port, as some systems set it, means http://
        url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`)
    } catch {
        throw new HopwireError(`${source} is not a proxy URL; set it to http://<host>:<port> or unset it.`)
    }
    if (url.protocol !== 'http:') {
        throw new HopwireError(
            `${source} names a ${url.protocol.replace(/:$/, '')} proxy; Hopwire supports HTTP proxies only (http://<host>:<port>).`
        )
    }
    const authorization =
        url.username === '' && url.password === ''
            ? null
            : `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`, 'utf8').toString('base64')}`
    url.username = ''
    url.password = ''
    return { url, source, authorization }
}

/** The proxy as it may be printed: its origin, never its credentials. */
export function describeProxy(proxy: OutboundProxy): string {
    return `${proxy.url.origin} (${proxy.source}${proxy.authorization === null ? '' : ', with credentials'})`
}

/** An error of the proxy step, with a code that says it happened there (PROXY_407, PROXY_ECONNREFUSED, PROXY_TIMEOUT). */
function proxyError(code: string, message: string): Error & { code: string } {
    return Object.assign(new Error(message), { code: `PROXY_${code}` })
}

/**
 * Opens a tunnel to host:port through the proxy (HTTP CONNECT) and, for a secure target, TLS to the target over it;
 * calls back with the socket. The TLS options are those of the caller (servername, ca, rejectUnauthorized), so
 * certificate checks are the same as for a direct connection, NODE_EXTRA_CA_CERTS included.
 */
function tunnel(
    proxy: OutboundProxy,
    secure: boolean,
    options: tls.ConnectionOptions & { host?: string | null; hostname?: string | null; port?: number | string | null },
    callback: (error: Error | null, socket?: net.Socket) => void
): void {
    const host = (options.hostname ?? options.host ?? '').replace(/^\[(.*)\]$/, '$1')
    const port = Number(options.port ?? (secure ? 443 : 80))
    const authority = net.isIPv6(host) ? `[${host}]:${port}` : `${host}:${port}`
    let done = false
    const finish = (error: Error | null, socket?: net.Socket): void => {
        if (done) {
            socket?.destroy()
            return
        }
        done = true
        clearTimeout(timer)
        callback(error, socket)
    }

    const request = http.request({
        host: proxy.url.hostname.replace(/^\[(.*)\]$/, '$1'),
        port: Number(proxy.url.port === '' ? 80 : proxy.url.port),
        method: 'CONNECT',
        path: authority,
        headers: {
            host: authority,
            ...(proxy.authorization === null ? {} : { 'proxy-authorization': proxy.authorization }),
        },
        agent: false,
    })
    const timer = setTimeout(() => {
        request.destroy()
        finish(proxyError('TIMEOUT', `the proxy did not open a tunnel to ${authority} in time`))
    }, CONNECT_TIMEOUT_MS)

    request.once('connect', (response: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
        const status = response.statusCode ?? 0
        if (status < 200 || status > 299) {
            socket.destroy()
            finish(proxyError(String(status), `the proxy answered ${status} to CONNECT ${authority}`))
            return
        }
        if (head.length > 0) {
            // Bytes of the target before it was asked anything: not a tunnel this client can use
            socket.destroy()
            finish(proxyError('PROTOCOL', `the proxy sent data before the tunnel to ${authority} was used`))
            return
        }
        if (!secure) {
            finish(null, socket)
            return
        }
        const servername = options.servername ?? (net.isIP(host) === 0 ? host : undefined)
        const secured = tls.connect({
            ...options,
            socket,
            servername,
            host: undefined,
            port: undefined,
            path: undefined,
        })
        // Errors of the TLS handshake reach the caller through the socket, as on a direct connection
        finish(null, secured)
    })
    request.once('response', (response: http.IncomingMessage) => {
        // A proxy that answers CONNECT with a body instead of switching
        response.resume()
        finish(
            proxyError(
                String(response.statusCode ?? 0),
                `the proxy answered ${response.statusCode ?? 0} to CONNECT ${authority}`
            )
        )
    })
    request.once('error', (error: Error) => {
        const code = 'code' in error && typeof error.code === 'string' ? error.code : 'UNKNOWN'
        finish(proxyError(code, `the proxy at ${proxy.url.origin} cannot be reached`))
    })
    request.end()
}

/** The connection callback Node's http.request and ws take as `createConnection`: the socket comes through the proxy. */
export type CreateConnection = (
    options: tls.ConnectionOptions,
    callback: (error: Error | null, socket?: net.Socket) => void
) => undefined

/** A `createConnection` that opens every connection to `target`'s scheme through the proxy. */
export function proxiedConnection(proxy: OutboundProxy, target: URL): CreateConnection {
    const secure = target.protocol === 'https:' || target.protocol === 'wss:'
    return (options, callback) => {
        tunnel(proxy, secure, options, callback)
        return undefined
    }
}

/** The sentence that names the proxy in a message about a connection that failed, or nothing for a direct one. */
export function throughProxy(proxy: OutboundProxy | null): string {
    return proxy === null ? '' : ` through the proxy ${describeProxy(proxy)}`
}
