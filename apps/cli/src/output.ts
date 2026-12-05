import path from 'node:path'
import type { CapturedExchange, MeteredSnapshot, UsageMeter, UsageSnapshot } from '@hopwire/protocol'
import type { TeamEvent } from './team-keys.js'

/** The claim of private mode, word for word as the spec has it. */
const PRIVATE_CLAIM = 'no account, no servers of ours, end-to-end encrypted between you and the teammates you choose'

/** First line of every tunnel: nothing is announced and nobody can connect. */
export const MODE_LOCAL = 'Mode         private (local only, no network connection beyond loopback)'

/** First line of every tunnel that talks to teammates over Holepunch. */
export const MODE_P2P = `Mode         private (direct P2P: ${PRIVATE_CLAIM})`

/**
 * First line of a tunnel shared with --team. "No account, no servers of ours" is not said of it: the list of who is
 * let in comes from the control plane of the user's account. The traffic still passes no server.
 */
export const MODE_P2P_TEAM =
    'Mode         private (direct P2P with your team only: end-to-end encrypted, your traffic passes no server; the control plane of your account names the keys of the team)'

/**
 * The mode line once a connection goes through the relay (--relay, Team plan, spec decision 136): neither "no account,
 * no servers of ours" nor "your traffic passes no server" is said of it.
 */
export const MODE_P2P_RELAYED =
    'Mode         private, relayed (P2P with your team through the relay of the Hopwire edge: end-to-end encrypted, the edge passes on bytes it cannot read; the control plane of your account names the keys of the team)'

/** The line of a sharer with --relay: what the relay is for and what the edge sees of it. */
export function relayLine(edgeUrl: URL, problem: string | null): string {
    return problem === null
        ? `Relay        on: teammates without a direct connection reach this machine through the edge at ${edgeUrl.origin}; the edge sees addresses, your organisation, keys and byte counts, never content`
        : `Relay        not connected yet (${problem}); trying again, direct P2P works meanwhile`
}

/**
 * The line of a sharer whose announcement no DHT node answered: the network drops the DHT's UDP, so teammates will not
 * find this machine over P2P. What to do depends on what it already runs with.
 */
export function dhtUnreachableLine(options: { team: boolean; relay: boolean; yaml?: boolean }): string {
    const found =
        'Network      no DHT node answered from this network (UDP blocked?), so teammates will not find this machine over P2P'
    if (options.relay) {
        return `${found}; they reach it through the relay`
    }
    if (options.yaml === true) {
        const set = options.team ? 'p2p.relay: true' : 'p2p.team: true and p2p.relay: true'
        return `${found}. On the Team plan set ${set} in hopwire.yaml; without it, make the service public (public: true). hopwire doctor --network says more`
    }
    const restart = options.team ? 'restart with --relay' : 'restart with --team --relay'
    return `${found}. On the Team plan ${restart}; without it, use public mode (--public). hopwire doctor --network says more`
}

/** The line of watch or connect when the connection came through the relay. */
export function relayedLine(edgeUrl: URL): string {
    return `Relay        through the edge at ${edgeUrl.origin}: no direct connection came about; the edge sees addresses, your organisation, keys and byte counts, never content`
}

/** One line for a change of the relay of a sharer; null for one that is not said. */
export function formatRelayEvent(
    event:
        { type: 'ready' } | { type: 'lost'; problem: string } | { type: 'relayed' } | { type: 'off'; problem: string }
): string {
    switch (event.type) {
        case 'ready':
            return 'Relay        connected to the edge'
        case 'lost':
            return `Relay        ${event.problem}; trying again, direct P2P keeps working`
        case 'relayed':
            return MODE_P2P_RELAYED
        case 'off':
            return `Relay        off: ${event.problem}`
    }
}

/** First line of a tunnel with a public URL. Nothing of the private claim applies to it. */
export const MODE_PUBLIC =
    'Mode         public (public URL through the edge; needs a token, requests pass through the edge)'

/** First line of a tunnel that is public and shared with teammates at once. */
export const MODE_PUBLIC_P2P =
    'Mode         public and private P2P (public URL through the edge, plus direct P2P with the teammates you choose)'

/** First line of a tunnel that is public and shared with --team at once. */
export const MODE_PUBLIC_P2P_TEAM =
    'Mode         public and private P2P (public URL through the edge, plus direct P2P with your team only)'

/**
 * Who a shared tunnel lets in: everyone who has the keys (null), the keys of an allowlist (their number), or the
 * machines of the members of an organisation (--team).
 */
export type ShareAccess = number | null | { team: string; keys: number }

/**
 * The one-line notice of sharing; `allowed` is the number of keys on the allowlist, null without one. `restrictWith`
 * is how the user sets an allowlist: the option of `hopwire http`, or the key of hopwire.yaml.
 *
 * It says two things a user would not guess. The log that is shared is the one log of the data directory, with
 * everything earlier runs captured, shared or not. And the peer key is a password only in its part after the dot:
 * the sharer announces the public key before it to the DHT, whose nodes see it (spec decision 158).
 */
export function shareNotice(allowed: ShareAccess, restrictWith = '--allow <pubkey>'): string {
    const who =
        allowed === null
            ? `Anyone with the log key can read it, and anyone with the whole peer key can reach the service (the part after the dot is its secret; the nodes of the DHT see only the part before it); restrict both with ${restrictWith}.`
            : typeof allowed === 'number'
              ? `Only the ${allowed === 1 ? 'one allowed key' : `${allowed} allowed keys`} can read it or reach the service.`
              : `Only machines of the members of ${printable(allowed.team)} can read it or reach the service (${allowed.keys === 1 ? 'one key' : `${allowed.keys} keys`} now; the list follows the team).`
    return `Notice       The shared log contains headers and bodies as captured, including credentials. It is the whole log of this data directory, earlier runs included. ${who}`
}

/** The line of a tunnel shared with --allow-agents (decision 140): what a teammate's agent may read from now on. */
export const AGENTS_ALLOWED_LINE =
    'Agents       Teammates who watch this log can let their coding agents read the exchanges captured from now on (hopwire watch --agent); what an agent reads goes to its model provider. Exchanges captured before, or after a start without it, stay closed to agents.'

/** A followed log file as the lines of the start show it (phase 15). */
export interface LogLineInput {
    serviceName: string
    name: string
    path: string
    waiting: boolean
}

/**
 * The lines of the start about followed log files: one per file, and a notice when their entries are shared with
 * teammates (--share-logs). A path is shown relative to the working directory when it lies below it.
 */
export function logLines(logs: readonly LogLineInput[], shared: boolean, cwd: string, services = 1): string[] {
    const lines = logs.map((log) => {
        const relative = path.relative(cwd, log.path)
        const shown = relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : log.path
        const owner = services > 1 ? `${printable(log.serviceName)}/` : ''
        return `Logs         ${owner}${printable(log.name)}  ${printable(shown)}${log.waiting ? ' (waiting for the file)' : ''}`
    })
    if (shared && logs.length > 0) {
        const files = [...new Set(logs.map((log) => printable(path.basename(log.path))))]
        const named = files.length === 1 ? files[0] : `${files.slice(0, -1).join(', ')} and ${files[files.length - 1]}`
        lines.push(
            `Notice       Teammates who watch this log see new entries of ${named}. Logs often hold secrets and other people's data.`
        )
    }
    return lines
}

/** One line about a followed log file during the run: gone, unreadable, a limit reached. */
export function formatLogNotice(serviceName: string, line: string, services = 1): string {
    return `Logs         ${services > 1 ? `${printable(serviceName)}/` : ''}${printable(line)}`
}

/** The label of a line about a teammate coming or going. */
export const PEER_LABEL = 'Peer         '

/**
 * One line for a teammate who starts or stops watching the log or reaching the service, by the start and end of the
 * key of their machine (what "hopwire id" prints on their side).
 */
export function formatPeerEvent(event: {
    type: 'watching' | 'stopped_watching' | 'connected' | 'disconnected'
    key: string
}): string {
    const what = {
        watching: 'is watching the log',
        stopped_watching: 'stopped watching',
        connected: 'connected (hopwire connect)',
        disconnected: 'disconnected',
    }[event.type]
    return `${PEER_LABEL}${shortKey(event.key)} ${what}`
}

/** One line for a change of the list of a tunnel shared with --team. */
export function formatTeamEvent(event: TeamEvent, organisation: string): string {
    switch (event.type) {
        case 'changed':
            return `Team         ${event.keys === 1 ? 'one key' : `${event.keys} keys`} of ${printable(organisation)} ${event.keys === 1 ? 'is' : 'are'} let in now`
        case 'stale':
            return `Team         ${event.error.message} The last list of keys stays in force.`
        case 'fresh':
            return `Team         the keys of ${printable(organisation)} are current again`
    }
}

/**
 * The line of a tunnel with the agent socket (on by default, decision 139). It says what the socket gives away: a coding agent of this user reads
 * the traffic (and the agent's model provider then receives what it reads) and can replay it to the local service.
 */
export function agentLine(socketPath: string, replayTo: string, turnOff: string): string {
    return `Agent        ${socketPath} (a coding agent on this machine can read this traffic and replay it to ${replayTo}; ${turnOff} turns it off)`
}

/** The agent line of hopwire watch --agent (decision 140): the teammate decides which exchanges an agent sees. */
export function watchAgentLine(socketPath: string, replayTo: string | null): string {
    const replay = replayTo === null ? 'not replay them (no --replay-target)' : `replay them to ${replayTo}`
    return `Agent        ${socketPath} (a coding agent on this machine can read the exchanges your teammate allowed for agents with --allow-agents, and ${replay}; exchanges captured without it stay closed)`
}

/** The line of a tunnel whose agent socket of the default could not open: it runs without one. */
export function agentOffLine(problem: string): string {
    return `Agent        off: ${problem}`
}

/**
 * One line per exchange: METHOD path status duration. Method and path of a
 * teammate's log are written by another machine, so nothing in the line can
 * reach the terminal as an escape sequence or break out of the line.
 */
export function formatExchange(exchange: CapturedExchange): string {
    const { request, response } = exchange
    return printable(`${request.method.padEnd(7)} ${request.path}  ${response.status}  ${response.durationMs}ms`)
}

/** Where a command sends each exchange: a terminal's own row when it has one (`io.exchange`), else the plain line. */
export type ExchangeSink = (exchange: CapturedExchange, label?: string) => void

/** The plain line of an exchange through `print`, or the terminal's row; `label` names the service of `hopwire up`. */
export function exchangeSink(print: (line: string) => void, exchange?: ExchangeSink): ExchangeSink {
    return exchange ?? ((captured, label = '') => print(`${label}${formatExchange(captured)}`))
}

/** Control characters (C0, DEL, C1), invisible format characters and line separators as visible escapes. */
export function printable(text: string): string {
    return text.replace(
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,
        (character) => `\\u{${(character.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}}`
    )
}

/** Start and end of a key, enough to recognise it in a sentence. */
/**
 * Appended when a teammate's key was not found on the DHT: the sharer's network may keep it off the DHT (UDP blocked),
 * which only doctor on the sharing machine can tell, and the relay is the way then.
 */
export const TEAMMATE_NETWORK_HINT =
    'If it is, their network may block the DHT: ask your teammate to run hopwire doctor --network on the sharing machine. On the Team plan both sides then use --team --relay.'

export function shortKey(key: string): string {
    return `${key.slice(0, 8)}...${key.slice(-4)}`
}

/**
 * The Usage line of a public tunnel: the plan and what the organisation used today, as the edge counted it when the
 * tunnel connected. The edge counts what tunnels hold in reserve as used, so the numbers can be a little high.
 */
export function formatUsage(usage: UsageSnapshot): string {
    const [requests, requestLimit] = usage.requests
    const [bytes, byteLimit] = usage.bytes
    const [inflight, inflightLimit] = usage.inflightMs
    const [tunnels, tunnelLimit] = usage.tunnels
    return (
        `Usage        ${usage.plan} plan, today (UTC): ${count(requests)} of ${count(requestLimit)} requests, ` +
        `${size(bytes)} of ${size(byteLimit)}, ${duration(inflight)} of ${duration(inflightLimit)} in flight, ` +
        `${tunnels} of ${tunnelLimit} ${tunnelLimit === 1 ? 'tunnel' : 'tunnels'} online; resets at 00:00 UTC` +
        (usage.metered === undefined
            ? ''
            : usage.metered.credit === true
              ? `; signup credit ${money(Math.max(0, usage.metered.capMinor - usage.metered.costMinor), usage.metered.currency)} ` +
                `left for usage beyond the daily limits${usage.metered.capped ? ' (used up)' : ''}`
              : `; metered usage this month ${money(usage.metered.costMinor, usage.metered.currency)} of ` +
                `${money(usage.metered.capMinor, usage.metered.currency)} cap${usage.metered.capped ? ' (reached)' : ''}`)
    )
}

/** The line for metered usage that passed another tenth of its cap. */
export function formatMeteredUsage(metered: MeteredSnapshot): string {
    const percent = metered.capMinor > 0 ? Math.floor((metered.costMinor * 100) / metered.capMinor) : 0
    if (metered.credit === true) {
        return (
            `Credit       ${money(metered.costMinor, metered.currency)} of your signup credit paid for usage beyond ` +
            `the daily limits; ${money(Math.max(0, metered.capMinor - metered.costMinor), metered.currency)} left, nothing is charged`
        )
    }
    return (
        `Metered      ${money(metered.costMinor, metered.currency)} of the ` +
        `${money(metered.capMinor, metered.currency)} cap used this month (${percent} %, VAT included)`
    )
}

/** An amount in minor units with its currency, as EUR 2.40. */
function money(minor: number, currency: string): string {
    return `${currency.toUpperCase()} ${(minor / 100).toFixed(2)}`
}

/** The line for a daily limit the organisation used up, or for the metered usage cap. */
export function formatLimitReached(meter: UsageMeter | 'cap', credit = false): string {
    if (meter === 'cap' && credit) {
        return (
            'Limit        Signup credit used up; beyond the daily limits public requests are answered 429, and the ' +
            'daily limits come back at 00:00 UTC. Nothing is charged'
        )
    }
    if (meter === 'cap') {
        return (
            'Limit        Metered usage cap for this month reached; beyond the daily limits public requests are ' +
            'answered 429, and the daily limits come back at 00:00 UTC'
        )
    }
    const what =
        meter === 'requests' ? 'Daily request limit' : meter === 'bytes' ? 'Daily data limit' : 'Daily in-flight time'
    return `Limit        ${what} of the plan reached; public requests are answered 429 until 00:00 UTC`
}

/** A whole number with thousands separators, as 20,000. */
function count(value: number): string {
    return value.toLocaleString('en-US')
}

/** Bytes in decimal units, as the plans name them: 200 MB, 2 GB. */
function size(bytes: number): string {
    const units: Array<[number, string]> = [
        [1e9, 'GB'],
        [1e6, 'MB'],
        [1e3, 'kB'],
    ]
    for (const [factor, unit] of units) {
        if (bytes >= factor) {
            return `${Number((bytes / factor).toFixed(1))} ${unit}`
        }
    }
    return `${bytes} B`
}

/** Milliseconds as minutes or hours: 20 min, 5 h, 1.5 h. */
function duration(ms: number): string {
    const minutes = ms / 60_000
    if (minutes >= 60) {
        return `${Number((minutes / 60).toFixed(1))} h`
    }
    if (minutes >= 1) {
        return `${Number(minutes.toFixed(1))} min`
    }
    return `${Math.round(ms / 1000)} s`
}

/** Where the user guides live: the docs of the website, one page per topic. Only ever printed, never fetched. */
export const DOCS_URL = 'https://hopwire.to/docs'

/**
 * The text after `Public URL   `: the custom hosts first (https), the URL of the edge in brackets after "also".
 * Without custom hosts it is the URL of the edge as it is; null when there is no URL at all.
 */
export function publicUrlText(publicUrl: string | null, domains: readonly string[]): string | null {
    if (domains.length === 0) {
        return publicUrl
    }
    const hosts = domains.map((host) => `https://${host}`).join(', ')
    return publicUrl === null ? hosts : `${hosts} (also ${publicUrl})`
}

/** The URL to give out: the first custom host when there is one, else the URL of the edge. */
export function mainPublicUrl(publicUrl: string | null, domains: readonly string[]): string | null {
    return domains[0] === undefined ? publicUrl : `https://${domains[0]}`
}

/** One service of a tunnel, as the next steps name it. */
export interface GuideService {
    name: string
    /** The loopback entry point */
    url: string
    /** The local service behind it */
    target: string
    /** The URL the edge serves it under; null when it is not public or the edge did not report one */
    publicUrl: string | null
    /** The edge asks callers of the public URL for a user and a password */
    basicAuth?: boolean
    /** The public URL is the same on every start (a tunnel of an account) */
    stableUrl?: boolean
}

export interface TunnelGuide {
    services: readonly GuideService[]
    /** What a teammate needs when the tunnel is shared; null when it is not */
    share: { peerKey: string; logKey: string; allowed: ShareAccess; restrictWith: string; relay?: boolean } | null
    /** An inspector runs; its address is on the Inspector line and is not repeated */
    inspector: boolean
    /** How this command turns sharing and a public URL on, for a tunnel that has neither */
    widenWith: { share: string; public: string }
}

/**
 * What to do with a tunnel that just started, after the lines of facts: what to send to whom, where requests go and
 * where to read on. The address of the inspector carries the access key of the run and is named, not repeated.
 */
export function tunnelGuide(guide: TunnelGuide): string[] {
    const { services, share } = guide
    const several = services.length > 1
    const published = services.filter((service) => service.publicUrl !== null)
    const lines = ['', 'Next steps']

    if (published.length > 0) {
        lines.push(
            `  Give the public URL to whoever should call your service, for example as the webhook URL at a provider:`
        )
        const width = Math.max(...published.map((service) => service.name.length))
        for (const service of published) {
            lines.push(`      ${several ? `${service.name.padEnd(width)}  ` : ''}${service.publicUrl ?? ''}`)
        }
        const [first] = published
        if (first !== undefined && first.publicUrl !== null) {
            const base = first.publicUrl.replace(/\/$/, '')
            lines.push(
                `  Paths are kept: ${base}/hooks reaches ${first.target}/hooks, for as long as this command runs.`
            )
        }
        const locked = published.filter((service) => service.basicAuth === true)
        if (locked.length === published.length) {
            lines.push('  Callers also need the user and password of auth.basic; send those separately.')
        } else {
            lines.push(
                `  Anyone who knows ${published.length === 1 ? 'the URL' : 'a URL'} can call it${locked.length > 0 ? ' (the ones with auth.basic ask for user and password)' : ''}, so share it only where it is needed.`
            )
        }
        if (published.every((service) => service.stableUrl === true)) {
            lines.push(
                `  The ${published.length === 1 ? 'URL stays' : 'URLs stay'} the same on every start, so a provider needs it only once.`
            )
        }
    }

    if (share !== null) {
        const [first] = services
        const service = several && first !== undefined ? ` --service ${first.name}` : ''
        const team = share.allowed !== null && typeof share.allowed !== 'number' ? share.allowed.team : null
        const flag = team === null ? '' : share.relay === true ? ' --team --relay' : ' --team'
        lines.push(
            '  Send a teammate one or both keys, over a channel you trust:',
            '    The peer key, to call your service from their machine. They run',
            `      hopwire connect ${share.peerKey} --port 4141${service}${flag}`,
            `    and send requests to http://127.0.0.1:4141 (any free port works${several ? `; --service is one of ${services.map((entry) => entry.name).join(', ')}` : ''}).`,
            '    The log key, to watch this traffic live and replay it to their own service. They run',
            `      hopwire watch ${share.logKey} --replay-target http://127.0.0.1:3000${flag}`,
            '    with the address of the service on their machine.'
        )
        if (team !== null) {
            lines.push(
                `  Only machines of the members of ${printable(team)} get in. A teammate runs "hopwire login" in that organisation once; --team then registers their machine.`,
                '  A machine should no longer get in? Revoke its API token on the API tokens page, or remove the member from the team: it is cut off within about a minute.'
            )
        } else {
            lines.push(
                share.allowed === null
                    ? `  Anyone who gets a key can use it. To choose who gets in, ask each teammate for the output of "hopwire id" and set ${share.restrictWith}.`
                    : `  Only the allowed keys get in. A teammate who is refused sends you the output of "hopwire id" for ${share.restrictWith}.`
            )
        }
        lines.push('  A key went to the wrong person? Stop this tunnel and run "hopwire rotate" for new ones.')
    }

    if (published.length === 0 && share === null) {
        const [first] = services
        if (several || first === undefined) {
            lines.push(
                '  Send requests to the entry points on the Forwarding lines instead of to the services themselves.'
            )
        } else {
            lines.push(`  Send requests to ${first.url} instead of ${first.target}.`)
        }
        lines.push(
            `  Only this machine can reach ${several ? 'them' : 'it'}. ${guide.widenWith.share} lets a teammate in, ${guide.widenWith.public} gives a public HTTPS URL.`
        )
    }

    lines.push(
        guide.inspector
            ? '  Open the Inspector address above in your browser to read, edit and replay every request. Keep it to yourself.'
            : '  Every request is recorded in the traffic log; run without --no-inspect to read and replay them in the browser.'
    )
    lines.push(
        `  Guide: ${guideUrl(published.length > 0 ? 'public-mode' : share !== null ? 'private-mode' : 'getting-started')}`
    )
    lines.push(...WAITING)
    return lines
}

/** The next steps of `hopwire connect`: where the teammate's service now answers. */
export function connectGuide(url: string): string[] {
    return [
        '',
        'Next steps',
        `  Send requests to ${url}: they reach your teammate's service over the encrypted direct connection`,
        "  and show up in your teammate's traffic log, headers and bodies included.",
        `  Guide: ${guideUrl('private-mode')}`,
        '',
        'Press Ctrl+C to stop.',
    ]
}

/** The next steps of `hopwire watch`: where the traffic shows and where a replay goes. */
export function watchGuide(replayTarget: string | null): string[] {
    return [
        '',
        'Next steps',
        "  Open the Inspector address above in your browser: your teammate's requests appear there as they arrive.",
        replayTarget === null
            ? '  Replay is off. Start again with --replay-target http://127.0.0.1:<port> to send a request to your own service.'
            : `  Replay sends a request to ${replayTarget} on this machine, never to your teammate's service.`,
        '  If your teammate restricts access with a list of keys, send them the Peer key above; it is the key of this machine.',
        `  Guide: ${guideUrl('private-mode')}`,
        ...WAITING,
    ]
}

/** The next steps of `hopwire rotate`: who needs the new keys, and what the rotation cannot take back. */
export function rotateGuide(): string[] {
    return [
        '',
        'Next steps',
        '  Start the tunnel again with --share (or hopwire up) and send the new keys only to the teammates you choose.',
        '  A teammate who lists your peer key under --allow or p2p.allow needs the new one.',
        '  What somebody already copied from the old log stays with them: change any credentials it held.',
        '  Your account, API token and public URLs are not affected.',
        `  Guide: ${guideUrl('private-mode')}`,
    ]
}

/** The line after a login: what the account is for. */
export const LOGIN_NEXT = [
    '',
    'Next steps',
    '  Run "hopwire http <port> --public" to give the service on that port a public HTTPS URL.',
    `  Guide: ${guideUrl('public-mode')}`,
]

function guideUrl(page: string): string {
    return `${DOCS_URL}/${page}`
}

/** The last lines of a start: what the lines that follow are, and how to stop. */
const WAITING = ['', 'Requests appear below as they arrive: method, path, status, duration. Press Ctrl+C to stop.']
