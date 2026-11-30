import { randomBytes, type webcrypto } from 'node:crypto'
import { once } from 'node:events'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomSubdomain } from '@hopwire/protocol'

/** What the fake control plane saw of one request. */
export interface ControlPlaneRequest {
    method: string
    path: string
    authorization: string | undefined
    headers: http.IncomingHttpHeaders
    body: string
}

export interface FakeAccount {
    email: string
    userId: string
    /** The organisation the API token acts in */
    organisationId: string
    organisationName: string
    plan: 'free' | 'pro' | 'team'
    /** The limits signed into the connect tokens (claim lim) */
    limits: Record<string, number | boolean>
    /** The fixed t- URL of the organisation, the name of every connect token asked for without one */
    fixedUrl: string
    /** Subdomains the organisation has reserved */
    subdomains: Set<string>
    /** Reserved names the plan has no room for: their connect tokens are refused with name_not_in_plan */
    offline: Set<string>
    suspended: boolean
}

/** The limits of the Free plan as the control plane signs them (config/hopwire.php). */
export const FREE_LIMITS = {
    requestsPerDay: 2000,
    bytesPerDay: 200_000_000,
    inflightMsPerDay: 1_200_000,
    tunnelsOnline: 1,
    responseMs: 300_000,
    idleMs: 86_400_000,
    warningPage: true,
}

/** The limits of the Pro plan; requestsPerDay is the hard stop. */
export const PRO_LIMITS = {
    requestsPerDay: 30_000,
    bytesPerDay: 2_000_000_000,
    inflightMsPerDay: 18_000_000,
    tunnelsOnline: 3,
    responseMs: 1_800_000,
    idleMs: 0,
    warningPage: false,
}

/** An API token in the format of the control plane; `seed` makes it recognisable in a test. */
export function apiToken(seed: string): string {
    return `hw_${seed
        .replace(/[^0-9A-Za-z]/g, '')
        .padEnd(40, '0')
        .slice(0, 40)}`
}

/**
 * The API of the control plane as the Laravel application answers it (routes/api.php): GET /api/v1/me and
 * POST /api/v1/connect-tokens behind a Bearer API token, errors as { error, message }. With a signing key the connect
 * tokens are real ones the edge accepts, with the claims of phase 8: audience, organisation, plan and limits. A
 * request without a name gets the fixed URL of the organisation. POST /api/v1/team-keys stores the peer key of the
 * token and lists the keys of the working tokens of its organisation, for an organisation on the Team plan.
 */
export class FakeControlPlane {
    readonly requests: ControlPlaneRequest[] = []
    /** API token to account; a token that is not in here is unknown */
    readonly accounts = new Map<string, FakeAccount>()
    readonly revoked = new Set<string>()
    /** Lifetime of the connect tokens issued */
    ttlSeconds = 300
    /** Answers a request instead of the API when it returns something; `hang` never answers */
    override:
        | ((
              request: ControlPlaneRequest
          ) => { status: number; body?: string; headers?: Record<string, string> } | 'hang' | null)
        | null = null
    /** Connect tokens issued so far */
    issuedTokens = 0
    /** The peer key each API token registered with --team (POST /api/v1/team-keys) */
    readonly peerKeys = new Map<string, string>()
    /** Relay tokens issued so far (POST /api/v1/relay-tokens, --relay) */
    relayTokensIssued = 0
    /** The edge GET /api/v1/me names (as the Laravel API does); null leaves it out, like a control plane before it */
    edgeUrl: string | null = null
    /** The newest CLI release every connect token answer names (latestCliVersion); undefined leaves the field out */
    latestCliVersion: unknown = undefined
    /** The `domains` of every connect token answer; undefined leaves the field out, like a control plane before phase 14 */
    domains: unknown = undefined
    /** The `customDomains` of GET /api/v1/me; undefined leaves the field out */
    customDomains: unknown = undefined
    url = ''
    private readonly server: http.Server

    constructor(private readonly signingKey?: webcrypto.CryptoKey) {
        this.server = http.createServer((req, res) => {
            const chunks: Buffer[] = []
            req.on('data', (chunk: Buffer) => chunks.push(chunk))
            req.on('end', () => {
                const request: ControlPlaneRequest = {
                    method: req.method ?? '',
                    path: req.url ?? '',
                    authorization: req.headers.authorization,
                    headers: req.headers,
                    body: Buffer.concat(chunks).toString('utf8'),
                }
                this.requests.push(request)
                void this.answer(request).then((answer) => {
                    if (answer === 'hang') {
                        return
                    }
                    res.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers })
                    res.end(answer.body ?? '')
                })
            })
        })
    }

    /**
     * Registers an account with an API token and the subdomains its organisation has reserved; its organisation is
     * on Pro unless `options` say otherwise (a Free organisation has no reserved names in the control plane).
     */
    account(
        token: string,
        email: string,
        subdomains: string[] = [],
        options: Partial<
            Pick<FakeAccount, 'plan' | 'limits' | 'organisationName' | 'suspended' | 'organisationId'>
        > = {}
    ): FakeAccount {
        const number = this.accounts.size + 1
        const plan = options.plan ?? 'pro'
        const account: FakeAccount = {
            email,
            userId: `user-${number}`,
            organisationId: options.organisationId ?? `org-${number}-${randomBytes(4).toString('hex')}`,
            organisationName: options.organisationName ?? `${email.split('@')[0] ?? email}'s organisation`,
            plan,
            limits: options.limits ?? (plan === 'free' ? FREE_LIMITS : PRO_LIMITS),
            fixedUrl: randomSubdomain(randomBytes(12)),
            subdomains: new Set(subdomains),
            offline: new Set<string>(),
            suspended: options.suspended ?? false,
        }
        this.accounts.set(token, account)
        return account
    }

    async start(): Promise<string> {
        this.server.listen(0, '127.0.0.1')
        await once(this.server, 'listening')
        this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
        return this.url
    }

    async stop(): Promise<void> {
        this.server.closeAllConnections()
        this.server.close()
        await once(this.server, 'close')
    }

    private async answer(
        request: ControlPlaneRequest
    ): Promise<{ status: number; body?: string; headers?: Record<string, string> } | 'hang'> {
        const overridden = this.override?.(request) ?? null
        if (overridden !== null) {
            return overridden
        }
        const error = (status: number, code: string, message: string) => ({
            status,
            body: JSON.stringify({ error: code, message }),
        })

        const token = /^Bearer (.+)$/.exec(request.authorization ?? '')?.[1]
        const account = token === undefined || this.revoked.has(token) ? undefined : this.accounts.get(token)
        if (account === undefined) {
            return error(401, 'unauthenticated', 'This API token is missing, unknown or revoked.')
        }

        if (request.method === 'GET' && request.path === '/api/v1/me') {
            return {
                status: 200,
                body: JSON.stringify({
                    email: account.email,
                    organisation: { id: account.organisationId, name: account.organisationName },
                    plan: account.plan,
                    ...(this.edgeUrl === null ? {} : { edgeUrl: this.edgeUrl }),
                    ...(this.customDomains === undefined ? {} : { customDomains: this.customDomains }),
                }),
            }
        }
        if (request.method === 'POST' && request.path === '/api/v1/connect-tokens') {
            const body = JSON.parse(request.body === '' ? '{}' : request.body) as { subdomain?: string | null }
            if (account.suspended) {
                return error(
                    403,
                    'organisation_suspended',
                    'Your organisation is suspended, so it cannot open public tunnels. Its owner has been told why by email.'
                )
            }
            const subdomain = body.subdomain ?? account.fixedUrl
            if (subdomain !== account.fixedUrl && !account.subdomains.has(subdomain)) {
                return error(403, 'subdomain_not_reserved', 'This subdomain is not reserved by your organisation.')
            }
            if (account.offline.has(subdomain)) {
                return error(
                    403,
                    'name_not_in_plan',
                    "This name is still your organisation's, but its current plan has no room for it, so it is offline. Use the fixed URL, release one of the names that are online (the oldest offline name then comes back) or move to a plan with more names."
                )
            }
            const expires = Math.floor(Date.now() / 1000) + this.ttlSeconds
            this.issuedTokens++
            return {
                status: 200,
                body: JSON.stringify({
                    token: await this.sign({
                        iss: 'hopwire-control-plane',
                        aud: 'hopwire-edge-connect',
                        sub: account.userId,
                        org: account.organisationId,
                        exp: expires,
                        sd: subdomain,
                        plan: account.plan,
                        lim: account.limits,
                    }),
                    subdomain,
                    expiresAt: new Date(expires * 1000).toISOString(),
                    ...(this.latestCliVersion === undefined ? {} : { latestCliVersion: this.latestCliVersion }),
                    ...(this.domains === undefined ? {} : { domains: this.domains }),
                }),
            }
        }
        if (request.method === 'POST' && request.path === '/api/v1/team-keys') {
            const body = JSON.parse(request.body === '' ? '{}' : request.body) as { peerKey?: unknown }
            if (account.suspended) {
                return error(403, 'organisation_suspended', 'Your organisation is suspended.')
            }
            if (account.plan !== 'team') {
                return error(
                    403,
                    'team_plan_required',
                    'Sharing with your team only (--team) needs the Team plan, and the organisation of this API token is on another one.'
                )
            }
            if (typeof body.peerKey !== 'string' || !/^[0-9a-f]{64}$/i.test(body.peerKey)) {
                return { status: 422, body: JSON.stringify({ message: 'The peer key is malformed.' }) }
            }
            this.peerKeys.set(token ?? '', body.peerKey.toLowerCase())
            return {
                status: 200,
                body: JSON.stringify({
                    organisation: { id: account.organisationId, name: account.organisationName },
                    keys: this.teamKeysOf(account.organisationId),
                }),
            }
        }
        if (request.method === 'POST' && request.path === '/api/v1/relay-tokens') {
            const body = JSON.parse(request.body === '' ? '{}' : request.body) as { peerKey?: unknown }
            if (account.suspended) {
                return error(403, 'organisation_suspended', 'Your organisation is suspended.')
            }
            if (account.plan !== 'team') {
                return error(
                    403,
                    'team_plan_required',
                    'Sharing with your team only (--team) needs the Team plan, and the organisation of this API token is on another one.'
                )
            }
            if (typeof body.peerKey !== 'string' || !/^[0-9a-f]{64}$/i.test(body.peerKey)) {
                return { status: 422, body: JSON.stringify({ message: 'The peer key is malformed.' }) }
            }
            const key = body.peerKey.toLowerCase()
            if (this.peerKeys.get(token ?? '') !== key) {
                return error(
                    403,
                    'team_key_not_registered',
                    'This machine has not registered its key with your team yet.'
                )
            }
            const expires = Math.floor(Date.now() / 1000) + this.ttlSeconds
            this.relayTokensIssued++
            return {
                status: 200,
                body: JSON.stringify({
                    token: await this.sign(
                        {
                            iss: 'hopwire-control-plane',
                            aud: 'hopwire-relay',
                            sub: account.userId,
                            org: account.organisationId,
                            plan: account.plan,
                            key,
                            exp: expires,
                        },
                        'hopwire-relay+jwt'
                    ),
                    expiresAt: new Date(expires * 1000).toISOString(),
                    expiresIn: this.ttlSeconds,
                }),
            }
        }
        return { status: 404, body: JSON.stringify({ message: 'Not found' }) }
    }

    /** The keys the working tokens of an organisation registered, each once and in order. */
    teamKeysOf(organisationId: string): string[] {
        const keys = new Set<string>()
        for (const [token, key] of this.peerKeys) {
            if (!this.revoked.has(token) && this.accounts.get(token)?.organisationId === organisationId) {
                keys.add(key)
            }
        }
        return [...keys].sort()
    }

    /** A compact JWT like SodiumConnectTokenSigner makes them; without a key a token no edge accepts. */
    private async sign(claims: Record<string, unknown>, typ = 'JWT'): Promise<string> {
        const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
        const signingInput = `${encode({ alg: 'EdDSA', typ })}.${encode(claims)}`
        if (this.signingKey === undefined) {
            return `${signingInput}.unsigned-${this.issuedTokens}`
        }
        const signature = await crypto.subtle.sign('Ed25519', this.signingKey, Buffer.from(signingInput))
        return `${signingInput}.${Buffer.from(signature).toString('base64url')}`
    }
}
