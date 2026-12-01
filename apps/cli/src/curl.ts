import type { CapturedExchange } from '@hopwire/protocol'

/** Headers curl sets itself, or that describe the connection the request came in on rather than the request. */
const LEFT_OUT = new Set([
    'host',
    'content-length',
    'connection',
    'keep-alive',
    'transfer-encoding',
    'te',
    'upgrade',
    'proxy-connection',
    'x-forwarded-for',
    'x-forwarded-host',
    'x-forwarded-proto',
    'x-real-ip',
    'accept-encoding',
])

/** Headers whose values are credentials: the line about the copy names them, so nobody pastes one by accident. */
const CREDENTIALS = new Set(['authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'api-key'])

export interface CurlCopy {
    command: string
    /** Credential headers the command carries */
    credentials: string[]
    /** Why the body is not in the command; null when it is (or there is none) */
    bodyLeftOut: string | null
}

/**
 * A request as a curl command to `base` (an entry point or replay target on this machine), ready to paste into a
 * shell: every value single-quoted, so nothing in it is expanded. A body that is not text, or was cut by the capture,
 * is left out and said so.
 */
export function curlCommand(exchange: CapturedExchange, base: string): CurlCopy {
    const { request } = exchange
    const parts = ['curl', '-X', quote(request.method), quote(`${base.replace(/\/$/, '')}${request.path}`)]
    const credentials: string[] = []
    for (const [name, value] of request.headers) {
        const lower = name.toLowerCase()
        if (LEFT_OUT.has(lower)) {
            continue
        }
        if (CREDENTIALS.has(lower)) {
            credentials.push(name)
        }
        parts.push('-H', quote(`${name}: ${value}`))
    }
    let bodyLeftOut: string | null = null
    const body = Buffer.from(request.bodyBase64, 'base64')
    if (body.byteLength > 0) {
        const text = body.toString('utf8')
        if (request.bodyTruncated) {
            bodyLeftOut = 'the body was longer than the capture limit'
        } else if (
            text.includes('\ufffd') ||
            // eslint-disable-next-line no-control-regex -- control characters mark a body that is not text
            /[\u0000-\u0008\u000e-\u001f\u007f]/.test(text)
        ) {
            bodyLeftOut = 'the body is binary'
        } else {
            parts.push('--data-binary', quote(text))
        }
    }
    return { command: parts.join(' '), credentials, bodyLeftOut }
}

/** A shell word in single quotes; a single quote inside closes, escapes and reopens. */
function quote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`
}
