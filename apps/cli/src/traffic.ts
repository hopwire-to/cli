import { readFile, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { isCapturedExchange, type CapturedExchange } from '@hopwire/protocol'
import { HopwireError, errorCode } from './errors.js'
import { printable } from './output.js'
import { signHeaders, signedBy, type WebhookSecret } from './signature.js'

/**
 * The traffic tools' shared parts: the snapshot file, sending a recorded request to a target on this machine, and
 * comparing a response with the recorded one.
 */

export interface SnapshotFile {
    hopwire: 'snapshot'
    version: 1
    /** Epoch milliseconds */
    createdAt: number
    /** Oldest first, as they arrived */
    exchanges: CapturedExchange[]
}

export async function writeSnapshot(file: string, exchanges: CapturedExchange[], now = Date.now()): Promise<void> {
    const snapshot: SnapshotFile = { hopwire: 'snapshot', version: 1, createdAt: now, exchanges }
    // Owner-only: the file holds headers and bodies as captured. Never over an existing file
    try {
        await writeFile(file, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600, flag: 'wx' })
    } catch (error) {
        if (errorCode(error) === 'EEXIST') {
            throw new HopwireError(`${printable(file)} exists already; name a new file, or remove that one first.`)
        }
        throw error
    }
}

/** Reads a snapshot file; one that is not exactly a snapshot is refused with one sentence. */
export async function readSnapshot(file: string): Promise<SnapshotFile> {
    let text: string
    try {
        text = await readFile(file, 'utf8')
    } catch (error) {
        throw new HopwireError(
            errorCode(error) === 'ENOENT'
                ? `${printable(file)} does not exist; write one with hopwire snapshot <file>.`
                : `${printable(file)} cannot be read (${errorCode(error) ?? 'unknown error'}).`
        )
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(text)
    } catch {
        throw new HopwireError(`${printable(file)} is not a snapshot of hopwire: it is not JSON.`)
    }
    if (
        typeof parsed !== 'object' ||
        parsed === null ||
        (parsed as { hopwire?: unknown }).hopwire !== 'snapshot' ||
        (parsed as { version?: unknown }).version !== 1 ||
        !Array.isArray((parsed as { exchanges?: unknown }).exchanges)
    ) {
        throw new HopwireError(`${printable(file)} is not a snapshot of hopwire (version 1).`)
    }
    const exchanges = (parsed as { exchanges: unknown[] }).exchanges
    const bad = exchanges.findIndex((entry) => !isCapturedExchange(entry))
    if (bad !== -1) {
        throw new HopwireError(`${printable(file)}: exchange ${bad + 1} is not a request hopwire recorded.`)
    }
    return parsed as SnapshotFile
}

/** What came back for a request that was sent. */
export interface Answer {
    status: number
    headers: Array<[string, string]>
    body: Buffer
    durationMs: number
}

/** Headers that describe the connection the request came in on; the new request has its own. */
const CONNECTION_HEADERS = new Set([
    'connection',
    'keep-alive',
    'transfer-encoding',
    'te',
    'upgrade',
    'proxy-connection',
    'content-length',
])

/** Largest answer read; the rest is cut. */
const ANSWER_LIMIT_BYTES = 8 * 1024 * 1024

/** A request that sees no answer within this time counts as failed. */
const SEND_TIMEOUT_MS = 30_000

/**
 * Sends the request of an exchange to `target` (an http origin), with its method, path, headers and body; Host stays
 * as recorded, as the tunnel forwards it. A secret for its provider signs it again at `signAt` (seconds).
 */
export function send(
    exchange: CapturedExchange,
    target: URL,
    options: { secret?: WebhookSecret; signAt?: number; wrongKey?: boolean } = {}
): Promise<Answer> {
    const { request } = exchange
    const body = Buffer.from(request.bodyBase64, 'base64')
    let headers: Array<[string, string]> = request.headers.filter(
        ([name]) => !CONNECTION_HEADERS.has(name.toLowerCase())
    )
    if (options.secret !== undefined && signedBy(request.headers, options.secret.provider)) {
        headers = signHeaders(
            headers,
            body,
            options.secret,
            options.signAt ?? Math.floor(Date.now() / 1000),
            options.wrongKey
        )
    }
    if (body.byteLength > 0 || !['GET', 'HEAD', 'DELETE', 'OPTIONS'].includes(request.method)) {
        headers.push(['content-length', String(body.byteLength)])
    }
    const started = performance.now()
    return new Promise((resolve, reject) => {
        const req = http.request(
            {
                host: target.hostname.replace(/^\[|\]$/g, ''),
                port: target.port === '' ? 80 : Number(target.port),
                method: request.method,
                path: request.path,
                headers: headers.flat(),
                timeout: SEND_TIMEOUT_MS,
            },
            (res) => {
                const chunks: Buffer[] = []
                let size = 0
                res.on('data', (chunk: Buffer) => {
                    size += chunk.byteLength
                    if (size <= ANSWER_LIMIT_BYTES) {
                        chunks.push(chunk)
                    }
                })
                res.on('end', () => {
                    const raw = res.rawHeaders
                    const answerHeaders: Array<[string, string]> = []
                    for (let index = 0; index + 1 < raw.length; index += 2) {
                        answerHeaders.push([raw[index] ?? '', raw[index + 1] ?? ''])
                    }
                    resolve({
                        status: res.statusCode ?? 0,
                        headers: answerHeaders,
                        body: Buffer.concat(chunks),
                        durationMs: Math.round(performance.now() - started),
                    })
                })
                res.on('error', reject)
            }
        )
        req.on('timeout', () => req.destroy(new HopwireError(`no answer within ${SEND_TIMEOUT_MS / 1000} s`)))
        req.on('error', (error) => {
            const code = errorCode(error)
            reject(
                new HopwireError(
                    code === 'ECONNREFUSED'
                        ? `nothing answers on ${target.origin}; is the service running?`
                        : error instanceof HopwireError
                          ? error.message
                          : `the request failed (${code ?? 'unknown error'})`
                )
            )
        })
        req.end(body)
    })
}

/** How a response is compared with the recorded one. */
export interface CompareOptions {
    /** Compare values too, not only the shape of JSON */
    strict: boolean
    /** Dotted paths left out of the comparison (`data.created`, `items[].id`) */
    ignore: readonly string[]
}

/**
 * What differs between the recorded response and a new one; empty when they match. The status must be the same; a JSON
 * body must have the same keys and types (and values with `strict`); another body is compared only with `strict`.
 */
export function compareAnswer(
    recorded: CapturedExchange['response'],
    answer: Answer,
    options: CompareOptions
): string[] {
    const differences: string[] = []
    if (recorded.status !== answer.status) {
        differences.push(`status ${answer.status}, recorded ${recorded.status}`)
    }
    if (recorded.bodyTruncated) {
        return differences
    }
    const before = Buffer.from(recorded.bodyBase64, 'base64')
    const was = parseJson(before)
    const now = parseJson(answer.body)
    if (was !== undefined && now !== undefined) {
        differences.push(...compareJson(was, now, '', options))
    } else if (was !== undefined || now !== undefined) {
        differences.push(was === undefined ? 'body is JSON now, was not' : 'body is no longer JSON')
    } else if (options.strict && !before.equals(answer.body)) {
        differences.push('body differs')
    }
    return differences.slice(0, 8)
}

function parseJson(body: Buffer): unknown {
    if (body.byteLength === 0) {
        return undefined
    }
    try {
        return JSON.parse(body.toString('utf8')) as unknown
    } catch {
        return undefined
    }
}

function kind(value: unknown): string {
    return value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
}

function compareJson(was: unknown, now: unknown, at: string, options: CompareOptions): string[] {
    if (at !== '' && options.ignore.includes(at)) {
        return []
    }
    const name = at === '' ? 'body' : at
    if (kind(was) !== kind(now)) {
        return [`${printable(name)} is ${kind(now)}, was ${kind(was)}`]
    }
    if (Array.isArray(was) && Array.isArray(now)) {
        const out: string[] = []
        if (options.strict && was.length !== now.length) {
            out.push(`${printable(name)} has ${now.length} items, had ${was.length}`)
        }
        // Items are compared by their shape: against the first recorded one
        const sample = was[0]
        if (sample !== undefined) {
            for (const item of now.slice(0, 20)) {
                out.push(...compareJson(sample, item, `${at}[]`, { ...options, strict: false }))
                if (out.length > 0) {
                    break
                }
            }
        }
        if (options.strict) {
            for (const [index, item] of was.entries()) {
                if (index < now.length) {
                    out.push(...compareJson(item, now[index], `${at}[]`, options))
                }
            }
        }
        return [...new Set(out)]
    }
    if (kind(was) === 'object') {
        const before = was as Record<string, unknown>
        const after = now as Record<string, unknown>
        const out: string[] = []
        for (const key of Object.keys(before)) {
            const child = at === '' ? key : `${at}.${key}`
            if (options.ignore.includes(child)) {
                continue
            }
            if (!(key in after)) {
                out.push(`${printable(child)} is missing`)
            } else {
                out.push(...compareJson(before[key], after[key], child, options))
            }
        }
        for (const key of Object.keys(after)) {
            const child = at === '' ? key : `${at}.${key}`
            if (!(key in before) && !options.ignore.includes(child)) {
                out.push(`${printable(child)} is new`)
            }
        }
        return out
    }
    if (options.strict && was !== now) {
        return [
            `${printable(name)} is ${printable(JSON.stringify(now).slice(0, 40))}, was ${printable(JSON.stringify(was).slice(0, 40))}`,
        ]
    }
    return []
}

/**
 * `http://127.0.0.1:3000`, `http://app:3000` (a service in CI) or a bare port: where verify, chaos and fix send to.
 * An http origin without a path; the requests carry what was captured, so it is the user's own service.
 */
export function parseTarget(value: string): URL | null {
    const text = /^\d+$/.test(value) ? `http://127.0.0.1:${value}` : value
    let url: URL
    try {
        url = new URL(text)
    } catch {
        return null
    }
    return url.protocol === 'http:' &&
        (url.pathname === '/' || url.pathname === '') &&
        url.search === '' &&
        url.username === ''
        ? new URL(url.origin)
        : null
}
