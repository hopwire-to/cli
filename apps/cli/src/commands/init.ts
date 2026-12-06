import { execFile } from 'node:child_process'
import { access, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { isReservableSubdomain } from '@hopwire/protocol'
import { boundEdge, readAccount, type AccountRef } from '../account.js'
import { renderConfig, type TemplateAnswers, type TemplateService } from '../config-template.js'
import { isServiceName, parseConfig } from '../config.js'
import { HopwireError, UsageError, errorCode } from '../errors.js'
import { AGENT_SETUP_COMMAND } from '../help.js'
import { DOCS_URL, printable } from '../output.js'
import { parseLocalTarget } from '../urls.js'

/**
 * `hopwire init` (phase 13, decision 142): writes a commented hopwire.yaml that `hopwire up` starts as it is, by
 * asking on the terminal or from the flags with --yes. The text is checked with the parser of `hopwire up` before it
 * is written, and the file is created only if it does not exist. Nothing is contacted: the account is read from the
 * data directory for the URLs of edge and control plane, and git is asked locally whether it ignores the file.
 */

/** The answers given on the command line, with --yes. Nothing else is assumed: what is not given stays off. */
export interface InitFlags {
    /** --service name=port|url, in order */
    services: string[]
    /** --public name */
    public: string[]
    /** --subdomain name=sub */
    subdomains: string[]
    share: boolean
    team: boolean
    allowAgents: boolean
}

export interface InitOptions {
    /** Absolute path of the file to write */
    file: string
    /** How sentences name the file: relative to the working directory when it lies in it */
    shown: string
    /** True when the file was named with --config, for the Next line */
    named: boolean
    /** Where a port is looked for (.env, package.json): the working directory */
    cwd: string
    dataDir: string
    /** --profile or HOPWIRE_PROFILE: whose edge and control plane a public service takes; null the current one */
    profile?: string | null
    /** The flags of --yes; null asks on the terminal */
    flags: InitFlags | null
    /** Asks one question on the terminal and resolves with the line typed; undefined when there is no terminal */
    ask?: (question: string) => Promise<string>
    /** Lines that belong to the questions (standard error) */
    say: (line: string) => void
    /** The Wrote, Git, Next and Agent lines (standard output) */
    print: (line: string) => void
    /** Whether git ignores the file: true, false, or null outside a git work tree or without git */
    gitIgnores?: (file: string) => Promise<boolean | null>
}

/** Refusal of a target that exists; the file stays as it is. */
function exists(shown: string): HopwireError {
    return new HopwireError(`${shown} already exists; edit it, or remove it and run hopwire init again.`)
}

export const NO_TERMINAL =
    'There is no terminal to ask on; pass the services with --service name=port and --yes, for example hopwire init --service web=3000 --yes'

const PUBLIC_NEEDS_LOGIN =
    'Public URLs need an account: run hopwire login, then hopwire init again or set public: true in the file.'

export async function init(options: InitOptions): Promise<void> {
    if (await present(options.file)) {
        throw exists(options.shown)
    }

    const answers = options.flags === null ? await interview(options) : await fromFlags(options.flags, storeOf(options))

    const text = renderConfig(answers)
    // The parser of hopwire up decides; a refusal here is a fault of init and ends with its sentence
    parseConfig(text, options.shown, null)

    try {
        // wx: a file that appeared while the questions were asked is not replaced
        await writeFile(options.file, text, { flag: 'wx' })
    } catch (error) {
        const code = errorCode(error)
        if (code === 'EEXIST') {
            throw exists(options.shown)
        }
        if (code === 'ENOENT') {
            throw new HopwireError(`The directory of ${options.shown} does not exist; create it first.`)
        }
        throw new HopwireError(`${options.shown} cannot be written (${code}); check the permissions of its directory.`)
    }

    const names = answers.services.map((service) => printable(service.name))
    options.print(
        `Wrote        ${options.shown} (${names.length === 1 ? '1 service' : `${names.length} services`}: ${names.join(', ')})`
    )
    if ((await (options.gitIgnores ?? gitIgnores)(options.file)) === false) {
        options.print(
            `Git          ${options.shown} is not ignored by git; add it to .gitignore before you put a password in auth.basic.`
        )
    }
    options.print(`Next         hopwire up${options.named ? ` --config ${options.shown}` : ''}`)
    // A coding agent can read and replay what the tunnel records; this is where a new project hears of it
    options.print(
        `Agent        ${AGENT_SETUP_COMMAND} lets your coding agent read and replay the traffic, ` +
            `hopwire skill install tells it when; other agents: ${DOCS_URL}/coding-agents`
    )
}

async function present(file: string): Promise<boolean> {
    try {
        await access(file)
        return true
    } catch (error) {
        if (errorCode(error) === 'ENOENT') {
            return false
        }
        throw new HopwireError(
            `${file} cannot be checked (${errorCode(error)}); check the permissions of its directory.`
        )
    }
}

function storeOf(options: InitOptions): AccountRef {
    return { dataDir: options.dataDir, profile: options.profile ?? null }
}

/** What the account gives a public service: its edge and its control plane. Null when the machine cannot have one. */
async function accountUrls(
    store: AccountRef
): Promise<{ edgeUrl: URL; controlPlaneUrl: URL } | 'logged-out' | 'no-edge'> {
    const account = await readAccount(store)
    if (account === null) {
        return 'logged-out'
    }
    const edgeUrl = await boundEdge(store)
    return edgeUrl === null ? 'no-edge' : { edgeUrl, controlPlaneUrl: account.controlPlaneUrl }
}

const NO_EDGE =
    'The account on this machine names no edge yet; run hopwire login again (or start hopwire http <port> --public once), then hopwire init again.'

// --- The flags ---

async function fromFlags(flags: InitFlags, store: AccountRef): Promise<TemplateAnswers> {
    if (flags.services.length === 0) {
        throw new UsageError(
            'hopwire init --yes needs at least one --service name=port, for example --service web=3000'
        )
    }
    const services: TemplateService[] = flags.services.map((value) => {
        const separator = value.indexOf('=')
        const name = separator < 0 ? '' : value.slice(0, separator)
        if (separator < 0 || !isServiceName(name)) {
            throw new UsageError(
                '--service must be name=port or name=url, for example web=3000, with a name of 1 to 255 bytes without control characters'
            )
        }
        const local = localTarget(value.slice(separator + 1))
        if (local === null) {
            throw new UsageError(
                `--service ${printable(name)} needs a port or an http URL on this machine without a path, for example ${printable(name)}=3000 or ${printable(name)}=http://127.0.0.1:3000`
            )
        }
        return { name, local, public: false, subdomain: null, logs: [] }
    })
    const byName = new Map<string, TemplateService>()
    for (const service of services) {
        if (byName.has(service.name)) {
            throw new UsageError(`--service ${printable(service.name)} is given twice; give each service its own name`)
        }
        byName.set(service.name, service)
    }

    for (const name of flags.public) {
        const service = byName.get(name)
        if (service === undefined) {
            throw new UsageError(`--public ${printable(name)} names no service; name one given with --service`)
        }
        service.public = true
    }
    const subdomains = new Set<string>()
    for (const value of flags.subdomains) {
        const separator = value.indexOf('=')
        const name = value.slice(0, Math.max(separator, 0))
        const subdomain = value.slice(separator + 1)
        const service = byName.get(name)
        if (separator < 0 || service === undefined) {
            throw new UsageError('--subdomain must be name=subdomain for a service given with --service and --public')
        }
        if (!service.public) {
            throw new UsageError(
                `--subdomain ${printable(name)}=... only works together with --public ${printable(name)}`
            )
        }
        if (!isReservableSubdomain(subdomain)) {
            throw new UsageError(
                '--subdomain must name 3 to 63 lowercase letters, digits or hyphens, must not start or end with a hyphen, must not start with t- and must not be a reserved name such as www or api'
            )
        }
        if (service.subdomain !== null || subdomains.has(subdomain)) {
            throw new UsageError(
                `--subdomain is given twice for ${printable(name)} or for ${subdomain}; one subdomain serves one service`
            )
        }
        subdomains.add(subdomain)
        service.subdomain = subdomain
    }

    if (flags.team && !flags.share) {
        throw new UsageError('--team only works together with --share')
    }
    if (flags.allowAgents && !flags.share) {
        throw new UsageError('--allow-agents only works together with --share')
    }

    let edgeUrl: URL | null = null
    let controlPlaneUrl: URL | null = null
    if (flags.public.length > 0 || flags.team) {
        const urls = await accountUrls(store)
        if (urls === 'logged-out') {
            throw new HopwireError(
                flags.public.length > 0
                    ? '--public needs an account: run hopwire login first; nothing was written.'
                    : '--team needs an account in an organisation on the Team plan: run hopwire login first; nothing was written.'
            )
        }
        if (flags.public.length > 0) {
            if (urls === 'no-edge') {
                throw new HopwireError(NO_EDGE)
            }
            edgeUrl = urls.edgeUrl
            controlPlaneUrl = urls.controlPlaneUrl
        }
    }

    return {
        services,
        edgeUrl,
        controlPlaneUrl,
        share: flags.share,
        team: flags.team,
        allowAgents: flags.allowAgents,
        shareLogs: false,
    }
}

/** A port (`3000` becomes http://127.0.0.1:3000) or a loopback http URL without a path; null for anything else. */
export function localTarget(value: string): URL | null {
    const trimmed = value.trim()
    if (/^\d{1,5}$/.test(trimmed)) {
        const port = Number(trimmed)
        return port >= 1 && port <= 65535 ? new URL(`http://127.0.0.1:${port}`) : null
    }
    return parseLocalTarget(trimmed)
}

// --- The questions ---

async function interview(options: InitOptions): Promise<TemplateAnswers> {
    const { ask, say } = options
    if (ask === undefined) {
        throw new UsageError(NO_TERMINAL)
    }

    const question = async (text: string, fallback: string | null): Promise<string> => {
        const answer = (await ask(fallback === null ? `${text} ` : `${text} [${fallback}] `)).trim()
        return answer === '' && fallback !== null ? fallback : answer
    }
    const yesNo = async (text: string): Promise<boolean> => {
        for (;;) {
            const answer = (await ask(`${text} [y/N] `)).trim().toLowerCase()
            if (answer === '' || answer === 'n' || answer === 'no') {
                return false
            }
            if (answer === 'y' || answer === 'yes') {
                return true
            }
            say('Answer y or n.')
        }
    }

    // Read once, before the first question: whether a service can be public at all
    const urls = await accountUrls(storeOf(options))
    const detected = await detectPort(options.cwd)

    const services: TemplateService[] = []
    let toldAboutPublic = false
    do {
        let name: string
        for (;;) {
            name = await question('Name of the service', services.some((s) => s.name === 'web') ? null : 'web')
            if (!isServiceName(name)) {
                say('A service name is 1 to 255 bytes without control characters.')
            } else if (services.some((service) => service.name === name)) {
                say(`There is a service ${printable(name)} already; give each service its own name.`)
            } else {
                break
            }
        }

        let local: URL | null
        for (;;) {
            const answer = await question(
                'Port or URL of the service on this machine',
                services.length === 0 && detected !== null ? String(detected) : null
            )
            local = localTarget(answer)
            if (local !== null) {
                break
            }
            say(
                'Give a port, for example 3000, or an http URL on this machine without a path, for example http://127.0.0.1:3000.'
            )
        }

        const service: TemplateService = { name, local, public: false, subdomain: null, logs: [] }
        if (typeof urls === 'object') {
            service.public = await yesNo('Serve it under a public URL?')
            if (service.public) {
                for (;;) {
                    const subdomain = await question('Subdomain (empty: the fixed URL of your organisation)', '')
                    if (subdomain === '') {
                        break
                    }
                    if (!isReservableSubdomain(subdomain)) {
                        say(
                            'A subdomain is 3 to 63 lowercase letters, digits or hyphens, does not start or end with a hyphen, does not start with t- and is not a reserved name such as www or api.'
                        )
                    } else if (services.some((other) => other.subdomain === subdomain)) {
                        say(`${subdomain} serves another service already; give each its own.`)
                    } else {
                        service.subdomain = subdomain
                        break
                    }
                }
            }
        } else if (!toldAboutPublic) {
            say(urls === 'logged-out' ? PUBLIC_NEEDS_LOGIN : NO_EDGE)
            toldAboutPublic = true
        }

        // Phase 15: nothing is followed that was not named here
        for (;;) {
            const suggested = services.length === 0 && (await present(path.join(options.cwd, LARAVEL_LOG)))
            const answer = await question(
                'Log file to show next to the traffic (empty for none)',
                suggested ? LARAVEL_LOG : null
            )
            if (answer === '') {
                break
            }
            if (printable(answer) !== answer || path.dirname(answer).includes('*')) {
                say('Give the path of a log file, with a * at most in the file name, or nothing.')
                continue
            }
            // In the file the path is relative to its folder
            const absolute = path.resolve(options.cwd, answer)
            const relative = path.relative(path.dirname(options.file), absolute)
            service.logs.push(path.isAbsolute(answer) || relative.startsWith('..') ? absolute : relative)
            break
        }
        services.push(service)
    } while (await yesNo('Another service?'))

    const share = await yesNo('Share with teammates over P2P (hopwire watch, hopwire connect)?')
    let team = false
    let allowAgents = false
    let shareLogs = false
    if (share) {
        if (urls !== 'logged-out') {
            team = await yesNo("Only machines of your organisation's members (Team plan)?")
        }
        if (services.some((service) => service.logs.length > 0)) {
            say("Logs often hold secrets and other people's data.")
            shareLogs = await yesNo('Show the log entries to teammates who watch too?')
        }
        say("What a teammate's coding agent reads goes to its model provider.")
        allowAgents = await yesNo("Let teammates' coding agents read what is captured?")
    }

    const anyPublic = services.some((service) => service.public)
    return {
        services,
        edgeUrl: anyPublic && typeof urls === 'object' ? urls.edgeUrl : null,
        controlPlaneUrl: anyPublic && typeof urls === 'object' ? urls.controlPlaneUrl : null,
        share,
        team,
        allowAgents,
        shareLogs,
    }
}

/** The log file `hopwire init` suggests when the working directory has it. */
const LARAVEL_LOG = 'storage/logs/laravel.log'

// --- The port suggestion ---

/**
 * The port suggested for the first service, never used with --yes: PORT=<n> in .env of the working directory (only
 * that key is looked at), else an explicit port in the dev or start script of package.json. No port is probed.
 */
export async function detectPort(cwd: string): Promise<number | null> {
    const env = await readText(path.join(cwd, '.env'))
    if (env !== null) {
        const match = /^[ \t]*(?:export[ \t]+)?PORT[ \t]*=[ \t]*["']?(\d{1,5})["']?[ \t]*(?:#.*)?$/m.exec(env)
        const port = validPort(match?.[1])
        if (port !== null) {
            return port
        }
    }

    const manifest = await readText(path.join(cwd, 'package.json'))
    if (manifest !== null) {
        let scripts: unknown
        try {
            scripts = (JSON.parse(manifest) as { scripts?: unknown }).scripts
        } catch {
            return null
        }
        if (typeof scripts === 'object' && scripts !== null) {
            for (const key of ['dev', 'start']) {
                const script = (scripts as Record<string, unknown>)[key]
                if (typeof script !== 'string') {
                    continue
                }
                const match = /(?:--port[= ]|(?:^|\s)-p\s+|(?:^|\s)PORT=)(\d{1,5})\b/.exec(script)
                const port = validPort(match?.[1])
                if (port !== null) {
                    return port
                }
            }
        }
    }
    return null
}

function validPort(value: string | undefined): number | null {
    const port = Number(value)
    return value !== undefined && Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null
}

async function readText(file: string): Promise<string | null> {
    try {
        return await readFile(file, 'utf8')
    } catch {
        return null
    }
}

// --- git ---

/**
 * `git check-ignore -q`: exit 0 when the file is ignored, 1 when it is not; anything else (no work tree, no git) is
 * null and prints no line. Runs locally; git contacts nothing for it.
 */
export function gitIgnores(file: string): Promise<boolean | null> {
    return new Promise((resolve) => {
        execFile(
            'git',
            ['check-ignore', '-q', '--', path.basename(file)],
            { cwd: path.dirname(file), timeout: 5000, windowsHide: true },
            (error) => {
                if (error === null) {
                    resolve(true)
                } else if (typeof error.code === 'number' && error.code === 1) {
                    resolve(false)
                } else {
                    resolve(null)
                }
            }
        )
    })
}
