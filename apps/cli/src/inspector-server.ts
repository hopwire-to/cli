import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { INSPECTOR_HOST } from '@hopwire/protocol'
import {
    ApiError,
    BASE_HEADERS,
    createInspectorApi,
    sendError,
    type InspectorApi,
    type InspectorApiOptions,
} from './inspector-api.js'

export type { LogSource } from './inspector-api.js'

export type InspectorServerOptions = {
    /** Loopback port; 0 picks a free one */
    port: number
    /** Directory holding the built inspector UI (index.html and its assets) */
    staticDir: string
} & (
    | (InspectorApiOptions & { api?: undefined })
    | {
          /** An API shared with the agent socket; whoever made it closes it */
          api: InspectorApi
      }
)

export interface InspectorServer {
    /**
     * http://127.0.0.1:<port>/<access key>: the address of the UI and the base of the API (`${url}/api/status`).
     * The key is new on every start and only ever printed; without it the inspector answers nothing.
     */
    url: string
    port: number
    close(): Promise<void>
}

const CONTENT_TYPES: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.map': 'application/json; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
}

/** The UI loads nothing from elsewhere and must not be framed by another page. */
const CONTENT_SECURITY_POLICY =
    "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"

/** Random bytes of the access key; as base64url it is 43 characters, the first segment of every path */
const ACCESS_KEY_BYTES = 32

/**
 * The inspector: an HTTP server on 127.0.0.1 only that serves the built UI and
 * the inspector API. Requests whose Host header is not the loopback address
 * with the inspector port are refused (DNS rebinding). Every path starts with
 * the access key of this run (`/<key>/`, `/<key>/api/...`), so another user or
 * process of the machine that did not see the printed address can neither read
 * the traffic nor replay it; a page on another site cannot guess it either.
 * State-changing requests that carry a foreign Origin, or that a browser marks
 * as coming from another site, are refused on top.
 */
export async function startInspectorServer(options: InspectorServerOptions): Promise<InspectorServer> {
    const ownApi = options.api === undefined
    const api = options.api ?? createInspectorApi(options)
    const accessKey = randomBytes(ACCESS_KEY_BYTES).toString('base64url')
    const accessKeyBytes = Buffer.from(accessKey)
    let allowedHosts = new Set<string>()
    let allowedOrigins = new Set<string>()

    const server = http.createServer((req, res) => {
        handle(req, res).catch((error: unknown) => sendError(res, error))
    })

    /** Constant time, so the answer time says nothing about how much of a guess was right */
    function isAccessKey(candidate: string): boolean {
        const bytes = Buffer.from(candidate)
        return bytes.byteLength === accessKeyBytes.byteLength && timingSafeEqual(bytes, accessKeyBytes)
    }

    async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
        if (!allowedHosts.has((req.headers.host ?? '').toLowerCase())) {
            throw new ApiError(403, 'forbidden_host', 'The inspector only answers on its loopback address')
        }

        const method = req.method ?? 'GET'
        const readOnly = method === 'GET' || method === 'HEAD'
        const [fullPath = '/', query = ''] = (req.url ?? '/').split('?', 2)
        const [key = '', ...segments] = fullPath.split('/').slice(1)

        if (!isAccessKey(key)) {
            throw new ApiError(
                403,
                'forbidden_key',
                'Open the inspector at the address hopwire printed: it carries the access key of this run'
            )
        }

        if (!readOnly) {
            const origin = req.headers.origin
            if (origin !== undefined && !allowedOrigins.has(origin.toLowerCase())) {
                throw new ApiError(403, 'forbidden_origin', 'The inspector does not accept requests from other sites')
            }
            // A browser that leaves out Origin still tells a request of another site by Sec-Fetch-Site
            const site = req.headers['sec-fetch-site']
            if (site !== undefined && site !== 'same-origin' && site !== 'none') {
                throw new ApiError(403, 'forbidden_origin', 'The inspector does not accept requests from other sites')
            }
        }

        if (segments.length === 0) {
            // The UI loads its files relative to the page, so the page needs the trailing slash
            if (!readOnly) {
                throw new ApiError(405, 'method_not_allowed', 'Only GET is allowed here', { allow: 'GET, HEAD' })
            }
            res.writeHead(308, { location: `/${accessKey}/`, 'cache-control': 'no-store', ...BASE_HEADERS })
            res.end()
            return
        }

        if (segments[0] !== 'api') {
            if (!readOnly) {
                throw new ApiError(405, 'method_not_allowed', 'Only GET is allowed here', { allow: 'GET, HEAD' })
            }
            await serveStatic(options.staticDir, `/${segments.join('/')}`, method === 'HEAD', res)
            return
        }

        await api.handle(req, res, segments.slice(1), query)
    }

    server.listen(options.port, INSPECTOR_HOST)
    try {
        await once(server, 'listening')
    } catch (error) {
        if (ownApi) {
            api.close()
        }
        throw error
    }

    const { port } = server.address() as AddressInfo
    allowedHosts = new Set([`${INSPECTOR_HOST}:${port}`, `localhost:${port}`])
    allowedOrigins = new Set([...allowedHosts].map((host) => `http://${host}`))

    return {
        url: `http://${INSPECTOR_HOST}:${port}/${accessKey}`,
        port,
        async close(): Promise<void> {
            if (ownApi) {
                api.close()
            }
            server.close()
            server.closeAllConnections()
            await once(server, 'close')
        },
    }
}

async function serveStatic(
    staticDir: string,
    rawPath: string,
    headOnly: boolean,
    res: http.ServerResponse
): Promise<void> {
    let relative: string
    try {
        relative = decodeURIComponent(rawPath)
    } catch {
        throw new ApiError(400, 'invalid_request', 'The path is not valid')
    }
    if (relative === '/') {
        relative = '/index.html'
    }

    const root = path.resolve(staticDir)
    const file = path.resolve(root, `.${path.posix.normalize(`/${relative}`)}`)
    if (relative.includes('\0') || !file.startsWith(root + path.sep)) {
        throw new ApiError(404, 'not_found', 'No such file')
    }

    let content: Buffer
    try {
        content = await readFile(file)
    } catch {
        if (relative === '/index.html') {
            throw new ApiError(
                503,
                'ui_not_built',
                'The inspector UI is not built; run "npm run build:hopwire". The API under /api works without it'
            )
        }
        throw new ApiError(404, 'not_found', 'No such file')
    }

    res.writeHead(200, {
        'content-type': CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream',
        'content-length': content.byteLength,
        // Asset names carry a content hash; the page itself is always fetched again
        'cache-control': relative.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
        'content-security-policy': CONTENT_SECURITY_POLICY,
        ...BASE_HEADERS,
    })
    res.end(headOnly ? undefined : content)
}
