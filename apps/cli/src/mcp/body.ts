import { createHash } from 'node:crypto'
import zlib from 'node:zlib'
import { getHeader, type HeaderList } from '@hopwire/protocol'
import { redactJson, redactJsonText, redactUrlEncoded } from '../agent/redact.js'

/** A body as `hopwire mcp` shows it: decoded text in pages, or a binary body as its size and hash. */
export type ShownBody =
    | {
          kind: 'text'
          decodedFrom: Encoding | null
          /** Bytes of the body as captured (compressed when it was sent compressed) */
          capturedBytes: number
          /** How the text relates to those bytes; offsets and totalChars count the text shown */
          display: BodyDisplay
          text: string
          offset: number
          totalChars: number
          more: boolean
          truncatedAtCapture: boolean
      }
    | { kind: 'binary'; contentType: string | null; bytes: number; sha256: string; truncatedAtCapture: boolean }
    | { kind: 'empty' }

export type Encoding = 'gzip' | 'deflate' | 'br'

/**
 * json-pretty-printed: the JSON was parsed and printed again, so the text is not the bytes that were sent (a signature
 * over the body was made over those bytes). as-captured: the text as it was sent. Redacted values differ in both.
 */
export type BodyDisplay = 'json-pretty-printed' | 'as-captured'

/** Most a compressed body is decoded to */
export const DECODED_LIMIT_BYTES = 2 * 1024 * 1024

const TEXTUAL =
    /^(text\/|application\/(json|xml|javascript|ecmascript|x-www-form-urlencoded|graphql|x-ndjson|yaml|x-yaml|csv|problem\+json|problem\+xml)\b|[a-z]+\/[a-z0-9.+-]*\+(json|xml)\b)/i

export interface BodyPart {
    headers: HeaderList
    bodyBase64: string
    bodyTruncated: boolean
}

export function contentEncoding(headers: HeaderList): Encoding | null {
    const value = (getHeader(headers, 'content-encoding') ?? '').trim().toLowerCase()
    if (value === 'gzip' || value === 'x-gzip') {
        return 'gzip'
    }
    if (value === 'deflate' || value === 'br') {
        return value
    }
    return null
}

/** The bytes of a body as the service meant them: decompressed when its Content-Encoding is one Node knows. */
export function decodedBytes(part: BodyPart): { bytes: Buffer; decodedFrom: Encoding | null } | null {
    const raw = Buffer.from(part.bodyBase64, 'base64')
    const encoding = contentEncoding(part.headers)
    if (encoding === null || raw.byteLength === 0) {
        return { bytes: raw, decodedFrom: null }
    }
    // A body cut at the capture limit is decoded as far as it goes
    const options = {
        maxOutputLength: DECODED_LIMIT_BYTES,
        finishFlush: encoding === 'br' ? zlib.constants.BROTLI_OPERATION_FLUSH : zlib.constants.Z_SYNC_FLUSH,
    }
    try {
        const bytes =
            encoding === 'gzip'
                ? zlib.gunzipSync(raw, options)
                : encoding === 'deflate'
                  ? inflate(raw, options)
                  : zlib.brotliDecompressSync(raw, options)
        return { bytes, decodedFrom: encoding }
    } catch {
        return null
    }
}

/** Compresses bytes again the way the stored body was, for a replay whose JSON body was patched. */
export function encode(bytes: Buffer, encoding: Encoding | null): Buffer {
    if (encoding === 'gzip') {
        return zlib.gzipSync(bytes)
    }
    if (encoding === 'deflate') {
        return zlib.deflateSync(bytes)
    }
    if (encoding === 'br') {
        return zlib.brotliCompressSync(bytes)
    }
    return bytes
}

/** deflate is raw or zlib-wrapped in practice; both are tried. */
function inflate(raw: Buffer, options: zlib.ZlibOptions): Buffer {
    try {
        return zlib.inflateSync(raw, options)
    } catch {
        return zlib.inflateRawSync(raw, options)
    }
}

/** The text of a body when it is text: a textual or missing content type and valid UTF-8. */
export function bodyText(bytes: Buffer, contentType: string | null, truncated: boolean): string | null {
    if (contentType !== null && !TEXTUAL.test(contentType.trim())) {
        return null
    }
    const decoder = new TextDecoder('utf-8', { fatal: true })
    // A body cut at the capture limit may end inside a character
    for (let cut = 0; cut <= (truncated ? 3 : 0) && cut < bytes.byteLength; cut++) {
        try {
            return decoder.decode(bytes.subarray(0, bytes.byteLength - cut))
        } catch {
            // try one byte shorter
        }
    }
    return bytes.byteLength === 0 ? '' : null
}

/**
 * A body for the model: decoded, redacted (JSON keys and form fields), escaped and paged. Binary bodies are only
 * their size, content type and the SHA-256 of the captured bytes.
 */
export function showBody(part: BodyPart, offset: number, maxChars: number): ShownBody {
    const raw = Buffer.from(part.bodyBase64, 'base64')
    if (raw.byteLength === 0) {
        return { kind: 'empty' }
    }
    const contentType = getHeader(part.headers, 'content-type') ?? null
    const decoded = decodedBytes(part)
    const text = decoded === null ? null : bodyText(decoded.bytes, contentType, part.bodyTruncated)
    if (decoded === null || text === null) {
        return {
            kind: 'binary',
            contentType,
            bytes: raw.byteLength,
            sha256: createHash('sha256').update(raw).digest('hex'),
            truncatedAtCapture: part.bodyTruncated,
        }
    }
    const display = redactText(text, contentType)
    const shown = safeText(display.text)
    const page = shown.slice(offset, offset + maxChars)
    return {
        kind: 'text',
        decodedFrom: decoded.decodedFrom,
        capturedBytes: raw.byteLength,
        display: display.display,
        text: page,
        offset,
        totalChars: shown.length,
        more: offset + page.length < shown.length,
        truncatedAtCapture: part.bodyTruncated,
    }
}

/** The whole text of a body as the model is shown it (decoded and redacted, not paged), or null for a binary body. */
export function shownText(part: BodyPart): { text: string; contentType: string | null } | null {
    const contentType = getHeader(part.headers, 'content-type') ?? null
    const decoded = decodedBytes(part)
    const text = decoded === null ? null : bodyText(decoded.bytes, contentType, part.bodyTruncated)
    return text === null || text === '' ? null : { text: redactText(text, contentType).text, contentType }
}

/** JSON is shown pretty-printed with sensitive keys redacted, a form with sensitive fields redacted. */
function redactText(text: string, contentType: string | null): { text: string; display: BodyDisplay } {
    const type = (contentType ?? '').toLowerCase()
    if (type.includes('x-www-form-urlencoded')) {
        return { text: redactUrlEncoded(text), display: 'as-captured' }
    }
    if (type === '' || type.includes('json')) {
        try {
            return { text: JSON.stringify(redactJson(JSON.parse(text)), null, 2), display: 'json-pretty-printed' }
        } catch {
            // Not JSON after all, or cut at the capture limit: what looks like a sensitive field is still redacted
            return { text: redactJsonText(text), display: 'as-captured' }
        }
    }
    return { text, display: 'as-captured' }
}

/** Text with control and invisible format characters escaped; tabs and line breaks stay. */
export function safeText(text: string): string {
    return text.replace(
        /[\p{Cf}\p{Zl}\p{Zp}]|(?![\t\n\r])\p{Cc}/gu,
        (character) => `\\u{${(character.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}}`
    )
}
