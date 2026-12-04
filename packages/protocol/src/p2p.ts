import { ProtocolError } from './frames.js'

/**
 * The preface of `hopwire connect`: the first line on a HyperDHT stream from a
 * teammate. It names the service the stream is for; after the sharer's answer
 * the rest of the stream is a plain HTTP/1.1 connection.
 */
export const P2P_PREFACE_VERSION = 1

/** Longest preface or answer line, its terminating newline included. */
export const P2P_PREFACE_MAX_BYTES = 1024

/**
 * `busy`: the sharer holds as many streams as it accepts, in total or from this peer key; the peer may try again later.
 * `wrong_secret`: the sharer admits by the secret of its connect key, and the preface carried none or another one
 * (spec decision 158).
 */
export const P2P_ERROR_CODES = ['unknown_service', 'service_required', 'bad_preface', 'busy', 'wrong_secret'] as const

export type P2pErrorCode = (typeof P2P_ERROR_CODES)[number]

export interface P2pPreface {
    v: typeof P2P_PREFACE_VERSION
    /** null selects the only service of the sharer */
    service: string | null
    /** The secret part of the connect key `<public-key>.<secret>` (spec decision 158); absent with a bare public key */
    secret?: string
}

export type P2pPrefaceReply = { ok: true } | { error: P2pErrorCode }

/** A public key (machine identity or traffic log) as the CLI prints and accepts it: 64 hexadecimal characters. */
const PUBLIC_KEY_HEX = /^[0-9a-f]{64}$/i

export function isPublicKeyHex(value: string): boolean {
    return PUBLIC_KEY_HEX.test(value)
}

/** Bytes of the secret in a connect key. */
export const CONNECT_SECRET_BYTES = 16

/** The secret of a connect key as the CLI prints and accepts it: 32 hexadecimal characters. */
const CONNECT_SECRET_HEX = /^[0-9a-f]{32}$/i

export function isConnectSecretHex(value: string): boolean {
    return CONNECT_SECRET_HEX.test(value)
}

/**
 * Reads the key `hopwire connect` takes: `<public-key>.<secret>`, as `hopwire http --share` prints it, or a bare
 * public key. Both parts come back in lower case; null when the text is neither.
 */
export function parseConnectKey(text: string): { publicKey: string; secret: string | null } | null {
    const [publicKey, secret, ...rest] = text.split('.')
    if (publicKey === undefined || !isPublicKeyHex(publicKey) || rest.length > 0) {
        return null
    }
    if (secret === undefined) {
        return { publicKey: publicKey.toLowerCase(), secret: null }
    }
    return isConnectSecretHex(secret) ? { publicKey: publicKey.toLowerCase(), secret: secret.toLowerCase() } : null
}

/** The key a sharer prints for teammates: its public key and the secret, joined by a dot. */
export function formatConnectKey(publicKey: string, secret: string): string {
    return `${publicKey}.${secret}`
}

/** The preface line, newline included. Throws ProtocolError when the service name makes it too long. */
export function encodeP2pPreface(service: string | null, secret: string | null = null): string {
    const preface: P2pPreface =
        secret === null ? { v: P2P_PREFACE_VERSION, service } : { v: P2P_PREFACE_VERSION, service, secret }
    return line(JSON.stringify(preface), 'The service name is too long for the connect preface')
}

/** Reads a preface line (with or without its newline). Throws ProtocolError for anything that is not a valid preface. */
export function decodeP2pPreface(text: string): P2pPreface {
    const preface = parseLine(text, 'preface')
    if (Object.keys(preface).some((name) => name !== 'v' && name !== 'service' && name !== 'secret')) {
        throw new ProtocolError('The connect preface has an unknown field')
    }
    if (preface.v !== P2P_PREFACE_VERSION) {
        throw new ProtocolError('The connect preface has an unknown version')
    }
    const { service } = preface
    if (service !== null && (typeof service !== 'string' || service === '')) {
        throw new ProtocolError('The connect preface must name a service or carry null')
    }
    const { secret } = preface
    if (secret === undefined) {
        return { v: P2P_PREFACE_VERSION, service }
    }
    if (typeof secret !== 'string' || !isConnectSecretHex(secret)) {
        throw new ProtocolError('The secret of the connect preface must be 32 hexadecimal characters')
    }
    return { v: P2P_PREFACE_VERSION, service, secret: secret.toLowerCase() }
}

export function encodeP2pPrefaceReply(reply: P2pPrefaceReply): string {
    return line(JSON.stringify(reply), 'The answer to the connect preface is too long')
}

/** Reads the sharer's answer to a preface. Throws ProtocolError for anything else. */
export function decodeP2pPrefaceReply(text: string): P2pPrefaceReply {
    const reply = parseLine(text, 'answer to the connect preface')
    if (reply.ok === true) {
        return { ok: true }
    }
    const code = P2P_ERROR_CODES.find((candidate) => candidate === reply.error)
    if (code === undefined) {
        throw new ProtocolError('The answer to the connect preface is neither ok nor a known error')
    }
    return { error: code }
}

function line(json: string, tooLong: string): string {
    const text = `${json}\n`
    if (utf8Length(text) > P2P_PREFACE_MAX_BYTES) {
        throw new ProtocolError(tooLong)
    }
    return text
}

function parseLine(text: string, what: string): Record<string, unknown> {
    if (utf8Length(text) > P2P_PREFACE_MAX_BYTES) {
        throw new ProtocolError(`The ${what} is too long`)
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(text)
    } catch {
        throw new ProtocolError(`The ${what} is not valid JSON`)
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new ProtocolError(`The ${what} must be a JSON object`)
    }
    return parsed as Record<string, unknown>
}

/** Bytes of the text in UTF-8, counted without platform APIs (the package runs on Node, Workers and in the browser). */
function utf8Length(text: string): number {
    let bytes = 0
    for (const character of text) {
        const code = character.codePointAt(0) ?? 0
        bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4
    }
    return bytes
}

/**
 * Flow control of a `hopwire connect` stream. HyperDHT streams have no receive
 * window: a sender that is faster than the reader on the other side would
 * fill that side's memory without bound. So each side tells the other how
 * many bytes of the stream it has read so far, and a sender never has more
 * than P2P_FLOW_WINDOW_BYTES unread on the other side. These messages travel
 * as encrypted datagrams next to the stream; the bytes of the stream itself
 * stay exactly what the spec describes (preface, then HTTP/1.1).
 */
export const P2P_FLOW_WINDOW_BYTES = 4 * 1024 * 1024

/**
 * `read`: the sender of the message has read this many bytes of the stream in
 * total. `probe`: a sender that waits for room asks for the count again
 * (datagrams can be lost).
 */
export type P2pFlowMessage = { read: number } | { probe: true }

export function encodeP2pFlowMessage(message: P2pFlowMessage): string {
    return JSON.stringify(message)
}

/** Reads a flow message. Throws ProtocolError for anything else. */
export function decodeP2pFlowMessage(text: string): P2pFlowMessage {
    if (text.length > 64) {
        throw new ProtocolError('The flow message is too long')
    }
    let parsed: unknown
    try {
        parsed = JSON.parse(text)
    } catch {
        throw new ProtocolError('The flow message is not valid JSON')
    }
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const message = parsed as Record<string, unknown>
        if (message.probe === true) {
            return { probe: true }
        }
        if (typeof message.read === 'number' && Number.isSafeInteger(message.read) && message.read >= 0) {
            return { read: message.read }
        }
    }
    throw new ProtocolError('The flow message is neither a read count nor a probe')
}
