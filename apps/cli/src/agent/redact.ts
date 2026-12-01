import type { HeaderList } from '@hopwire/protocol'

/**
 * Redaction of what a coding agent is shown (spec decision 73). It changes only what is displayed: the traffic log
 * and every replay keep the stored bytes. The rules live here once, for the summaries route of the inspector API and
 * for `hopwire mcp`.
 */

/** The start of every redacted value. An edit an agent sends that contains it is refused, so a placeholder never reaches a service. */
export const REDACTION_MARKER = '[redacted'

/** Headers that are always redacted, besides the names that match SENSITIVE_NAME */
const SENSITIVE_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key'])

/**
 * Names of headers that carry credentials or signatures. `hmac` covers Shopify's `X-Shopify-Hmac-SHA256`; `sig` as a
 * word of its own covers PayPal's `PAYPAL-TRANSMISSION-SIG` (and not names such as `x-signal`).
 */
const SENSITIVE_NAME = /(token|secret|signature|password|passwd|session|api[-_]?key|auth|hmac|(?:^|[-_])sig(?:[-_]|$))/i

/** Names of query parameters, form fields and JSON keys: the header names plus payment data */
const SENSITIVE_FIELD =
    /(token|secret|signature|password|passwd|session|api[-_]?key|auth|hmac|(?:^|[-_])sig(?:[-_]|$)|card|cvc|cvv|iban)/i

/** What is shown instead of a value: its length, nothing of its content. */
export function redacted(value: string): string {
    return `${REDACTION_MARKER}, ${[...value].length} chars]`
}

export function isRedactedHeader(name: string): boolean {
    const lower = name.toLowerCase()
    return SENSITIVE_HEADERS.has(lower) || SENSITIVE_NAME.test(lower)
}

export function isRedactedField(name: string): boolean {
    return SENSITIVE_FIELD.test(name)
}

/**
 * The headers as shown: a redacted value keeps the scheme of an authorization header (`Bearer [redacted, 40 chars]`)
 * and the structure of a signature header (`t=1764490817,v1=[redacted, 64 chars]`, `sha256=[redacted, 64 chars]`).
 */
export function redactHeaders(headers: HeaderList): HeaderList {
    return headers.map(([name, value]): [string, string] => {
        if (!isRedactedHeader(name)) {
            return [name, value]
        }
        const lower = name.toLowerCase()
        // the time of a signature in a header of its own (Discord's X-Signature-Timestamp): digits only, no secret
        if (lower.endsWith('timestamp') && /^\d{1,13}$/.test(value)) {
            return [name, value]
        }
        if (lower === 'authorization' || lower === 'proxy-authorization') {
            const scheme = /^([A-Za-z][A-Za-z0-9!#$%&'*+.^_`|~-]*) +(.*)$/s.exec(value)
            if (scheme?.[1] !== undefined && scheme[2] !== undefined) {
                return [name, `${scheme[1]} ${redacted(scheme[2])}`]
            }
        }
        if (lower.includes('signature')) {
            return [name, redactSignature(value) ?? redacted(value)]
        }
        return [name, redacted(value)]
    })
}

/** Names of the parts of a signature header that carry its time, shown when they are digits only */
const SIGNATURE_TIME_PARTS = new Set(['t', 'ts', 'timestamp'])

/**
 * A signature header of `name=value` parts separated by commas or semicolons (Stripe's `t=…,v1=…`, GitHub's
 * `sha256=…`, Paddle's `ts=…;h1=…`) with every value redacted but a timestamp, so an agent can tell whether a
 * provider's tolerance has passed before it replays. Null when the value has another form; the caller then redacts it
 * as a whole.
 */
function redactSignature(value: string): string | null {
    const separator = value.includes(',') ? ',' : ';'
    const parts = value.split(separator)
    const shown: string[] = []
    for (const part of parts) {
        const match = /^(\s*)([A-Za-z0-9_-]{1,32})=(.*)$/s.exec(part)
        if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) {
            return null
        }
        const [, space, key, inner] = match
        const isTime = SIGNATURE_TIME_PARTS.has(key.toLowerCase()) && /^\d{1,13}$/.test(inner)
        shown.push(`${space}${key}=${isTime ? inner : redacted(inner)}`)
    }
    return shown.join(separator)
}

/** A path with the values of sensitive query parameters redacted; the rest is kept as it was written. */
export function redactPath(requestPath: string): string {
    const at = requestPath.indexOf('?')
    if (at === -1) {
        return requestPath
    }
    return `${requestPath.slice(0, at)}?${redactUrlEncoded(requestPath.slice(at + 1))}`
}

/** `a=1&password=2` with the values of sensitive names redacted (query strings and form bodies). */
export function redactUrlEncoded(text: string): string {
    return text
        .split('&')
        .map((pair) => {
            const at = pair.indexOf('=')
            if (at === -1) {
                return pair
            }
            const name = decodeComponent(pair.slice(0, at))
            const value = pair.slice(at + 1)
            return isRedactedField(name) ? `${pair.slice(0, at)}=${redacted(decodeComponent(value))}` : pair
        })
        .join('&')
}

/** A parsed JSON value with every value under a sensitive key redacted, however deep it lies. */
export function redactJson(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(redactJson)
    }
    if (typeof value === 'object' && value !== null) {
        const result: Record<string, unknown> = {}
        for (const [key, inner] of Object.entries(value)) {
            // Defined, not assigned: a key named __proto__ (JSON.parse makes it an own property) stays a key
            Object.defineProperty(result, key, {
                value: isRedactedField(key)
                    ? redacted(typeof inner === 'string' ? inner : JSON.stringify(inner))
                    : redactJson(inner),
                enumerable: true,
                writable: true,
                configurable: true,
            })
        }
        return result
    }
    return value
}

function decodeComponent(text: string): string {
    try {
        return decodeURIComponent(text.replace(/\+/g, ' '))
    } catch {
        return text
    }
}

/**
 * JSON text that does not parse (cut at the capture limit) with the values of sensitive keys redacted as far as
 * they can be found: `"key": "value"` and `"key": 123`. An object or list under such a key is left as it is up to
 * where the text ends, so the key is redacted when a value of its own follows it.
 */
export function redactJsonText(text: string): string {
    return text.replace(
        /"((?:[^"\\]|\\.)*)"(\s*:\s*)("(?:[^"\\]|\\.)*"?|[^,}\]\s"{[]+)/g,
        (whole, key: string, colon: string, value: string) =>
            isRedactedField(key) ? `"${key}"${colon}"${redacted(value.replace(/^"|"$/g, ''))}"` : whole
    )
}

/** Shapes of keys and tokens that are redacted wherever they stand in a log entry */
const KNOWN_SECRETS: readonly RegExp[] = [
    /\b[sr]k_(?:live|test)_[A-Za-z0-9]{6,}/g,
    /\bwhsec_[A-Za-z0-9+/=]{8,}/g,
    /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
    /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
    /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
    /\bAKIA[0-9A-Z]{16}\b/g,
    /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,
]

/** `Bearer abc…` and `Basic abc…`: the scheme stays, the credential goes */
const AUTH_SCHEME = /\b(Bearer|Basic|Token)\s+([A-Za-z0-9._~+/=-]{6,})/g

/**
 * `password=secret`, `token: abc`, `api_key="x y"` in free text: a sensitive name, `=` or `:`, and a value up to the
 * next space, comma or semicolon (or its closing quote). A value that is already redacted, or a scheme whose
 * credential was, is left alone.
 */
const KEY_VALUE =
    /([A-Za-z0-9_.-]+)(\s*[=:]\s*)(?!\[redacted|(?:Bearer|Basic|Token)\s)("[^"\n]*"|'[^'\n]*'|[^\s,;&}\])"']+)/g

/**
 * A log entry as an agent is shown it (phase 15, decision 144): JSON keys and `key=value` / `key: value` pairs with a
 * sensitive name, Bearer and Basic credentials, and the known shapes of keys (Stripe, GitHub, Slack, AWS, JWTs)
 * redacted. Best effort: a log may hold secrets no pattern recognises, and the docs say so.
 */
export function redactLogText(text: string): string {
    let shown = redactJsonText(text)
    shown = shown.replace(
        AUTH_SCHEME,
        (_whole, scheme: string, credential: string) => `${scheme} ${redacted(credential)}`
    )
    for (const pattern of KNOWN_SECRETS) {
        shown = shown.replace(pattern, (secret) => redacted(secret))
    }
    return shown.replace(KEY_VALUE, (whole, key: string, separator: string, value: string) => {
        if (!isRedactedField(key)) {
            return whole
        }
        const quote = /^["']/.exec(value)?.[0] ?? ''
        const inner = quote === '' ? value : value.slice(1, -1)
        return `${key}${separator}${quote}${redacted(inner)}${quote}`
    })
}
