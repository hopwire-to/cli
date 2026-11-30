import { ProtocolError } from './frames.js'
import { isPublicKeyHex } from './p2p.js'

/**
 * The relay for strict networks (spec phase 12, decision 136): with --relay on the Team plan, private mode goes
 * through the edge when no direct connection comes about. Both CLIs open a WebSocket to the edge; the edge pairs a
 * dial with a listener of the same organisation and pipes the bytes. Over the pipe both CLIs run the same Noise
 * handshake as on the DHT path, so the edge passes on bytes it cannot read.
 *
 * - The sharer keeps a listen socket (RELAY_LISTEN_PATH) open for its topics: the public key of its machine (what
 *   `hopwire connect` dials) and the discovery key of its traffic log (what `hopwire watch` dials).
 * - A peer opens a dial socket (RELAY_DIAL_PATH?target=<topic>). The edge tells the listener (a dial message), the
 *   listener opens an accept socket (RELAY_ACCEPT_PATH?dial=<id>), and the edge tells the dialer it is paired. From
 *   then on every binary message of one side is the next binary message of the other.
 * - Every socket carries a relay token of the control plane (Authorization: Bearer), audience RELAY_TOKEN_AUDIENCE.
 */

/** The sharer's socket: `?topic=<hex>` once per topic. */
export const RELAY_LISTEN_PATH = '/_hopwire/relay/listen'
/** A peer's socket: `?target=<hex>`, the topic it wants to reach. */
export const RELAY_DIAL_PATH = '/_hopwire/relay/dial'
/** The sharer's answer to one dial: `?dial=<id>`, the id of the dial message. */
export const RELAY_ACCEPT_PATH = '/_hopwire/relay/accept'

/** Audience (`aud`) of a relay token; the edge takes it only on the relay paths, and nowhere else takes it. */
export const RELAY_TOKEN_AUDIENCE = 'hopwire-relay'

/** Topics one listen socket may name: the machine key and the discovery key of the log, with room to spare. */
export const RELAY_MAX_TOPICS = 4

/** How long the edge holds a dial for the listener to accept it. */
export const RELAY_DIAL_TIMEOUT_MS = 10_000

/** A pipe without a byte in either direction for this long is closed. */
export const RELAY_IDLE_TIMEOUT_MS = 10 * 60_000

/** Bytes waiting to go out on one side of a pipe above which the edge stops reading the other side. */
export const RELAY_BACKPRESSURE_BYTES = 1024 * 1024

/** Largest binary message on a relay socket; the CLI sends at most RELAY_CHUNK_BYTES of data in one. */
export const RELAY_MESSAGE_MAX_BYTES = 256 * 1024
export const RELAY_CHUNK_BYTES = 64 * 1024

/** Pipes one organisation may have open at once, unless the edge is configured otherwise (RELAY_PIPES_PER_ORG). */
export const RELAY_PIPES_PER_ORG_DEFAULT = 20

/** Relayed bytes per organisation and UTC day on the Team plan, unless configured otherwise (provisional). */
export const RELAY_BYTES_PER_DAY_DEFAULT = 20_000_000_000

/** Close codes of relay sockets. */
export const RELAY_CLOSE = {
    /** The token of a listener expired; the CLI comes back with a new one */
    tokenExpired: 4001,
    /** A pipe had no byte for RELAY_IDLE_TIMEOUT_MS */
    idle: 4009,
    /** A limit of the organisation: open pipes or relayed bytes of the day; the reason names which */
    limit: 4029,
    /** Nobody of the organisation listens on the topic of a dial */
    noListener: 4404,
    /** The listener did not accept a dial in time */
    dialTimeout: 4408,
} as const

/** The reasons of a RELAY_CLOSE.limit close. */
export const RELAY_LIMIT_REASONS = ['relay_pipes', 'relay_bytes'] as const
export type RelayLimitReason = (typeof RELAY_LIMIT_REASONS)[number]

/**
 * A text message of the edge on a relay socket: `dial` on a listen socket (a peer wants a topic; answer with an
 * accept socket for `dial`), `paired` on a dial socket (from here on the socket is the pipe).
 */
export type RelayControlMessage = { type: 'dial'; dial: string; topic: string } | { type: 'paired' }

/** What a dial id looks like: 32 hexadecimal characters the edge made up. */
const DIAL_ID = /^[0-9a-f]{32}$/

export function isRelayDialId(value: string): boolean {
    return DIAL_ID.test(value)
}

/** A topic as the relay takes it: a public key or discovery key as 64 hexadecimal characters, lower case. */
export function isRelayTopic(value: string): boolean {
    return isPublicKeyHex(value) && value === value.toLowerCase()
}

export function encodeRelayControl(message: RelayControlMessage): string {
    return JSON.stringify(message)
}

/** Reads a control message of the edge. Throws ProtocolError for anything else. */
export function decodeRelayControl(text: string): RelayControlMessage {
    let value: unknown
    try {
        value = JSON.parse(text)
    } catch {
        throw new ProtocolError('A relay control message is not JSON')
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new ProtocolError('A relay control message is not an object')
    }
    const message = value as Record<string, unknown>
    if (message.type === 'paired') {
        return { type: 'paired' }
    }
    if (
        message.type === 'dial' &&
        typeof message.dial === 'string' &&
        isRelayDialId(message.dial) &&
        typeof message.topic === 'string' &&
        isRelayTopic(message.topic)
    ) {
        return { type: 'dial', dial: message.dial, topic: message.topic }
    }
    throw new ProtocolError('Unknown relay control message')
}

/**
 * The first byte of every binary message between two CLIs on a pipe. The edge never looks at it: it passes whole
 * messages on.
 */
export const RELAY_FRAME = {
    /** The rest is bytes of the encrypted stream */
    data: 0,
    /** The rest is one encrypted datagram next to the stream (the flow control of hopwire connect) */
    datagram: 1,
    /** The sender will send no more stream bytes */
    end: 2,
} as const
