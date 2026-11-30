/** How a captured body is shown. `text` is the body as it was sent; `formatted` is the indented JSON. */
export type BodyView =
    | { kind: 'empty' }
    | { kind: 'json'; text: string; formatted: string; bytes: number }
    | { kind: 'text'; text: string; bytes: number }
    | { kind: 'binary'; bytes: number }

export function base64ToBytes(base64: string): Uint8Array {
    const binary = atob(base64)
    const bytes = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i)
    }
    return bytes
}

export function bytesToBase64(bytes: Uint8Array): string {
    let binary = ''
    const step = 0x8000
    for (let i = 0; i < bytes.length; i += step) {
        binary += String.fromCharCode(...bytes.subarray(i, i + step))
    }
    return btoa(binary)
}

export function textToBase64(text: string): string {
    return bytesToBase64(new TextEncoder().encode(text))
}

/**
 * Decodes UTF-8 text, or returns null for anything else. A truncated capture
 * may end inside a multi-byte character, so up to three bytes are dropped
 * from its end before giving up.
 */
function decodeText(bytes: Uint8Array, truncated: boolean): string | null {
    const decoder = new TextDecoder('utf-8', { fatal: true })
    for (let cut = 0; cut <= (truncated ? 3 : 0) && cut < bytes.length; cut++) {
        try {
            const text = decoder.decode(bytes.subarray(0, bytes.length - cut))
            return text.includes('\u0000') ? null : text
        } catch {
            // Not valid UTF-8 at this length
        }
    }
    return null
}

/** Formats text as indented JSON, or returns null when it does not parse. */
export function formatJson(text: string): string | null {
    const trimmed = text.trim()
    if (trimmed === '') {
        return null
    }
    try {
        return JSON.stringify(JSON.parse(trimmed), null, 2)
    } catch {
        return null
    }
}

export function describeBody(bodyBase64: string, truncated = false): BodyView {
    if (bodyBase64 === '') {
        return { kind: 'empty' }
    }
    const bytes = base64ToBytes(bodyBase64)
    const text = decodeText(bytes, truncated)
    if (text === null) {
        return { kind: 'binary', bytes: bytes.length }
    }
    const formatted = formatJson(text)
    if (formatted !== null && /^\s*[[{]/.test(text)) {
        return { kind: 'json', text, formatted, bytes: bytes.length }
    }
    return { kind: 'text', text, bytes: bytes.length }
}
