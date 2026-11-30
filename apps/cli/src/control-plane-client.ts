import { RANDOM_SUBDOMAIN_PREFIX, isPlanName, isPublicKeyHex, isSubdomain, type PlanName } from '@hopwire/protocol'
import http from 'node:http'
import https from 'node:https'
import { TemporaryError, HopwireError } from './errors.js'
import { proxiedConnection, proxyFor, throughProxy, type OutboundProxy } from './outbound-proxy.js'
import { printable } from './output.js'
import { parseEdgeUrl } from './urls.js'

/**
 * The control plane as the CLI sees it: three requests with the API token of `hopwire login`, and the two of its
 * browser login, which have none yet. This is the only module that contacts the control plane. It is loaded for
 * `hopwire login`, for a public tunnel of a logged-in user and for --team, and for nothing else: private mode talks
 * to it only when --team (or p2p.team) asks for the keys of the team, and then sends nothing but the public key of
 * this machine.
 *
 * The control plane is outside the data path: it hands out a short-lived connect token that names one subdomain,
 * and the edge checks that token by its signature.
 */

/** 403 codes of a connect token whose sentence the control plane writes and the CLI prints as it is. */
const ACCOUNT_REFUSALS: readonly string[] = [
    'organisation_suspended',
    'name_not_in_plan',
    'email_not_verified',
    'terms_not_accepted',
]

/** 403 codes of the keys of a team whose sentence the control plane writes and the CLI prints as it is. */
const TEAM_REFUSALS: readonly string[] = ['team_plan_required', 'organisation_suspended']

/** 403 codes of a relay token whose sentence the control plane writes and the CLI prints as it is. */
const RELAY_REFUSALS: readonly string[] = [...TEAM_REFUSALS, 'team_key_not_registered']

/** Largest list of team keys that is read: about 15,000 keys. */
const MAX_TEAM_ANSWER_BYTES = 1024 * 1024

/** How long the control plane may take to answer. */
const REQUEST_TIMEOUT_MS = 15_000
/** Largest answer that is read unless a request says otherwise; a connect token answer has about 400 bytes. */
const MAX_ANSWER_BYTES = 64 * 1024
/** A release of the CLI as a connect token answer may name it. */
const RELEASE = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/
/** Longest connect token that is taken; the edge refuses longer ones unseen. */
const MAX_TOKEN_LENGTH = 4096
/** A custom domain as the control plane names it: lower case, at least three labels, no IP literal (phase 14) */
const CUSTOM_HOST = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?){2,}$/
const NUMERIC_TLD = /\.\d+$/
/** The statuses of a custom domain the control plane reports */
const DOMAIN_STATUSES: readonly CustomDomainStatus[] = [
    'pending_dns',
    'pending_certificate',
    'active',
    'failed',
    'offline_plan',
]

export type CustomDomainStatus = 'pending_dns' | 'pending_certificate' | 'active' | 'failed' | 'offline_plan'

/** A custom domain of the account, as GET /api/v1/me lists it. */
export interface CustomDomain {
    host: string
    subdomain: string
    status: CustomDomainStatus
}

export interface ConnectToken {
    /** Sent to the edge with the connect request; never printed */
    token: string
    /** The one subdomain the token allows */
    subdomain: string
    /**
     * The newest release of the CLI as the control plane names it with the token (MAJOR.MINOR.PATCH); null when it
     * names none or something that is no version. The CLI sends its own version nowhere (update-notice.ts)
     */
    latestVersion: string | null
    /** The custom hosts the token names (at most 5, valid hosts only); empty from a control plane before phase 14 */
    domains: string[]
}

/** The machines of a team, as POST /api/v1/team-keys answers. */
export interface TeamKeyList {
    /** The organisation the API token acts in; its name is text of the control plane */
    organisation: { id: string; name: string }
    /** The public keys (hex, lower case) of the machines its members registered, this one included */
    keys: string[]
}

/** A relay token, as POST /api/v1/relay-tokens answers (spec phase 12). */
export interface RelayToken {
    /** Sent to the edge with every relay socket; never printed */
    token: string
    /** Milliseconds it still counts, as the control plane said it, measured from when the answer arrived */
    expiresInMs: number
}

/** Who an API token belongs to, as GET /api/v1/me answers. */
export interface Account {
    email: string
    /** The organisation the token acts in; null from a control plane that does not say */
    organisation: { id: string; name: string } | null
    /** The plan of that organisation; null from a control plane that does not say */
    plan: PlanName | null
    /**
     * Origin of the edge that takes this control plane's connect tokens; null from a control plane that does not
     * say, or names one that is not a ws:// or wss:// origin (ws:// only on this machine)
     */
    edgeUrl: URL | null
    /** The custom domains of the organisation; empty from a control plane that does not say (phase 14) */
    customDomains: CustomDomain[]
}

export interface ControlPlaneClient {
    /** GET /api/v1/me: the account the API token belongs to, its organisation and that organisation's plan */
    me(signal?: AbortSignal): Promise<Account>
    /**
     * POST /api/v1/connect-tokens: a connect token for a subdomain the organisation has reserved, or with null for
     * the organisation's fixed t- URL. The answer names the subdomain; asking for it again is how a tunnel keeps its
     * public URL when its token is renewed.
     */
    connectToken(subdomain: string | null, signal?: AbortSignal): Promise<ConnectToken>
    /**
     * POST /api/v1/team-keys, what --team asks: registers the public key of this machine with the organisation of
     * the API token and resolves with the keys of all its members' machines. The organisation has to be on the Team
     * plan. A refusal throws a HopwireError, something that may pass a TemporaryError.
     */
    teamKeys(peerKey: string, signal?: AbortSignal): Promise<TeamKeyList>
    /**
     * POST /api/v1/relay-tokens, what --relay asks: a short-lived token for the relay sockets of the edge, for the key
     * this machine registered with teamKeys. Team plan only. A refusal throws a HopwireError, something that may
     * pass a TemporaryError.
     */
    relayToken(peerKey: string, signal?: AbortSignal): Promise<RelayToken>
}

export interface ControlPlaneOptions {
    /** Origin of the control plane */
    url: URL
    /** Never printed, not in errors either */
    apiToken: string
    timeoutMs?: number
}

export function createControlPlaneClient(options: ControlPlaneOptions): ControlPlaneClient {
    const { where, request, failure, malformed } = connect(options)

    return {
        async me(signal) {
            const { status, json } = await request('GET', '/api/v1/me', undefined, signal)
            if (status !== 200) {
                throw failure(status, 'the account of the token')
            }
            if (!isRecord(json) || typeof json.email !== 'string' || json.email === '') {
                throw malformed('the account of the token')
            }
            const organisation = json.organisation
            return {
                email: json.email,
                organisation:
                    isRecord(organisation) &&
                    typeof organisation.id === 'string' &&
                    typeof organisation.name === 'string' &&
                    organisation.name !== ''
                        ? { id: organisation.id, name: organisation.name }
                        : null,
                plan: isPlanName(json.plan) ? json.plan : null,
                edgeUrl: edgeOf(json.edgeUrl),
                customDomains: customDomainsOf(json.customDomains),
            }
        },

        async connectToken(subdomain, signal) {
            const { status, json } = await request(
                'POST',
                '/api/v1/connect-tokens',
                subdomain === null ? {} : { subdomain },
                signal
            )
            const code = isRecord(json) && typeof json.error === 'string' ? json.error : null
            if (status === 403 && code !== null && ACCOUNT_REFUSALS.includes(code)) {
                // The control plane says why in a sentence of its own: a suspension, a name beyond the plan, an
                // address not confirmed yet or terms not accepted yet (spec decision 111)
                throw new HopwireError(
                    `${controlPlaneMessage(json) ?? `The control plane at ${where} refused a connect token (403)`} (${code})`
                )
            }
            if (status === 403 && subdomain !== null && subdomain.startsWith(RANDOM_SUBDOMAIN_PREFIX)) {
                // The fixed URL is the organisation's for as long as the organisation exists
                throw new HopwireError(
                    `The control plane at ${where} no longer issues connect tokens for ${printable(subdomain)} (403); it is not the fixed URL of your organisation any more, so start the tunnel again.`
                )
            }
            if (status === 403 && subdomain !== null) {
                throw new HopwireError(
                    `Your organisation at ${where} has not reserved the subdomain ${printable(subdomain)} (403); reserve it on the Subdomains page there, or leave the subdomain out to use the fixed URL of your organisation.`
                )
            }
            if (status === 422 && subdomain !== null) {
                throw new HopwireError(
                    `The control plane at ${where} refused the subdomain ${printable(subdomain)} as malformed (422); use 3 to 63 lowercase letters, digits or hyphens.`
                )
            }
            if (status !== 200) {
                throw failure(status, 'a connect token')
            }
            if (
                !isRecord(json) ||
                typeof json.token !== 'string' ||
                typeof json.subdomain !== 'string' ||
                // The token goes into a header of the connect request
                !/^[\x21-\x7e]+$/.test(json.token) ||
                json.token.length > MAX_TOKEN_LENGTH ||
                !isSubdomain(json.subdomain) ||
                (subdomain !== null && json.subdomain !== subdomain)
            ) {
                throw malformed('a connect token')
            }
            return {
                token: json.token,
                subdomain: json.subdomain,
                latestVersion:
                    typeof json.latestCliVersion === 'string' && RELEASE.test(json.latestCliVersion)
                        ? json.latestCliVersion
                        : null,
                domains: hostsOf(json.domains),
            }
        },

        async teamKeys(peerKey, signal) {
            const { status, json } = await request(
                'POST',
                '/api/v1/team-keys',
                { peerKey },
                signal,
                MAX_TEAM_ANSWER_BYTES
            )
            const code = isRecord(json) && typeof json.error === 'string' ? json.error : null
            if (status === 403 && code !== null && TEAM_REFUSALS.includes(code)) {
                throw new HopwireError(
                    `${controlPlaneMessage(json) ?? `The control plane at ${where} refused the keys of your team (403)`} (${code})`
                )
            }
            if (status === 404) {
                throw new HopwireError(
                    `The control plane at ${where} offers no team-only sharing (404); share without --team and restrict access with --allow <pubkey> instead.`
                )
            }
            if (status !== 200) {
                throw failure(status, 'the keys of your team')
            }
            const organisation = isRecord(json) ? json.organisation : null
            if (
                !isRecord(json) ||
                !isRecord(organisation) ||
                typeof organisation.id !== 'string' ||
                typeof organisation.name !== 'string' ||
                organisation.name === '' ||
                !Array.isArray(json.keys) ||
                !(json.keys as unknown[]).every((key) => typeof key === 'string' && isPublicKeyHex(key))
            ) {
                throw malformed('the keys of your team')
            }
            return {
                organisation: { id: organisation.id, name: organisation.name },
                keys: (json.keys as string[]).map((key) => key.toLowerCase()),
            }
        },

        async relayToken(peerKey, signal) {
            const { status, json } = await request('POST', '/api/v1/relay-tokens', { peerKey }, signal)
            const code = isRecord(json) && typeof json.error === 'string' ? json.error : null
            if (status === 403 && code !== null && RELAY_REFUSALS.includes(code)) {
                throw new HopwireError(
                    `${controlPlaneMessage(json) ?? `The control plane at ${where} refused a relay token (403)`} (${code})`
                )
            }
            if (status === 404) {
                throw new HopwireError(
                    `The control plane at ${where} offers no relay (404); run the command without --relay.`
                )
            }
            if (status !== 200) {
                throw failure(status, 'a relay token')
            }
            const expiresIn = isRecord(json) ? json.expiresIn : null
            if (
                !isRecord(json) ||
                typeof json.token !== 'string' ||
                !/^[\x21-\x7e]+$/.test(json.token) ||
                json.token.length > MAX_TOKEN_LENGTH ||
                typeof expiresIn !== 'number' ||
                !Number.isInteger(expiresIn) ||
                expiresIn < 1
            ) {
                throw malformed('a relay token')
            }
            // A duration and not a time of day, so the clock of this machine does not matter; never above the
            // lifetime of a connect token, which the edge holds every token to
            return { token: json.token, expiresInMs: Math.min(expiresIn, 300) * 1000 }
        },
    }
}

/** A browser login as the control plane started it (POST /api/v1/cli-logins). */
export interface StartedLogin {
    /** The CLI's secret for asking whether the login was approved; never printed */
    deviceCode: string
    /** What the user types on the approval page, such as BCDF-GHJK */
    userCode: string
    /** How long the code can be approved */
    expiresInSeconds: number
    /** How often to ask */
    intervalSeconds: number
}

/** What asking for the token of a browser login answered while it is not refused. */
export type LoginPoll = { state: 'pending' } | { state: 'approved'; apiToken: string }

/** The browser login of `hopwire login`: two requests without an API token, the CLI has none yet. */
export interface LoginClient {
    /** POST /api/v1/cli-logins: a new login, with the code to show */
    start(signal?: AbortSignal): Promise<StartedLogin>
    /**
     * POST /api/v1/cli-logins/token: the new API token once a user approved the login, the only time it is handed
     * out; pending until then. A denied or expired login throws a HopwireError, a limit (429) a TemporaryError.
     */
    poll(deviceCode: string, signal?: AbortSignal): Promise<LoginPoll>
}

/** A device code as the control plane makes it */
const DEVICE_CODE = /^[0-9A-Za-z]{40}$/
/** A user code as the control plane shows it */
const USER_CODE = /^[A-Z]{4}-[A-Z]{4}$/
/** An API token as the control plane makes it */
const API_TOKEN = /^hw_[0-9A-Za-z]{40}$/

export function createLoginClient(options: { url: URL; timeoutMs?: number }): LoginClient {
    const { where, request, failure, malformed } = connect({ url: options.url, timeoutMs: options.timeoutMs })

    return {
        async start(signal) {
            const { status, json } = await request('POST', '/api/v1/cli-logins', {}, signal)
            if (status === 404) {
                throw new HopwireError(
                    `The control plane at ${where} offers no browser login (404); create an API token on its API tokens page and run hopwire login --token to paste it.`
                )
            }
            if (status !== 201) {
                throw failure(status, 'a browser login')
            }
            if (
                !isRecord(json) ||
                typeof json.deviceCode !== 'string' ||
                !DEVICE_CODE.test(json.deviceCode) ||
                typeof json.userCode !== 'string' ||
                !USER_CODE.test(json.userCode)
            ) {
                throw malformed('a browser login')
            }
            return {
                deviceCode: json.deviceCode,
                userCode: json.userCode,
                expiresInSeconds: seconds(json.expiresIn, 600, 60, 3600),
                intervalSeconds: seconds(json.interval, 5, 1, 60),
            }
        },

        async poll(deviceCode, signal) {
            const { status, json } = await request('POST', '/api/v1/cli-logins/token', { deviceCode }, signal)
            const code = isRecord(json) && typeof json.error === 'string' ? json.error : null
            if (status === 202) {
                return { state: 'pending' }
            }
            if (status === 403 && code === 'login_denied') {
                throw new HopwireError('The login was denied in the browser; nothing was stored.')
            }
            if (status === 410) {
                throw new HopwireError(
                    'The code expired before the CLI got its token, or was already used; run hopwire login again.'
                )
            }
            if (
                (status === 403 && code === 'organisation_suspended') ||
                (status === 409 && code === 'api_token_limit')
            ) {
                throw new HopwireError(
                    `${controlPlaneMessage(json) ?? `The control plane at ${where} refused the login (${status})`} (${code})`
                )
            }
            if (status !== 200) {
                throw failure(status, 'the token of the login')
            }
            if (!isRecord(json) || typeof json.token !== 'string' || !API_TOKEN.test(json.token)) {
                throw malformed('the token of the login')
            }
            return { state: 'approved', apiToken: json.token }
        },
    }
}

/** A whole number of seconds from an answer, the fallback when it is none, held between the bounds. */
function seconds(value: unknown, fallback: number, min: number, max: number): number {
    const number = typeof value === 'number' && Number.isInteger(value) ? value : fallback
    return Math.min(max, Math.max(min, number))
}

/** The requests of one control plane, with the API token when there is one, and the sentences for their failures. */
function connect(options: { url: URL; apiToken?: string; timeoutMs?: number }) {
    const where = options.url.origin
    const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS
    // HTTPS_PROXY / HTTP_PROXY and NO_PROXY; a proxy URL that cannot be used is refused before any request
    const proxy = proxyFor(options.url)

    /** One request; resolves with the status and the answer as JSON (null when it is none). */
    const request = async (
        method: 'GET' | 'POST',
        path: string,
        body: unknown,
        signal: AbortSignal | undefined,
        maxAnswerBytes = MAX_ANSWER_BYTES
    ): Promise<{ status: number; json: unknown }> => {
        signal?.throwIfAborted()
        const timeout = new AbortController()
        const timer = setTimeout(() => timeout.abort(), timeoutMs)
        const stop = (): void => timeout.abort()
        signal?.addEventListener('abort', stop, { once: true })
        const headers: Record<string, string> = {
            accept: 'application/json',
            ...(options.apiToken === undefined ? {} : { authorization: `Bearer ${options.apiToken}` }),
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        }
        const payload = body === undefined ? undefined : JSON.stringify(body)
        try {
            if (proxy !== null) {
                return await requestThroughProxy(
                    proxy,
                    new URL(path, options.url),
                    method,
                    headers,
                    payload,
                    timeout.signal,
                    maxAnswerBytes
                )
            }
            const response = await fetch(new URL(path, options.url), {
                method,
                headers,
                body: payload,
                // The API token is never carried on to another address
                redirect: 'manual',
                signal: timeout.signal,
            })
            return { status: response.status, json: await readJson(response, maxAnswerBytes) }
        } catch (error) {
            // Stopped by the caller: that is its own reason, not a failure of the control plane
            signal?.throwIfAborted()
            throw new TemporaryError(
                `The control plane at ${where} cannot be reached${throughProxy(proxy)} (${timeout.signal.aborted ? 'TIMEOUT' : networkCode(error)}); check its URL, your connection${proxy === null ? '' : ', the proxy'} and that it is running.`
            )
        } finally {
            clearTimeout(timer)
            signal?.removeEventListener('abort', stop)
        }
    }

    /** The sentence for an answer that is not the one asked for, whatever the request was. */
    const failure = (status: number, what: string): HopwireError => {
        if (status === 401) {
            return new HopwireError(
                `The control plane at ${where} does not accept the API token (401): it is unknown or was revoked; create a new one there and run hopwire login again.`
            )
        }
        if (status === 429) {
            return new TemporaryError(
                `The control plane at ${where} limits how often ${what} can be asked for (429); wait a minute and try again.`
            )
        }
        if (status === 503) {
            return new TemporaryError(
                `The control plane at ${where} cannot answer right now (503); try again later, and tell its operator when it stays that way.`
            )
        }
        if (status >= 500) {
            return new TemporaryError(`The control plane at ${where} failed with status ${status}; try again later.`)
        }
        return new HopwireError(
            `The control plane at ${where} answered ${status} instead of ${what}; check that the URL is the one of a Hopwire control plane.`
        )
    }

    const malformed = (what: string): HopwireError =>
        new HopwireError(
            `The control plane at ${where} did not answer with ${what}; check that the URL is the one of a Hopwire control plane and that it matches this version of the CLI.`
        )

    return { where, request, failure, malformed }
}

/**
 * One request through an HTTP proxy (CONNECT, then TLS to the control plane), answered like the fetch path: the
 * status and the answer as JSON, null when it is not JSON or longer than maxBytes. Redirects are not followed, so
 * the API token never goes to another address.
 */
function requestThroughProxy(
    proxy: OutboundProxy,
    url: URL,
    method: string,
    headers: Record<string, string>,
    payload: string | undefined,
    signal: AbortSignal,
    maxBytes: number
): Promise<{ status: number; json: unknown }> {
    return new Promise((resolve, reject) => {
        const send = url.protocol === 'https:' ? https.request : http.request
        const request = send(url, {
            method,
            headers:
                payload === undefined ? headers : { ...headers, 'content-length': String(Buffer.byteLength(payload)) },
            createConnection: proxiedConnection(proxy, url) as unknown as http.RequestOptions['createConnection'],
            signal,
        })
        request.once('error', reject)
        request.once('response', (response) => {
            const chunks: Buffer[] = []
            let length = 0
            let tooLong = false
            response.on('data', (chunk: Buffer) => {
                length += chunk.length
                if (length > maxBytes) {
                    tooLong = true
                    response.destroy()
                    resolve({ status: response.statusCode ?? 0, json: null })
                    return
                }
                chunks.push(chunk)
            })
            response.once('error', (error) => {
                if (!tooLong) {
                    reject(error)
                }
            })
            response.once('end', () => {
                let json: unknown
                try {
                    json = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
                } catch {
                    json = null
                }
                resolve({ status: response.statusCode ?? 0, json })
            })
        })
        request.end(payload)
    })
}

/** The answer as JSON, null when it is not JSON or longer than anything the control plane sends. */
async function readJson(response: Response, maxBytes: number): Promise<unknown> {
    if (response.body === null) {
        return null
    }
    const chunks: Uint8Array[] = []
    let length = 0
    const reader = response.body.getReader()
    for (;;) {
        const { done, value } = await reader.read()
        if (done) {
            break
        }
        length += value.length
        if (length > maxBytes) {
            await reader.cancel().catch(() => {})
            return null
        }
        chunks.push(value)
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
    } catch {
        return null
    }
}

/** The `message` of an API error, one line of printable text, null when there is none. */
function controlPlaneMessage(json: unknown): string | null {
    if (!isRecord(json) || typeof json.message !== 'string') {
        return null
    }
    const message = printable(json.message.trim()).slice(0, 400)
    return message === '' ? null : message.replace(/\.$/, '')
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** The code of what kept a request from being answered; fetch wraps it as the cause of its own error. */
function networkCode(error: unknown): string {
    for (const candidate of [error, error instanceof Error ? error.cause : undefined]) {
        if (
            typeof candidate === 'object' &&
            candidate !== null &&
            'code' in candidate &&
            typeof candidate.code === 'string'
        ) {
            return candidate.code
        }
    }
    return 'UNKNOWN'
}

/** The edge a control plane names, null unless it is a ws:// or wss:// origin (ws:// only for a loopback host). */
function edgeOf(value: unknown): URL | null {
    if (typeof value !== 'string') {
        return null
    }
    const url = parseEdgeUrl(value.trim())
    return url instanceof URL ? url : null
}

/** The hosts of a connect token answer: the valid ones, at most 5; anything else is ignored. */
function hostsOf(value: unknown): string[] {
    if (!Array.isArray(value)) {
        return []
    }
    const hosts = (value as unknown[]).filter((host): host is string => typeof host === 'string' && isCustomHost(host))
    return [...new Set(hosts)].slice(0, 5)
}

/** The custom domains of GET /api/v1/me: entries that are not a valid host with a known status are left out. */
function customDomainsOf(value: unknown): CustomDomain[] {
    if (!Array.isArray(value)) {
        return []
    }
    const found: CustomDomain[] = []
    for (const entry of value as unknown[]) {
        if (
            isRecord(entry) &&
            typeof entry.host === 'string' &&
            isCustomHost(entry.host) &&
            typeof entry.subdomain === 'string' &&
            isSubdomain(entry.subdomain) &&
            DOMAIN_STATUSES.includes(entry.status as CustomDomainStatus)
        ) {
            found.push({ host: entry.host, subdomain: entry.subdomain, status: entry.status as CustomDomainStatus })
        }
    }
    return found
}

function isCustomHost(host: string): boolean {
    return host.length <= 253 && CUSTOM_HOST.test(host) && !NUMERIC_TLD.test(host)
}
