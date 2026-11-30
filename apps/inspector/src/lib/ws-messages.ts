import type {
    CapturedWsClose,
    CapturedWsMessage,
    CapturedWsMessages,
    ExchangeOrigin,
    HeaderList,
    ReplayOverrides,
    WsDirection,
    WsReplayMessage,
    WsReplayTiming,
} from '@hopwire/protocol'
import { base64ToBytes, describeBody, textToBase64 } from './body'
import type { HeaderRow } from './replay'

/** The recorded messages of one WebSocket are kept under its log and the id of its handshake. */
export function sessionKey(origin: ExchangeOrigin, exchangeId: string): string {
    return `${origin}:${exchangeId}`
}

/** Adds blocks to the ones known of a WebSocket, without duplicates, in seq order. */
export function mergeBlocks(
    existing: readonly CapturedWsMessages[],
    incoming: readonly CapturedWsMessages[]
): CapturedWsMessages[] {
    const bySeq = new Map<number, CapturedWsMessages>()
    for (const block of [...existing, ...incoming]) {
        bySeq.set(block.seq, block)
    }
    return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

export interface TimelineMessage extends CapturedWsMessage {
    /** Position among all recorded messages of the WebSocket, from 0 */
    position: number
}

export interface Timeline {
    messages: TimelineMessage[]
    /** Null while the WebSocket is open */
    close: CapturedWsClose | null
}

export function timeline(blocks: readonly CapturedWsMessages[]): Timeline {
    const messages = blocks.flatMap((block) => block.messages).map((message, position) => ({ ...message, position }))
    const close = blocks.find((block) => block.close !== undefined)?.close ?? null
    return { messages, close }
}

/** How a payload is shown: formatted JSON, text, or binary as hex. */
export type PayloadView =
    | { kind: 'json'; text: string; formatted: string }
    | { kind: 'text'; text: string }
    | { kind: 'binary'; hex: string; more: boolean }

/** Bytes of a binary message that are shown as hex. */
export const HEX_PREVIEW_BYTES = 256

export function describePayload(message: Pick<CapturedWsMessage, 'binary' | 'dataBase64' | 'truncated'>): PayloadView {
    if (!message.binary) {
        const body = describeBody(message.dataBase64, message.truncated)
        if (body.kind === 'json') {
            return { kind: 'json', text: body.text, formatted: body.formatted }
        }
        if (body.kind === 'text') {
            return { kind: 'text', text: body.text }
        }
        if (body.kind === 'empty') {
            return { kind: 'text', text: '' }
        }
    }
    const bytes = base64ToBytes(message.dataBase64)
    const shown = Array.from(bytes.subarray(0, HEX_PREVIEW_BYTES), (byte) => byte.toString(16).padStart(2, '0'))
    return { kind: 'binary', hex: shown.join(' '), more: bytes.length > HEX_PREVIEW_BYTES }
}

export interface MessageFilter {
    /** Matched against the text of text messages, ignoring case */
    text: string
    /** Empty for both directions */
    direction: WsDirection | ''
}

export function filterMessages(messages: readonly TimelineMessage[], filter: MessageFilter): TimelineMessage[] {
    const needle = filter.text.trim().toLowerCase()
    return messages.filter((message) => {
        if (filter.direction !== '' && message.direction !== filter.direction) {
            return false
        }
        if (needle === '') {
            return true
        }
        const view = describePayload(message)
        return view.kind !== 'binary' && view.text.toLowerCase().includes(needle)
    })
}

/** Who ended a WebSocket, as the close row says it. */
export function closedByLabel(by: CapturedWsClose['by']): string {
    switch (by) {
        case 'client':
            return 'the client'
        case 'service':
            return 'the service'
        case 'hopwire':
            return 'Hopwire'
    }
    return by
}

/** Why a WebSocket cannot be replayed with its recorded messages as they are, or null. */
export function truncatedInReason(messages: readonly CapturedWsMessage[]): string | null {
    return messages.some((message) => message.direction === 'in' && message.truncated)
        ? 'A client message was captured only in part. Use Edit & Replay to replace or remove it.'
        : null
}

/** One client message in the Edit & Replay form of a WebSocket. */
export interface WsDraftMessage {
    /** Stable key for the list */
    key: number
    binary: boolean
    /** The text of a text message; empty for binary */
    text: string
    /** The stored payload of a binary message, sent as it is */
    dataBase64: string
    /** When it was sent in the recording; absent for an added message */
    atMs?: number
    /** Its full length in bytes, for the binary note */
    length: number
    /** Captured only in part: shown with a note, and the text below is what is sent */
    truncated: boolean
}

/** What the Edit & Replay form of a WebSocket holds. */
export interface WsReplayDraft {
    path: string
    headers: HeaderRow[]
    messages: WsDraftMessage[]
    timing: WsReplayTiming
}

let nextKey = 0

export function draftMessage(text = ''): WsDraftMessage {
    nextKey += 1
    return { key: nextKey, binary: false, text, dataBase64: '', length: 0, truncated: false }
}

export function wsDraft(path: string, headers: HeaderList, messages: readonly CapturedWsMessage[]): WsReplayDraft {
    return {
        path,
        headers: headers.map(([name, value]) => ({ name, value })),
        messages: messages
            .filter((message) => message.direction === 'in')
            .map((message) => {
                nextKey += 1
                const view = message.binary ? null : describePayload(message)
                const isText = view !== null && view.kind !== 'binary'
                return {
                    key: nextKey,
                    binary: !isText,
                    text: isText ? view.text : '',
                    dataBase64: message.dataBase64,
                    atMs: message.atMs,
                    length: message.length,
                    truncated: message.truncated,
                }
            }),
        timing: 'recorded',
    }
}

const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

/** First problem of the form as one sentence, or null when it can be sent. */
export function validateWsDraft(draft: WsReplayDraft): string | null {
    if (!/^\/\S*$/.test(draft.path)) {
        return 'The path must start with / and must not contain spaces.'
    }
    for (const row of draft.headers) {
        if (row.name.trim() === '' && row.value.trim() === '') {
            continue
        }
        if (!HTTP_TOKEN.test(row.name.trim())) {
            return `"${row.name}" is not a valid header name.`
        }
        if (/[\r\n]/.test(row.value)) {
            return `The value of ${row.name.trim()} must be a single line.`
        }
    }
    if (draft.messages.some((message) => message.binary && message.truncated)) {
        return 'A binary message was captured only in part and cannot be sent. Remove it to replay the rest.'
    }
    return null
}

/** The request body for `POST /api/replay/:id` of a handshake. */
export function wsOverridesFromDraft(draft: WsReplayDraft): ReplayOverrides {
    const messages: WsReplayMessage[] = draft.messages.map((message) => ({
        binary: message.binary,
        dataBase64: message.binary ? message.dataBase64 : textToBase64(message.text),
        ...(message.atMs === undefined ? {} : { atMs: message.atMs }),
    }))
    return {
        path: draft.path,
        headers: draft.headers
            .filter((row) => row.name.trim() !== '')
            .map((row): [string, string] => [row.name.trim(), row.value.trim()]),
        messages,
        timing: draft.timing,
    }
}
