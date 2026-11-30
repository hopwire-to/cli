import { createHash } from 'node:crypto'
import type { CapturedWsClose, CapturedWsMessage } from '@hopwire/protocol'
import { redactJson, redactJsonText, redactUrlEncoded } from '../agent/redact.js'
import { printable } from '../output.js'
import { safeText } from './body.js'

/**
 * Recorded WebSocket messages as `hopwire mcp` shows them (phase 11). A text message that parses as JSON has its
 * sensitive fields redacted (decision 73), so does one that reads as form data; any other text and every binary
 * message cannot be redacted reliably: text is shown as it was sent, binary as its size and SHA-256 only.
 */

/** How a text message is shown: json-redacted is the JSON printed again with sensitive fields redacted */
export type WsMessageDisplay = 'json-redacted' | 'form-redacted' | 'as-captured'

export interface ShownWsMessage {
    /** Position among all recorded messages of the WebSocket, from 0 */
    position: number
    atMs: number
    /** in: client to service; out: service to client */
    direction: 'in' | 'out'
    /** Full length in bytes */
    length: number
    truncatedAtCapture: boolean
    kind: 'text' | 'binary'
    display?: WsMessageDisplay
    text?: string
    totalChars?: number
    more?: boolean
    sha256?: string
}

const FORM = /^[^\s=&]+=[^\s&]*(?:&[^\s=&]+=[^\s&]*)*$/

/** The text a model may read of one text message, redacted where it can be, or null for one that is no UTF-8. */
export function messageText(message: CapturedWsMessage): { text: string; display: WsMessageDisplay } | null {
    if (message.binary) {
        return null
    }
    let text: string
    try {
        text = new TextDecoder('utf-8', { fatal: !message.truncated }).decode(Buffer.from(message.dataBase64, 'base64'))
    } catch {
        return null
    }
    try {
        return { text: JSON.stringify(redactJson(JSON.parse(text))), display: 'json-redacted' }
    } catch {
        // Not JSON
    }
    if (FORM.test(text)) {
        return { text: redactUrlEncoded(text), display: 'form-redacted' }
    }
    if (/^\s*[[{]/.test(text)) {
        // JSON cut at the capture limit: what looks like a sensitive field is still redacted
        return { text: redactJsonText(text), display: 'as-captured' }
    }
    return { text, display: 'as-captured' }
}

export function showWsMessage(message: CapturedWsMessage, position: number, maxChars: number): ShownWsMessage {
    const head = {
        position,
        atMs: message.atMs,
        direction: message.direction,
        length: message.length,
        truncatedAtCapture: message.truncated,
    }
    const shown = messageText(message)
    if (shown === null) {
        const raw = Buffer.from(message.dataBase64, 'base64')
        return { ...head, kind: 'binary', sha256: createHash('sha256').update(raw).digest('hex') }
    }
    const text = safeText(shown.text)
    return {
        ...head,
        kind: 'text',
        display: shown.display,
        text: text.slice(0, maxChars),
        totalChars: text.length,
        more: text.length > maxChars,
    }
}

/** Whether a message matches a substring filter: only text, and only as shown (redacted), never binary. */
export function messageMatches(message: CapturedWsMessage, contains: string): boolean {
    const shown = messageText(message)
    return shown !== null && shown.text.toLowerCase().includes(contains.toLowerCase())
}

export function showClose(close: CapturedWsClose | undefined): Record<string, unknown> | null {
    if (close === undefined) {
        return null
    }
    return {
        code: close.code,
        reason: printable(close.reason),
        by: close.by,
        omittedMessages: close.omittedMessages,
        omittedBytes: close.omittedBytes,
    }
}
