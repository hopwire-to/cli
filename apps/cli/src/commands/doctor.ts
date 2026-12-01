import { access, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { HOPWIRE_YAML_FILE } from '@hopwire/protocol'
import {
    DEFAULT_PROFILE,
    accountFile,
    boundEdge,
    listProfiles,
    profileName,
    readAccount,
    type AccountRef,
} from '../account.js'
import { loadConfig } from '../config.js'
import { errorCode } from '../errors.js'
import { describeProxy, proxyFor } from '../outbound-proxy.js'
import { printable } from '../output.js'
import type { CustomDomainStatus } from '../control-plane-client.js'
import type { BootstrapNode } from '../p2p.js'

export interface DoctorOptions {
    dataDir: string
    /** --profile or HOPWIRE_PROFILE: the login the report is about; null the current one */
    profile?: string | null
    /** The directory a hopwire.yaml is looked for in */
    cwd: string
    /** The version of this CLI */
    version: string
    /** With --network: ask the DHT what kind of network this is. Without it nothing leaves the machine */
    network: boolean
    /** The DHT to ask instead of the public one; development and tests only */
    bootstrap?: BootstrapNode[]
    print: (line: string) => void
    signal?: AbortSignal
    /** The environment the proxy variables are read from; process.env when left out */
    env?: NodeJS.ProcessEnv
}

/**
 * `hopwire doctor`: a report about this installation, for the user to read and, when they choose, to paste into a
 * bug report. It is printed and sent nowhere. It holds no key, no token and no traffic: only versions, whether the
 * files of the data directory are there and who can read them, where the machine is logged in, and whether the
 * hopwire.yaml of the working directory can be used.
 *
 * Without --network it opens no connection at all. With --network it joins the DHT for a moment (the public one:
 * its nodes see the IP address of this machine, as with --share) and says whether this network lets two machines
 * connect directly, which is what private mode needs.
 */
export async function doctor(options: DoctorOptions): Promise<void> {
    const { print, dataDir } = options
    const store = { dataDir, profile: options.profile ?? null }

    print(`Hopwire      ${options.version}`)
    print(`Node.js      ${process.version}`)
    print(`System       ${process.platform} ${process.arch} (${os.release()})`)
    print(`Data dir     ${printable(dataDir)} (${await entry(dataDir, 0o700)})`)
    print(
        `Identity     ${await entry(path.join(dataDir, 'identity.json'), 0o600, 'none yet; the first tunnel or hopwire id creates it')}`
    )
    print(`Traffic log  ${await entry(path.join(dataDir, 'store'), 0o700, 'none yet; the first tunnel creates it')}`)
    print(`Account      ${await account(store)}`)
    print(`Config       ${await config(options.cwd)}`)
    print(`Proxy        ${proxy(options.env ?? process.env)}`)
    print(`Network      ${options.network ? await network(options) : NOT_CHECKED}`)
    const edge = options.network ? await relayEdge(store) : null
    print(`Relay        ${options.network ? await relay(edge) : RELAY_NOT_CHECKED}`)
    // Only with --network: the list comes from the control plane, and without it nothing leaves the machine
    const domains = options.network ? await customDomains(store, options.signal) : null
    for (const line of domains ?? []) {
        print(line)
    }
    print('')
    print(
        options.network
            ? `${edge === null && domains === null ? 'Nothing was sent to us. ' : ''}The network check joined the DHT for a moment; its nodes saw the IP address of this machine.${edge === null ? '' : ' It also asked the edge of your account whether its relay answers, without a token: the edge saw the IP address, nothing else.'}${domains === null ? '' : ' It asked the control plane of your account for its custom domains, with your API token.'}`
            : 'Nothing was sent anywhere: this report was put together on this machine without a network connection.'
    )
    print(
        'It holds no keys, no tokens and no traffic. If you paste it into a bug report, read it first: the paths can name your user.'
    )
}

/**
 * The HTTP proxy public mode uses for the edge and the control plane, as HTTPS_PROXY and NO_PROXY name it. Read from
 * the environment only: nothing is sent to the proxy. Its credentials are never printed, the entries of NO_PROXY
 * neither (they can name internal hosts).
 */
function proxy(env: NodeJS.ProcessEnv): string {
    const noProxy =
        (env.no_proxy ?? env.NO_PROXY ?? '').trim() === '' ? '' : '; NO_PROXY is set and exempts the hosts it names'
    try {
        // Any public https host stands for the edge and the control plane; loopback ones are always reached directly
        const found = proxyFor(new URL('https://proxy-check.invalid'), { ...env, no_proxy: '', NO_PROXY: '' })
        return found === null
            ? `none (HTTPS_PROXY is not set): public mode connects directly${noProxy}`
            : `${describeProxy(found)}: public mode reaches the edge and the control plane through it; private mode is UDP and does not use it${noProxy}`
    } catch (error) {
        return error instanceof Error ? error.message : String(error)
    }
}

const RELAY_NOT_CHECKED =
    'not checked. hopwire doctor --network also tests whether the relay of your edge (--team --relay, Team plan) can be reached from here, when this machine is logged in'

const NOT_CHECKED =
    'not checked. hopwire doctor --network tests whether this network allows direct P2P connections; for that it joins the public DHT, whose nodes see your IP address'

/** Whether a file or directory is there, and whether others than its owner can get at it. */
async function entry(file: string, expected: number, missing = 'missing'): Promise<string> {
    let mode: number
    try {
        mode = (await stat(file)).mode & 0o777
    } catch (error) {
        return errorCode(error) === 'ENOENT' ? missing : `cannot be read (${errorCode(error)})`
    }
    if (process.platform === 'win32') {
        // Windows has no owner, group and other bits to report
        return 'present'
    }
    const shown = mode.toString(8).padStart(4, '0')
    return (mode & 0o077) === 0
        ? `present, mode ${shown}`
        : `present, mode ${shown}: others on this machine can get at it; it should be ${expected.toString(8).padStart(4, '0')}`
}

/** Where the machine is logged in. The API token is never part of the answer. */
async function account(store: { dataDir: string; profile: string | null }): Promise<string> {
    try {
        const stored = await readAccount(store)
        // The profile is named once there is a choice: another name than default, or more than one
        const count = (await listProfiles(store.dataDir)).length
        const name = await profileName(store)
        const profile = count > 1 || name !== DEFAULT_PROFILE ? `, profile ${name} (${count} on this machine)` : ''
        if (stored === null) {
            return `not logged in${profile} (only public mode needs an account)`
        }
        const edge = await boundEdge(store)
        const file = await entry(accountFile(store.dataDir), 0o600)
        return printable(
            `logged in at ${stored.controlPlaneUrl.origin}${profile}, edge ${edge === null ? 'not bound yet' : edge.origin}; config.json ${file}`
        )
    } catch (error) {
        return `config.json cannot be used: ${message(error)}`
    }
}

/** The hopwire.yaml of the working directory, checked the way hopwire up checks it. */
async function config(cwd: string): Promise<string> {
    const file = path.join(cwd, HOPWIRE_YAML_FILE)
    try {
        await access(file)
    } catch {
        return `no ${HOPWIRE_YAML_FILE} in this directory (only hopwire up needs one)`
    }
    try {
        const loaded = await loadConfig(file, false, HOPWIRE_YAML_FILE)
        const services = loaded.services.length
        const open = loaded.services.filter((service) => service.public).length
        return `${HOPWIRE_YAML_FILE} can be used: ${services} ${services === 1 ? 'service' : 'services'}, ${open} public, P2P sharing ${loaded.share ? (loaded.team ? 'on, for your team only' : 'on') : 'off'}`
    } catch (error) {
        return `${HOPWIRE_YAML_FILE} cannot be used: ${message(error)}`
    }
}

/** What the DHT says about the network this machine is on. */
async function network(options: DoctorOptions): Promise<string> {
    // Loaded only for --network: the one module that creates a DHT node
    const { probeNetwork } = await import('../p2p.js')
    const found = await probeNetwork({ bootstrap: options.bootstrap, signal: options.signal })
    if (found === 'unreachable') {
        return 'the DHT could not be reached within 15 seconds; direct P2P with teammates (--share, connect, watch) will not work from this network. On the Team plan --team --relay goes through the relay of the edge instead. A tunnel on this machine alone and public mode do not need the DHT'
    }
    if (found === 'open') {
        return 'direct P2P works: this machine can be reached from outside without hole punching'
    }
    if (found === 'consistent') {
        return 'direct P2P should work: this network keeps one outside port per connection, which is what hole punching needs'
    }
    return 'direct P2P will often fail from here: this network picks a new outside port for every destination (a symmetric NAT). It still works when the teammate is on a network that keeps its port; two networks of this kind cannot connect directly. On the Team plan --team --relay goes through the relay of the edge then; public mode works from here'
}

/** The edge whose relay is checked: the one the logged-in account is bound to; null when there is none. */
async function relayEdge(store: AccountRef): Promise<URL | null> {
    try {
        return (await readAccount(store)) === null ? null : await boundEdge(store)
    } catch {
        return null
    }
}

/** Whether the relay of the edge answers from this network. */
async function relay(edge: URL | null): Promise<string> {
    if (edge === null) {
        return 'not checked: this machine is not logged in, or its account has no edge yet (the relay is for --team --relay on the Team plan)'
    }
    // Loaded only here: the one module that opens a relay socket
    const { probeRelay } = await import('../relay.js')
    const found = await probeRelay(edge)
    return found.reachable
        ? `the relay of ${edge.origin} can be reached from here: --team --relay works on this network when direct P2P does not`
        : `the relay of ${edge.origin} cannot be reached from here (${found.problem})`
}

/** What the control plane says about the status of a custom domain, in plain words. */
const DOMAIN_STATUS_WORDS: Record<CustomDomainStatus, string> = {
    active: 'active',
    pending_dns: 'waiting for DNS',
    pending_certificate: 'waiting for certificate',
    failed: 'failed',
    offline_plan: 'off (beyond plan)',
}

/**
 * The custom domains of the account, one line each, from GET /api/v1/me; null when this machine is not logged in (nothing was asked), nothing when
 * the account has none or the control plane cannot be asked right now (the report is not about that).
 */
async function customDomains(store: AccountRef, signal: AbortSignal | undefined): Promise<string[] | null> {
    try {
        const stored = await readAccount(store)
        if (stored === null) {
            return null
        }
        // Loaded only here: doctor without --network never contacts the control plane
        const { createControlPlaneClient } = await import('../control-plane-client.js')
        const { customDomains: domains } = await createControlPlaneClient({
            url: stored.controlPlaneUrl,
            apiToken: stored.apiToken,
        }).me(signal)
        return domains.map(
            (domain, index) =>
                `${index === 0 ? 'Domains' : ''}`.padEnd(13) +
                printable(`${domain.host} (${DOMAIN_STATUS_WORDS[domain.status]}; ${domain.subdomain})`)
        )
    } catch {
        return []
    }
}

function message(error: unknown): string {
    return printable(error instanceof Error ? error.message : String(error))
}
