/** Largest part of a request or response body that is copied into the traffic log. Proxying is not limited by it. */
export const BODY_CAPTURE_LIMIT_BYTES = 2 * 1024 * 1024

/** Time the edge waits for `http_response_start` before it answers 504. */
export const EDGE_RESPONSE_TIMEOUT_MS = 30_000

/** Size of one body chunk inside a frame, before Base64. */
export const CHUNK_SIZE_BYTES = 64 * 1024

/**
 * Bytes of one body a sender on the edge socket may have on the way without an acknowledgement. It bounds what the
 * edge's tunnel object holds for a slow public client and what the CLI holds for a slow local service, per request.
 */
export const FLOW_WINDOW_BYTES = 1024 * 1024

/** A receiver acknowledges at the latest after this many bytes were taken since its last acknowledgement. */
export const FLOW_ACK_BYTES = FLOW_WINDOW_BYTES / 4

/** The inspector never binds to anything else. */
export const INSPECTOR_HOST = '127.0.0.1'
export const INSPECTOR_DEFAULT_PORT = 4040

/** Loopback port of the entry point when --listen is not given. */
export const LOCAL_ENTRY_DEFAULT_PORT = 4041

/** Pause between two comment lines on the inspector's event stream. */
export const INSPECTOR_HEARTBEAT_INTERVAL_MS = 15_000

/** Pause between two `ping` text frames the CLI sends on the edge socket. */
export const KEEPALIVE_INTERVAL_MS = 25_000

/** Keepalive text frames; the edge answers them through the socket's automatic response. */
export const KEEPALIVE_PING = 'ping'
export const KEEPALIVE_PONG = 'pong'

/**
 * On the answer to the connect request: the text this socket's keepalive uses. The CLI pings with
 * `ping <value>` and is answered `pong <value>`. The value is made up by the edge for every connection, so no
 * message of a public client's WebSocket can be the same text and be answered by the edge instead of travelling on.
 * Without the header the plain KEEPALIVE_PING / KEEPALIVE_PONG are used.
 */
export const KEEPALIVE_HEADER = 'Hopwire-Keepalive'

/** The keepalive texts of a socket whose edge sent KEEPALIVE_HEADER with this value. */
export function keepaliveTexts(value: string | null): { ping: string; pong: string } {
    return value === null
        ? { ping: KEEPALIVE_PING, pong: KEEPALIVE_PONG }
        : { ping: `${KEEPALIVE_PING} ${value}`, pong: `${KEEPALIVE_PONG} ${value}` }
}

/** Pings in a row without a pong after which the CLI gives the socket up and reconnects. */
export const KEEPALIVE_MISSED_PONGS = 2

/** Wait before a reconnect: doubles from `initial` to at most `max`, with jitter. */
export const RECONNECT_BACKOFF_MS = { initial: 500, max: 30_000 } as const

/** Path of the WebSocket upgrade the CLI opens at the edge, on any host. */
export const EDGE_CONNECT_PATH = '/_hopwire/connect'

/** Close codes of the edge socket. */
export const CLOSE_CODE_REPLACED = 4000
export const CLOSE_CODE_TOKEN_EXPIRED = 4001
/** The plan closes a tunnel that had no request for its idle time (Free: 24 hours); the CLI does not reconnect */
export const CLOSE_CODE_IDLE = 4002
/** An operator blocked the subdomain or a custom host of the tunnel at the edge (open 62d); the CLI does not reconnect */
export const CLOSE_CODE_BLOCKED = 4003

/**
 * Path on the edge's own host (not on a tunnel host) where the control plane asks for the usage numbers of its
 * organisations: POST with a usage token, see USAGE_TOKEN_AUDIENCE.
 */
export const EDGE_USAGE_PATH = '/_hopwire/usage'

/**
 * Path on the edge's own host (never on a tunnel or custom host) where the control plane asks the edge to issue,
 * report or drop the certificate of a custom domain (spec phase 14): POST with a certificates token, see
 * CERTIFICATES_TOKEN_AUDIENCE.
 */
export const EDGE_CERTIFICATES_PATH = '/_hopwire/certificates'

/**
 * Path on the edge's own host (never on a tunnel or custom host) where the control plane's admin panel reads the
 * node's own numbers (uptime, connected tunnels, responses of the last hour): GET with a stats token, see
 * STATS_TOKEN_AUDIENCE. Counts only, no host, organisation or content.
 */
export const EDGE_STATS_PATH = '/_hopwire/stats'

/**
 * Path on the edge's own host (never on a tunnel or custom host) where the control plane's admin panel hands the edge
 * the whole list of blocked subdomains and hosts (open 62d): POST with a blocked token, see BLOCKED_TOKEN_AUDIENCE.
 */
export const EDGE_BLOCKED_PATH = '/_hopwire/blocked'

/**
 * On the answer to the connect request of a tunnel with a plan: today's usage of its organisation, JSON
 * (UsageSnapshot). Not sent for the dev token, which has no plan.
 */
export const USAGE_HEADER = 'Hopwire-Usage'

/** Path on a tunnel host behind the "Continue" link of the warning page; `to` names the path to go on to. */
export const WARNING_CONTINUE_PATH = '/_hopwire/continue'

/** Cookie the edge sets on a tunnel host once a browser continued past the warning page; never forwarded. */
export const WARNING_COOKIE = 'hopwire_warning_ack'

/** How long a browser that continued is not shown the warning page again: 7 days. */
export const WARNING_COOKIE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60

/** Local development: names the subdomain of a public request when the host is localhost or 127.0.0.1. */
export const SUBDOMAIN_HEADER = 'Hopwire-Subdomain'

/** Sent with the connect request when the service has auth.basic: Base64 of user:password. */
export const BASIC_AUTH_HEADER = 'Hopwire-Basic-Auth'

/** On the answer to the connect request: the URL under which the edge serves the subdomain. */
export const PUBLIC_URL_HEADER = 'Hopwire-Public-Url'

/**
 * On the answer to the connect request when the token expires: the milliseconds until then. A duration and not a
 * time of day, so the clock of the CLI's machine does not matter.
 */
export const TOKEN_EXPIRES_IN_HEADER = 'Hopwire-Token-Expires-In'

/** Issuer (`iss`) of the connect tokens the control plane signs. */
export const CONNECT_TOKEN_ISSUER = 'hopwire-control-plane'

/** Audience (`aud`) of a connect token; the edge takes it only at EDGE_CONNECT_PATH and in token_renew. */
export const CONNECT_TOKEN_AUDIENCE = 'hopwire-edge-connect'

/** Audience (`aud`) of a usage token, signed with the same key; the edge takes it only at EDGE_USAGE_PATH. */
export const USAGE_TOKEN_AUDIENCE = 'hopwire-edge-usage'

/** Audience (`aud`) of a certificates token, signed with the same key; the edge takes it only at EDGE_CERTIFICATES_PATH. */
export const CERTIFICATES_TOKEN_AUDIENCE = 'hopwire-edge-certs'

/** Audience (`aud`) of a stats token, signed with the same key; the edge takes it only at EDGE_STATS_PATH. */
export const STATS_TOKEN_AUDIENCE = 'hopwire-edge-stats'

/** Audience (`aud`) of a blocked token, signed with the same key; the edge takes it only at EDGE_BLOCKED_PATH. */
export const BLOCKED_TOKEN_AUDIENCE = 'hopwire-edge-blocked'

/** Most custom domains one connect token names in its `dom` claim (spec phase 14: 5 on Team). */
export const CUSTOM_DOMAINS_PER_TOKEN = 5

/** Seconds a connect token is valid. */
export const CONNECT_TOKEN_TTL_SECONDS = 300

/** Names nobody can reserve. */
export const RESERVED_SUBDOMAINS = ['www', 'api', 'app', 'edge', 'admin', 'mail', 'status', 'docs', 'hopwire'] as const

/** Project config of `hopwire up`: the file looked for in the working directory, and the one version of its format. */
export const HOPWIRE_YAML_FILE = 'hopwire.yaml'
export const HOPWIRE_YAML_VERSION = 1
