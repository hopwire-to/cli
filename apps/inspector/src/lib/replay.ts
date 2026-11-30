import {
    isWebSocketHandshake,
    type CapturedExchange,
    type CapturedWsMessage,
    type HeaderList,
    type InspectorStatus,
    type ReplayOverrides,
} from '@hopwire/protocol'
import { describeBody, textToBase64 } from './body'
import { truncatedInReason } from './ws-messages'

export interface HeaderRow {
    name: string
    value: string
}

/** What the Edit & Replay form holds. */
export interface ReplayDraft {
    method: string
    path: string
    headers: HeaderRow[]
    /** The body as text; ignored when the stored body is binary */
    body: string
    /** False for a binary body: it cannot be edited as text and is sent as stored */
    bodyEditable: boolean
}

export const COMMON_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'] as const

const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

export function draftFromExchange(exchange: CapturedExchange): ReplayDraft {
    const { request } = exchange
    const body = describeBody(request.bodyBase64, request.bodyTruncated)
    return {
        method: request.method.toUpperCase(),
        path: request.path,
        headers: request.headers.map(([name, value]) => ({ name, value })),
        body: body.kind === 'json' || body.kind === 'text' ? body.text : '',
        bodyEditable: body.kind !== 'binary',
    }
}

/** First problem of the form as one sentence, or null when it can be sent. */
export function validateDraft(draft: ReplayDraft, exchange: CapturedExchange): string | null {
    if (!HTTP_TOKEN.test(draft.method.trim())) {
        return 'Enter a method such as GET or POST.'
    }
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
    if (!draft.bodyEditable && exchange.request.bodyTruncated) {
        return 'The stored body is binary and was truncated, so this request cannot be replayed.'
    }
    return null
}

/** The request body for `POST /api/replay/:id`. A binary body is left out, so the stored one is sent. */
export function overridesFromDraft(draft: ReplayDraft): ReplayOverrides {
    const headers: HeaderList = draft.headers
        .filter((row) => row.name.trim() !== '')
        .map((row) => [row.name.trim(), row.value.trim()])

    return {
        method: draft.method.trim().toUpperCase(),
        path: draft.path,
        headers,
        ...(draft.bodyEditable ? { bodyBase64: textToBase64(draft.body) } : {}),
    }
}

/**
 * Why an exchange cannot be replayed, as one sentence, or null when it can.
 * `hopwire http` replays to the local target of the exchange's service;
 * `hopwire watch` replays to its --replay-target.
 */
export function replayBlockedReason(status: InspectorStatus | null, exchange: CapturedExchange): string | null {
    if (status === null) {
        return 'The inspector is not connected to the tunnel.'
    }
    if (status.watching) {
        return status.replayTarget === null
            ? 'Replay is off because this watch has no replay target. Start hopwire watch with --replay-target <url>.'
            : null
    }
    return status.services.some((service) => service.name === exchange.serviceName)
        ? null
        : `The service "${exchange.serviceName}" is not part of this tunnel, so there is nothing to replay to.`
}

/**
 * Why each of the two buttons cannot be used for an exchange, as one sentence, or null when it can. Replay sends
 * the stored request as it is, which a truncated body does not allow; Edit & Replay then takes the body from the
 * form, unless the body is binary and so cannot be typed either. The handshake of a WebSocket is replayed with its
 * recorded client messages (`messages`), which a message captured only in part does not allow.
 */
export function replayActions(
    status: InspectorStatus | null,
    exchange: CapturedExchange,
    messages: readonly CapturedWsMessage[] = []
): { replay: string | null; editAndReplay: string | null } {
    const blocked = replayBlockedReason(status, exchange)
    if (blocked !== null) {
        return { replay: blocked, editAndReplay: blocked }
    }
    if (isWebSocketHandshake(exchange)) {
        return { replay: truncatedInReason(messages), editAndReplay: null }
    }
    const { request } = exchange
    if (!request.bodyTruncated) {
        return { replay: null, editAndReplay: null }
    }
    if (describeBody(request.bodyBase64, true).kind === 'binary') {
        const reason = 'The stored body is binary and was truncated, so this request cannot be replayed.'
        return { replay: reason, editAndReplay: reason }
    }
    return { replay: 'The stored body was truncated. Use Edit & Replay to supply the body.', editAndReplay: null }
}

/** Where a replay of this exchange goes, or null. */
export function replayTargetFor(status: InspectorStatus | null, exchange: CapturedExchange): string | null {
    if (status === null) {
        return null
    }
    if (status.watching) {
        return status.replayTarget
    }
    return status.services.find((service) => service.name === exchange.serviceName)?.target ?? null
}

/**
 * What the status bar says under "Replay target": the one target, a note that every service has its own (several
 * services of `hopwire up`), or that there is none. `missing` is true when replays cannot go anywhere.
 */
export function replayTargetLabel(status: InspectorStatus): { text: string; missing: boolean } {
    if (status.replayTarget !== null) {
        return { text: status.replayTarget, missing: false }
    }
    if (status.watching) {
        return { text: 'none: start hopwire watch with --replay-target <url>', missing: true }
    }
    return status.services.length > 1
        ? { text: 'the local target of each service', missing: false }
        : { text: 'none', missing: true }
}
